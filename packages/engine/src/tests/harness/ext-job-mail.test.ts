/**
 * ADR 0092: a job renders a PDF and sends a mail through the engine.
 *
 * Through the engine's queue and job runner, enqueued as a schedule's tick
 * writes it (no user), to a real SMTP listener. A job that declares `mail` keeps
 * what it wrote before a failure, because what it sent cannot be taken back;
 * without the capability, the declaration or a mail server it is told so.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test';
import type { Server } from 'node:net';
import { Hono } from 'hono';
import { sql } from 'kysely';
import Mailer from 'nodemailer/lib/mailer';
import SMTPPool from 'nodemailer/lib/smtp-pool';
import type { Database } from '../../db/index.js';
import { DDLManager, jobQueue } from '../../lib/data/index.js';
import { _internalForTests as emailInternals, setSmtpSettings } from '../../lib/email.js';
import { invalidateActivationCache } from '../../lib/extensions/activation.js';
import { jobQueueName } from '../../lib/extensions/jobs.js';
import { ManifestSchema } from '../../lib/extensions/manifest-schema.js';
import { DEFAULT_TENANT_ID } from '../../lib/tenancy/index.js';
import {
  asAuditOwner,
  asDefaultTenant,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';
import { type SeenMail, smtpListener } from '../../testing/smtp-listener.js';
import { type WorkerFixtures, workerFixtures } from '../../testing/worker-fixture.js';

// Other files of the run mock nodemailer, and a module mock outlives its file.
mock.module('nodemailer', () => ({
  createTransport: (options: SMTPPool.Options) => new Mailer(new SMTPPool(options)),
}));

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = Date.now();
const C = `jobmail_${STAMP}`;
const EXT = `jobmail-ext-${STAMP}`;

const JOBS_JS = `
const run = async (input, host) => {
  let out = 'sent';
  await host.collections.insert(${JSON.stringify(C)}, { label: input.tag + '|claimed' });
  try {
    const content = await host.pdf.render('<h1>Factura 7</h1>');
    for (let i = 0; i < (input.times ?? 1); i++) {
      await host.mail.send({ attachments: [{ filename: 'f.pdf', contentType: 'application/pdf', content }], ...input.message });
    }
  } catch (e) {
    out = 'E' + (e.status ?? '') + ':' + (e.code ?? e.message);
  }
  if (input.fail) throw new Error('after the mail');
  await host.collections.insert(${JSON.stringify(C)}, { label: input.tag + '|' + out });
};
export default { mailer: run, silent: run };`;

const job = (name: string, mail: boolean) => ({
  name,
  input: { type: 'object' },
  reads: [C],
  writes: [C],
  retry: { limit: 0 },
  mail,
});

d('host.mail.send and host.pdf.render of a job', () => {
  let db: Database;
  let fx: WorkerFixtures;
  let server: Server;
  let port: number;
  const seen: SeenMail[] = [];
  const savedHost = process.env.SMTP_HOST;

  const until = async <T>(probe: () => Promise<T>, ok: (r: T) => boolean): Promise<T> => {
    for (let i = 0; i < 300; i++) {
      const r = await probe();
      if (ok(r)) return r;
      await Bun.sleep(100);
    }
    return probe();
  };
  const message = {
    to: ['ana@client.test', 'dan@client.test'],
    subject: 'Factura 7',
    text: 'Bună ziua',
    replyTo: 'firma@x.test',
  };

  let n = 0;
  /** Run a job to its end; answers its labels and its audit row's metadata. */
  const run = async (name: string, input: object) => {
    const tag = `t${++n}`;
    const id = (await jobQueue()!.send(
      jobQueueName(EXT, name),
      {
        tenantId: DEFAULT_TENANT_ID,
        enqueuedBy: `ext:${EXT}:schedule`,
        author: null,
        input: { message, ...input, tag },
      },
      { retryLimit: 0, expireInSeconds: 60 },
    )) as string;
    const audit = await until(
      async () =>
        (
          await asAuditOwner(db, (t) =>
            sql<{ metadata: Record<string, unknown> }>`SELECT metadata FROM zv_audit_log
              WHERE metadata->>'jobId' = ${id}`.execute(t),
          )
        ).rows[0]?.metadata,
      Boolean,
    );
    const rows = await asDefaultTenant(
      db,
      sql<{ label: string }>`SELECT label FROM ${sql.table(`zvd_${C}`)}
        WHERE label LIKE ${`${tag}|%`} ORDER BY created_at`,
    );
    return { labels: rows.rows.map((r) => r.label.slice(tag.length + 1)), audit };
  };

  beforeAll(async () => {
    delete process.env.SMTP_HOST;
    emailInternals.resetSmtpCacheForTests();
    db = (await getTestApp()).db;
    ({ server, port } = await smtpListener(seen));
    await DDLManager.createCollection(db, {
      name: C,
      fields: [{ name: 'label', type: 'text', required: false, unique: false, indexed: false }],
    } as never);
    fx = workerFixtures(db, new Hono());
    await fx.load(
      EXT,
      `export default { name: '${EXT}', async register() {} };`,
      {
        permissions: ['data:system', 'documents', 'mail:send'],
        jobs: [job('mailer', true), job('silent', false)],
      },
      { files: { 'engine/jobs.js': JOBS_JS } },
    );
    invalidateActivationCache();
    await until(
      async () =>
        Number(
          (
            await sql<{ n: string }>`SELECT count(*) AS n FROM pgboss.queue
              WHERE name LIKE ${`ext.${EXT}.%`}`.execute(db)
          ).rows[0]?.n,
        ),
      (c) => c === 2,
    );
  }, 180_000);

  const configure = () =>
    setSmtpSettings({
      host: '127.0.0.1',
      port,
      tls: false,
      user: 'u',
      pass: 'p',
      from: 'motor@x.test',
    });

  afterEach(() => {
    seen.length = 0;
    setSmtpSettings(null);
  });

  afterAll(async () => {
    if (savedHost !== undefined) process.env.SMTP_HOST = savedHost;
    emailInternals.resetSmtpCacheForTests();
    server?.close();
    invalidateActivationCache();
    await fx?.stop();
    if (!db) return;
    await sql`DELETE FROM pgboss.job WHERE name LIKE ${`ext.${EXT}.%`}`.execute(db);
    await sql`DELETE FROM zv_extension_registry WHERE name = ${EXT}`.execute(db);
    await asAuditOwner(db, (t) =>
      sql`DELETE FROM zv_audit_log WHERE resource_id LIKE ${`${EXT}:%`}`.execute(t),
    );
    await dropTestCollection(db, C);
  });

  it('sends the message with its PDF, from the configured sender, and the audit row counts it', async () => {
    configure();
    const { labels, audit } = await run('mailer', {});
    expect(labels).toEqual(['claimed', 'sent']);
    expect(audit).toMatchObject({ outcome: 'success', mailed: 1 });
    expect(JSON.stringify(audit)).not.toContain('client.test');
    expect(seen).toHaveLength(1);
    const { from, data } = seen[0]!;
    expect(from).toContain('motor@x.test');
    expect(data).toContain('To: ana@client.test, dan@client.test');
    expect(data).toContain('Reply-To: firma@x.test');
    expect(data).toContain('filename=f.pdf');
    // The renderer's bytes, not a broken copy: `%PDF-` in base64.
    expect(data).toContain('JVBERi0');
  }, 60_000);

  it('keeps what it wrote before a failure', async () => {
    configure();
    const { labels, audit } = await run('mailer', { fail: true });
    expect(audit).toMatchObject({ outcome: 'failure', mailed: 1 });
    expect(labels).toEqual(['claimed']);
  }, 60_000);

  it('says why when there is no server, or the message is wrong, and sends nothing', async () => {
    expect((await run('mailer', {})).labels[1]).toBe('E409:mail_not_configured');
    configure();
    const bad = (over: object) => run('mailer', { message: { ...message, ...over } });
    expect((await bad({ to: ['a@x.test, b@x.test'] })).labels[1]).toBe('E400:invalid_input');
    expect((await bad({ to: [] })).labels[1]).toBe('E400:invalid_input');
    expect((await bad({ subject: 'a\r\nBcc: z@x.test' })).labels[1]).toBe('E400:invalid_input');
    expect((await bad({ from: 'boss@x.test' })).labels[1]).toBe('E400:invalid_input');
    expect(seen).toHaveLength(0);
  }, 120_000);

  it('a job that does not declare mail, and a 51st message, are refused', async () => {
    configure();
    expect((await run('silent', {})).labels[1]).toContain('does not declare "mail"');
    const many = await run('mailer', { times: 51, message: { ...message, attachments: [] } });
    expect(many.labels[1]).toContain('more than 50 messages');
    expect(many.audit.mailed).toBe(50);
    expect(seen).toHaveLength(50);
  }, 120_000);

  it('a manifest whose job sends mail without the capability is refused', () => {
    const manifest = (permissions: string[]) =>
      ManifestSchema.safeParse({
        name: 'x/y',
        displayName: 'X',
        version: '1.0.0',
        description: 'x',
        category: 'custom',
        permissions,
        jobs: [job('mailer', true)],
      });
    const refused = manifest(['data:system']);
    expect(refused.success).toBe(false);
    expect(JSON.stringify(refused.error?.issues)).toContain('mail:send');
  });
});
