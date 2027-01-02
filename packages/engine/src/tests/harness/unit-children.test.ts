/**
 * A unit's administrator creates units below it and invites their first
 * administrator (ADR 0110): `/api/tenants/current/children`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { _settleAuditWrites } from '../../lib/audit.js';
import { _internalForTests as emailInternals } from '../../lib/email.js';
import { getEnforcer, invalidateUserPermCache } from '../../lib/tenancy/index.js';
import {
  asAuditOwner,
  createGodSession,
  createMemberSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

const sendMail = mock(async (_msg: Record<string, unknown>) => ({ messageId: 'm' }));
mock.module('nodemailer', () => ({ createTransport: () => ({ sendMail }) }));

const CHILDREN = '/api/tenants/current/children';
interface Person {
  cookie: string;
  userId: string;
  email: string;
}
interface Unit {
  id: string;
  slug: string;
}

d('a unit administrator creates units below it', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let savedHost: string | undefined;
  const roots: string[] = [];

  const unit = async (limit = 5): Promise<Unit> => {
    const id = crypto.randomUUID();
    const slug = `uc-${id.slice(0, 8)}`;
    await sql`INSERT INTO zv_tenants (id, slug, name, child_limit)
              VALUES (${id}::uuid, ${slug}, ${slug}, ${limit})`.execute(db);
    roots.push(id);
    return { id, slug };
  };
  const join = async (u: Unit, role: string, reach = 'self'): Promise<Person> => {
    const p = await createMemberSession(app, db, { configWindow: true });
    await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope)
              VALUES (${u.id}::uuid, ${p.userId}, ${role}, ${reach})`.execute(db);
    await (await getEnforcer()).addRoleForUser(p.userId, `tenant_${role}`, u.id);
    await invalidateUserPermCache(p.userId);
    return p;
  };
  const call = async (
    method: string,
    path: string,
    o: { unit?: Unit; as?: Person | string; body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const cookie = typeof o.as === 'string' ? o.as : o.as?.cookie;
    const res = await app.request(path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { cookie } : {}),
        ...(o.unit ? { 'x-tenant-slug': o.unit.slug } : {}),
        ...o.headers,
      },
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
    });
    return { status: res.status, body: JSON.parse((await res.text()) || 'null') as any };
  };
  const address = () => `uc-${crypto.randomUUID()}@test.local`;
  const create = (u: Unit, as: Person | undefined, slug = 'north', admin_email = address()) =>
    call('POST', CHILDREN, { unit: u, as, body: { name: 'North', slug, admin_email } });
  const mailed = () => {
    const html = String(sendMail.mock.calls.at(-1)?.[0].html);
    return /accept-invite\?token=([0-9a-f]{64})/.exec(html)?.[1] ?? '';
  };
  const accept = (token: string) =>
    call('POST', '/api/invitations/accept', { body: { token, password: 'Test-4821-pass' } });
  const again = (u: Unit, as: Person, child: string, email = address()) =>
    call('POST', `${CHILDREN}/${child}/invitation`, { unit: u, as, body: { email } });
  const count = async (u: Unit) =>
    (
      await sql<{ n: number }>`SELECT count(*)::int AS n FROM zv_tenants
         WHERE parent_id = ${u.id}::uuid`.execute(db)
    ).rows[0]?.n;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    savedHost = process.env.SMTP_HOST;
    god = await createGodSession(app, db);
  });
  beforeEach(() => {
    process.env.SMTP_HOST = 'smtp.example.com';
    emailInternals.resetSmtpCacheForTests();
    sendMail.mockClear();
    sendMail.mockImplementation(async () => ({ messageId: 'm' }));
  });
  afterAll(async () => {
    if (savedHost === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = savedHost;
    emailInternals.resetSmtpCacheForTests();
    if (!db) return;
    for (const id of roots) {
      await sql`DELETE FROM zv_tenants WHERE parent_id = ${id}::uuid`.execute(db).catch(() => {});
      await sql`DELETE FROM zv_tenants WHERE id = ${id}::uuid`.execute(db).catch(() => {});
    }
  });

  it('makes the unit, invites its owner, and gives the author nothing in it', async () => {
    const parent = await unit();
    const admin = await join(parent, 'admin');
    const made = await create(parent, admin);
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({
      invited: true,
      child: { slug: `${parent.slug}-north`, status: 'active', awaiting_first_admin: true },
    });
    const child: Unit = made.body.child;

    const rows = await sql<{ n: number }>`
      SELECT (SELECT count(*) FROM zv_tenant_users WHERE tenant_id = ${child.id}::uuid)::int
           + (SELECT count(*) FROM zvd_permissions WHERE v2 = ${child.id})::int AS n`.execute(db);
    expect(rows.rows[0]?.n).toBe(0);
    for (const path of ['/api/tenants/current/members', CHILDREN, '/api/collections']) {
      expect((await call('GET', path, { unit: child, as: admin })).status).toBe(403);
    }

    const joined = await accept(mailed());
    expect(joined.status).toBe(201);
    const owner = await sql<{ user_id: string; role: string; read_scope: string }>`
      SELECT user_id, role, read_scope FROM zv_tenant_users
       WHERE tenant_id = ${child.id}::uuid`.execute(db);
    expect(owner.rows).toEqual([
      { user_id: joined.body.user.id, role: 'owner', read_scope: 'self' },
    ]);

    // From here on the parent has no say.
    const late = await again(parent, admin, child.id);
    expect([late.status, late.body.code]).toEqual([409, 'tenant.child_has_members']);
    const list = await call('GET', CHILDREN, { unit: parent, as: admin });
    expect(list.body).toMatchObject({
      child_limit: 5,
      children: [{ id: child.id, awaiting_first_admin: false }],
    });

    await _settleAuditWrites();
    const trail = await asAuditOwner(db, (t) =>
      sql<{ event_type: string; tenant_id: string; metadata: unknown }>`
        SELECT event_type, tenant_id, metadata FROM zv_audit_log
         WHERE resource_id = ${child.id} ORDER BY event_type`.execute(t),
    );
    expect(trail.rows.map((r) => [r.event_type, r.tenant_id])).toEqual([
      ['tenant.child_created', parent.id],
      ['tenant.created', child.id],
    ]);
    expect(JSON.stringify(trail.rows)).not.toContain('@');
  });

  it("only the unit's own administrator, by session", async () => {
    const parent = await unit();
    const other = await unit();
    const key = await call('POST', '/api/api-keys', {
      unit: parent,
      as: god,
      body: { name: 'k', scopes: [{ collection: '*', actions: ['*'] }] },
    });
    for (const as of [
      undefined,
      await join(parent, 'member'),
      await join(other, 'owner'),
      await join(other, 'admin', 'subtree'),
    ]) {
      expect([401, 403]).toContain((await create(parent, as)).status);
    }
    expect(key.body.key).toStartWith('zvk_');
    const byKey = await call('POST', CHILDREN, {
      unit: parent,
      headers: { 'x-api-key': key.body.key },
      body: { name: 'North', slug: 'north', admin_email: address() },
    });
    expect([401, 403]).toContain(byKey.status);
    expect(await count(parent)).toBe(0);
  });

  it('holds the limit, also for two at once, and a child starts at none', async () => {
    const none = await unit(0);
    const refused = await create(none, await join(none, 'owner'));
    expect([refused.status, refused.body.code]).toEqual([409, 'tenant.child_limit']);

    const parent = await unit(1);
    const admin = await join(parent, 'admin');
    const both = await Promise.all([create(parent, admin, 'a'), create(parent, admin, 'b')]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await count(parent)).toBe(1);

    const first = both.find((r) => r.status === 201)?.body.child as Unit;
    const limit = await sql<{ child_limit: number }>`
      SELECT child_limit FROM zv_tenants WHERE id = ${first.id}::uuid`.execute(db);
    expect(limit.rows[0]?.child_limit).toBe(0);

    // An archived one leaves its place.
    await sql`UPDATE zv_tenants SET status = 'deleted' WHERE id = ${first.id}::uuid`.execute(db);
    expect((await create(parent, admin, 'c')).status).toBe(201);
  });

  it("the limit is the installation's administrator's to set", async () => {
    const parent = await unit(0);
    const admin = await join(parent, 'owner');
    const set = (as: Person | string, child_limit: unknown) =>
      call('PATCH', `/api/tenants/${parent.id}`, { as, body: { child_limit } });
    expect((await set(admin, 9)).status).toBe(403);
    expect((await set(god, -1)).status).toBe(400);
    expect((await set(god, '9')).status).toBe(400);
    const ok = await set(god, 1);
    expect([ok.status, ok.body.tenant?.child_limit]).toEqual([200, 1]);
    expect((await create(parent, admin)).status).toBe(201);
  });

  it('a slug is taken only under the same parent', async () => {
    const parent = await unit();
    const other = await unit();
    const admin = await join(parent, 'admin');
    expect((await create(other, await join(other, 'admin'))).status).toBe(201);
    expect((await create(parent, admin)).status).toBe(201);
    const twice = await create(parent, admin);
    expect([twice.status, twice.body.code]).toEqual([409, 'tenant.slug_taken']);
    for (const bad of ['-x', 'x-', 'A', 'a b', 'a--b', '']) {
      expect((await create(parent, admin, bad)).status).toBe(400);
    }
    const long = await create(parent, admin, 'a'.repeat(60));
    expect([long.status, long.body.code]).toEqual([422, 'tenant.slug_too_long']);
  });

  it('without mail nothing is made; a refused mail leaves a unit to invite into again', async () => {
    const parent = await unit();
    const admin = await join(parent, 'admin');
    delete process.env.SMTP_HOST;
    emailInternals.resetSmtpCacheForTests();
    const without = await create(parent, admin);
    expect([without.status, without.body.code]).toEqual([409, 'email_not_configured']);
    expect(await count(parent)).toBe(0);

    process.env.SMTP_HOST = 'smtp.example.com';
    emailInternals.resetSmtpCacheForTests();
    sendMail.mockImplementation(async () => {
      throw new Error('mailbox full');
    });
    const made = await create(parent, admin);
    expect([made.status, made.body.invited]).toEqual([201, false]);
    sendMail.mockImplementation(async () => ({ messageId: 'm' }));
    expect((await again(parent, admin, made.body.child.id)).status).toBe(201);
    expect((await accept(mailed())).status).toBe(201);
  });

  it('a second invitation ends the first, whatever its address', async () => {
    const parent = await unit();
    const admin = await join(parent, 'admin');
    const { child } = (await create(parent, admin)).body;
    const wrong = mailed();
    expect((await again(parent, admin, child.id)).status).toBe(201);
    expect((await accept(wrong)).status).toBe(410);
    expect((await accept(mailed())).status).toBe(201);
  });

  it('the invitation is worth what its author is in the parent', async () => {
    const parent = await unit();
    const admin = await join(parent, 'admin');
    const { child } = (await create(parent, admin)).body;
    const token = mailed();
    await sql`UPDATE zv_tenant_users SET valid_to = now() - interval '1 minute',
                valid_from = now() - interval '1 hour'
               WHERE tenant_id = ${parent.id}::uuid AND user_id = ${admin.userId}`.execute(db);
    await invalidateUserPermCache(admin.userId);
    expect((await accept(token)).status).toBe(410);
    // Another administrator of the parent invites again.
    expect((await again(parent, await join(parent, 'owner'), child.id)).status).toBe(201);
    expect((await accept(mailed())).status).toBe(201);
  });

  it('stays closed to the parent after the last member is gone', async () => {
    const parent = await unit();
    const admin = await join(parent, 'admin');
    const { child } = (await create(parent, admin)).body;
    const owner = (await accept(mailed())).body.user.id;
    const gone = await call('DELETE', `/api/tenants/${child.id}/members/${owner}`, { as: god });
    expect(gone.status).toBe(200);
    expect((await again(parent, admin, child.id)).status).toBe(409);
  });

  it("another unit's child is not found", async () => {
    const parent = await unit();
    const other = await unit();
    const { child } = (await create(parent, await join(parent, 'admin'))).body;
    const stranger = await join(other, 'admin');
    for (const id of [child.id, parent.id, 'nope']) {
      expect((await again(other, stranger, id)).status).toBe(404);
    }
  });
});
