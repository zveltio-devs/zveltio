-- 173_rule_owner_extension.sql
--
-- A row rule, column permission, validation rule or group on an extension's
-- collection is either the extension's (its file declares it) or an operator's.
-- Nothing said which, so a load told them apart by value alone: a rule an
-- administrator removed or changed came back at the next load, and an
-- administrator's rule equal to a declared one was taken for the extension's and
-- deleted by a later version that no longer declared it.
--
-- `owner_extension` names the extension whose load wrote the row. Every other
-- writer leaves it NULL, and a change by an administrator sets it to NULL: from
-- then on the row is the administrator's. A declared entry without a row was
-- removed by one, and stays removed (`zvd_collections.declared_file` holds what
-- was declared).
--
-- The rows of today are marked from `declared_file`, and only where they still
-- say what the file says. Of several equal row rules, the oldest one.

ALTER TABLE zvd_rls_policies ADD COLUMN IF NOT EXISTS owner_extension TEXT;
ALTER TABLE zvd_column_permissions ADD COLUMN IF NOT EXISTS owner_extension TEXT;
ALTER TABLE zv_validation_rules ADD COLUMN IF NOT EXISTS owner_extension TEXT;
ALTER TABLE zvd_validation_rule_groups ADD COLUMN IF NOT EXISTS owner_extension TEXT;

COMMENT ON COLUMN zvd_rls_policies.owner_extension IS
  'The extension whose load wrote this rule. NULL: an administrator''s, which no load changes or removes.';
COMMENT ON COLUMN zvd_column_permissions.owner_extension IS
  'The extension whose load wrote this permission. NULL: an administrator''s, which no load changes or removes.';
COMMENT ON COLUMN zv_validation_rules.owner_extension IS
  'The extension whose load wrote this rule. NULL: an administrator''s, which no load changes or removes.';
COMMENT ON COLUMN zvd_validation_rule_groups.owner_extension IS
  'The extension whose load wrote this group. NULL: an administrator''s, which no load changes or removes.';

WITH declared AS (
  SELECT c.name, c.owner_extension AS ext, e.v
    FROM zvd_collections c
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(c.declared_file -> 'rowRules') = 'array'
           THEN c.declared_file -> 'rowRules' ELSE '[]'::jsonb END) AS e(v)
   WHERE c.owner_extension IS NOT NULL
), oldest AS (
  SELECT DISTINCT ON (p.collection, p.role, p.filter_field, p.filter_op, p.filter_value_source)
         p.id, d.ext
    FROM zvd_rls_policies p
    JOIN declared d
      ON p.collection = d.name AND p.role = d.v ->> 'role' AND p.filter_field = d.v ->> 'field'
     AND p.filter_op = d.v ->> 'op' AND p.filter_value_source = d.v ->> 'value'
     AND to_jsonb(p.is_enabled) = COALESCE(NULLIF(d.v -> 'enabled', 'null'::jsonb), 'true'::jsonb)
   ORDER BY p.collection, p.role, p.filter_field, p.filter_op, p.filter_value_source,
            p.created_at, p.id
)
UPDATE zvd_rls_policies p SET owner_extension = o.ext FROM oldest o WHERE p.id = o.id;

UPDATE zvd_column_permissions p
   SET owner_extension = c.owner_extension
  FROM zvd_collections c
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(c.declared_file -> 'columnPermissions') = 'array'
         THEN c.declared_file -> 'columnPermissions' ELSE '[]'::jsonb END) AS e(v)
 WHERE c.owner_extension IS NOT NULL
   AND p.collection_name = c.name
   AND p.role = e.v ->> 'role' AND p.column_name = e.v ->> 'column'
   AND to_jsonb(p.can_read) = COALESCE(NULLIF(e.v -> 'read', 'null'::jsonb), 'true'::jsonb)
   AND to_jsonb(p.can_write) = COALESCE(NULLIF(e.v -> 'write', 'null'::jsonb), 'true'::jsonb);

UPDATE zv_validation_rules p
   SET owner_extension = c.owner_extension
  FROM zvd_collections c
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(c.declared_file -> 'validation') = 'array'
         THEN c.declared_file -> 'validation' ELSE '[]'::jsonb END) AS e(v)
 WHERE c.owner_extension IS NOT NULL
   AND p.tenant_id IS NULL
   AND p.collection = c.name
   AND p.field_name = e.v ->> 'field' AND p.rule_type = e.v ->> 'rule'
   AND COALESCE(p.rule_config, 'null'::jsonb) = COALESCE(e.v -> 'config', 'null'::jsonb)
   AND to_jsonb(p.is_active) = COALESCE(NULLIF(e.v -> 'active', 'null'::jsonb), 'true'::jsonb);

UPDATE zvd_validation_rule_groups p
   SET owner_extension = c.owner_extension
  FROM zvd_collections c
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(c.declared_file -> 'validationGroups') = 'array'
         THEN c.declared_file -> 'validationGroups' ELSE '[]'::jsonb END) AS e(v)
 WHERE c.owner_extension IS NOT NULL
   AND p.collection = c.name AND p.name = e.v ->> 'name';

-- DOWN

ALTER TABLE zvd_validation_rule_groups DROP COLUMN IF EXISTS owner_extension;
ALTER TABLE zv_validation_rules DROP COLUMN IF EXISTS owner_extension;
ALTER TABLE zvd_column_permissions DROP COLUMN IF EXISTS owner_extension;
ALTER TABLE zvd_rls_policies DROP COLUMN IF EXISTS owner_extension;
