/**
 * Every door that sets a password asks the same policy
 * (lib/security/password-policy.ts), the ones that never leave the process
 * included, and a refusal changes nothing.
 */

import { beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { getAuth } from '../../lib/auth.js';
import { createFirstAdmin } from '../../lib/first-admin.js';
import {
  createGodSession,
  createMemberSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const PASSWORD = 'Plum-4821-orchard';
const COMMON = 'Password2026!';

d('a password too easy to guess is refused wherever one is set', () => {
  let app: Hono;
  let db: Database;
  beforeAll(async () => {
    ({ app, db } = await getTestApp());
  });

  const post = async (path: string, body: unknown, cookie = '') => {
    const res = await app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const signsIn = async (email: string, password: string) =>
    (await post('/api/auth/sign-in/email', { email, password })).status;
  const accounts = async (email: string) =>
    (await sql`SELECT 1 FROM "user" WHERE email = ${email}`.execute(db)).rows.length;
  const address = () => `door-${crypto.randomUUID()}@test.local`;

  it('sign-up', async () => {
    const email = address();
    const { status, body } = await post('/api/auth/sign-up/email', {
      email,
      password: COMMON,
      name: 'x',
    });
    expect([status, body.code]).toEqual([400, 'password_too_common']);
    const short = await post('/api/auth/sign-up/email', { email, password: 'Kx-48-pq', name: 'x' });
    expect([short.status, short.body.code]).toEqual([400, 'PASSWORD_TOO_SHORT']);
    expect(await accounts(email)).toBe(0);
  });

  it('a change, which knows whose account it is', async () => {
    const { email, cookie, userId } = await createMemberSession(app, db);
    await sql`UPDATE "user" SET name = 'Smaranda Vasilescu' WHERE id = ${userId}`.execute(db);
    const change = (newPassword: string) =>
      post('/api/auth/change-password', { currentPassword: PASSWORD, newPassword }, cookie);
    expect((await change(COMMON)).body.code).toBe('password_too_common');
    expect((await change('SmarandaVasilescu1')).body.code).toBe('password_too_personal');
    expect(await signsIn(email, PASSWORD)).toBe(200);
  });

  it('a reset, which then keeps the API keys and the link', async () => {
    const { email, userId } = await createMemberSession(app, db);
    const ctx = await getAuth().$context;
    const token = crypto.randomUUID();
    await ctx.internalAdapter.createVerificationValue({
      identifier: `reset-password:${token}`,
      value: userId,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const revoked = async () =>
      (
        await sql`SELECT 1 FROM zv_audit_log WHERE event_type = 'api_key.revoked'
                    AND resource_id = ${userId}`.execute(db)
      ).rows.length;
    const reset = (newPassword: string) => post('/api/auth/reset-password', { token, newPassword });
    expect((await reset(COMMON)).body.code).toBe('password_too_common');
    expect((await reset('short')).body.code).toBe('PASSWORD_TOO_SHORT');
    expect(await revoked()).toBe(0);
    expect(await signsIn(email, PASSWORD)).toBe(200);
    expect((await reset('Quince-4821-orchard')).status).toBe(200);
    expect(await signsIn(email, 'Quince-4821-orchard')).toBe(200);
  });

  it('an invitation, which stays open', async () => {
    const god = await createGodSession(app, db);
    const email = address();
    const invited = await post('/api/users/invite', { email, role: 'member' }, god);
    const token = new URL(String(invited.body.invite_url)).searchParams.get('token');
    const accept = (password: string) => post('/api/invitations/accept', { token, password });
    const refused = await accept(COMMON);
    expect([refused.status, refused.body.code]).toEqual([400, 'password_too_common']);
    expect(await accounts(email)).toBe(0);
    expect((await accept(PASSWORD)).status).toBe(201);
  });

  it('the first administrator', async () => {
    const god = (await sql<{ id: string }>`SELECT id FROM "user" WHERE role = 'god'`.execute(db))
      .rows[0]?.id;
    await sql`UPDATE "user" SET role = 'member' WHERE role = 'god'`.execute(db);
    const email = address();
    try {
      await expect(createFirstAdmin(db, { email, password: COMMON })).rejects.toThrow(
        /first ones tried/,
      );
      expect(await accounts(email)).toBe(0);
    } finally {
      if (god) await sql`UPDATE "user" SET role = 'god' WHERE id = ${god}`.execute(db);
    }
  });

  it('never at sign-in: a password older than the policy still opens its account', async () => {
    const { email, userId } = await createMemberSession(app, db);
    const old = await Bun.password.hash('old1234', {
      algorithm: 'argon2id',
      memoryCost: 4096,
      timeCost: 3,
    });
    await sql`UPDATE account SET password = ${old} WHERE "userId" = ${userId}`.execute(db);
    expect(await signsIn(email, 'old1234')).toBe(200);
  });
});
