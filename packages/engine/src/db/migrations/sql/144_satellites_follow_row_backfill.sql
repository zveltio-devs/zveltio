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
-- Under the documented NOSUPERUSER NOBYPASSRLS owner the tables' policies bind
-- this: every unit is published so the old tag is readable, and each unit is
-- the write unit in turn so WITH CHECK (the own node) admits the new one. One
-- scan of `zv_revisions` and of each commented collection; the updates go by
-- primary key. Only rows tagged with another unit than their row's are touched,
-- so a second run changes nothing. Re-runnable.

DO $$
DECLARE
  g record;
  coll text;
  tbl regclass;
BEGIN
  PERFORM set_config('zveltio.visible_tenants',
                     (SELECT coalesce(string_agg(id::text, ','), '') FROM zv_tenants), true),
          set_config('zveltio.tree_tenants', '', true);

  FOR g IN
    SELECT lower(data->>'tenant_id')::uuid AS unit, tenant_id AS tag, array_agg(id) AS ids
      FROM zv_revisions
     WHERE data->>'tenant_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       AND tenant_id::text <> lower(data->>'tenant_id')
     GROUP BY 1, 2
  LOOP
    IF EXISTS (SELECT 1 FROM zv_tenants WHERE id = g.unit) THEN
      PERFORM set_config('zveltio.current_tenant', g.unit::text, true);
      UPDATE zv_revisions SET tenant_id = g.unit, actor_tenant_id = g.tag WHERE id = ANY (g.ids);
    ELSE
      DELETE FROM zv_revisions WHERE id = ANY (g.ids);
    END IF;
  END LOOP;

  FOR coll IN SELECT DISTINCT collection FROM zv_record_comments LOOP
    tbl := to_regclass(format('public.%I', 'zvd_' || coll));
    CONTINUE WHEN tbl IS NULL OR (
      SELECT count(*) FROM pg_attribute
       WHERE attrelid = tbl AND NOT attisdropped
         AND (attname = 'id' OR (attname = 'tenant_id' AND atttypid = 'uuid'::regtype))) < 2;
    FOR g IN EXECUTE format(
      'SELECT r.tenant_id AS unit, array_agg(c.id) AS ids
         FROM zv_record_comments c JOIN %s r ON r.id::text = c.record_id
        WHERE c.collection = $1 AND c.tenant_id <> r.tenant_id
        GROUP BY 1', tbl) USING coll
    LOOP
      PERFORM set_config('zveltio.current_tenant', g.unit::text, true);
      UPDATE zv_record_comments SET tenant_id = g.unit WHERE id = ANY (g.ids);
    END LOOP;
  END LOOP;

  PERFORM set_config('zveltio.current_tenant', '', true),
          set_config('zveltio.visible_tenants', '', true);
END
$$;

-- DOWN

-- Not reversed: tagging a revision or a comment back to the unit that wrote it
-- is the defect this fixes, and the revisions of purged units are gone.
SELECT 1;
