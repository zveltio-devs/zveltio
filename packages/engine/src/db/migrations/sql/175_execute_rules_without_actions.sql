-- 175_execute_rules_without_actions.sql
--
-- Before an action had to be gated on a collection of its own extension (zveltio
-- #2629), the engine gave `tenant_member` the default `execute` on whatever
-- collection an action named. On one that no extension owns the verb opens
-- nothing: no action can be gated there, and the data API does not ask it.

DELETE FROM zvd_permissions p
 USING zvd_collections c
 WHERE p.ptype = 'p' AND p.v0 = 'tenant_member' AND p.v3 = 'execute'
   AND p.v2 = c.name AND c.owner_extension IS NULL;

-- DOWN

-- Not reversed: the deleted rules opened nothing.
SELECT 1;
