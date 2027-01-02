/**
 * The facts of the running tenant (ADR 0065) and the audit rows written for an
 * extension.
 *
 * Each helper here is scoped by the engine to the tenant the work
 * runs as, and these cases pin that scope: another tenant's members and roles
 * are not counted or named, and an audit
 * row records the extension that wrote it whatever metadata it passed.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { _settleAuditWrites } from '../../lib/audit.js';
import { DDLManager } from '../../lib/data/index.js';
import {
  auditAs,
  countMembers,
  getDataStats,
  listRoles,
} from '../../lib/extensions/tenant-facts.js';
import { getEnforcer } from '../../lib/tenancy/permissions.js';
import { runWithDomain } from '../../lib/tenancy/tenant-context.js';
import {
  asAuditOwner,
  asEveryTenant,
  asTenant,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const A = crypto.randomUUID();
const B = crypto.randomUUID();
const TAG = `facts-${A.slice(0, 8)}`;
const ROLE_A = `${TAG}-role-a`;
const ROLE_B = `${TAG}-role-b`;

d('tenant facts', () => {
  let db: Database;
  const users: string[] = [];

  const user = async (label: string) => {
    const id = `${TAG}-${label}`;
    await sql`INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
              VALUES (${id}, ${label}, ${`${id}@example.test`}, true, now(), now())`.execute(db);
    users.push(id);
    return id;
  };
  const member = (tenant: string, userId: string, role: string) =>
    sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role)
        VALUES (${tenant}::uuid, ${userId}, ${role})`.execute(db);

  beforeAll(async () => {
    ({ db } = await getTestApp());
    for (const [id, slug] of [
      [A, `${TAG}-a`],
      [B, `${TAG}-b`],
    ]) {
      await sql`INSERT INTO zv_tenants (id, slug, name, status)
                VALUES (${id}::uuid, ${slug}, ${slug}, 'active')`.execute(db);
    }
    await member(A, await user('a-owner'), 'owner');
    await member(A, await user('a-member'), 'member');
    await member(B, await user('b-admin'), 'admin');
    await member(B, await user('b-member'), 'member');
    await member(B, await user('b-member2'), 'member');

    const e = await getEnforcer();
    await e.addRoleForUser(users[1]!, ROLE_A, A);
    await e.addRoleForUser(users[3]!, ROLE_B, B);
  });

  afterAll(async () => {
    const e = await getEnforcer();
    await e.deleteRoleForUser(users[1]!, ROLE_A, A);
    await e.deleteRoleForUser(users[3]!, ROLE_B, B);
    await sql`DELETE FROM zvd_relations WHERE name LIKE ${`${TAG}%`}`.execute(db);
    await asAuditOwner(db, (trx) =>
      sql`DELETE FROM zv_audit_log WHERE event_type = ${`${TAG}.event`}`.execute(trx),
    );
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id IN (${A}::uuid, ${B}::uuid)`.execute(db);
    await sql`DELETE FROM zv_tenants WHERE id IN (${A}::uuid, ${B}::uuid)`.execute(db);
    for (const id of users) await sql`DELETE FROM "user" WHERE id = ${id}`.execute(db);
  });

  it('countMembers counts the running tenant only', async () => {
    expect(await runWithDomain(A, () => countMembers())).toEqual({ total: 2, admins: 1 });
    expect(await runWithDomain(B, () => countMembers())).toEqual({ total: 3, admins: 1 });
  });

  it('countMembers refuses where no tenant runs', async () => {
    await expect(countMembers()).rejects.toThrow(/no tenant runs here/);
  });

  it('getDataStats gives no instance-wide row estimate on a multi-tenant instance', async () => {
    const stats = await runWithDomain(A, () => getDataStats());
    expect(stats.records_estimate).toBeNull();
    expect(typeof stats.collections).toBe('number');
  });

  it("listRoles names the running tenant's roles, not another tenant's", async () => {
    const inA = await runWithDomain(A, () => listRoles());
    expect(inA).toContain(ROLE_A);
    expect(inA).not.toContain(ROLE_B);
    expect(inA).toContain('member');
    // `god` is the instance attribute, never a granted role.
    expect(inA).not.toContain('god');
  });

  it('audit stamps the calling extension over whatever metadata it passed', async () => {
    await auditAs('ext:facts-ext', {
      type: `${TAG}.event`,
      resourceType: 'thing',
      metadata: { extension: 'someone-else', n: 1 },
    });
    await _settleAuditWrites();
    const row = (
      await asEveryTenant(db, (trx) =>
        sql<{ metadata: Record<string, unknown> }>`
        SELECT metadata FROM zv_audit_log WHERE event_type = ${`${TAG}.event`}`.execute(trx),
      )
    ).rows[0];
    expect(row?.metadata).toEqual({ extension: 'ext:facts-ext', n: 1 });
  });

  // `tenantId` is not in the event's type, but the row was spread into auditLog
  // whole: an ungated extension serving A wrote into B's trail.
  it("audit writes the running tenant's row, never one a tenantId in the event names", async () => {
    const forged = { type: `${TAG}.event`, resourceType: 'forged', tenantId: B };
    await runWithDomain(A, () => auditAs('ext:facts-ext', forged));
    await auditAs('ext:facts-ext', forged);
    await _settleAuditWrites();
    const rows = (
      await asEveryTenant(db, (trx) =>
        sql<{ tenant_id: string | null }>`
        SELECT tenant_id FROM zv_audit_log
         WHERE event_type = ${`${TAG}.event`} AND resource_type = 'forged'
         ORDER BY created_at`.execute(trx),
      )
    ).rows.map((r) => r.tenant_id);
    expect(rows).toEqual([A, null]);
  });

  it('DDLManager.getRelations reads zvd_relations, filtered to one collection', async () => {
    await sql`INSERT INTO zvd_relations (name, type, source_collection, source_field, target_collection)
              VALUES (${`${TAG}-r1`}, 'm2o', ${`${TAG}_src`}, 'owner', ${`${TAG}_dst`}),
                     (${`${TAG}-r2`}, 'm2o', ${`${TAG}_other`}, 'x', ${`${TAG}_other2`})`.execute(
      db,
    );
    const touching = await DDLManager.getRelations(db, `${TAG}_dst`);
    expect(touching.map((r) => r.name)).toEqual([`${TAG}-r1`]);
    const all = (await DDLManager.getRelations(db)).map((r) => r.name);
    expect(all).toContain(`${TAG}-r1`);
    expect(all).toContain(`${TAG}-r2`);
  });
});
