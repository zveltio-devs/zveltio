/**
 * What the engine writes to a person about their account: in whose language, in
 * whose words, and when a sign-in from another browser is mailed.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import type { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import { mailFactorChange, mailInBackground } from '../../lib/account-mail.js';
import { _internalForTests as emailInternals } from '../../lib/email.js';
import {
  createGodSession,
  createMemberSession,
  getTestApp,
  harnessAvailable,
  plantMagicLink,
} from '../../testing/app-harness.js';
import { getAuth } from '../../lib/auth.js';

type Sent = { to: string; subject: string; html: string; text: string };
const sendMailMock = mock(async (_msg: Sent) => ({ messageId: 'msg-1' }));
mock.module('nodemailer', () => ({
  createTransport: () => ({ sendMail: sendMailMock, close: () => {} }),
}));

const d = harnessAvailable() ? describe : describe.skip;
const PASSWORD = 'HarnessMember123!';
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/140.0 Safari/537.36';

d('account mails', () => {
  let app: Hono;
  let db: Database;
  let god: string;
  const savedHost = process.env.SMTP_HOST;
  const savedProxy = process.env.TRUSTED_PROXY;

  const settings = (values: Record<string, unknown>) =>
    app.request('/api/settings/bulk', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: JSON.stringify(values),
    });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const to = (email: string) =>
    sendMailMock.mock.calls.map((c) => c[0]).filter((m) => m.to === email);
  const mailTo = async (email: string): Promise<Sent> => {
    for (let i = 0; i < 100 && to(email).length === 0; i++) await Bun.sleep(10);
    const [mail] = to(email);
    if (!mail) throw new Error(`no mail sent to ${email}`);
    return mail;
  };
  const forget = () => sendMailMock.mockClear();
  const cookies = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0]!)
      .join('; ');
  const signIn = (email: string, agent: string, cookie = '') =>
    post(
      '/api/auth/sign-in/email',
      { email, password: PASSWORD },
      { 'User-Agent': agent, 'X-Forwarded-For': '203.0.113.7', ...(cookie ? { cookie } : {}) },
    );

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.TRUSTED_PROXY = 'true';
    emailInternals.resetSmtpCacheForTests();
  });
  beforeEach(forget);
  afterAll(async () => {
    if (savedProxy === undefined) delete process.env.TRUSTED_PROXY;
    else process.env.TRUSTED_PROXY = savedProxy;
    if (savedHost === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = savedHost;
    emailInternals.resetSmtpCacheForTests();
    await db
      ?.deleteFrom('zv_settings')
      .where('key', 'in', ['account_mail_texts', 'language'])
      .execute();
  });

  it("are in the account's language, else the instance's, else English", async () => {
    const { email, cookie } = await createMemberSession(app, db);
    // Its sign-in is told by mail too, in the background: let that one come first.
    expect((await mailTo(email)).subject).toStartWith('A new sign-in');
    forget();
    mailFactorChange(email, 'passkey_added');
    expect((await mailTo(email)).subject).toBe('Your sign-in methods changed');

    expect((await settings({ language: 'de-DE' })).status).toBe(200);
    forget();
    mailFactorChange(email, 'passkey_added');
    expect((await mailTo(email)).text).toContain('Ihrem Konto wurde ein Passkey hinzugefügt.');

    expect((await post('/api/auth/update-user', { language: 'ro' }, { cookie })).status).toBe(200);
    forget();
    mailFactorChange(email, 'passkey_added');
    expect((await mailTo(email)).text).toContain('a fost adăugată la contul tău');

    expect((await post('/api/auth/update-user', { language: 'xx' }, { cookie })).status).toBe(400);
  });

  it("an invitation's language is then the account's", async () => {
    const email = `mail-inv-${crypto.randomUUID()}@test.local`;
    const res = await post(
      '/api/users/invite',
      { email, role: 'member', language: 'ro' },
      { cookie: god },
    );
    expect(res.status).toBe(201);
    expect((await mailTo(email)).subject).toStartWith('Ai fost invitat în ');
    const { invite_url } = (await res.json()) as { invite_url: string };
    const token = new URL(invite_url).searchParams.get('token');
    const accepted = await post('/api/invitations/accept', { token, password: PASSWORD });
    expect(accepted.status, await accepted.clone().text()).toBe(201);
    const row = await db
      .selectFrom('user')
      .select('language')
      .where('email', '=', email)
      .executeTakeFirst();
    expect(row?.language).toBe('ro');
  });

  it('say what an administrator wrote, and refuse a text without its link', async () => {
    const custom = (body: string) =>
      settings({ account_mail_texts: { reset_password: { en: { subject: 'Key', body } } } });
    expect((await custom('no link')).status).toBe(400);
    expect((await custom('Come in: {link}')).status).toBe(200);
    mailInBackground('reset_password', 'custom@test.local', { link: 'https://x.test/' });
    const mail = await mailTo('custom@test.local');
    // The instance speaks German by now, and only the English was replaced.
    expect(mail.subject).toBe('Passwort zurücksetzen');
    expect((await settings({ language: 'en' })).status).toBe(200);
    forget();
    mailInBackground('reset_password', 'custom@test.local', { link: 'https://x.test/' });
    expect(await mailTo('custom@test.local')).toMatchObject({
      subject: 'Key',
      text: 'Come in: https://x.test/',
    });

    const list = await app.request('/api/settings/account-mails', { headers: { cookie: god } });
    const { mails } = (await list.json()) as { mails: { id: string; required: string[] }[] };
    expect(mails.find((m) => m.id === 'reset_password')?.required).toEqual(['link']);
    const { cookie } = await createMemberSession(app, db);
    expect((await app.request('/api/settings/account-mails', { headers: { cookie } })).status).toBe(
      403,
    );
  });

  it('tell the owner of a sign-in from another browser, once, and not of the first', async () => {
    const { email, userId } = await createMemberSession(app, db);
    // As every account before migration 163: none learned yet.
    await db.updateTable('user').set({ browserSeen: null }).where('id', '=', userId).execute();
    await Bun.sleep(50);
    forget();
    expect((await signIn(email, CHROME)).status).toBe(200);
    await Bun.sleep(50);
    expect(to(email)).toEqual([]);

    const elsewhere = await signIn(email, FIREFOX);
    expect(elsewhere.status).toBe(200);
    const mail = await mailTo(email);
    expect(mail.subject).toStartWith('A new sign-in to ');
    expect(mail.text).toContain('Browser: Firefox · Linux');

    forget();
    expect((await signIn(email, FIREFOX, cookies(elsewhere))).status).toBe(200);
    // A program without cookies is known by where it signed in from before.
    expect((await signIn(email, FIREFOX)).status).toBe(200);
    // A wrong password tells nobody.
    expect(
      (
        await post(
          '/api/auth/sign-in/email',
          { email, password: 'wrong' },
          { 'User-Agent': CHROME },
        )
      ).status,
    ).toBe(401);
    await Bun.sleep(50);
    expect(to(email)).toEqual([]);

    const url = await plantMagicLink(await getAuth().$context, email);
    await db.updateTable('user').set({ emailVerified: true }).where('id', '=', userId).execute();
    const byLink = await app.request(url.pathname + url.search, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0) Version/19.0 Safari/604.1',
      },
    });
    expect(byLink.status).toBe(200);
    expect((await mailTo(email)).text).toContain('Browser: Safari · iOS');
  });
});
