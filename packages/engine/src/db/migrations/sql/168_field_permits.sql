-- 168_field_permits.sql
--
-- What an administrator permits on ONE field (ADR 0102 decisions 4 and 8), one
-- row per collection, field and permit. Beside the column rules, not in the
-- field's definition: an extension declares its fields, never a permit.
--
--   link_unreadable   a new link of this field asks only that its target exists,
--                     not that the writer may read it
--
-- A further permit widens the CHECK. Written by the engine as the owner, for an
-- instance administrator: the request role reads it, and boot takes the write
-- grants that ALTER DEFAULT PRIVILEGES hands it (`ensureRlsEnforcementRole`).

CREATE TABLE IF NOT EXISTS zv_field_permits (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  collection_name text NOT NULL,
  field_name      text NOT NULL,
  permit          text NOT NULL
    CONSTRAINT zv_field_permits_permit_check CHECK (permit IN ('link_unreadable')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (collection_name, field_name, permit)
);

-- DOWN

DROP TABLE IF EXISTS zv_field_permits;
