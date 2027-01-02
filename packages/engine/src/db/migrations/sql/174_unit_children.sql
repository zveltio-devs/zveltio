-- 174_unit_children.sql
--
-- A unit's administrator creates units directly below it (ADR 0110).
--
-- `child_limit`: how many direct children its administrators may have there, set
-- by the installation's administrator. 0 = none, so nothing changes until it is
-- set; a created child starts at 0 too.
--
-- `awaiting_first_admin`: true from a creation by the parent's administrator until
-- the unit's first membership. Only while it is true does the parent's
-- administrator say who is invited to administer it.

ALTER TABLE zv_tenants ADD COLUMN IF NOT EXISTS child_limit integer NOT NULL DEFAULT 0
  CONSTRAINT zv_tenants_child_limit_check CHECK (child_limit BETWEEN 0 AND 1000);
ALTER TABLE zv_tenants ADD COLUMN IF NOT EXISTS awaiting_first_admin boolean NOT NULL DEFAULT false;

-- DOWN

ALTER TABLE zv_tenants DROP COLUMN IF EXISTS awaiting_first_admin;
ALTER TABLE zv_tenants DROP COLUMN IF EXISTS child_limit;
