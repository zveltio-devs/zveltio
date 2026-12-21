/**
 * `zveltio_ext` is retired (migration 152, ADR 0062 step 6): no extension has
 * SQL since 6b (#2137), yet the engine created the role at every boot and
 * granted it DML on every collection.
 *
 * - A collection created by the real road grants it nothing, and the boot
 *   reconcile does not re-grant it.
 * - The migration takes back what an older engine granted here — to the shared
 *   roles and to this database's per-extension roles — and drops those
 *   per-extension roles. A shared role is dropped only once no other database
 *   on the cluster depends on it, and only where the engine may drop it.
 *
 * Roles belong to the cluster, and other databases (other test databases on a
 * developer's cluster) may hold grants to them: every assertion holds whether
 * the shared roles exist when it runs or not.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { parseMigrationFile, splitSqlStatements } from '../../db/migrations/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { extensionDbRoleNames } from '../../lib/extensions/ext-db-role.js';
import { ensureRlsEnforcementRole, reconcileTenantRLS } from '../../lib/tenancy/index.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const SHARED = ['zveltio_ext', 'zveltio_ext_bypass'];
const COLL = `retext_${Date.now().toString(36)}`;
const TABLE = `zvd_${COLL}`;
const EXT = `retextprobe/${Date.now().toString(36)}`;
const MIGRATION = join(import.meta.dir, '../../db/migrations/sql/152_retire_extension_roles.sql');

d('the extension roles are retired', () => {
  let db: Database;
  let own: { role: string; bypass: string };

  /** Every privilege `role` holds in this database. */
  const heldHere = async (role: string): Promise<number> =>
    (
      await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM pg_catalog.pg_shdepend d
          JOIN pg_catalog.pg_roles r ON r.oid = d.refobjid AND r.rolname = ${role}
         WHERE d.refclassid = 'pg_catalog.pg_authid'::regclass
           AND d.dbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())`.execute(
        db,
      )
    ).rows[0]!.n;
  const exists = async (role: string) =>
    (await sql<{ n: number }>`SELECT count(*)::int AS n FROM pg_roles WHERE rolname = ${role}`.execute(
      db,
    )).rows[0]!.n === 1;
  /** Kept only while another database of the cluster still depends on it. */
  const heldElsewhere = async (role: string) =>
    (
      await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM pg_catalog.pg_shdepend d
          JOIN pg_catalog.pg_roles r ON r.oid = d.refobjid AND r.rolname = ${role}
         WHERE d.refclassid = 'pg_catalog.pg_authid'::regclass
           AND d.dbid <> (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())`.execute(
        db,
      )
    ).rows[0]!.n > 0;
  const run = async (half: 'up' | 'down') => {
    const parsed = parseMigrationFile(await Bun.file(MIGRATION).text());
    for (const stmt of splitSqlStatements(parsed[half] ?? '')) await sql.raw(stmt).execute(db);
  };

  beforeAll(async () => {
    let app: Hono;
    ({ app, db } = await getTestApp());
    const dbName = (await sql<{ d: string }>`SELECT current_database() AS d`.execute(db)).rows[0]!
      .d;
    own = extensionDbRoleNames(dbName, EXT);
    const cookie = await createGodSession(app, db);
    const made = await app.request('/api/collections', {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: COLL, display_name: COLL, fields: [{ name: 'title', type: 'text' }] }),
    });
    expect([200, 201, 202]).toContain(made.status);
    // The DDL job grants the collection's roles last (applyTenantRLS).
    for (let i = 0; i < 150; i++) {
      const seen = await sql<{ ok: boolean }>`
        SELECT to_regclass(${TABLE}) IS NOT NULL
               AND has_table_privilege('zveltio_rls', ${TABLE}, 'DELETE') AS ok`.execute(db);
      if (seen.rows[0]!.ok) break;
      await Bun.sleep(100);
    }
  }, 60_000);

  afterAll(async () => {
    await sql`DELETE FROM zv_extension_registry WHERE name = ${EXT}`.execute(db);
    // A run whose migration left the roles (the case this file guards) must not leak them.
    for (const r of [own.bypass, own.role]) {
      await sql
        .raw(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${r}') THEN
                REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${r};
                REVOKE ALL ON SCHEMA public FROM ${r};
                DROP ROLE ${r}; END IF; END $$`)
        .execute(db);
    }
    await DDLManager.dropCollection(db, COLL).catch(() => undefined);
  });

  it('a collection created by the real road, or reconciled at boot, grants it nothing', async () => {
    const granted = async () =>
      (
        await sql<{ grantee: string }>`
          SELECT grantee FROM information_schema.role_table_grants
           WHERE table_schema = 'public' AND table_name = ${TABLE}
             AND grantee = ANY(${SHARED}::text[])`.execute(db)
      ).rows;
    expect(await granted()).toEqual([]);
    await ensureRlsEnforcementRole(db);
    await reconcileTenantRLS(db);
    expect(await granted()).toEqual([]);
  }, 60_000);

  it('takes back what an older engine granted, and drops this database’s extension roles', async () => {
    await sql`INSERT INTO zv_extension_registry (name, display_name, is_installed, is_enabled)
              VALUES (${EXT}, ${EXT}, true, true)`.execute(db);
    // What an engine before 152 left: the shared role on the collection and the
    // schema, and an extension's own role and twin under it.
    await run('down');
    for (const role of [...SHARED, own.role, own.bypass]) {
      await sql
        .raw(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}')
                     THEN CREATE ROLE ${role} NOLOGIN; END IF; END $$`)
        .execute(db);
      await sql.raw(`GRANT SELECT ON ${TABLE} TO ${role}`).execute(db);
      await sql.raw(`GRANT USAGE ON SCHEMA public TO ${role}`).execute(db);
    }
    // The memberships an older engine made; granting needs ADMIN on the parent,
    // which a non-superuser owner has only when it created it. The migration
    // finds the roles by name, so every assertion holds without them.
    const mayGrant = (
      await sql<{ ok: boolean }>`
        SELECT pg_has_role(current_user, 'zveltio_ext', 'MEMBER WITH ADMIN OPTION') AS ok`.execute(db)
    ).rows[0]!.ok;
    if (mayGrant) await sql.raw(`GRANT zveltio_ext TO ${own.role}`).execute(db);
    await sql.raw(`GRANT ${own.role} TO ${own.bypass}`).execute(db);

    // Dropping a role takes CREATEROLE and ADMIN on it (or a superuser).
    const mayDrop = new Map<string, boolean>();
    for (const role of SHARED) {
      const { rows } = await sql<{ ok: boolean }>`
        SELECT r.rolsuper OR (r.rolcreaterole
               AND pg_has_role(current_user, ${role}, 'MEMBER WITH ADMIN OPTION')) AS ok
          FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`.execute(db);
      mayDrop.set(role, rows[0]!.ok);
    }

    await run('up');
    for (const role of [...SHARED, own.role, own.bypass]) {
      expect({ role, held: await heldHere(role) }).toEqual({ role, held: 0 });
    }
    expect(await exists(own.role)).toBe(false);
    expect(await exists(own.bypass)).toBe(false);
    for (const role of SHARED) {
      expect({ role, kept: await exists(role) }).toEqual({
        role,
        kept: (await heldElsewhere(role)) || !mayDrop.get(role),
      });
    }
  }, 60_000);
});
