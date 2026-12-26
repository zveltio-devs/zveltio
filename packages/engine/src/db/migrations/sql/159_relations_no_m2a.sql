-- 159_relations_no_m2a.sql
--
-- An `m2a` field keeps its links in the record's own row (ADR 0090), so it has
-- no row in `zvd_relations`, and the API and schema files take no relation of
-- that type. The table still did. A row of that type never did anything: it is
-- deleted, and the constraint names the three types a relation can have.
-- Re-runnable.

DELETE FROM zvd_relations WHERE type = 'm2a';

ALTER TABLE zvd_relations DROP CONSTRAINT IF EXISTS zvd_relations_type_check;
ALTER TABLE zvd_relations ADD CONSTRAINT zvd_relations_type_check CHECK (type IN ('m2o', 'o2m', 'm2m'));

-- DOWN

ALTER TABLE zvd_relations DROP CONSTRAINT IF EXISTS zvd_relations_type_check;
ALTER TABLE zvd_relations ADD CONSTRAINT zvd_relations_type_check CHECK (type IN ('m2o', 'o2m', 'm2m', 'm2a'));
