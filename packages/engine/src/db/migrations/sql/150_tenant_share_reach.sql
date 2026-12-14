-- 150_tenant_share_reach.sql
--
-- ADR 0080 slice b (decisions 4 and 6): a share opens the owner unit's rows of
-- one collection to every request of the grantee unit.
--
-- The reach gains two OUT columns, computed from the request's unit's LIVE
-- shares (`expires_at` NULL or in the future), NULL when it holds none:
--
--   share_csv        every share       `|<collection>:<unit>,<unit>|<collection>:<unit>|`
--   share_write_csv  `read_write` only  same spelling
--
-- `withTenantIsolation` publishes `share_csv` as `zveltio.share_tenants`;
-- `share_write_csv` stays in the engine (the request's tenant store), never read
-- by a policy. Both are read here as the engine's own role, before the request
-- drops to `zveltio_rls`, which holds no privilege on `zv_tenant_shares` (149).
--
-- A policy reads the published set through `zveltio_share_tenants('<c>')`: the
-- visible set plus the GUC's units for `<c>`. `applyTenantRLS` names it only on a
-- collection that has at least one share; every other collection keeps its
-- policy byte for byte. The satellites (revisions, comments, sync tombstones)
-- read the same pairs through `zveltio_share_pairs('<prefix>')`, in the
-- `tenant_share_read` policy `reconcileSatelliteTreeRead` writes.
--
-- Shares are a lapsed member's no more than any other set: the lapsed branch
-- publishes NO_UNITS and returns before them. A request with no membership row
-- in the unit (an API key, a job, an administrator acting there) gets them, as
-- it gets the tree: a share is the unit's, whoever acts in it (decision 2).
--
-- DROP + CREATE because an OUT column cannot be added in place; a
-- previous-release replica selects its columns by name and is unaffected.
-- Re-runnable.

-- The unit's live shares in the GUC spelling, owners sorted; NULL when none.
-- One indexed probe on (grantee_tenant_id, …) when the unit holds no share. A
-- unit that is not a uuid holds none (the reach of a test double, a stub).
--
-- Answered only to a role that reads `zv_tenant_shares` — the engine's own, as
-- `withTenantIsolation` computes the reach before it drops to `zveltio_rls`. The
-- request role (149: no privilege) gets NULL rather than an error: a reach it
-- resolves inside a request transaction (the realtime door's) holds no share,
-- never a share it could not have read. Not SECURITY DEFINER on purpose: a
-- definer would answer any unit's shares to any caller that names the unit.
CREATE OR REPLACE FUNCTION zveltio_tenant_share_csv(
  p_tenant text,
  OUT share_csv text,
  OUT share_write_csv text
)
LANGUAGE plpgsql
STABLE
PARALLEL SAFE
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_tenant IS NULL OR NOT pg_input_is_valid(p_tenant, 'uuid')
     OR NOT has_table_privilege('public.zv_tenant_shares', 'SELECT') THEN
    RETURN;
  END IF;
  -- The probe alone where nothing is shared (measured 4 µs against 15 µs for
  -- the grouped read on an empty range).
  IF NOT EXISTS (SELECT 1 FROM zv_tenant_shares s
                  WHERE s.grantee_tenant_id = p_tenant::uuid
                    AND (s.expires_at IS NULL OR s.expires_at > now())) THEN
    RETURN;
  END IF;
  SELECT '|' || string_agg(c.collection || ':' || c.units, '|' ORDER BY c.collection) || '|',
         '|' || string_agg(c.collection || ':' || c.wunits, '|' ORDER BY c.collection)
                  FILTER (WHERE c.wunits IS NOT NULL) || '|'
    INTO share_csv, share_write_csv
    FROM (SELECT s.collection,
                 string_agg(s.owner_tenant_id::text, ',' ORDER BY s.owner_tenant_id) AS units,
                 string_agg(s.owner_tenant_id::text, ',' ORDER BY s.owner_tenant_id)
                   FILTER (WHERE s.access = 'read_write') AS wunits
            FROM zv_tenant_shares s
           WHERE s.grantee_tenant_id = p_tenant::uuid
             AND (s.expires_at IS NULL OR s.expires_at > now())
           GROUP BY s.collection) c;
END;
$$;

DROP FUNCTION IF EXISTS zveltio_tenant_reach(text, text);
CREATE FUNCTION zveltio_tenant_reach(
  p_user text,
  p_tenant text,
  OUT visible_csv text,
  OUT ancestors_csv text,
  OUT tree_csv text,
  OUT write_csv text,
  OUT share_csv text,
  OUT share_write_csv text
)
LANGUAGE plpgsql
STABLE
PARALLEL SAFE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_tenant uuid := p_tenant::uuid;
  v_total int;
  v_live int;
  v_widest int;
  v_write boolean;
  v_set text[];
BEGIN
  SELECT count(*),
         count(*) FILTER (WHERE u.valid_from <= now() AND (u.valid_to IS NULL OR u.valid_to > now())),
         coalesce(max(CASE u.read_scope WHEN 'org' THEN 3 WHEN 'subtree' THEN 2
                                        WHEN 'list' THEN 1 ELSE 0 END)
                  FILTER (WHERE u.valid_from <= now() AND (u.valid_to IS NULL OR u.valid_to > now())), 0),
         coalesce(bool_or(u.write_scope = 'subtree')
                  FILTER (WHERE u.valid_from <= now() AND (u.valid_to IS NULL OR u.valid_to > now())), false)
    INTO v_total, v_live, v_widest, v_write
    FROM zv_tenant_users u
   WHERE u.user_id = p_user AND u.tenant_id = v_tenant;

  IF v_total = 0 THEN
    visible_csv := NULL;
    tree_csv := zveltio_tenant_tree_csv(p_tenant);
    SELECT s.share_csv, s.share_write_csv INTO share_csv, share_write_csv
      FROM zveltio_tenant_share_csv(p_tenant) s;
    RETURN;
  END IF;
  IF v_live = 0 THEN
    visible_csv := '00000000-0000-0000-0000-000000000000';
    RETURN;
  END IF;

  IF v_widest = 3 THEN
    SELECT coalesce(string_agg(t.id::text, ','), '') INTO visible_csv FROM zv_tenants t;
  ELSIF v_widest = 2 THEN
    v_set := ARRAY(SELECT s::text FROM zveltio_tenant_subtree(v_tenant) AS s);
  ELSIF v_widest = 1 THEN
    v_set := ARRAY(
      SELECT e::text
        FROM zv_tenant_users l, unnest(l.scope_list) AS e
       WHERE l.user_id = p_user AND l.tenant_id = v_tenant AND l.read_scope = 'list'
         AND l.valid_from <= now() AND (l.valid_to IS NULL OR l.valid_to > now())
    );
  ELSE
    visible_csv := p_tenant;
  END IF;

  IF v_set IS NOT NULL THEN
    -- First occurrence wins, so the own unit stays first.
    SELECT string_agg(z.id, ',' ORDER BY z.o)
      INTO visible_csv
      FROM (
        SELECT x.id, min(x.o) AS o
          FROM unnest(ARRAY[p_tenant] || v_set) WITH ORDINALITY AS x(id, o)
         WHERE x.id IS NOT NULL AND x.id <> ''
         GROUP BY x.id
      ) z;
  END IF;

  -- The units this person writes: the own unit and its subtree, own unit first.
  IF v_write AND v_widest = 2 THEN
    write_csv := visible_csv;
  ELSIF v_write AND v_widest = 3 THEN
    SELECT string_agg(s::text, ',' ORDER BY s <> v_tenant, s)
      INTO write_csv
      FROM zveltio_tenant_subtree(v_tenant) AS s;
  END IF;

  -- The tree joined with the reach, own unit first.
  tree_csv := zveltio_tenant_tree_csv(p_tenant);
  IF tree_csv IS NOT NULL THEN
    SELECT string_agg(z.id, ',' ORDER BY z.o)
      INTO tree_csv
      FROM (
        SELECT x.id, min(x.o) AS o
          FROM unnest(string_to_array(tree_csv, ',') || string_to_array(visible_csv, ','))
               WITH ORDINALITY AS x(id, o)
         WHERE x.id IS NOT NULL AND x.id <> ''
         GROUP BY x.id
      ) z;
  END IF;

  -- ADR 0080: the unit's live shares, per collection.
  SELECT s.share_csv, s.share_write_csv INTO share_csv, share_write_csv
    FROM zveltio_tenant_share_csv(p_tenant) s;
END;
$$;
COMMENT ON FUNCTION zveltio_tenant_reach(text, text) IS
  'The reach of a user in a unit, as the GUC spelling: visible_csv (NULL = publish no set), tree_csv (ADR 0074; NULL = publish no tree set), write_csv (ADR 0075 d9; NULL = the own unit only, read by the engine, never by a policy), share_csv / share_write_csv (ADR 0080; the unit''s live shares as |collection:unit,unit|…|, NULL = none; only share_csv is published). ancestors_csv is always NULL and unread (078). Called by withTenantIsolation before it drops to zveltio_rls.';

-- The set a shared collection's policy reads: the visible set plus the units
-- the request's live shares open for `p_collection`. Collection names are
-- `[a-z][a-z0-9_]*` (validated on create, refused by the policy writer
-- otherwise), so neither `|` nor `:` can occur inside one.
CREATE OR REPLACE FUNCTION zveltio_share_tenants(p_collection text)
RETURNS uuid[]
LANGUAGE sql
STABLE
PARALLEL SAFE
AS $$
  SELECT zveltio_visible_tenants() || coalesce(
    string_to_array(NULLIF(split_part(split_part(
      coalesce(current_setting('zveltio.share_tenants', true), ''),
      '|' || p_collection || ':', 2), '|', 1), ''), ',')::uuid[],
    ARRAY[]::uuid[])
$$;

CREATE OR REPLACE FUNCTION zveltio_share_tenants_text(p_collection text)
RETURNS text[]
LANGUAGE sql
STABLE
PARALLEL SAFE
AS $$
  SELECT zveltio_visible_tenants_text() || coalesce(
    string_to_array(NULLIF(split_part(split_part(
      coalesce(current_setting('zveltio.share_tenants', true), ''),
      '|' || p_collection || ':', 2), '|', 1), ''), ','),
    ARRAY[]::text[])
$$;

-- Every `<prefix><collection>:<unit>` pair the request's live shares open, for
-- the satellites' `tenant_share_read` (`zv_sync_tombstones` names a collection
-- by its table, prefix `zvd_`). Empty when the request holds no share.
CREATE OR REPLACE FUNCTION zveltio_share_pairs(p_prefix text)
RETURNS text[]
LANGUAGE sql
STABLE
PARALLEL SAFE
AS $$
  SELECT coalesce(array_agg(p_prefix || split_part(e, ':', 1) || ':' || u), ARRAY[]::text[])
    FROM unnest(string_to_array(NULLIF(current_setting('zveltio.share_tenants', true), ''), '|')) AS e,
         unnest(string_to_array(split_part(e, ':', 2), ',')) AS u
   WHERE e <> '' AND u <> ''
$$;

-- ADR 0080 d3 in the database too: a share stays inside one tree and never
-- goes upward (the grantee is not an ancestor of the owner). The share route
-- refuses both first (422); this holds for every other writer, and for a write
-- racing a move. 23514 with the route's code in the message, which the route
-- maps back to the same 422 (`shareTriggerRefusal`). Walks capped at 64, as
-- the tree's own. A move that breaks a share is not refused here: it deletes
-- the share (`pruneShares`).
CREATE OR REPLACE FUNCTION zveltio_tenant_share_in_tree()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_owner_root uuid;
  v_grantee_root uuid;
  v_upward boolean;
BEGIN
  WITH RECURSIVE o(id, parent_id, d) AS (
    SELECT t.id, t.parent_id, 0 FROM zv_tenants t WHERE t.id = NEW.owner_tenant_id
    UNION ALL
    SELECT p.id, p.parent_id, o.d + 1 FROM zv_tenants p JOIN o ON p.id = o.parent_id WHERE o.d < 64
  )
  SELECT (SELECT o.id FROM o WHERE o.parent_id IS NULL),
         EXISTS (SELECT 1 FROM o WHERE o.id = NEW.grantee_tenant_id AND o.d > 0)
    INTO v_owner_root, v_upward;
  WITH RECURSIVE g(id, parent_id, d) AS (
    SELECT t.id, t.parent_id, 0 FROM zv_tenants t WHERE t.id = NEW.grantee_tenant_id
    UNION ALL
    SELECT p.id, p.parent_id, g.d + 1 FROM zv_tenants p JOIN g ON p.id = g.parent_id WHERE g.d < 64
  )
  SELECT g.id INTO v_grantee_root FROM g WHERE g.parent_id IS NULL;

  IF v_owner_root IS NULL OR v_owner_root IS DISTINCT FROM v_grantee_root THEN
    RAISE EXCEPTION 'tenant.share_cross_tree: a share stays inside one tree'
      USING ERRCODE = '23514', TABLE = 'zv_tenant_shares';
  END IF;
  IF v_upward THEN
    RAISE EXCEPTION 'tenant.share_upward: a share does not go upward'
      USING ERRCODE = '23514', TABLE = 'zv_tenant_shares';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS zv_tenant_share_in_tree ON zv_tenant_shares;
CREATE TRIGGER zv_tenant_share_in_tree
  BEFORE INSERT OR UPDATE OF owner_tenant_id, grantee_tenant_id ON zv_tenant_shares
  FOR EACH ROW EXECUTE FUNCTION zveltio_tenant_share_in_tree();

-- DOWN

DROP TRIGGER IF EXISTS zv_tenant_share_in_tree ON zv_tenant_shares;
DROP FUNCTION IF EXISTS zveltio_tenant_share_in_tree();

-- The policies `applyTenantRLS` / `reconcileSatelliteTreeRead` wrote on these
-- functions go first: a shared collection's read goes back to the visible set
-- (what it was before any share), the satellites' share read away.
DROP POLICY IF EXISTS tenant_share_read ON zv_revisions;
DROP POLICY IF EXISTS tenant_share_read ON zv_record_comments;
DROP POLICY IF EXISTS tenant_share_read ON zv_sync_tombstones;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT tablename, qual FROM pg_policies
     WHERE schemaname = 'public' AND policyname = 'tenant_isolation'
       AND qual LIKE '%zveltio_share_tenants%'
  LOOP
    EXECUTE format(
      'ALTER POLICY tenant_isolation ON public.%I USING (tenant_id = ANY (%s))',
      r.tablename,
      CASE WHEN r.qual LIKE '%zveltio_share_tenants_text%'
           THEN '(SELECT zveltio_visible_tenants_text())::text[]'
           ELSE '(SELECT zveltio_visible_tenants())::uuid[]' END);
  END LOOP;
END
$$;

DROP FUNCTION IF EXISTS zveltio_share_pairs(text);
DROP FUNCTION IF EXISTS zveltio_share_tenants_text(text);
DROP FUNCTION IF EXISTS zveltio_share_tenants(text);

DROP FUNCTION IF EXISTS zveltio_tenant_reach(text, text);
CREATE FUNCTION zveltio_tenant_reach(
  p_user text,
  p_tenant text,
  OUT visible_csv text,
  OUT ancestors_csv text,
  OUT tree_csv text,
  OUT write_csv text
)
LANGUAGE plpgsql
STABLE
PARALLEL SAFE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_tenant uuid := p_tenant::uuid;
  v_total int;
  v_live int;
  v_widest int;
  v_write boolean;
  v_set text[];
BEGIN
  SELECT count(*),
         count(*) FILTER (WHERE u.valid_from <= now() AND (u.valid_to IS NULL OR u.valid_to > now())),
         coalesce(max(CASE u.read_scope WHEN 'org' THEN 3 WHEN 'subtree' THEN 2
                                        WHEN 'list' THEN 1 ELSE 0 END)
                  FILTER (WHERE u.valid_from <= now() AND (u.valid_to IS NULL OR u.valid_to > now())), 0),
         coalesce(bool_or(u.write_scope = 'subtree')
                  FILTER (WHERE u.valid_from <= now() AND (u.valid_to IS NULL OR u.valid_to > now())), false)
    INTO v_total, v_live, v_widest, v_write
    FROM zv_tenant_users u
   WHERE u.user_id = p_user AND u.tenant_id = v_tenant;

  IF v_total = 0 THEN
    visible_csv := NULL;
    tree_csv := zveltio_tenant_tree_csv(p_tenant);
    RETURN;
  END IF;
  IF v_live = 0 THEN
    visible_csv := '00000000-0000-0000-0000-000000000000';
    RETURN;
  END IF;

  IF v_widest = 3 THEN
    SELECT coalesce(string_agg(t.id::text, ','), '') INTO visible_csv FROM zv_tenants t;
  ELSIF v_widest = 2 THEN
    v_set := ARRAY(SELECT s::text FROM zveltio_tenant_subtree(v_tenant) AS s);
  ELSIF v_widest = 1 THEN
    v_set := ARRAY(
      SELECT e::text
        FROM zv_tenant_users l, unnest(l.scope_list) AS e
       WHERE l.user_id = p_user AND l.tenant_id = v_tenant AND l.read_scope = 'list'
         AND l.valid_from <= now() AND (l.valid_to IS NULL OR l.valid_to > now())
    );
  ELSE
    visible_csv := p_tenant;
  END IF;

  IF v_set IS NOT NULL THEN
    SELECT string_agg(z.id, ',' ORDER BY z.o)
      INTO visible_csv
      FROM (
        SELECT x.id, min(x.o) AS o
          FROM unnest(ARRAY[p_tenant] || v_set) WITH ORDINALITY AS x(id, o)
         WHERE x.id IS NOT NULL AND x.id <> ''
         GROUP BY x.id
      ) z;
  END IF;

  IF v_write AND v_widest = 2 THEN
    write_csv := visible_csv;
  ELSIF v_write AND v_widest = 3 THEN
    SELECT string_agg(s::text, ',' ORDER BY s <> v_tenant, s)
      INTO write_csv
      FROM zveltio_tenant_subtree(v_tenant) AS s;
  END IF;

  tree_csv := zveltio_tenant_tree_csv(p_tenant);
  IF tree_csv IS NOT NULL THEN
    SELECT string_agg(z.id, ',' ORDER BY z.o)
      INTO tree_csv
      FROM (
        SELECT x.id, min(x.o) AS o
          FROM unnest(string_to_array(tree_csv, ',') || string_to_array(visible_csv, ','))
               WITH ORDINALITY AS x(id, o)
         WHERE x.id IS NOT NULL AND x.id <> ''
         GROUP BY x.id
      ) z;
  END IF;
END;
$$;
COMMENT ON FUNCTION zveltio_tenant_reach(text, text) IS
  'The reach of a user in a unit, as the GUC spelling: visible_csv (NULL = publish no set), tree_csv (ADR 0074; NULL = publish no tree set), write_csv (ADR 0075 d9; NULL = the own unit only, read by the engine, never by a policy). ancestors_csv is always NULL and unread (078). Called by withTenantIsolation before it drops to zveltio_rls.';

DROP FUNCTION IF EXISTS zveltio_tenant_share_csv(text);
