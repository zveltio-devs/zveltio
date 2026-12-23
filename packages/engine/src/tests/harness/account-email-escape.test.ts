/**
 * Account emails carry a user's name as text, never as markup.
 *
 * Sign-up accepts any string as a name, and the reset and verification mails
 * put it into their HTML as it was: on an instance with open registration,
 * anyone could plant a link (`<a href="https://evil.example">`) in an email
 * sent from the instance's own domain to their own address — or, by naming
 * the account after a victim's address and asking for a reset, make the
 * instance mail them whatever markup they chose. Each mail here goes through
 * the endpoint that really sends it.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import type { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import { _internalForTests as authTesting, getAuth, initAuth } from '../../lib/auth.js';
import { _internalForTests as emailInternals } from '../../lib/email.js';
import { mailFactorChange } from '../../lib/step-up.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

type Sent = { to: string; subject: string; html: string; text?: string };
const sendMailMock = mock(async (_msg: Sent) => ({ messageId: 'msg-1' }));
mock.module('nodemailer', () => ({
  createTransport: () => ({ sendMail: sendMailMock, close: () => {} }),
}));

const EVIL = '<a href="https://evil.example">Click</a>';
const ESCAPED = '&lt;a href=&quot;https://evil.example&quot;&gt;Click&lt;/a&gt;';

function htmlTo(email: string): string {
  const msg = sendMailMock.mock.calls.map((c) => c[0]).find((m) => m.to === email);
  if (!msg) throw new Error(`no mail sent to ${email}`);
  return msg.html;
}

/** Security mails greet by the address: the name is the attacker's text. */
function expectNoName(html: string, email: string) {
  expect(html).not.toContain('evil.example');
  expect(html).toContain(`Hi ${email},`);
}

function expectEscaped(html: string) {
  expect(html).not.toContain('evil.example">');
  expect(html).toContain(ESCAPED);
}

d('account emails escape user-controlled values', () => {
  let app: Hono;
  let db: Database;
  let mailingAuth: NonNullable<Awaited<ReturnType<typeof initAuth>>>;
  let appAuth: ReturnType<typeof getAuth>;
  let savedHost: string | undefined;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    savedHost = process.env.SMTP_HOST;
    appAuth = getAuth();
    // Mail configured is what wires the reset and verification senders.
    process.env.SMTP_HOST = '127.0.0.1';
    emailInternals.resetSmtpCacheForTests();
    const auth = await initAuth(db);
    if (!auth) throw new Error('initAuth returned no instance');
    mailingAuth = auth;
    // The app keeps its own instance; this one only sends mail.
    authTesting.setAuthForTests(appAuth);
  });

  afterAll(() => {
    if (savedHost === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = savedHost;
    emailInternals.resetSmtpCacheForTests();
  });

  beforeEach(() => sendMailMock.mockClear());

  async function signUpEvil(): Promise<string> {
    const email = `esc-${Date.now()}-${Math.floor(Math.random() * 1e6)}@test.local`;
    const res = await app.request('/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'Test12345', name: EVIL }),
    });
    expect([200, 201]).toContain(res.status);
    return email;
  }

  async function post(path: string, body: unknown) {
    const { baseURL } = await mailingAuth.$context;
    const res = await mailingAuth.handler(
      new Request(`${baseURL}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
    expect(res.status).toBe(200);
  }

  it('password reset', async () => {
    const email = await signUpEvil();
    await post('/request-password-reset', { email, redirectTo: '/reset' });
    expectNoName(htmlTo(email), email);
  });

  it('email verification', async () => {
    const email = await signUpEvil();
    await post('/send-verification-email', { email });
    expectNoName(htmlTo(email), email);
  });

  it('invitation', async () => {
    process.env.SMTP_HOST = '127.0.0.1';
    const cookie = await createGodSession(app, db);
    sendMailMock.mockClear();
    const email = `esc-inv-${Date.now()}-${Math.floor(Math.random() * 1e6)}@test.local`;
    const res = await app.request('/api/users/invite', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ email, name: EVIL, role: 'member' }),
    });
    expect(res.status).toBe(201);
    expectEscaped(htmlTo(email));
  });

  it('sign-in factor change', async () => {
    process.env.SMTP_HOST = '127.0.0.1';
    mailFactorChange('factor@test.local', EVIL);
    // Fire and forget: wait for the send to reach the transport.
    for (let i = 0; i < 100 && sendMailMock.mock.calls.length === 0; i++) await Bun.sleep(10);
    expectEscaped(htmlTo('factor@test.local'));
  });
});
