/**
 * The database roles inline extensions' `ctx.db` ran as, and their cleanup.
 *
 * `ctx.db` is gone (ADR 0062 d4): every extension runs as a worker, which has
 * no SQL, so the engine no longer grants or sets these roles. Installs made
 * before still hold them — the shared `zveltio_ext` (and its BYPASSRLS twin
 * `zveltio_ext_bypass`) and one role per extension under it — and disable and
 * uninstall still strip and drop an extension's own (`revokeExtensionDbRoles`).
 *
 * The shared role itself is still made at boot (`ensureSharedExtensionRole`)
 * and still granted every collection (`applyTenantRLS`), so a new install holds
 * what an old one does until the roles are retired together.
 */

import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';

const EXT_DB_ROLE = 'zveltio_ext';

let _dbName: string | null = null;

/**
 * Create `zveltio_ext` where it is missing. Best-effort, as the boot's other
 * role steps are: where the engine may not create roles,
 * scripts/bootstrap-db-role.sh made it.
 */
export async function ensureSharedExtensionRole(db: Database): Promise<void> {
  try {
    await sql`
      DO $ensure_ext_role$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zveltio_ext') THEN
          CREATE ROLE zveltio_ext NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
        END IF;
        GRANT USAGE ON SCHEMA public TO zveltio_ext;
      END
      $ensure_ext_role$;
    `.execute(db);
  } catch (err) {
    console.warn(
      `[extensions] could not create ${EXT_DB_ROLE} (continuing):`,
      (err as Error).message,
    );
  }
}

/**
 * One extension's roles in one database. Role names are cluster-wide and at most
 * 63 bytes: a readable stem plus a hash of the database and the exact name, so
 * `a/b` and `a_b` never share a role, and neither do two databases on one
 * cluster — grants are per database but memberships are not, so a shared role
 * could not be revoked or dropped in one database without the other.
 * Characters are `[a-z0-9_]` only.
 */
export function extensionDbRoleNames(
  dbName: string,
  extName: string,
): { role: string; bypass: string } {
  const stem = extName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .slice(0, 38);
  const h = createHash('sha256').update(`${dbName}\0${extName}`).digest('hex').slice(0, 10);
  return {
    role: `zveltio_ext_${stem}_${h}`,
    bypass: `zveltio_extb_${stem}_${h}`,
  };
}

async function currentDbName(db: Database): Promise<string> {
  _dbName ??= (await sql<{ d: string }>`SELECT current_database() AS d`.execute(db)).rows[0]!.d;
  return _dbName;
}

/**
 * Every extension name `zv_extension_registry` knows, installed or not. A read
 * error propagates: an empty list would let two names that fold to one
 * `zv_<ext>_` prefix both load (load.ts), so the load fails instead.
 */
export async function installedExtensionNames(db: Database): Promise<string[]> {
  const r = await sql<{ name: string }>`SELECT DISTINCT name FROM zv_extension_registry`.execute(
    db,
  );
  return r.rows.map((x) => x.name);
}

/**
 * Disable (and, with `drop`, uninstall): the extension's roles give up every
 * privilege they hold in this database and their membership in the shared role,
 * so they hold nothing; `drop` then removes them. A role that was never made
 * (an install after ADR 0062 d4, or one without per-extension roles) is skipped.
 */
export async function revokeExtensionDbRoles(
  db: Database,
  extName: string,
  drop = false,
): Promise<void> {
  try {
    const n = extensionDbRoleNames(await currentDbName(db), extName);
    for (const [role, parent] of [
      [n.bypass, n.role],
      [n.role, EXT_DB_ROLE],
    ] as const) {
      const held = await sql<{ rel: string; seq: boolean }>`
        SELECT c.relname AS rel, c.relkind = 'S' AS seq
          FROM pg_roles r
          JOIN pg_class c ON EXISTS (SELECT 1 FROM aclexplode(c.relacl) a WHERE a.grantee = r.oid)
          JOIN pg_namespace ns ON ns.oid = c.relnamespace AND ns.nspname = 'public'
         WHERE r.rolname = ${role}
      `.execute(db);
      for (const { rel, seq } of held.rows) {
        await sql`REVOKE ALL ON ${seq ? sql`SEQUENCE` : sql`TABLE`} ${sql.table(`public.${rel}`)} FROM ${sql.id(role)}`.execute(
          db,
        );
      }
      const member = await sql<{ m: boolean }>`
        SELECT EXISTS (SELECT 1 FROM pg_auth_members am
                         JOIN pg_roles r ON r.oid = am.member AND r.rolname = ${role}
                         JOIN pg_roles p ON p.oid = am.roleid AND p.rolname = ${parent}) AS m
      `.execute(db);
      if (member.rows[0]?.m) await sql`REVOKE ${sql.id(parent)} FROM ${sql.id(role)}`.execute(db);
      if (drop) await sql`DROP ROLE IF EXISTS ${sql.id(role)}`.execute(db);
    }
  } catch (err) {
    console.warn(
      `[extensions] "${extName}": revoking its database roles failed (continuing):`,
      (err as Error).message,
    );
  }
}
