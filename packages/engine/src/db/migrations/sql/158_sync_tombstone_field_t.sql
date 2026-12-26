-- 158_sync_tombstone_field_t.sql
--
-- A collection with a field named `t` could not delete a record. The variable
-- of `zveltio_sync_tombstone()` (032) has that name, `zv_old_rows` has every
-- column of the collection, and Postgres refuses a name that may be either:
-- 42702, `column reference "t" is ambiguous`, answered as a 500. A field named
-- `tg_table_name` met it too, through the trigger's own variable.
--
-- `variable_conflict use_variable` settles every such name at once; another
-- name for the variable would only move the clash. The body reads two columns,
-- `tenant_id` and `id`, and no variable is named so: nothing else changes.
--
-- The options are the current ones: `pg_temp` last (047) and no tenant
-- published. CREATE OR REPLACE keeps the owner, the revoked EXECUTE (083) and
-- the triggers. Re-runnable.

CREATE OR REPLACE FUNCTION public.zveltio_sync_tombstone() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET zveltio.current_tenant = ''
AS $$
#variable_conflict use_variable
DECLARE
  t uuid;
BEGIN
  FOR t IN SELECT DISTINCT tenant_id FROM zv_old_rows LOOP
    PERFORM set_config('zveltio.current_tenant', t::text, true);
    INSERT INTO zv_sync_tombstones (tenant_id, collection, row_id)
      SELECT tenant_id, TG_TABLE_NAME, id FROM zv_old_rows WHERE tenant_id = t;
  END LOOP;
  RETURN NULL;
END $$;

-- DOWN

-- Not reversed: the function before this is the defect.
SELECT 1;
