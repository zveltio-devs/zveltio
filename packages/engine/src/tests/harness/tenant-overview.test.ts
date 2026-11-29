/**
 * `GET /api/tenants/current/overview` (ADR 0065): the request tenant's facts
 * for its administrator's home. Tenant A's admin sees A's members and A's
 * audit rows, never B's; a member is refused; nobody is 401; on the root
 * tenant the instance admin is served, `last_backup` included.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { sql } from 'kysely';
import type { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import {
  asAuditOwner,
  createGodSession,
  createMemberSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';
import { auditAs } from '../../lib/extensions/tenant-facts.js';
import { getEnforcer, invalidateUserPermCache } from '../../lib/tenancy/index.js';
import { runWithDomain } from '../../lib/tenancy/tenant-context.js';

const d = harnessAvailable() ? describe : describe.skip;

interface Overview {
  members: { total: number; admins: number };
  activity: { today: number; recent: Array<{ event_type: string; resource_id: string | null }> };
  roles: string[];
  encryption: boolean;
  last_audit_entry: string | null;
  last_backup: string | null;
}

d('tenant overview', () => {
  let app: Hono;
  let db: Database;
  const mk = () => {
    const id = crypto.randomUUID();
    return { id, slug: `tov-${id.slice(0, 8)}` };
  };
  const a = mk();
  const b = mk();
  const users: string[] = [];
  let adminA = '';
  let memberA = '';

  const get = (slug: string | null, cookie?: string) => {
    const headers: Record<string, string> = {};
    if (cookie) headers.cookie = cookie;
    if (slug) headers['x-tenant-slug'] = slug;
    return app.request('/api/tenants/current/overview', { headers });
  };

  /** A member of `tenantId`, holding `tenant_admin` there when `admin`. */
  async function joined(tenantId: string, admin: boolean): Promise<string> {
    const { cookie, userId } = await createMemberSession(app, db);
    users.push(userId);
    await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role)
              VALUES (${tenantId}::uuid, ${userId}, ${admin ? 'admin' : 'member'})`.execute(db);
    if (admin) await (await getEnforcer()).addRoleForUser(userId, 'tenant_admin', tenantId);
    await invalidateUserPermCache(userId);
    return cookie;
  }

  // As the engine writes a tenant's row: in a transaction of that tenant's.
  const audit = (tenantId: string, resourceId: string) =>
    runWithDomain(tenantId, () =>
      auditAs('overview-test', {
        type: 'settings.changed',
        resourceType: 'overview_test',
        resourceId,
      }),
    );

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    for (const t of [a, b])
      await sql`INSERT INTO zv_tenants (id, slug, name, status)
                VALUES (${t.id}::uuid, ${t.slug}, ${t.slug}, 'active')`.execute(db);
    adminA = await joined(a.id, true);
    memberA = await joined(a.id, false);
    await joined(b.id, true);
    await joined(b.id, false);
    await joined(b.id, false);
    await audit(a.id, `a-${a.id}`);
    await audit(b.id, `b-${b.id}`);
  });

  afterAll(async () => {
    const e = await getEnforcer();
    for (const u of users)
      for (const t of [a, b]) await e.deleteRoleForUser(u, 'tenant_admin', t.id);
    await asAuditOwner(db, (trx) =>
      sql`DELETE FROM zv_audit_log WHERE resource_type = 'overview_test'`.execute(trx),
    );
    for (const t of [a, b]) {
      await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ${t.id}::uuid`.execute(db);
      await sql`DELETE FROM zv_tenants WHERE id = ${t.id}::uuid`.execute(db);
    }
    for (const u of users) await sql`DELETE FROM "user" WHERE id = ${u}`.execute(db);
  });

  it("serves A's admin A's members and A's audit only", async () => {
    const res = await get(a.slug, adminA);
    expect(res.status).toBe(200);
    const o = (await res.json()) as Overview;
    expect(o.members).toEqual({ total: 2, admins: 1 });
    const ids = o.activity.recent.map((r) => r.resource_id);
    expect(ids).toContain(`a-${a.id}`);
    expect(ids).not.toContain(`b-${b.id}`);
    expect(o.activity.today).toBeGreaterThanOrEqual(1);
    expect(o.last_audit_entry).not.toBeNull();
    expect(o.roles).toContain('member');
    expect(typeof o.encryption).toBe('boolean');
    // A tenant admin is not the instance's: the backup fact is withheld.
    expect(o.last_backup).toBeNull();
  });

  it('refuses a plain member, and A’s admin naming B', async () => {
    expect((await get(a.slug, memberA)).status).toBe(403);
    expect((await get(b.slug, adminA)).status).toBe(403);
  });

  it('refuses nobody with 401', async () => {
    expect((await get(a.slug)).status).toBe(401);
  });

  it('serves the instance admin on the root tenant, last_backup included', async () => {
    const god = await createGodSession(app, db);
    const res = await get(null, god);
    expect(res.status).toBe(200);
    const o = (await res.json()) as Overview;
    expect('last_backup' in o).toBe(true);
    expect(typeof o.members.total).toBe('number');
  });
});
