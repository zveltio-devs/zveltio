-- 142_collection_tree_reach.sql
--
-- ADR 0074: a collection can widen its reach to the whole tree.
--
-- `read_reach` 'tree': every unit of the tree the request's unit belongs to
-- reads the collection's rows, whatever the reader's `read_scope`. `write_reach`
-- 'tree' (only with `read_reach` 'tree'): any unit of the tree updates them in
-- place; insert and delete stay on the own node, and `tenant_id` never changes
-- on update. 'member' (default) is today's behaviour, and every collection is
-- 'member' after this migration: no policy changes until one is set.
--
-- The set, published by `withTenantIsolation` beside `zveltio.visible_tenants`
-- as `zveltio.tree_tenants`, is the request's tree joined with its own reach
-- (a reader whose `list` or `org` reach crosses trees keeps it: tree only
-- widens, ADR 0074 §1 and §7). It is computed only when some collection is
-- 'tree'; otherwise `zveltio_tree_tenants()` answers the visible set, so an
-- instance without one pays a single empty lookup per request.
--
-- The policies themselves are written by `applyTenantRLS` (boot and the
-- collection API), not here: which tables is only known from zvd_collections.
--
-- Re-runnable.

ALTER TABLE zvd_collections ADD COLUMN IF NOT EXISTS read_reach text NOT NULL DEFAULT 'member';
ALTER TABLE zvd_collections ADD COLUMN IF NOT EXISTS write_reach text NOT NULL DEFAULT 'member';

-- squawk-ignore-file constraint-missing-not-valid
-- Deliberate, as in 140: zvd_collections holds one row per collection (tens,
-- not millions), every one 'member' from the defaults above, so the scan is
-- instant; and write without read must be refused from the first commit.
ALTER TABLE zvd_collections DROP CONSTRAINT IF EXISTS zvd_collections_reach_check;
ALTER TABLE zvd_collections ADD CONSTRAINT zvd_collections_reach_check
  CHECK (read_reach IN ('member', 'tree') AND write_reach IN ('member', 'tree')
         AND (write_reach = 'member' OR read_reach = 'tree'));

COMMENT ON COLUMN zvd_collections.read_reach IS
  'ADR 0074: member = the reader''s own reach; tree = every unit of the request''s tree. Set by the instance schema only.';
COMMENT ON COLUMN zvd_collections.write_reach IS
  'ADR 0074: tree = any unit of the tree updates rows in place (insert and delete stay on the own node). Only with read_reach tree.';

-- The request's tree, own unit first, as the GUC spelling; NULL when no
-- collection reads the tree. The walk up is capped like `zveltio_tenant_subtree`.
CREATE OR REPLACE FUNCTION zveltio_tenant_tree_csv(p_tenant text)
RETURNS text
LANGUAGE plpgsql
STABLE
PARALLEL SAFE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_root uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM zvd_collections WHERE read_reach = 'tree') THEN
    RETURN NULL;
  END IF;
  WITH RECURSIVE up(id, parent_id, depth) AS (
    SELECT t.id, t.parent_id, 0 FROM zv_tenants t WHERE t.id = p_tenant::uuid
    UNION ALL
    SELECT p.id, p.parent_id, u.depth + 1
      FROM zv_tenants p JOIN up u ON p.id = u.parent_id
     WHERE u.depth < 64
  )
  SELECT id INTO v_root FROM up ORDER BY depth DESC LIMIT 1;
  RETURN (
    SELECT string_agg(x.id, ',' ORDER BY x.id <> p_tenant, x.id)
      FROM (SELECT p_tenant AS id
            UNION
            SELECT s::text FROM zveltio_tenant_subtree(v_root) AS s) x
  );
END;
$$;

