-- 146_tenant_write_scope.sql
--
-- ADR 0075 decision 9: an assignment gains a write scope beside its read
-- scope. `self` (the default) writes the own unit only, as before; `subtree`
-- also inserts, updates and deletes data rows of the units below it, and only
-- an assignment that reads them (`read_scope` `subtree` or `org`) may hold it.
--
-- The engine enforces it at the request layer (the row's unit is checked once
-- per request, and the write runs in that unit's window). Table policies do not
-- read this column: a `self` writer's write path is byte-identical.
--
-- `DEFAULT 'self'` keeps every existing assignment as it is. Re-runnable.

ALTER TABLE zv_tenant_users
  ADD COLUMN IF NOT EXISTS write_scope TEXT NOT NULL DEFAULT 'self';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'zv_tenant_users_write_scope_check'
  ) THEN
    ALTER TABLE zv_tenant_users
      ADD CONSTRAINT zv_tenant_users_write_scope_check
      CHECK (write_scope = 'self' OR (write_scope = 'subtree' AND read_scope IN ('subtree', 'org')));
  END IF;
END $$;

COMMENT ON COLUMN zv_tenant_users.write_scope IS
  'How far this assignment WRITES data rows: self | subtree (only with read_scope subtree or org). Enforced by the engine per request, not by table policies (ADR 0075 decision 9).';

-- DOWN

ALTER TABLE zv_tenant_users DROP CONSTRAINT IF EXISTS zv_tenant_users_write_scope_check;
ALTER TABLE zv_tenant_users DROP COLUMN IF EXISTS write_scope;
