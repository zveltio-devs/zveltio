-- 143_revision_actor_tenant.sql
--
-- ADR 0075 decision 1: a row's revision lives in the row's unit. When another
-- unit writes the row (a sibling on a `writeReach: "tree"` collection, a `list`
-- reader from another tree), its revision is tagged with the row's unit and the
-- writer's unit is kept here. NULL means "the row's own unit": the column is
-- written only when the two differ, so a member-only instance never writes it.
--
-- Nullable with no default: a catalogue change, no table rewrite. It still
-- takes a brief ACCESS EXCLUSIVE lock on zv_revisions; under the runner's
-- lock_timeout (5 s, ZVELTIO_MIGRATION_LOCK_TIMEOUT) a long reader makes it
-- fail and retry at the next start rather than queue every write behind it.
-- Revisions written before this keep NULL; re-tagging those a sibling wrote
-- under its own unit is the backfill of ADR 0075 slice 3.
--
-- DOWN drops the column: which unit wrote each cross-unit revision is lost
-- (the revision itself stays, in the row's unit).
--
-- `zvv__revisions` (077) lists the table's columns, so it is rebuilt with the
-- new one. Re-runnable.

ALTER TABLE zv_revisions ADD COLUMN IF NOT EXISTS actor_tenant_id uuid;

SELECT zveltio_mask_revisions();

-- DOWN

-- The view names the column: dropped first, rebuilt without it.
DROP VIEW IF EXISTS zvv__revisions;
ALTER TABLE zv_revisions DROP COLUMN IF EXISTS actor_tenant_id;
SELECT zveltio_mask_revisions();
