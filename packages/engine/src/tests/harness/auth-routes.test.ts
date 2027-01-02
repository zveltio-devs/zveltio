/**
 * Phase A coverage — routes/auth.ts: the /api/me profile endpoints and the
 * /api/invitations invite-metadata + accept flow. Seeds invitation rows
 * directly (the admin invite-create side lives in users.ts) and drives the
 * public accept path. In-process + DB, no external service.
 */

import { sql } from 'kysely';
import { hashInvitationToken } from '../../lib/security/index.js';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import {
  DEFAULT_TENANT_ID,
  getEnforcer,
  invalidateUserPermCache,
} from '../../lib/tenancy/index.js';
import {
  createGodSession,
  createMemberSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = Date.now();
const VALID_TOKEN = `harness-invite-valid-${STAMP}-aaaaaaaaaaaa`;
const EXPIRED_TOKEN = `harness-invite-expired-${STAMP}-bbbbbbbbbb`;
const USED_TOKEN = `harness-invite-used-${STAMP}-cccccccccccc`;
const ACCEPT_TOKEN = `harness-invite-accept-${STAMP}-dddddddddd`;

d('auth + invitation routes (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    const hour = 3_600_000;
    const god = sql<string>`(SELECT id FROM "user" WHERE role = 'god' LIMIT 1)`;
    await db
      .insertInto('zv_invitations')
      .values([
        {
          email: `invitee-${STAMP}@test.invalid`,
          name: 'Invitee',
          role: 'member',
          token: hashInvitationToken(VALID_TOKEN),
          invited_by: god,
          expires_at: new Date(Date.now() + hour),
          tenant_id: DEFAULT_TENANT_ID,
        },
        {
          email: `expired-${STAMP}@test.invalid`,
          role: 'member',
          token: hashInvitationToken(EXPIRED_TOKEN),
          invited_by: god,
          expires_at: new Date(Date.now() - hour),
          tenant_id: DEFAULT_TENANT_ID,
        },
        {
          email: `used-${STAMP}@test.invalid`,
          role: 'member',
          token: hashInvitationToken(USED_TOKEN),
          invited_by: god,
          expires_at: new Date(Date.now() + hour),
          tenant_id: DEFAULT_TENANT_ID,
          accepted_at: new Date(),
        },
        {
          email: `accept-${STAMP}@test.invalid`,
          name: 'Accepted',
          role: 'member',
          token: hashInvitationToken(ACCEPT_TOKEN),
          invited_by: god,
          expires_at: new Date(Date.now() + hour),
          tenant_id: DEFAULT_TENANT_ID,
        },
      ] as never)
      .execute();
  });

  afterAll(async () => {
    if (!db) return;
    await db
      .deleteFrom('zv_invitations')
      .where(
        'token',
        'in',
        [VALID_TOKEN, EXPIRED_TOKEN, USED_TOKEN, ACCEPT_TOKEN].map(hashInvitationToken),
      )
      .execute()
      .catch(() => {});
  });

  it('GET /api/me → 401 anonymous, 200 with a session', async () => {
    expect((await app.request('/api/me')).status).toBe(401);
    const authed = await app.request('/api/me', { headers: { cookie } });
    expect(authed.status).toBe(200);
  });

  // The client portal's route guard reads roles from here. `user.role` is only
  // `god` or `member`; a Casbin role like `employee` must arrive in `roles`,
  // because nothing else a signed-in non-admin can call exposes it.
  it("GET /api/me carries the caller's Casbin roles", async () => {
    const member = await createMemberSession(app, db, { role: 'member', grants: [] });
    const e = await getEnforcer();
    await e.addRoleForUser(member.userId, 'employee', '*');
    await invalidateUserPermCache(member.userId);
    try {
      const res = await app.request('/api/me', { headers: { cookie: member.cookie } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { user: { role: string; roles: string[] } };
      expect(body.user.role).toBe('member');
      expect(body.user.roles).toContain('employee');
    } finally {
      await e.deleteRoleForUser(member.userId, 'employee', '*');
      await invalidateUserPermCache(member.userId);
    }
  });

  it("GET /api/me/export answers the caller's own data only, 401 anonymous", async () => {
    expect((await app.request('/api/me/export')).status).toBe(401);
    const member = await createMemberSession(app, db, { role: 'member', grants: [] });
    const res = await app.request('/api/me/export', { headers: { cookie: member.cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      exported_at: string;
      profile: { id: string };
      audit_log: unknown[];
      notifications: unknown[];
      api_keys: unknown[];
      approval_requests: unknown[];
    };
    expect(body.profile.id).toBe(member.userId);
    for (const k of ['audit_log', 'notifications', 'api_keys', 'approval_requests'] as const)
      expect(Array.isArray(body[k])).toBe(true);
  });

  it('PATCH /api/me updates the profile (authed), 401 anonymous', async () => {
    const anon = await app.request('/api/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'x' }),
    });
    expect(anon.status).toBe(401);
    const res = await app.request('/api/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ name: `God ${STAMP}` }),
    });
    expect(res.status).toBe(200);
  });

  it('GET /api/invitations/:token → 200 for a valid invite', async () => {
    const res = await app.request(`/api/invitations/${VALID_TOKEN}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { email: string; role: string };
    expect(body.role).toBe('member');
  });

  it('GET /api/invitations/:token → 404 unknown, 410 used, 410 expired', async () => {
    expect((await app.request(`/api/invitations/nope-${STAMP}-xxxxxxxxxxxxxxxx`)).status).toBe(404);
    expect((await app.request(`/api/invitations/${USED_TOKEN}`)).status).toBe(410);
    expect((await app.request(`/api/invitations/${EXPIRED_TOKEN}`)).status).toBe(410);
  });

  it('POST /api/invitations/accept → 404 for an unknown token', async () => {
    const res = await app.request('/api/invitations/accept', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: `missing-${STAMP}-xxxxxxxxxxxxxxxx`,
        password: 'Harness-4821-pw',
      }),
    });
    expect(res.status).toBe(404);
  });

  it('POST /api/invitations/accept → 410 for an expired invite, and creates no account', async () => {
    const res = await app.request('/api/invitations/accept', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: EXPIRED_TOKEN, password: 'Harness-4821-pw' }),
    });
    expect(res.status).toBe(410);
    const user = await db
      .selectFrom('user')
      .select('id')
      .where('email', '=', `expired-${STAMP}@test.invalid`)
      .executeTakeFirst();
    expect(user).toBeUndefined();
  });

  it('POST /api/invitations/accept provisions the user for a valid invite', async () => {
    const res = await app.request('/api/invitations/accept', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: ACCEPT_TOKEN,
        password: 'Harness-4821-pw',
        name: 'Accepted',
      }),
    });
    expect([200, 201]).toContain(res.status);
    // The invite is now consumed → a second accept is 410.
    const again = await app.request('/api/invitations/accept', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: ACCEPT_TOKEN, password: 'Harness-4821-pw' }),
    });
    expect(again.status).toBe(410);
  });
});
