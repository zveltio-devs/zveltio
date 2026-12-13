-- 148_junction_unique_pair.sql
--
-- ADR 0079 decisions 8 and 9: the m2m junctions that exist get the shape
-- `createJunctionTable` gives a new one.
--
-- A link is a member of its source row's set: one row per (source, target), the
-- key `UNIQUE (<source>_id, <target>_id)`, which also serves source lookups, so
-- the plain source index goes (the target's stays: filters and cascades). Before
-- this nothing kept a pair once (P6), and every link statement of the slices
-- that follow is an `ON CONFLICT` on that key.
--
-- Per engine junction (`zvd_jnc_*`) an m2m relation row names:
--   1. links whose `tenant_id` is not their source row's move to it (ADR 0079
--      d4, ADR 0075 d1: a link lives in its row's unit; extension SQL under
--      another unit wrote some elsewhere — 042 back-filled from the source row,
--      nothing kept it so after);
--   2. duplicate pairs go, the oldest kept (`created_at`, then `id`);
--   3. the unique key is built, plain: no engine path writes a link before this
--      ships, so nothing waits on the lock the build holds (1.02 M links: delete
--      0.5 s, build 0.7 s, measured for the ADR);
--   4. a plain index on the source column alone is dropped.
-- Then every m2m relation row records `on_delete` CASCADE, what its keys do (P7).
--
-- The key columns come from the relation row, as `junctionColumns`
-- (data/ddl-manager.ts) derives them: `<source>_id`, and `related_<target>_id`
-- for a relation from a collection to itself; `left(…, 63)` is the truncation
-- Postgres applied when it made them. Not 042's "told apart by position". A
-- junction whose columns are not those (none the engine made), or that no
-- relation row names, is left as it is. The source table is the one the source
-- column's foreign key references.
--
-- RLS: a link cannot be moved under the junction's own policies (WITH CHECK
-- admits the own node, and the RESTRICTIVE own-node update policy reaches only
-- rows already there: an UPDATE skips every row it should move, silently — the
-- first 144). So it is lifted from the owner per junction (NO FORCE, restored
-- below), as 144 does; the ALTER takes the junction's ACCESS EXCLUSIVE lock
-- first, held to commit, bounded by the runner's lock_timeout as in 042/051.
-- The source tables keep FORCE: every unit is published to read them.
--
-- Re-runnable: a link already in its row's unit is not touched, a junction that
-- has the key is not deduped again, an index already gone is not looked for.

DO $$
DECLARE
  r record;
  j regclass;
  src regclass;
  sc text;
  tc text;
  sn int2;
  tn int2;
  forced boolean;
  ix regclass;
BEGIN
  PERFORM set_config('zveltio.visible_tenants',
                     coalesce((SELECT string_agg(id::text, ',') FROM zv_tenants), ''), true),
          set_config('zveltio.tree_tenants', '', true);
  FOR r IN
    SELECT DISTINCT ON (junction_table) junction_table AS jt,
           source_collection AS s, target_collection AS t
      FROM zvd_relations
     WHERE type = 'm2m' AND junction_table ~ '^zvd_jnc_[a-z][a-z0-9_]*$'
     ORDER BY junction_table, created_at
  LOOP
    j := to_regclass(format('public.%I', r.jt));
    CONTINUE WHEN j IS NULL;
    sc := left(r.s || '_id', 63);
    tc := left(CASE WHEN r.s = r.t THEN 'related_' || r.t || '_id' ELSE r.t || '_id' END, 63);
    SELECT a.attnum INTO sn FROM pg_attribute a
     WHERE a.attrelid = j AND a.attname = sc AND NOT a.attisdropped;
    SELECT a.attnum INTO tn FROM pg_attribute a
     WHERE a.attrelid = j AND a.attname = tc AND NOT a.attisdropped;
    IF sn IS NULL OR tn IS NULL THEN
      RAISE NOTICE '148: % has no columns % and %; left as it is', j, sc, tc;
      CONTINUE;
    END IF;

    SELECT c.relforcerowsecurity INTO forced FROM pg_class c WHERE c.oid = j;
    EXECUTE format('ALTER TABLE %s NO FORCE ROW LEVEL SECURITY', j);

    SELECT k.confrelid INTO src FROM pg_constraint k
     WHERE k.conrelid = j AND k.contype = 'f' AND k.conkey = ARRAY[sn];
    IF src IS NOT NULL
       AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = src AND a.attname = 'tenant_id'
                      AND a.atttypid = 'uuid'::regtype AND NOT a.attisdropped)
       AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = j AND a.attname = 'tenant_id'
                      AND a.atttypid = 'uuid'::regtype AND NOT a.attisdropped) THEN
      EXECUTE format(
        'UPDATE %s l SET tenant_id = s.tenant_id FROM %s s
          WHERE s.id = l.%I AND l.tenant_id IS DISTINCT FROM s.tenant_id', j, src, sc);
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_index i
       WHERE i.indrelid = j AND i.indisunique AND i.indnkeyatts = 2 AND i.indpred IS NULL
         AND i.indkey[0] = sn AND i.indkey[1] = tn
    ) THEN
      EXECUTE format(
        'DELETE FROM %s l USING (
           SELECT id, row_number() OVER (PARTITION BY %I, %I ORDER BY created_at, id) AS n FROM %s
         ) d WHERE l.id = d.id AND d.n > 1', j, sc, tc, j);
      EXECUTE format('ALTER TABLE %s ADD UNIQUE (%I, %I)', j, sc, tc);
    END IF;

    FOR ix IN
      SELECT i.indexrelid::regclass FROM pg_index i
       WHERE i.indrelid = j AND NOT i.indisunique AND i.indnatts = 1 AND i.indkey[0] = sn
         AND i.indexprs IS NULL AND i.indpred IS NULL
    LOOP
      EXECUTE format('DROP INDEX %s', ix);
    END LOOP;

    IF forced THEN
      EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', j);
    END IF;
  END LOOP;

  UPDATE zvd_relations SET on_delete = 'CASCADE'
   WHERE type = 'm2m' AND on_delete IS DISTINCT FROM 'CASCADE';
  PERFORM set_config('zveltio.visible_tenants', '', true);
END
$$;

-- DOWN

-- Not reversed: the previous release writes no link, so the unique key and the
-- CASCADE it now reads stand in its way nowhere, and the duplicates are gone.
SELECT 1;
