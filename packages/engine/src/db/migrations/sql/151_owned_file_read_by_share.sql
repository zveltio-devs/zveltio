-- 151_owned_file_read_by_share.sql
--
-- ADR 0080 d6 (slice c): a `visibility: "tenant"` file that an `ownsFile`
-- field of a SHARED row holds is readable by the grantee, read only, while the
-- share is live. `readableFile`'s fallback asks `zveltio_file_in_row` (145) of
-- a file the caller's own unit does not hold, but under `zv_media_files`' own
-- policies, which read the visible set (and the tree, 142): a grantee's request
-- never sees the owner unit's file row, so the shared row's document was 404.
--
-- `tenant_share_file_read` beside `tenant_tree_file_read`, the same shape: the
-- file is readable when a row of a collection the request's live shares open
-- for the FILE'S unit holds it, read through the caller's own row policies and
-- masking view (SECURITY INVOKER, as 145). Only those collections are asked,
-- and only rows of the file's unit, so a share of one collection opens no file
-- of another, nor a file another unit's row names. Free where nothing is shared
-- to the request: `zveltio.share_tenants` empty returns before any lookup (the
-- GUC is published by `withTenantIsolation`, cleared in the unit window and
-- `asIdentityOn`, slice b). The media library listing stays per unit: it adds
-- `tenant_id =` (routes/storage.ts).
--
-- Re-runnable.

CREATE OR REPLACE FUNCTION zveltio_file_in_share_row(p_file uuid, p_tenant uuid)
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
  v_set text := NULLIF(current_setting('zveltio.share_tenants', true), '');
BEGIN
  IF v_set IS NULL OR p_tenant IS NULL THEN
    RETURN false;
  END IF;
  FOR r IN
    SELECT CASE WHEN to_regclass(quote_ident('zvv_' || c.name)) IS NOT NULL
                 AND has_table_privilege(to_regclass(quote_ident('zvv_' || c.name)), 'SELECT')
                THEN 'zvv_' || c.name ELSE 'zvd_' || c.name END AS tbl,
           f ->> 'name' AS col
      FROM zvd_collections c, jsonb_array_elements(c.fields) AS f
     WHERE jsonb_typeof(c.fields) = 'array'
       AND f ->> 'type' = 'file' AND f ->> 'ownsFile' = 'true'
       -- The units the share of `c` opens (`|<c>:<unit>,<unit>|`, 150).
       AND p_tenant::text = ANY (string_to_array(
             split_part(split_part(v_set, '|' || c.name || ':', 2), '|', 1), ','))
       AND to_regclass(quote_ident('zvd_' || c.name)) IS NOT NULL
  LOOP
    -- A jsonb column may hold the value as JSON text (owned-files.ts `fileIdsOf`).
    EXECUTE format(
      'SELECT EXISTS (SELECT 1 FROM public.%1$I WHERE tenant_id = $2 AND '
      '(CASE WHEN jsonb_typeof(%2$I) = ''string'' AND pg_input_is_valid(%2$I #>> ''{}'', ''jsonb'') '
      'THEN (%2$I #>> ''{}'')::jsonb ELSE %2$I END) @> ANY (ARRAY[$1, jsonb_build_array($1)]))',
      r.tbl, r.col)
      INTO v_hit USING v_one, p_tenant;
    IF v_hit THEN
      RETURN true;
    END IF;
  END LOOP;
  RETURN false;
END;
$$;

DROP POLICY IF EXISTS tenant_share_file_read ON zv_media_files;
CREATE POLICY tenant_share_file_read ON zv_media_files FOR SELECT
  USING (visibility = 'tenant' AND zveltio_file_in_share_row(id, tenant_id));

-- DOWN

DROP POLICY IF EXISTS tenant_share_file_read ON zv_media_files;
DROP FUNCTION IF EXISTS zveltio_file_in_share_row(uuid, uuid);
