-- 159_relations_no_m2a.sql
--
-- An `m2a` field keeps its links in the record's own row (ADR 0090), so it has
-- no row in `zvd_relations`, and the API and schema files take no relation of
-- that type. The table still did. A row of that type never did anything: it is
-- deleted, and a second constraint refuses new ones. The older one, which lists
-- the types, stays as it is. NOT VALID and never validated: the rows it would
-- find were deleted just above, and Postgres enforces it on every later write.
-- Re-runnable.

DELETE FROM zvd_relations WHERE type = 'm2a';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'zvd_relations'::regclass AND conname = 'zvd_relations_no_m2a') THEN
    ALTER TABLE zvd_relations ADD CONSTRAINT zvd_relations_no_m2a CHECK (type <> 'm2a') NOT VALID;
  END IF;
END $$;

-- DOWN

ALTER TABLE zvd_relations DROP CONSTRAINT IF EXISTS zvd_relations_no_m2a;
