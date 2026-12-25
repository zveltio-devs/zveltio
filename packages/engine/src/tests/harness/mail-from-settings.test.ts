/**
 * The mail server saved in Settings sends the mail (`lib/mail-settings.ts`):
 * the `smtp_*` rows were saved and nothing read them. A real SMTP listener
 * stands behind it, so what is checked is what reached the wire.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test';
import { createServer, type Server } from 'node:net';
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
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

// Other files of the run mock nodemailer, and a module mock outlives its file:
// put the real pooled transport back.
mock.module('nodemailer', () => ({
  createTransport: (options: SMTPPool.Options) => new Mailer(new SMTPPool(options)),
}));

const d = harnessAvailable() ? describe : describe.skip;
const KEYS = ['smtp_host', 'smtp_port', 'smtp_secure', 'smtp_user', 'smtp_pass', 'smtp_from'];

interface Seen {
  auth: string;
  from: string;
  to: string;
}

/** Answers just enough SMTP for one authenticated message, and keeps its envelope. */
function smtpListener(seen: Seen[]): Promise<{ server: Server; port: number }> {
  const server = createServer((socket) => {
    const mail: Seen = { auth: '', from: '', to: '' };
    let body = false;
    let rest = '';
    socket.on('error', () => {});
    socket.write('220 test ESMTP\r\n');
    socket.on('data', (chunk) => {
      const lines = (rest + chunk.toString()).split('\r\n');
      rest = lines.pop() ?? '';
      for (const line of lines) {
        if (body) {
          if (line !== '.') continue;
          body = false;
          seen.push({ ...mail });
          socket.write('250 queued\r\n');
        } else if (line.startsWith('EHLO')) socket.write('250-test\r\n250 AUTH PLAIN\r\n');
        else if (line.startsWith('AUTH PLAIN ')) {
          mail.auth = Buffer.from(line.slice(11), 'base64').toString();
          socket.write('235 ok\r\n');
        } else if (line.startsWith('MAIL FROM:')) {
          mail.from = line.slice(10);
          socket.write('250 ok\r\n');
        } else if (line.startsWith('RCPT TO:')) {
          mail.to = line.slice(8);
          socket.write('250 ok\r\n');
        } else if (line === 'DATA') {
          body = true;
          socket.write('354 go\r\n');
        } else if (line === 'QUIT') socket.end('221 bye\r\n');
        else socket.write(line === 'STARTTLS' ? '502 not here\r\n' : '250 ok\r\n');
      }
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as { port: number }).port });
    }),
  );
}

d('mail server saved in Settings', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;
  let server: Server;
  let port: number;
  const seen: Seen[] = [];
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
    expect(mail).toEqual({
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
  });
});
