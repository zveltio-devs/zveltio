/**
 * The mail server saved in Settings sends the mail (`lib/mail-settings.ts`):
 * the `smtp_*` rows were saved and nothing read them. A real SMTP listener
 * stands behind it, so what is checked is what reached the wire.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test';
import type { Server } from 'node:net';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import Mailer from 'nodemailer/lib/mailer';
import SMTPPool from 'nodemailer/lib/smtp-pool';
import type { Database } from '../../db/index.js';
import { decryptField, isEncryptedValue } from '../../lib/data/index.js';
import { _internalForTests as emailInternals, setSmtpSettings } from '../../lib/email.js';
import { refreshMailSettings, SMTP_PASS_AAD } from '../../lib/mail-settings.js';
import { rotateKeys } from '../../lib/rotate-keys.js';
import { fieldKeyId } from '../../lib/security/index.js';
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
const KEYS = ['smtp_host', 'smtp_port', 'smtp_secure', 'smtp_user', 'smtp_pass', 'smtp_from'];

d('mail server saved in Settings', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;
  let server: Server;
  let port: number;
  const seen: SeenMail[] = [];
  const savedHost = process.env.SMTP_HOST;

  beforeAll(async () => {
    delete process.env.SMTP_HOST;
    emailInternals.resetSmtpCacheForTests();
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    ({ server, port } = await smtpListener(seen));
  });

  afterEach(async () => {
    delete process.env.SMTP_HOST;
    seen.length = 0;
  });

  afterAll(async () => {
    if (savedHost !== undefined) process.env.SMTP_HOST = savedHost;
    emailInternals.resetSmtpCacheForTests();
    setSmtpSettings(null);
    server?.close();
    await db
      ?.deleteFrom('zv_settings')
      .where('key', 'in', KEYS)
      .execute()
      .catch(() => {});
  });

  const save = (values: Record<string, unknown>) =>
    app.request('/api/settings/bulk', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify(values),
    });
  const source = async () =>
    (
      (await (await app.request('/api/settings/email', { headers: { cookie } })).json()) as {
        source: string | null;
      }
    ).source;
  const storedPass = async () =>
    (await sql<{ v: string }>`SELECT value #>> '{}' AS v FROM zv_settings WHERE key = 'smtp_pass'`
      .execute(db)
      .then((r) => r.rows[0]?.v)) as string;
  const invite = async () => {
    const email = `mail-${crypto.randomUUID()}@test.local`;
    const res = await app.request('/api/users/invite', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ email, name: 'Invitee', role: 'member' }),
    });
    expect(res.status).toBe(201);
    return { email, sent: ((await res.json()) as { email_sent: boolean }).email_sent };
  };

  it('sends an invitation through it at once, and keeps its password sealed', async () => {
    expect(await source()).toBeNull();
    const res = await save({
      smtp_host: '127.0.0.1',
      smtp_port: port,
      smtp_secure: false,
      smtp_user: 'mailer',
      smtp_pass: 'p4ss word',
      smtp_from: 'office@test.local',
    });
    expect(res.status).toBe(200);
    expect(await source()).toBe('settings');

    const { email, sent } = await invite();
    expect(sent).toBe(true);
    const mail = seen.find((m) => m.to === `<${email}>`);
    expect(mail).toMatchObject({
      auth: '\0mailer\0p4ss word',
      from: '<office@test.local>',
      to: `<${email}>`,
    });

    const stored = await storedPass();
    expect(isEncryptedValue(stored)).toBe(true);
    expect(await decryptField(stored, SMTP_PASS_AAD)).toBe('p4ss word');
  });

  it('a form saved with the masked password keeps the password', async () => {
    expect((await save({ smtp_host: '127.0.0.1', smtp_pass: '********' })).status).toBe(200);
    expect(await decryptField(await storedPass(), SMTP_PASS_AAD)).toBe('p4ss word');
  });

  const tryIt = (as = cookie) =>
    app.request('/api/settings/email/test', { method: 'POST', headers: { cookie: as } });

  it('a test message goes to the administrator who asks for it', async () => {
    const me = await sql<{ email: string }>`
      SELECT u.email FROM "user" u JOIN session s ON s."userId" = u.id
       WHERE ${cookie} LIKE '%' || s.token || '%'`.execute(db);
    const res = await tryIt();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sent_to: me.rows[0]!.email, source: 'settings' });
    expect(seen.map((m) => m.to)).toEqual([`<${me.rows[0]!.email}>`]);

    const { cookie: member, email } = await createMemberSession(app, db);
    expect((await tryIt(member)).status).toBe(403);
    // The member's own sign-in may be mailed about; a test message is not sent.
    expect(seen.filter((m) => m.to !== `<${email}>`)).toHaveLength(1);
  });

  it("another instance's change arrives with the next load", async () => {
    await sql`UPDATE zv_settings SET value = '"renamed@test.local"'::jsonb WHERE key = 'smtp_from'`.execute(
      db,
    );
    await refreshMailSettings(db);
    const { email } = await invite();
    expect(seen.find((m) => m.to === `<${email}>`)?.from).toBe('<renamed@test.local>');
  });

  it('with TLS asked for, nothing is sent in the clear', async () => {
    expect((await save({ smtp_secure: true })).status).toBe(200);
    const { sent } = await invite();
    expect(sent).toBe(false);
    const refused = await tryIt();
    expect(refused.status).toBe(502);
    const { code, detail } = (await refused.json()) as { code: string; detail: string };
    expect(code).toBe('email_test_failed');
    // What the server said, not a sentence of ours.
    expect(detail).toContain('502 not here');
    expect(seen).toEqual([]);
    expect((await save({ smtp_secure: false })).status).toBe(200);
  });

  it("the environment's server wins whole", async () => {
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = '1';
    try {
      expect(await source()).toBe('environment');
      const { sent } = await invite();
      expect(sent).toBe(false);
      expect(seen).toEqual([]);
    } finally {
      delete process.env.SMTP_PORT;
    }
  });

  it('refuses a value the transport cannot use, and a key nothing reads', async () => {
    for (const bad of [{ smtp_port: 0 }, { smtp_port: '587' }, { smtp_secure: 'yes' }]) {
      expect((await save(bad)).status).toBe(400);
    }
    expect((await save({ smtp_host: 5 })).status).toBe(400);
    expect((await save({ smtp_from_name: 'Office' })).status).toBe(400);
  });

  it('rotate-keys rewrites the password under the current key', async () => {
    const [savedList, k0] = [process.env.FIELD_ENCRYPTION_KEYS, process.env.FIELD_ENCRYPTION_KEY!];
    const k1 = 'ab'.repeat(32);
    process.env.FIELD_ENCRYPTION_KEYS = `${k1},${k0}`;
    try {
      await rotateKeys(db);
      const stored = await storedPass();
      expect(stored.startsWith(`enc:v2:${fieldKeyId(k1)}:`)).toBe(true);
      expect(await decryptField(stored, SMTP_PASS_AAD)).toBe('p4ss word');
    } finally {
      // Back under the key the other files of this run hold.
      process.env.FIELD_ENCRYPTION_KEYS = `${k0},${k1}`;
      await rotateKeys(db);
      if (savedList === undefined) delete process.env.FIELD_ENCRYPTION_KEYS;
      else process.env.FIELD_ENCRYPTION_KEYS = savedList;
    }
  });

  it('an empty host turns it off', async () => {
    expect((await save({ smtp_host: '' })).status).toBe(200);
    expect(await source()).toBeNull();
    expect((await invite()).sent).toBe(false);
    const res = await tryIt();
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code: string }).code).toBe('email_not_configured');
  });
});
