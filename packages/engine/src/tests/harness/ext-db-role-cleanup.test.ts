/**
 * An install from before ADR 0062 d4 may still hold one database role per
 * extension (and its BYPASSRLS twin): migration 152 drops them, but where the
 * engine may not drop a role it stays. Nothing grants or switches into them any
 * more, but disable must still strip what they hold and uninstall must drop
 * them — `revokeExtensionDbRoles` is the only code that does.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { extensionDbRoleNames, revokeExtensionDbRoles } from '../../lib/extensions/ext-db-role.js';
import { getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const EXT = `rolecleanup${Date.now() % 1_000_000}`;
const TABLE = `zv_${EXT}_items`;

d('revokeExtensionDbRoles', () => {
  let db: Database;
  let names: { role: string; bypass: string };
  /** Whether this file made the shared role (152 retired it), so it drops it again. */
  let madeShared = false;

  /** Roles of this extension that still exist, with what each holds. */
  const roles = async () =>
    (
      await sql<{ r: string; rels: number; parents: number }>`
        SELECT r.rolname::text AS r,
               (SELECT count(*)::int FROM pg_class c, aclexplode(c.relacl) a
                 WHERE a.grantee = r.oid) AS rels,
               (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS parents
          FROM pg_roles r WHERE r.rolname IN (${names.role}, ${names.bypass}) ORDER BY 1`.execute(
        db,
      )
    ).rows;

  beforeAll(async () => {
    db = (await getTestApp()).db;
    const dbName = (await sql<{ d: string }>`SELECT current_database() AS d`.execute(db)).rows[0]!
      .d;
    names = extensionDbRoleNames(dbName, EXT);
    await sql`CREATE TABLE ${sql.table(TABLE)} (id int)`.execute(db);
    madeShared = !(await sql`SELECT 1 FROM pg_roles WHERE rolname = 'zveltio_ext'`.execute(db)).rows
      .length;
    if (madeShared) await sql`CREATE ROLE zveltio_ext NOLOGIN`.execute(db);
    // What an older install made: the extension's roles, the twin under the role,
    // the role under the shared one, and a grant on the extension's table.
    await sql`CREATE ROLE ${sql.id(names.role)} NOLOGIN`.execute(db);
    await sql`CREATE ROLE ${sql.id(names.bypass)} NOLOGIN`.execute(db);
    // A `zveltio_ext` another file left behind (retired-extension-roles runs 152
    // down, which recreates it) may be one this role holds no ADMIN on: granting
    // it then fails the whole file. Grant it only where allowed, as that file does.
    const mayGrant = (
      await sql<{ ok: boolean }>`
        SELECT pg_has_role(current_user, 'zveltio_ext', 'MEMBER WITH ADMIN OPTION') AS ok`.execute(
        db,
      )
    ).rows[0]?.ok;
    if (madeShared || mayGrant) await sql`GRANT zveltio_ext TO ${sql.id(names.role)}`.execute(db);
    await sql`GRANT ${sql.id(names.role)} TO ${sql.id(names.bypass)}`.execute(db);
    await sql`GRANT SELECT, INSERT ON ${sql.table(TABLE)} TO ${sql.id(names.role)}`.execute(db);
    await sql`GRANT SELECT ON ${sql.table(TABLE)} TO ${sql.id(names.bypass)}`.execute(db);
  }, 60_000);

  afterAll(async () => {
    // Roles are cluster-wide: left behind, they outlive this database.
    await revokeExtensionDbRoles(db, EXT, true);
    if (madeShared) await sql`DROP ROLE IF EXISTS zveltio_ext`.execute(db);
    await sql`DROP TABLE IF EXISTS ${sql.table(TABLE)}`.execute(db);
  });

  it('disable strips what the roles hold and keeps them; uninstall drops them', async () => {
    const before = await roles();
    expect(before).toHaveLength(2);
    for (const r of before) expect(r.rels, r.r).toBeGreaterThan(0);

    await revokeExtensionDbRoles(db, EXT);
    const stripped = await roles();
    expect(stripped.map((r) => r.r).sort()).toEqual([names.bypass, names.role].sort());
    for (const r of stripped) expect(r, r.r).toEqual({ r: r.r, rels: 0, parents: 0 });

    await revokeExtensionDbRoles(db, EXT, true);
    expect(await roles()).toEqual([]);
  }, 60_000);
});
