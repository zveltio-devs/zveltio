-- 141_collection_translations.sql
--
-- ADR 0073 decision 4: a collection's labels carry their translations. A
-- collection had `display_name`, `singular_name` and `description` in one
-- language; `translations` holds the others, keyed by locale:
-- `{ "<locale>": { "displayName"?, "singularName"?, "description"? } }`.
-- A field's own translations live in `fields` (jsonb), beside its `label`.
--
-- The engine stores and returns it; it never picks a language (decision 3).
-- The shape is checked where it is written (the collection API, `schema plan`
-- and `schema validate`), not here: `{}` is "none".
--
-- A constant default: PostgreSQL 11+ adds the column without rewriting the table.

ALTER TABLE zvd_collections ADD COLUMN IF NOT EXISTS translations jsonb NOT NULL DEFAULT '{}';

COMMENT ON COLUMN zvd_collections.translations IS
  'ADR 0073: the collection''s displayName, singularName and description per locale. {} = none. Written by the collection API and schema apply; the front end picks the locale.';

-- DOWN
ALTER TABLE zvd_collections DROP COLUMN IF EXISTS translations;
