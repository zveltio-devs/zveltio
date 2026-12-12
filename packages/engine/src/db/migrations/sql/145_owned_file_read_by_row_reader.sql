-- 145_owned_file_read_by_row_reader.sql
--
-- ADR 0075 decision 4: a `visibility: "tenant"` file held by an `ownsFile`
-- field of any row the caller can read is readable by that caller. 142 asked
-- only `readReach: "tree"` collections, so a subtree reader (HQ) read a child's
-- member row but got 404 for the document it owns.
--
-- `zveltio_file_in_row(id, false)` asks every collection with an owning file
-- field. It is SECURITY INVOKER: each lookup runs under the caller's
-- row-level security, so "a row the caller can read" is the tables' own
-- answer, whatever reach gave it, and it reads through the collection's
-- masking view, so a file column hidden from the caller holds no file (142
-- read the table: a masked column still published the file to a tree reader). `readableFile` asks it by name, only after
-- the caller's own unit held no such file. No policy asks every collection: the
-- per-row `tenant_tree_file_read` keeps the tree-only lookup, which is free on an
-- instance with no tree collection.
--
-- Re-runnable.

CREATE OR REPLACE FUNCTION zveltio_file_in_row(p_file uuid, p_tree_only boolean)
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
  FOR r IN
    -- Through the masking view when there is one (`readSource`, migration 075):
    -- a file column hidden from the caller reads NULL there, so the file does
    -- not follow a row whose column the caller may not see.
    -- A role the view is not granted to (075 grants the request role) reads the
    -- table as under 142; no column rule applies to it.
    -- ponytail: one unindexed jsonb @> EXISTS per owning collection, only on a
    -- readableFile miss and per row of tenant_tree_file_read; a reference table
    -- (file id -> row) if that shows in a profile.
    SELECT CASE WHEN to_regclass(quote_ident('zvv_' || c.name)) IS NOT NULL
                 AND has_table_privilege(to_regclass(quote_ident('zvv_' || c.name)), 'SELECT')
                THEN 'zvv_' || c.name ELSE 'zvd_' || c.name END AS tbl,
           f ->> 'name' AS col
      FROM zvd_collections c, jsonb_array_elements(c.fields) AS f
     WHERE (NOT p_tree_only OR c.read_reach = 'tree') AND jsonb_typeof(c.fields) = 'array'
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

-- 142's function, same answer, now over the shared loop.
CREATE OR REPLACE FUNCTION zveltio_file_in_tree_row(p_file uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
PARALLEL SAFE
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NULLIF(current_setting('zveltio.tree_tenants', true), '') IS NULL THEN
    RETURN false;
  END IF;
  RETURN zveltio_file_in_row(p_file, true);
END;
$$;

-- DOWN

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
DROP FUNCTION IF EXISTS zveltio_file_in_row(uuid, boolean);
