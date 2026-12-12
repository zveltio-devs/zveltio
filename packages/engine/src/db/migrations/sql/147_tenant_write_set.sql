-- 147_tenant_write_set.sql
--
-- ADR 0075 decision 9, slice 7b: the reach also answers the units a person
-- WRITES, beside the units they read. 142's `zveltio_tenant_reach` with one more
-- OUT column, `write_csv`: NULL for a `self` writer (the own unit, as before:
-- nothing is computed, and the engine adds nothing to the write), else the own
-- unit and every unit below it, own unit first. `write_scope` `subtree` is only
-- held beside `read_scope` `subtree` (the visible set IS that subtree) or `org`
-- (the subtree is walked) — migration 146's CHECK.
--
-- The engine reads it per request and runs a write of a row in another unit of
-- that set in the row's unit window. Table policies do not read it: they stay
-- byte-identical (decision 9, W3).
--
-- DROP + CREATE because an OUT column cannot be added in place; a
-- previous-release replica selects its columns by name and is unaffected.
-- Re-runnable.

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
END;
$$;
COMMENT ON FUNCTION zveltio_tenant_reach(text, text) IS
  'The reach of a user in a unit, as the GUC spelling: visible_csv (NULL = publish no set), tree_csv (ADR 0074; NULL = publish no tree set), write_csv (ADR 0075 d9; NULL = the own unit only, read by the engine, never by a policy). ancestors_csv is always NULL and unread (078). Called by withTenantIsolation before it drops to zveltio_rls.';

-- DOWN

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
    SELECT string_agg(z.id, ',' ORDER BY z.o)
      INTO visible_csv
      FROM (
        SELECT x.id, min(x.o) AS o
          FROM unnest(ARRAY[p_tenant] || v_set) WITH ORDINALITY AS x(id, o)
         WHERE x.id IS NOT NULL AND x.id <> ''
         GROUP BY x.id
      ) z;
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
  'The read reach of a user in a unit, as the GUC spelling: visible_csv (NULL = publish no set), tree_csv (ADR 0074; NULL = publish no tree set). ancestors_csv is always NULL and unread (078). Called by withTenantIsolation before it drops to zveltio_rls.';
