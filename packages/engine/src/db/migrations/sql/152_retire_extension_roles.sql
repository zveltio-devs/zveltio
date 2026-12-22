-- 152_retire_extension_roles.sql
--
-- ADR 0062 step 6: `zveltio_ext` (and its BYPASSRLS twin `zveltio_ext_bypass`)
-- was the role inline extensions' `ctx.db` ran under, with one role per
-- extension beneath it (`zveltio_ext_<name>_<hash>`, `zveltio_extb_…`). Step 6b
-- (#2137) took SQL away from every extension and 6c (#2154) deleted inline
-- loading, yet the engine still created `zveltio_ext` at every boot and granted
-- it DML on every collection. A role nothing uses is a role an analyzer miss or
-- a forged GUC can still reach (as 136 said of the worker roles).
--
-- In this database: every privilege the shared roles hold, and every privilege
-- of this database's per-extension roles (named after this database and an
-- extension the registry knows, or holding a grant here), is revoked.
--
-- Roles belong to the cluster. Each is dropped only when nothing in ANY
-- database still depends on it: DROP ROLE refuses while another database holds
-- a grant to it (an older engine's database on the same cluster keeps it), and
-- that refusal is caught here, so the last database to retire a role drops it.
-- A role the engine may not drop (no CREATEROLE or ADMIN: the hand-made engine
-- role 099 describes) stays, holding nothing here; disable and uninstall still
-- strip and drop an extension's own (`revokeExtensionDbRoles`). Re-runnable.
--
-- DOWN recreates `zveltio_ext` (NOLOGIN, as the boot made it) with USAGE on the
-- schema; the previous engine's boot grants it the collections again
-- (applyTenantRLS). The per-extension roles held nothing a previous engine
-- reads, and are not recreated.

DO $retire$
DECLARE
  me oid := (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database());
  r text;
BEGIN
  FOR r IN
    SELECT ro.rolname
      FROM pg_catalog.pg_roles ro
     WHERE NOT ro.rolcanlogin
       AND (ro.rolname IN ('zveltio_ext', 'zveltio_ext_bypass')
            OR (ro.rolname ~ '^zveltio_extb?_[a-z0-9_]+$'
                AND (EXISTS (SELECT 1 FROM pg_catalog.pg_shdepend d
                              WHERE d.refclassid = 'pg_catalog.pg_authid'::regclass
                                AND d.refobjid = ro.oid AND d.dbid = me)
                     OR ro.rolname IN (
                       -- extensionDbRoleNames(): stem + sha256(db \0 name), 10 hex.
                       SELECT p.prefix
                              || left(regexp_replace(lower(e.name), '[^a-z0-9]+', '_', 'g'), 38)
                              || '_'
                              || left(encode(sha256(convert_to(current_database(), 'UTF8') || '\x00'::bytea
                                                 || convert_to(e.name, 'UTF8')), 'hex'), 10)
                         FROM zv_extension_registry e
                        CROSS JOIN (VALUES ('zveltio_ext_'), ('zveltio_extb_')) AS p(prefix)))))
     -- The per-extension roles first: each is a member of zveltio_ext.
     ORDER BY ro.rolname IN ('zveltio_ext', 'zveltio_ext_bypass'), ro.rolname
  LOOP
    BEGIN
      EXECUTE pg_catalog.format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', r);
      EXECUTE pg_catalog.format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', r);
      EXECUTE pg_catalog.format('REVOKE ALL ON ALL ROUTINES IN SCHEMA public FROM %I', r);
      EXECUTE pg_catalog.format('REVOKE ALL ON SCHEMA public FROM %I', r);
      EXECUTE pg_catalog.format('REVOKE ALL ON DATABASE %I FROM %I', current_database(), r);
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'zveltio: privileges of % not revoked here (%)', r, SQLERRM;
    END;
    BEGIN
      EXECUTE pg_catalog.format('DROP ROLE %I', r);
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'zveltio: role % kept (%)', r, SQLERRM;
    END;
  END LOOP;
END
$retire$;

-- DOWN

DO $restore$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'zveltio_ext') THEN
    CREATE ROLE zveltio_ext NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  GRANT USAGE ON SCHEMA public TO zveltio_ext;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'zveltio: role zveltio_ext not restored (%)', SQLERRM;
END
$restore$;
