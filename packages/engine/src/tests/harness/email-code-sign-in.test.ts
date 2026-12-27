/**
 * Signing in with an e-mailed code: off until turned on, for accounts that exist,
 * and never a way past the account's second factor. The rest of Better Auth's
 * plugin (resets, address changes) stays closed.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import type { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import { _settleAuditWrites } from '../../lib/audit.js';
import { _internalForTests as emailInternals } from '../../lib/email.js';
import { refreshServiceSettings } from '../../lib/service-settings.js';
import {
  asEveryTenant,
  createMemberSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';
import { enrollTotp } from '../../testing/step-up.js';

type Sent = { to: string; subject: string; html: string; text: string };
const sendMailMock = mock(async (_msg: Sent) => ({ messageId: 'msg-1' }));
mock.module('nodemailer', () => ({
  createTransport: () => ({ sendMail: sendMailMock, close: () => {} }),
}));

const d = harnessAvailable() ? describe : describe.skip;
const PASSWORD = 'HarnessMember123!';
const SEND = '/api/auth/email-otp/send-verification-otp';
const SIGN_IN = '/api/auth/sign-in/email-otp';

d('sign-in by an e-mailed code', () => {
  let app: Hono;
  let db: Database;
  const savedHost = process.env.SMTP_HOST;

  const turn = async (on: boolean) => {
    await db.deleteFrom('zv_settings').where('key', '=', 'email_code_sign_in').execute();
    if (on) {
      await db
        .insertInto('zv_settings')
        .values({ key: 'email_code_sign_in', value: true as never })
        .execute();
    }
    await refreshServiceSettings(db);
  };
  const post = (path: string, body: unknown, cookie = '') =>
    app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
  const code = async (res: Response) => ((await res.json()) as { code?: string }).code;
  const send = (email: string) => post(SEND, { email, type: 'sign-in' });
  const codeMailed = async (email: string) => {
    const find = () =>
      sendMailMock.mock.calls
        .map((c) => c[0])
        .findLast((m) => m.to === email && m.subject === 'Your sign-in code');
    for (let i = 0; i < 100 && !find(); i++) await Bun.sleep(10);
    return /^\d{6}$/m.exec(find()?.text ?? '')?.[0];
  };
  const member = async () => {
    const m = await createMemberSession(app, db);
    await db.updateTable('user').set({ emailVerified: true }).where('id', '=', m.userId).execute();
    return m;
  };
  const cookieOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0]!)
      .join('; ');

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    process.env.SMTP_HOST = '127.0.0.1';
    emailInternals.resetSmtpCacheForTests();
  });
  beforeEach(async () => {
    sendMailMock.mockClear();
    await turn(true);
  });
  afterAll(async () => {
    if (db) await turn(false);
    if (savedHost === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = savedHost;
    emailInternals.resetSmtpCacheForTests();
  });

  it('is off until an administrator turns it on, and says so to the sign-in page', async () => {
    const offered = async () =>
      (
        (await (await app.request('/api/settings/public')).json()) as {
          email_code_sign_in: boolean;
        }
      ).email_code_sign_in;
    expect(await offered()).toBe(true);
    await turn(false);
    expect(await offered()).toBe(false);
    for (const res of [
      await send('a@test.local'),
      await post(SIGN_IN, { email: 'a@test.local', otp: '123456' }),
    ]) {
      expect(res.status).toBe(403);
      expect(await code(res)).toBe('email_code_disabled');
    }
  });

  it('signs in once, is audited by its name, and proves no second factor', async () => {
    const { email, userId } = await member();
    expect((await send(email)).status).toBe(200);
    const otp = await codeMailed(email);
    expect(otp).toBeDefined();
    const res = await post(SIGN_IN, { email, otp });
    expect(res.status, await res.clone().text()).toBe(200);
    const cookie = cookieOf(res);
    expect((await app.request('/api/me', { headers: { cookie } })).status).toBe(200);
    const session = await app.request('/api/auth/get-session', { headers: { cookie } });
    expect(
      ((await session.json()) as { session: { secondFactor?: boolean } }).session.secondFactor,
    ).not.toBe(true);
    await _settleAuditWrites();
    const row = await asEveryTenant(db, (trx) =>
      trx
        .selectFrom('zv_audit_log')
        .select('metadata')
        .where('user_id', '=', userId)
        .where('event_type', '=', 'auth.login_success')
        .orderBy('created_at', 'desc')
        .executeTakeFirst(),
    );
    expect(row?.metadata).toMatchObject({ provider: 'email_code' });
    expect((await post(SIGN_IN, { email, otp })).status).toBe(400);
  });

  it("still asks for the account's own second factor", async () => {
    const { email, cookie } = await member();
    await enrollTotp((path, init) => app.request(path, init), cookie, PASSWORD);
    await send(email);
    const res = await post(SIGN_IN, { email, otp: await codeMailed(email) });
    expect(res.status).toBe(200);
    const me = await app.request('/api/me', { headers: { cookie: cookieOf(res) } });
    expect(me.status).toBe(403);
    expect(await code(me)).toBe('second_factor_required');
  });

  it('makes no account, and answers an unknown address the same', async () => {
    const email = `nobody-${crypto.randomUUID()}@test.local`;
    const unknown = await send(email);
    const known = await send((await member()).email);
    expect([unknown.status, await unknown.json()]).toEqual([known.status, await known.json()]);
    expect((await post(SIGN_IN, { email, otp: '000000' })).status).toBe(400);
    const made = await db.selectFrom('user').select('id').where('email', '=', email).execute();
    expect(made).toEqual([]);
  });

  it('sends five codes an hour to one address, known or not', async () => {
    for (const email of [(await member()).email, `nobody-${crypto.randomUUID()}@test.local`]) {
      for (let i = 0; i < 5; i++) expect((await send(email.toUpperCase())).status).toBe(200);
      const sixth = await send(email);
      expect(sixth.status).toBe(429);
      expect(Number(sixth.headers.get('retry-after'))).toBeGreaterThan(3500);
      expect(await code(sixth)).toBe('too_many_attempts');
    }
  });

  it('a code is guessed at no faster than a password', async () => {
    const { email } = await member();
    const answers: number[] = [];
    for (let i = 0; i < 6; i++) {
      answers.push((await post(SIGN_IN, { email, otp: 'abcdef' })).status);
    }
    expect(answers).toEqual([400, 400, 400, 400, 400, 429]);
  });

  it('nothing else of the plugin answers', async () => {
    const { email, cookie } = await member();
    for (const [path, body] of [
      [SEND, { email, type: 'forget-password' }],
      [SEND, { email, type: 'email-verification' }],
      ['/api/auth/email-otp/check-verification-otp', { email, type: 'sign-in', otp: '1' }],
      ['/api/auth/email-otp/verify-email', { email, otp: '1' }],
      ['/api/auth/email-otp/request-password-reset', { email }],
      ['/api/auth/forget-password/email-otp', { email }],
      ['/api/auth/email-otp/reset-password', { email, otp: '1', password: PASSWORD }],
      ['/api/auth/email-otp/request-email-change', { newEmail: 'x@test.local' }],
      ['/api/auth/email-otp/change-email', { newEmail: 'x@test.local', otp: '1' }],
    ] as const) {
      expect([path, (await post(path, body, cookie)).status]).toEqual([path, 404]);
    }
    await Bun.sleep(50);
    expect(await codeMailed(email)).toBeUndefined();
  });
});
