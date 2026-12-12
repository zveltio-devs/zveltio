-- 144_satellites_follow_row_backfill.sql
--
-- ADR 0075 decision 7: the satellites written before 143 move to the row's unit.
-- Until then a unit that wrote another unit's row (a `writeReach: "tree"`
-- sibling, a `list` reader from another tree) filed the revision and the comment
-- under its own unit, so the owner did not read them and a purge took the wrong
-- ones: purging the owner left its row's data in the writer's revisions, purging
-- the writer erased the owner's history.
--
-- Revisions: the row's unit is `data->>'tenant_id'` (the stored row, the same
-- key the write path reads since 143). One tagged with another unit is re-tagged
-- to the row's, and the unit that wrote it goes to `actor_tenant_id`. When the
-- row's unit is gone (purged before this ran), the revision is deleted: that is
-- what the purge removes now, and leaving it kept the purged unit's data in the
-- writer's unit. A revision whose `data` names no unit (a table without
-- `tenant_id`, a double-encoded legacy row) is left as it is.
--
-- Comments: re-tagged to the unit of the row they are on, for rows that still
-- exist. A comment on a deleted row, or on a collection without a table here
-- (a remote source), names no unit to follow and is left as it is.
--
-- No unit may move a row to another under the tables' policies: WITH CHECK
-- admits only the own node, and the RESTRICTIVE `tenant_own_node_update` the
-- boot reconcile adds (B09) reaches only rows already there, so an UPDATE
-- under them skips every row it should move, silently. RLS is lifted from the
-- owner on the two tables for this (NO FORCE, restored below, inside this
-- migration's transaction, which holds their ACCESS EXCLUSIVE lock), as in
-- 129. The collection tables keep FORCE: every unit is published to read them.
-- One scan of `zv_revisions` and of each commented collection. Only rows tagged
-- with another unit than their row's are touched, so a second run changes
-- nothing. Re-runnable.

ALTER TABLE zv_revisions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE zv_record_comments NO FORCE ROW LEVEL SECURITY;

DELETE FROM zv_revisions r
 WHERE r.data->>'tenant_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
   AND r.tenant_id::text <> lower(r.data->>'tenant_id')
   AND NOT EXISTS (SELECT 1 FROM zv_tenants t WHERE t.id::text = lower(r.data->>'tenant_id'));

-- SET reads the old row: `actor_tenant_id` gets the tag being replaced.
UPDATE zv_revisions r
   SET tenant_id = lower(r.data->>'tenant_id')::uuid, actor_tenant_id = r.tenant_id
 WHERE r.data->>'tenant_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
   AND r.tenant_id::text <> lower(r.data->>'tenant_id');

DO $$
DECLARE
  coll text;
  tbl regclass;
BEGIN
  PERFORM set_config('zveltio.visible_tenants',
                     (SELECT coalesce(string_agg(id::text, ','), '') FROM zv_tenants), true),
          set_config('zveltio.tree_tenants', '', true);
  FOR coll IN SELECT DISTINCT collection FROM zv_record_comments LOOP
    tbl := to_regclass(format('public.%I', 'zvd_' || coll));
    CONTINUE WHEN tbl IS NULL OR (
      SELECT count(*) FROM pg_attribute
       WHERE attrelid = tbl AND NOT attisdropped
         AND (attname = 'id' OR (attname = 'tenant_id' AND atttypid = 'uuid'::regtype))) < 2;
    EXECUTE format(
      'UPDATE zv_record_comments c SET tenant_id = r.tenant_id FROM %s r
        WHERE c.collection = $1 AND r.id::text = c.record_id AND c.tenant_id <> r.tenant_id',
      tbl) USING coll;
  END LOOP;
  PERFORM set_config('zveltio.visible_tenants', '', true);
END
$$;

ALTER TABLE zv_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE zv_record_comments FORCE ROW LEVEL SECURITY;

-- DOWN

-- Not reversed: tagging a revision or a comment back to the unit that wrote it
-- is the defect this fixes, and the revisions of purged units are gone.
SELECT 1;
