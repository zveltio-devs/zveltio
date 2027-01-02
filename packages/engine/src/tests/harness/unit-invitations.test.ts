/**
 * A unit's administrator invites into their own unit (ADR 0105):
 * `/api/tenants/current/members`, `/api/tenants/current/invitations`, and
 * accepting with an account and without one.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { _settleAuditWrites } from '../../lib/audit.js';
import { _internalForTests as emailInternals } from '../../lib/email.js';
import {
  DEFAULT_TENANT_ID,
  getEnforcer,
  invalidateUserPermCache,
} from '../../lib/tenancy/index.js';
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

const PASSWORD = 'Test-4821-pass';
const MEMBERS = '/api/tenants/current/members';
const INVITES = '/api/tenants/current/invitations';

interface Person {
  cookie: string;
  userId: string;
  email: string;
}

d('a unit administrator invites into their own unit', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let savedHost: string | undefined;
  const units: string[] = [];

  /** A unit of its own for each test: the hourly limit and the last administrator are its. */
  const unit = async (parent: string | null = null) => {
    const id = crypto.randomUUID();
    const slug = `inv-${id.slice(0, 8)}`;
    await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
              VALUES (${id}::uuid, ${slug}, ${slug}, 'active', ${parent}::uuid)`.execute(db);
    units.push(id);
    return { id, slug };
  };
  type Unit = Awaited<ReturnType<typeof unit>>;

  const enroll = async (u: Unit, p: Person, role: string, reach = 'self') => {
    await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope)
              VALUES (${u.id}::uuid, ${p.userId}, ${role}, ${reach})`.execute(db);
    await (await getEnforcer()).addRoleForUser(p.userId, `tenant_${role}`, u.id);
    await invalidateUserPermCache(p.userId);
    return p;
  };
  const join = async (u: Unit, role: string, reach = 'self') =>
    enroll(u, await createMemberSession(app, db, { configWindow: true }), role, reach);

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
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text || 'null') as any };
  };

  const address = () => `ui-${crypto.randomUUID()}@test.local`;
  const invite = (u: Unit, as: Person | string, email: string, role = 'member') =>
    call('POST', INVITES, { unit: u, as, body: { email, role } });
  /** The token of the last mail: it is nowhere else. */
  const mailed = () => {
    const html = String(sendMail.mock.calls.at(-1)?.[0].html);
    return /accept-invite\?token=([0-9a-f]{64})/.exec(html)?.[1] ?? '';
  };
  const accept = (token: string, as?: Person, body: object = { password: PASSWORD }) =>
    call('POST', '/api/invitations/accept', { as, body: { token, ...body } });
  const row = async (u: Unit, userId: string) =>
    (
      await sql<{ role: string; read_scope: string; valid_to: Date | null }>`
        SELECT role, read_scope, valid_to FROM zv_tenant_users
         WHERE tenant_id = ${u.id}::uuid AND user_id = ${userId}`.execute(db)
    ).rows[0];
  const grants = async (u: Unit, userId: string) =>
    (
      await sql<{ v1: string }>`SELECT v1 FROM zvd_permissions
         WHERE ptype = 'g' AND v0 = ${userId} AND v2 = ${u.id} ORDER BY v1`.execute(db)
    ).rows.map((r) => r.v1);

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
    for (const id of units.reverse()) {
      await sql`DELETE FROM zv_tenants WHERE id = ${id}::uuid`.execute(db).catch(() => {});
    }
  });

  it("only the unit's own owner or administrator, by session", async () => {
    const parent = await unit();
    const child = await unit(parent.id);
    const other = await unit();
    const admin = await join(child, 'admin');
    const refused: Array<Person | undefined> = [
      await join(child, 'member'),
      await join(other, 'admin'),
      // Reads the whole tree, and administers the parent alone.
      await join(parent, 'owner', 'subtree'),
      undefined,
    ];
    for (const as of refused) {
      for (const [method, path, body] of [
        ['GET', MEMBERS],
        ['GET', INVITES],
        ['POST', INVITES, { email: address(), role: 'member' }],
        ['PATCH', `${MEMBERS}/${admin.userId}`, { role: 'viewer' }],
        ['DELETE', `${MEMBERS}/${admin.userId}`],
      ] as const) {
        const res = await call(method, path, { unit: child, as, body });
        expect([method, path, res.status]).toEqual([method, path, as ? 403 : 401]);
      }
    }
    expect((await call('GET', MEMBERS, { unit: child, as: admin })).status).toBe(200);
    expect(
      sendMail.mock.calls.filter(([m]) => String(m.html).includes('accept-invite')),
    ).toHaveLength(0);

    const key = await call('POST', '/api/api-keys', {
      unit: child,
      as: admin,
      body: { name: 'k', scopes: [{ collection: '*', actions: ['read', 'create'] }] },
    });
    const raw = key.body?.key ?? key.body?.api_key?.key;
    expect([key.status, typeof raw]).toEqual([200, 'string']);
    for (const method of ['GET', 'POST']) {
      const res = await call(method, INVITES, {
        unit: child,
        headers: { 'x-api-key': raw },
        body: method === 'POST' ? { email: address(), role: 'member' } : undefined,
      });
      expect([401, 403]).toContain(res.status);
    }
  }, 60_000);

  it('asks for the step-up the installation routes ask for', async () => {
    const u = await unit();
    const admin = await enroll(u, await createMemberSession(app, db), 'admin');
    const res = await invite(u, admin, address());
    expect([res.status, res.body.code]).toEqual([403, 'step_up_enrollment_required']);
  }, 30_000);

  it('answers the same for an address with an account and one without, and keeps the link', async () => {
    const u = await unit();
    const admin = await join(u, 'admin');
    const known = await createMemberSession(app, db);
    const a = await invite(u, admin, known.email);
    const token = mailed();
    const b = await invite(u, admin, address());
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.text).toBe(b.text);
    const list = await call('GET', INVITES, { unit: u, as: admin });
    expect(list.body.invitations).toHaveLength(2);
    expect(token).toHaveLength(64);
    expect(list.text).not.toContain(token);
    expect(list.text).not.toContain('token');
  }, 30_000);

  it('the account signed in joins, and nobody else in its place', async () => {
    const u = await unit();
    const admin = await join(u, 'admin');
    const known = await createMemberSession(app, db);
    const stranger = await createMemberSession(app, db);
    await invite(u, admin, known.email.toUpperCase(), 'manager');
    const token = mailed();
    const seen = await call('GET', `/api/invitations/${token}`);
    expect(seen.body).toMatchObject({ has_account: true, unit: u.slug, role: 'manager' });

    const nobody = await accept(token);
    expect([nobody.status, nobody.body.code]).toEqual([409, 'email_taken']);
    const wrong = await accept(token, stranger, {});
    expect([wrong.status, wrong.body.code]).toEqual([409, 'wrong_account']);
    expect(await row(u, known.userId)).toBeUndefined();

    expect((await accept(token, known, {})).status).toBe(201);
    expect(await row(u, known.userId)).toMatchObject({ role: 'member', read_scope: 'self' });
    expect(await grants(u, known.userId)).toEqual(['manager']);
    expect((await accept(token, known, {})).status).toBe(410);
    const people = await call('GET', MEMBERS, { unit: u, as: admin });
    expect(
      people.body.members.find((m: { user_id: string }) => m.user_id === known.userId).role,
    ).toBe('manager');
  }, 30_000);

  it('a person without an account makes one, with a password', async () => {
    const u = await unit();
    const owner = await join(u, 'owner');
    const email = address();
    await invite(u, owner, email, 'owner');
    const token = mailed();
    expect((await call('GET', `/api/invitations/${token}`)).body.has_account).toBe(false);
    const bare = await accept(token, undefined, {});
    expect([bare.status, bare.body.code]).toEqual([400, 'password_required']);
    const done = await accept(token);
    expect(done.status).toBe(201);
    expect(await grants(u, done.body.user.id)).toEqual(['tenant_owner']);
  }, 30_000);

  it('a member keeps a higher role; a lapsed one comes back at the invited role, without reach', async () => {
    const u = await unit();
    const owner = await join(u, 'owner');
    const admin = await join(u, 'admin');
    await invite(u, owner, admin.email, 'viewer');
    expect((await accept(mailed(), admin, {})).status).toBe(201);
    expect((await row(u, admin.userId))?.role).toBe('admin');

    const viewer = await join(u, 'viewer');
    await invite(u, owner, viewer.email, 'admin');
    expect((await accept(mailed(), viewer, {})).status).toBe(201);
    expect(await grants(u, viewer.userId)).toEqual(['tenant_admin']);

    // Its wider reach came with its role: neither changes.
    const wide = await join(u, 'viewer', 'subtree');
    await invite(u, owner, wide.email, 'admin');
    expect((await accept(mailed(), wide, {})).status).toBe(201);
    expect(await row(u, wide.userId)).toMatchObject({ role: 'viewer', read_scope: 'subtree' });

    const gone = await join(u, 'owner', 'subtree');
    await sql`UPDATE zv_tenant_users SET valid_from = now() - interval '2 days',
                     valid_to = now() - interval '1 day'
               WHERE tenant_id = ${u.id}::uuid AND user_id = ${gone.userId}`.execute(db);
    await invite(u, admin, gone.email, 'viewer');
    expect((await accept(mailed(), gone, {})).status).toBe(201);
    expect(await row(u, gone.userId)).toEqual({
      role: 'viewer',
      read_scope: 'self',
      valid_to: null,
    });
    expect(await grants(u, gone.userId)).toEqual(['tenant_viewer']);
  }, 60_000);

  it('a role granted without a membership row is not lowered by accepting', async () => {
    const u = await unit();
    const admin = await join(u, 'admin');
    const p = await createMemberSession(app, db, { configWindow: true });
    await (await getEnforcer()).addRoleForUser(p.userId, 'tenant_admin', u.id);
    await invalidateUserPermCache(p.userId);
    expect((await invite(u, admin, p.email, 'viewer')).status).toBe(201);
    expect((await accept(mailed(), p, {})).status).toBe(201);
    expect((await row(u, p.userId))?.role).toBe('admin');
    expect(await grants(u, p.userId)).toEqual(['tenant_admin']);
  });

  it('opens for a person signed in where they do not belong yet, or no longer', async () => {
    const u = await unit();
    const admin = await join(u, 'admin');
    // The page may name the unit it invites into; the membership gate refused that.
    const known = await createMemberSession(app, db);
    await invite(u, admin, known.email);
    const token = mailed();
    expect(
      (await call('GET', `/api/invitations/${token}`, { unit: u, as: known })).body.has_account,
    ).toBe(true);
    const joined = await call('POST', '/api/invitations/accept', {
      unit: u,
      as: known,
      body: { token },
    });
    expect(joined.status).toBe(201);

    // Withdrawn from the default unit, where a request that names none runs.
    const gone = await createMemberSession(app, db);
    await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, valid_from, valid_to)
              VALUES (${DEFAULT_TENANT_ID}::uuid, ${gone.userId}, 'member',
                      now() - interval '2 days', now() - interval '1 day')`.execute(db);
    await invite(u, admin, gone.email);
    expect((await accept(mailed(), gone, {})).status).toBe(201);
    expect((await call('GET', '/api/tenants/current/theme', { as: gone })).status).toBe(403);
  }, 30_000);

  it('leaves a membership planned for a later day as it is', async () => {
    const u = await unit();
    const admin = await join(u, 'admin');
    const later = await join(u, 'owner', 'subtree');
    await sql`UPDATE zv_tenant_users SET valid_from = now() + interval '1 day'
               WHERE tenant_id = ${u.id}::uuid AND user_id = ${later.userId}`.execute(db);
    await invite(u, admin, later.email, 'viewer');
    expect((await accept(mailed(), later, {})).status).toBe(201);
    expect(await row(u, later.userId)).toMatchObject({ role: 'owner', read_scope: 'subtree' });
  }, 30_000);

  it("a failed sign-in at the unit does not tell that a stranger's address has an account", async () => {
    const u = await unit();
    const [member, stranger] = [await join(u, 'member'), await createMemberSession(app, db)];
    for (const { email } of [member, stranger]) {
      const res = await call('POST', '/api/auth/sign-in/email', {
        unit: u,
        body: { email, password: 'Wrong-4821-pass' },
      });
      expect(res.status).toBe(401);
    }
    await _settleAuditWrites();
    const rows = await asAuditOwner(
      db,
      sql<{ user_id: string | null }>`SELECT user_id FROM zv_audit_log
        WHERE tenant_id = ${u.id}::uuid AND event_type = 'auth.login_failed' ORDER BY created_at`,
    );
    expect((rows as unknown as { rows: unknown[] }).rows).toEqual([
      { user_id: member.userId },
      { user_id: null },
    ]);
  }, 30_000);

  it('a removal and a role change at once leave the grants as the membership is', async () => {
    const u = await unit();
    const [one, two] = [await join(u, 'admin'), await join(u, 'admin')];
    for (let i = 0; i < 12; i++) {
      const person = await join(u, 'member');
      const at = `${MEMBERS}/${person.userId}`;
      const role = i % 2 ? 'manager' : 'admin';
      await Promise.all([
        call('DELETE', at, { unit: u, as: one }),
        call('PATCH', at, { unit: u, as: two, body: { role } }),
      ]);
      expect(await row(u, person.userId)).toBeUndefined();
      expect(await grants(u, person.userId)).toEqual([]);
    }
  }, 60_000);

  it("an administrator neither gives, changes nor ends an owner's role", async () => {
    const u = await unit();
    const owner = await join(u, 'owner');
    const admin = await join(u, 'admin');
    const member = await join(u, 'member');
    const at = (p: Person) => `${MEMBERS}/${p.userId}`;
    const email = address();
    expect((await invite(u, owner, email, 'owner')).status).toBe(201);
    const token = mailed();
    const { id } = (await call('GET', INVITES, { unit: u, as: owner })).body.invitations[0];
    for (const res of [
      await invite(u, admin, address(), 'owner'),
      // Another one to the same address would end the owner's.
      await invite(u, admin, email, 'viewer'),
      await call('DELETE', `${INVITES}/${id}`, { unit: u, as: admin }),
      await call('PATCH', at(member), { unit: u, as: admin, body: { role: 'owner' } }),
      await call('PATCH', at(owner), { unit: u, as: admin, body: { role: 'member' } }),
      await call('DELETE', at(owner), { unit: u, as: admin }),
    ]) {
      expect([res.status, res.body.code]).toEqual([403, 'tenant.owner_required']);
    }
    expect((await call('GET', `/api/invitations/${token}`)).status).toBe(200);
    expect((await row(u, owner.userId))?.role).toBe('owner');
  }, 60_000);

  it('changes a role and ends a membership, in the grants too, never the last administrator', async () => {
    const u = await unit();
    const admin = await join(u, 'admin');
    const member = await join(u, 'member');
    const at = (p: Person) => `${MEMBERS}/${p.userId}`;
    const role = (p: Person, r: string) =>
      call('PATCH', at(p), { unit: u, as: admin, body: { role: r } });

    for (const last of [
      await role(admin, 'member'),
      await call('DELETE', at(admin), { unit: u, as: admin }),
      await call('DELETE', at(admin), { unit: u, as: god }),
    ]) {
      expect([last.status, last.body.code]).toEqual([409, 'tenant.last_administrator']);
    }

    expect((await role(member, 'manager')).status).toBe(200);
    expect(await grants(u, member.userId)).toEqual(['manager']);
    expect((await role(member, 'viewer')).status).toBe(200);
    expect(await grants(u, member.userId)).toEqual(['tenant_viewer']);

    // Two administrators end each other at once: one of them stays.
    const second = await join(u, 'admin');
    const both = await Promise.all([
      call('DELETE', at(second), { unit: u, as: admin }),
      call('DELETE', at(admin), { unit: u, as: second }),
    ]);
    expect(both.filter((r) => r.status === 200)).toHaveLength(1);
    const left = (await row(u, admin.userId)) ? admin : second;

    const wide = await join(u, 'member', 'subtree');
    const refused = await call('PATCH', at(wide), {
      unit: u,
      as: left,
      body: { role: 'viewer' },
    });
    expect([refused.status, refused.body.code]).toEqual([409, 'tenant.reach_beyond_unit']);
    expect((await call('DELETE', at(wide), { unit: u, as: left })).status).toBe(200);
    expect(await row(u, wide.userId)).toBeUndefined();
    expect(await grants(u, wide.userId)).toEqual([]);
    const stranger = await createMemberSession(app, db);
    expect((await call('DELETE', at(stranger), { unit: u, as: left })).status).toBe(404);
  }, 60_000);

  it('is worth what its author is worth when it is accepted', async () => {
    const u = await unit();
    const owner = await join(u, 'owner');
    const spent = async (email: string, make: () => Promise<unknown>, undo: () => unknown) => {
      const token = mailed();
      expect((await call('GET', `/api/invitations/${token}`)).status).toBe(200);
      await make();
      expect((await call('GET', `/api/invitations/${token}`)).status).toBe(410);
      expect((await accept(token)).status).toBe(410);
      const made = await sql`SELECT 1 FROM "user" WHERE email = ${email}`.execute(db);
      expect(made.rows).toHaveLength(0);
      await undo();
    };
    const change = (p: Person, role: string) =>
      call('PATCH', `${MEMBERS}/${p.userId}`, { unit: u, as: owner, body: { role } });

    const admin = await join(u, 'admin');
    let email = address();
    await invite(u, admin, email);
    await spent(
      email,
      () => change(admin, 'member'),
      () => change(admin, 'owner'),
    );
    // An owner no more: the administrator's role does not cover what they gave.
    email = address();
    await invite(u, admin, email, 'owner');
    await spent(
      email,
      () => change(admin, 'admin'),
      () => {},
    );
    email = address();
    await invite(u, admin, email);
    await spent(
      email,
      () => sql`UPDATE "user" SET banned = true WHERE id = ${admin.userId}`.execute(db),
      () => sql`UPDATE "user" SET banned = false WHERE id = ${admin.userId}`.execute(db),
    );
    for (const [shut, open] of [
      [sql`status = 'suspended'`, sql`status = 'active'`],
      [sql`closed_at = now()`, sql`closed_at = NULL`],
    ] as const) {
      email = address();
      expect((await invite(u, owner, email)).status).toBe(201);
      await spent(
        email,
        () => sql`UPDATE zv_tenants SET ${shut} WHERE id = ${u.id}::uuid`.execute(db),
        () => sql`UPDATE zv_tenants SET ${open} WHERE id = ${u.id}::uuid`.execute(db),
      );
    }
  }, 60_000);

  it('a second one ends the first, and a withdrawn one opens nothing', async () => {
    const u = await unit();
    const other = await unit();
    const admin = await join(u, 'admin');
    const elsewhere = await join(other, 'admin');
    const email = address();
    await invite(u, admin, email);
    const first = mailed();
    await invite(u, admin, email.toUpperCase(), 'viewer');
    const second = mailed();
    expect((await accept(first)).status).toBe(410);
    const { invitations } = (await call('GET', INVITES, { unit: u, as: admin })).body;
    expect(invitations.map((i: { role: string }) => i.role)).toEqual(['viewer']);
    const path = `${INVITES}/${invitations[0].id}`;
    expect((await call('DELETE', path, { unit: other, as: elsewhere })).status).toBe(404);
    expect((await call('GET', `/api/invitations/${second}`)).status).toBe(200);
    expect((await call('DELETE', path, { unit: u, as: admin })).status).toBe(200);
    expect((await accept(second)).status).toBe(410);
    expect((await call('DELETE', `${INVITES}/x`, { unit: u, as: admin })).status).toBe(404);
  }, 30_000);

  it('20 an hour, withdrawn ones counted, and 100 waiting', async () => {
    const u = await unit();
    const admin = await join(u, 'admin');
    const plant = (n: number, age: string, ends: string) =>
      sql`INSERT INTO zv_invitations (email, role, token, created_at, expires_at, tenant_id)
          SELECT gen_random_uuid() || '@test.local', 'member', gen_random_uuid()::text,
                 now() - ${age}::interval, now() + ${ends}::interval, ${u.id}::uuid
            FROM generate_series(1, ${n}::int)`.execute(db);
    await plant(19, '10 minutes', '-1 minute');
    expect((await invite(u, admin, address())).status).toBe(201);
    const over = await invite(u, admin, address());
    expect([over.status, over.body.code]).toEqual([429, 'tenant.invitations_too_many']);

    const full = await unit();
    const boss = await join(full, 'admin');
    await sql`INSERT INTO zv_invitations (email, role, token, created_at, expires_at, tenant_id)
              SELECT gen_random_uuid() || '@test.local', 'member', gen_random_uuid()::text,
                     now() - interval '2 hours', now() + interval '1 day', ${full.id}::uuid
                FROM generate_series(1, 100)`.execute(db);
    const res = await invite(full, boss, address());
    expect([res.status, res.body.code]).toEqual([409, 'tenant.invitations_full']);
  }, 30_000);

  it('without mail nothing is made, and a mail that fails leaves nothing waiting', async () => {
    const u = await unit();
    const admin = await join(u, 'admin');
    sendMail.mockImplementation(async () => {
      throw new Error('refused');
    });
    const failed = await invite(u, admin, address());
    expect([failed.status, failed.body.code]).toEqual([502, 'email_not_sent']);
    delete process.env.SMTP_HOST;
    emailInternals.resetSmtpCacheForTests();
    const none = await invite(u, admin, address());
    expect([none.status, none.body.code]).toEqual([409, 'email_not_configured']);
    const list = await call('GET', INVITES, { unit: u, as: admin });
    expect(list.body.invitations).toEqual([]);
  }, 30_000);

  it('is recorded in the unit, without an address', async () => {
    const u = await unit();
    const admin = await join(u, 'admin');
    const known = await createMemberSession(app, db);
    await invite(u, admin, known.email);
    await accept(mailed(), known, {});
    await call('PATCH', `${MEMBERS}/${known.userId}`, {
      unit: u,
      as: admin,
      body: { role: 'viewer' },
    });
    await call('DELETE', `${MEMBERS}/${known.userId}`, { unit: u, as: admin });
    await invite(u, admin, known.email);
    const { id } = (await call('GET', INVITES, { unit: u, as: admin })).body.invitations[0];
    await call('DELETE', `${INVITES}/${id}`, { unit: u, as: admin });
    await _settleAuditWrites();
    const rows = await asAuditOwner(
      db,
      async (o) =>
        (
          await sql<{ event_type: string; metadata: unknown }>`
          SELECT event_type, metadata FROM zv_audit_log WHERE tenant_id = ${u.id}::uuid
             AND event_type ~ '^(user.invited|invitation|tenant.member)' ORDER BY created_at`.execute(
            o,
          )
        ).rows,
    );
    expect(rows.map((r) => r.event_type)).toEqual([
      'user.invited',
      'tenant.member_added',
      'tenant.member_updated',
      'tenant.member_removed',
      'user.invited',
      'invitation.withdrawn',
    ]);
    expect(JSON.stringify(rows)).not.toContain('@');
  }, 30_000);
});