-- 078's reach with one more OUT column, `tree_csv`: NULL = publish no tree set
-- (no tree collection, or a lapsed member whose visible set already says
-- nothing). DROP + CREATE because an OUT column cannot be added in place; a
-- previous-release replica selects `visible_csv` by name and is unaffected.
DROP FUNCTION IF EXISTS zveltio_tenant_reach(text, text);
CREATE FUNCTION zveltio_tenant_reach(
  p_user text,
  p_tenant text,
  OUT visible_csv text,
  OUT ancestors_csv text,
  OUT tree_csv text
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
  v_set text[];
BEGIN
  SELECT count(*),
         count(*) FILTER (WHERE u.valid_from <= now() AND (u.valid_to IS NULL OR u.valid_to > now())),
         coalesce(max(CASE u.read_scope WHEN 'org' THEN 3 WHEN 'subtree' THEN 2
                                        WHEN 'list' THEN 1 ELSE 0 END)
                  FILTER (WHERE u.valid_from <= now() AND (u.valid_to IS NULL OR u.valid_to > now())), 0)
    INTO v_total, v_live, v_widest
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
END;
$$;

COMMENT ON FUNCTION zveltio_tenant_reach(text, text) IS
  'The read reach of a user in a unit, as the GUC spelling: visible_csv (NULL = publish no set), tree_csv (ADR 0074; NULL = publish no tree set). ancestors_csv is always NULL and unread (078). Called by withTenantIsolation before it drops to zveltio_rls.';

-- The set a `read_reach = tree` collection's policy reads: the published tree,
-- else the visible set (no tree collection, or no reach resolved).
CREATE OR REPLACE FUNCTION zveltio_tree_tenants()
RETURNS uuid[]
LANGUAGE sql
STABLE
PARALLEL SAFE
AS $$
  SELECT CASE
    WHEN NULLIF(current_setting('zveltio.tree_tenants', true), '') IS NOT NULL THEN
      string_to_array(current_setting('zveltio.tree_tenants', true), ',')::uuid[]
    ELSE zveltio_visible_tenants()
  END
$$;

CREATE OR REPLACE FUNCTION zveltio_tree_tenants_text()
RETURNS text[]
LANGUAGE sql
STABLE
PARALLEL SAFE
AS $$
  SELECT CASE
    WHEN NULLIF(current_setting('zveltio.tree_tenants', true), '') IS NOT NULL THEN
      string_to_array(current_setting('zveltio.tree_tenants', true), ',')
    ELSE zveltio_visible_tenants_text()
  END
$$;

-- A row of a `write_reach = tree` collection is not moved by editing it
-- (ADR 0074 §2): a policy cannot see OLD, a trigger can. NULL → a unit is the
-- tenant backfill `applyTenantRLS` runs, not a move.
CREATE OR REPLACE FUNCTION zveltio_tenant_id_fixed()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF OLD.tenant_id IS NOT NULL AND NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
    RAISE EXCEPTION 'new row violates row-level security policy: tenant_id does not change on update'
      USING ERRCODE = '42501', TABLE = TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END;
$$;

-- ADR 0074 §5: a file an `ownsFile` field of a `read_reach = tree` row holds is
-- readable wherever that row is. Run as the caller (SECURITY INVOKER), so the
-- row's own policies decide — its tree, row rules, collection permissions.
-- PARALLEL SAFE like every policy function (rls-plan-quality): it only reads.
-- Only `ownsFile` fields: their writer had to be able to delete the file
-- (ADR 0061 `claimRefusal`); a plain file field takes any id, and would let a
-- reference publish someone else's file.
-- ponytail: one EXISTS per tree file field per file row the OR reaches; a
-- reference table maintained by the write path if a tree instance lists many.
CREATE OR REPLACE FUNCTION zveltio_file_in_tree_row(p_file uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
PARALLEL SAFE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  r record;
  v_hit boolean;
  v_one jsonb := jsonb_build_object('id', p_file::text);
BEGIN
  IF NULLIF(current_setting('zveltio.tree_tenants', true), '') IS NULL THEN
    RETURN false;
  END IF;
  FOR r IN
    SELECT 'zvd_' || c.name AS tbl, f ->> 'name' AS col
      FROM zvd_collections c, jsonb_array_elements(c.fields) AS f
     WHERE c.read_reach = 'tree' AND jsonb_typeof(c.fields) = 'array'
       AND f ->> 'type' = 'file' AND f ->> 'ownsFile' = 'true'
       AND to_regclass(quote_ident('zvd_' || c.name)) IS NOT NULL
  LOOP
    -- A jsonb column may hold the value as JSON text (owned-files.ts `fileIdsOf`).
    EXECUTE format(
      'SELECT EXISTS (SELECT 1 FROM public.%1$I WHERE '
      '(CASE WHEN jsonb_typeof(%2$I) = ''string'' AND pg_input_is_valid(%2$I #>> ''{}'', ''jsonb'') '
      'THEN (%2$I #>> ''{}'')::jsonb ELSE %2$I END) @> ANY (ARRAY[$1, jsonb_build_array($1)]))',
      r.tbl, r.col)
      INTO v_hit USING v_one;
    IF v_hit THEN
      RETURN true;
    END IF;
  END LOOP;
  RETURN false;
END;
$$;

-- Sorted after `tenant_isolation_zv_media_files`, so a file of the reader's own
-- reach answers before the lookup runs. Read only; a personal file stays its
-- uploader's (§7: which units, never which rows of a unit).
DROP POLICY IF EXISTS tenant_tree_file_read ON zv_media_files;
CREATE POLICY tenant_tree_file_read ON zv_media_files FOR SELECT
  USING (visibility = 'tenant' AND zveltio_file_in_tree_row(id));

-- DOWN

DROP POLICY IF EXISTS tenant_tree_file_read ON zv_media_files;
DROP FUNCTION IF EXISTS zveltio_file_in_tree_row(uuid);
DROP FUNCTION IF EXISTS zveltio_tenant_id_fixed() CASCADE;
DROP FUNCTION IF EXISTS zveltio_tree_tenants_text();
DROP FUNCTION IF EXISTS zveltio_tree_tenants();

DROP FUNCTION IF EXISTS zveltio_tenant_reach(text, text);
CREATE FUNCTION zveltio_tenant_reach(
  p_user text,
  p_tenant text,
  OUT visible_csv text,
  OUT ancestors_csv text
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
  v_set text[];
BEGIN
  SELECT count(*),
         count(*) FILTER (WHERE u.valid_from <= now() AND (u.valid_to IS NULL OR u.valid_to > now())),
         coalesce(max(CASE u.read_scope WHEN 'org' THEN 3 WHEN 'subtree' THEN 2
                                        WHEN 'list' THEN 1 ELSE 0 END)
                  FILTER (WHERE u.valid_from <= now() AND (u.valid_to IS NULL OR u.valid_to > now())), 0)
    INTO v_total, v_live, v_widest
    FROM zv_tenant_users u
   WHERE u.user_id = p_user AND u.tenant_id = v_tenant;

  IF v_total = 0 THEN
    visible_csv := NULL;
    RETURN;
  END IF;
  IF v_live = 0 THEN
    visible_csv := '00000000-0000-0000-0000-000000000000';
    RETURN;
  END IF;

  IF v_widest = 3 THEN
    SELECT coalesce(string_agg(t.id::text, ','), '') INTO visible_csv FROM zv_tenants t;
    RETURN;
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
    RETURN;
  END IF;

  SELECT string_agg(z.id, ',' ORDER BY z.o)
    INTO visible_csv
    FROM (
      SELECT x.id, min(x.o) AS o
        FROM unnest(ARRAY[p_tenant] || v_set) WITH ORDINALITY AS x(id, o)
       WHERE x.id IS NOT NULL AND x.id <> ''
       GROUP BY x.id
    ) z;
END;
$$;

COMMENT ON FUNCTION zveltio_tenant_reach(text, text) IS
  'The read reach of a user in a unit, as the GUC spelling: visible_csv (NULL = publish no set). ancestors_csv is always NULL and unread (078), kept for previous-release replicas. Called by withTenantIsolation before it drops to zveltio_rls.';

DROP FUNCTION IF EXISTS zveltio_tenant_tree_csv(text);
ALTER TABLE zvd_collections DROP CONSTRAINT IF EXISTS zvd_collections_reach_check;
ALTER TABLE zvd_collections DROP COLUMN IF EXISTS write_reach;
ALTER TABLE zvd_collections DROP COLUMN IF EXISTS read_reach;
