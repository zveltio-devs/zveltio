/**
 * Password reset, address verification and sign-in links follow the mail server
 * in force, not the one the engine booted with: they existed only with
 * `SMTP_HOST` set at boot, so a server saved in Settings never sent them.
 * Everything goes through the app the engine serves, booted without one.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import { createServer, type Server } from 'node:net';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import Mailer from 'nodemailer/lib/mailer';
import SMTPPool from 'nodemailer/lib/smtp-pool';
import type { Database } from '../../db/index.js';
import { _internalForTests as emailInternals, setSmtpSettings } from '../../lib/email.js';
import {
  createGodSession,
  createMemberSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';
import { type SeenMail, smtpListener } from '../../testing/smtp-listener.js';

// Other files of the run mock nodemailer, and a module mock outlives its file:
// put the real pooled transport back.
mock.module('nodemailer', () => ({
  createTransport: (options: SMTPPool.Options) => new Mailer(new SMTPPool(options)),
}));

const d = harnessAvailable() ? describe : describe.skip;
const RESET = '/request-password-reset';
const VERIFY = '/send-verification-email';
const LINK = '/sign-in/magic-link';

d('account mails follow the mail server in force', () => {
  let app: Hono;
  let db: Database;
  let god: string;
  let server: Server;
  /** Accepts a connection and never says a word. */
  let mute: Server;
  let port: number;
  const seen: SeenMail[] = [];
  const savedHost = process.env.SMTP_HOST;

  beforeAll(async () => {
    delete process.env.SMTP_HOST;
    emailInternals.resetSmtpCacheForTests();
    setSmtpSettings(null);
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    ({ server, port } = await smtpListener(seen));
    mute = createServer((socket) => void socket.on('error', () => {}));
    await new Promise<void>((resolve) => mute.listen(0, '127.0.0.1', resolve));
  });

  beforeEach(() => {
    seen.length = 0;
  });

  afterAll(async () => {
    if (savedHost !== undefined) process.env.SMTP_HOST = savedHost;
    emailInternals.resetSmtpCacheForTests();
    setSmtpSettings(null);
    server?.close();
    mute?.close();
    await db?.deleteFrom('zv_settings').where('key', 'like', 'smtp\\_%').execute();
  });

  const mailServer = async (values: Record<string, unknown>) => {
    const res = await app.request('/api/settings/bulk', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: JSON.stringify(values),
    });
    expect(res.status).toBe(200);
  };
  const mailOn = (at = port) => mailServer({ smtp_host: '127.0.0.1', smtp_port: at });
  const mailOff = () => mailServer({ smtp_host: '' });

  const post = async (path: string, body: unknown, cookie = '') => {
    const start = performance.now();
    const res = await app.request(`/api/auth${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify(body),
    });
    const { traceId: _, ...answer } = (await res.json()) as Record<string, unknown>;
    return { status: res.status, answer, ms: performance.now() - start };
  };
  const unknown = () => `nobody-${crypto.randomUUID()}@test.local`;
  const member = async () => {
    const m = await createMemberSession(app, db);
    await sql`UPDATE "user" SET "emailVerified" = false WHERE id = ${m.userId}`.execute(db);
    return m;
  };
  const verified = async (userId: string) =>
    (
      await sql<{
        v: boolean;
      }>`SELECT "emailVerified" AS v FROM "user" WHERE id = ${userId}`.execute(db)
    ).rows[0]?.v;
  const users = async (email: string) =>
    (await sql`SELECT 1 FROM "user" WHERE email = ${email}`.execute(db)).rows.length;
  /** The link in the mail `email` got. */
  const linkTo = async (email: string) => {
    // The new-browser mail may be there too: the fixture signs in without its cookies.
    const find = () => seen.find((m) => m.to === `<${email}>` && m.data.includes('/api/auth/'));
    for (let i = 0; i < 200 && !find(); i++) await Bun.sleep(10);
    const mail = find();
    if (!mail) throw new Error('no mail arrived');
    const text = mail.data
      .replace(/=\n/g, '')
      .replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
    const url = /http\S+?\/api\/auth\/[^\s"<]+/.exec(text)?.[0];
    if (!url) throw new Error(`no link in: ${text}`);
    return new URL(url);
  };
  const open = (url: URL, cookie = '') =>
    app.request(url.pathname + url.search, { headers: { cookie } });
  const sessionCookie = (res: Response) => res.headers.get('set-cookie') ?? '';

  it('without a mail server all three refuse alike, whoever the address is', async () => {
    const { email, cookie, userId } = await member();
    const before = await sql`SELECT count(*) AS n FROM verification`.execute(db);
    for (const path of [RESET, VERIFY, LINK]) {
      for (const [address, as] of [
        [email, ''],
        [unknown(), ''],
        [email, cookie],
      ] as const) {
        const { status, answer } = await post(path, { email: address }, as);
        expect([path, status, answer]).toEqual([
          path,
          503,
          {
            type: 'about:blank',
            title: 'Service Unavailable',
            status: 503,
            code: 'email_not_configured',
            detail: 'This instance has no mail server configured, so it cannot send this mail.',
            instance: `/api/auth${path}`,
          },
        ]);
      }
    }
    expect((await sql`SELECT count(*) AS n FROM verification`.execute(db)).rows).toEqual(
      before.rows,
    );
    expect(await verified(userId)).toBe(false);
  });

  it('a server saved in Settings sends each of them, and the links work', async () => {
    await mailOn();
    const { email, cookie, userId } = await member();

    // An address is not changed by mail: the sender being there does not open that.
    expect((await post('/change-email', { newEmail: unknown() }, cookie)).status).toBe(400);

    expect((await post(VERIFY, { email })).status).toBe(200);
    // It counts where the account is signed in (squatted-address.test.ts).
    expect((await open(await linkTo(email), cookie)).status).toBeLessThan(400);
    expect(await verified(userId)).toBe(true);

    seen.length = 0;
    expect((await post(LINK, { email })).status).toBe(200);
    expect(sessionCookie(await open(await linkTo(email)))).toContain('session_token');

    seen.length = 0;
    expect((await post(RESET, { email, redirectTo: '/auth/reset-password' })).status).toBe(200);
    const back = await open(await linkTo(email));
    const token = new URL(back.headers.get('location') ?? '', 'http://_').searchParams.get('token');
    expect((await post('/reset-password', { token, newPassword: 'FromTheMail123!' })).status).toBe(
      200,
    );
    // The reset ended the session the account had.
    expect((await app.request('/api/me', { headers: { cookie } })).status).toBe(401);
    expect((await post('/sign-in/email', { email, password: 'FromTheMail123!' })).status).toBe(200);
  });

  it('an unknown address gets the same answers, and a sign-in link makes no account', async () => {
    await mailOn();
    const { email } = await member();
    const nobody = unknown();
    for (const path of [RESET, VERIFY, LINK]) {
      const [a, b] = [await post(path, { email }), await post(path, { email: nobody })];
      expect([path, b.status, b.answer]).toEqual([path, 200, a.answer]);
    }
    // The sign-in link is the only mail an address without an account gets.
    const link = await linkTo(nobody);
    expect(link.pathname).toBe('/api/auth/magic-link/verify');
    expect(seen.filter((m) => m.to === `<${nobody}>`)).toHaveLength(1);
    const res = await open(link);
    expect(res.headers.get('location')).toContain('error=new_user_signup_disabled');
    expect(sessionCookie(res)).not.toContain('session_token');
    expect(await users(nobody)).toBe(0);
  });

  it('a sign-up sends no mail by itself', async () => {
    await mailOn();
    const email = unknown();
    const res = await post('/sign-up/email', { email, password: 'SignUp12345!', name: 'New' });
    expect(res.status).toBe(200);
    await Bun.sleep(200);
    expect(seen).toEqual([]);
  });

  it('a link sent before the server was removed still works', async () => {
    await mailOn();
    const { email, cookie, userId } = await member();
    await post(VERIFY, { email });
    const verify = await linkTo(email);
    seen.length = 0;
    await post(LINK, { email });
    const signIn = await linkTo(email);
    seen.length = 0;
    await post(RESET, { email, redirectTo: '/auth/reset-password' });
    const reset = await linkTo(email);

    await mailOff();
    expect((await post(LINK, { email })).answer.code).toBe('email_not_configured');
    await open(verify, cookie);
    expect(await verified(userId)).toBe(true);
    expect(sessionCookie(await open(signIn))).toContain('session_token');
    const token = new URL(
      (await open(reset)).headers.get('location') ?? '',
      'http://_',
    ).searchParams.get('token');
    expect((await post('/reset-password', { token, newPassword: 'AfterMailOff123!' })).status).toBe(
      200,
    );
  });

  it('a mail server that hangs or refuses does not tell a known address from an unknown one', async () => {
    const { email } = await member();
    for (const at of [(mute.address() as { port: number }).port, 1]) {
      await mailOn(at);
      for (const path of [RESET, VERIFY]) {
        const [a, b] = [await post(path, { email }), await post(path, { email: unknown() })];
        expect([path, at, a.status, a.answer]).toEqual([path, at, 200, b.answer]);
        expect(Math.abs(a.ms - b.ms)).toBeLessThan(1000);
      }
    }
    // The link goes to any address, so its failure is told, and is the same for both.
    const [a, b] = [await post(LINK, { email }), await post(LINK, { email: unknown() })];
    expect([a.status, b.status]).toEqual([500, 500]);
    expect(a.answer).toEqual(b.answer);
  });
});
