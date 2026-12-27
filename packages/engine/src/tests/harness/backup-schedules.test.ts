/**
 * /api/backup/schedules: an edit changes what it names and nothing else, a time
 * that never comes is refused, and a schedule that fails mails its addresses.
 */

import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test';
import { rmSync } from 'node:fs';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { mailOffsiteAlert, scheduleBackups } from '../../lib/backup/scheduler.js';
import { _internalForTests as emailInternals } from '../../lib/email.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

type Sent = { to: string; subject: string; html: string; text?: string };
const sendMail = mock(async (_msg: Sent) => ({ messageId: 'msg-1' }));
mock.module('nodemailer', () => ({
  createTransport: () => ({ sendMail, close: () => {} }),
}));

const d = harnessAvailable() ? describe : describe.skip;
const NAME = `nightly <b> ${Date.now()}`;
const DIR = `/tmp/zveltio-backup-schedules-${process.pid}`;

d('backup schedules (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;
  let id: string;
  const saved = { host: process.env.SMTP_HOST, dir: process.env.BACKUP_DIR };

  const send = (method: string, path: string, body: unknown) =>
    app.request(`/api/backup/schedules${path}`, {
      method,
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const stored = async () => {
    const res = await app.request('/api/backup/schedules', { headers: { cookie } });
    const { schedules } = (await res.json()) as { schedules: Array<Record<string, unknown>> };
    return schedules.find((s) => s.id === id)!;
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.BACKUP_DIR = DIR;
    emailInternals.resetSmtpCacheForTests();
    const res = await send('POST', '', {
      name: NAME,
      cron_expression: '0 3 * * *',
      retention_count: 30,
      notify_emails: ['a@example.com', 'b@example.com'],
    });
    expect(res.status).toBe(201);
    id = ((await res.json()) as { schedule_id: string }).schedule_id;
  });

  afterAll(async () => {
    if (saved.host === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = saved.host;
    if (saved.dir === undefined) delete process.env.BACKUP_DIR;
    else process.env.BACKUP_DIR = saved.dir;
    emailInternals.resetSmtpCacheForTests();
    rmSync(DIR, { recursive: true, force: true });
    if (!db) return;
    await sql`DELETE FROM zv_backups WHERE schedule_id = ${id}::uuid`.execute(db);
    await sql`DELETE FROM zv_backup_schedules WHERE id = ${id}::uuid`.execute(db);
  });

  it('an edit leaves what it does not name', async () => {
    expect((await send('PATCH', `/${id}`, { is_active: false })).status).toBe(200);
    expect((await send('PATCH', `/${id}`, { s3_prefix: 'nightly' })).status).toBe(200);
    expect(await stored()).toMatchObject({
      is_active: false,
      retention_count: 30,
      notify_emails: ['a@example.com', 'b@example.com'],
      s3_prefix: 'nightly',
    });
  });

  it('refuses a time that cannot be read or never comes', async () => {
    for (const cron_expression of ['every night', '@daily', '0 0 30 2 *', '']) {
      expect((await send('POST', '', { name: 'x', cron_expression })).status).toBe(400);
      expect((await send('PATCH', `/${id}`, { cron_expression })).status).toBe(400);
    }
    expect((await stored()).cron_expression).toBe('0 3 * * *');
  });

  it('switched on again, it waits for its next time', async () => {
    await sql`
      UPDATE zv_backup_schedules SET next_run_at = NOW() - interval '3 days' WHERE id = ${id}::uuid
    `.execute(db);
    expect((await send('PATCH', `/${id}`, { is_active: true })).status).toBe(200);
    const next = new Date(String((await stored()).next_run_at));
    expect(next.getTime()).toBeGreaterThan(Date.now());
    expect(next.getHours()).toBe(3);
  });

  it('a run that fails is mailed to each address, unless switched off', async () => {
    // Its turn, against a database that is not there.
    const run = async (wait: () => Promise<boolean>) => {
      await sql`
        UPDATE zv_backup_schedules SET next_run_at = NOW(), last_run_status = NULL
        WHERE id = ${id}::uuid
      `.execute(db);
      const stop = scheduleBackups(db, () => ({
        host: '127.0.0.1',
        port: '1',
        name: 'none',
        user: 'none',
        password: '',
      }));
      for (let i = 0; i < 100 && !(await wait()); i++) await Bun.sleep(50);
      stop();
    };
    const mine = () => sendMail.mock.calls.map((c) => c[0]).filter((m) => m.subject.includes(NAME));

    await run(async () => mine().length === 2);
    expect(
      mine()
        .map((m) => m.to)
        .sort(),
    ).toEqual(['a@example.com', 'b@example.com']);
    expect(mine()[0]!.html).not.toContain('<b>');
    expect((await stored()).last_run_status).toBe('failed');

    expect((await send('PATCH', `/${id}`, { notify_on_failure: false })).status).toBe(200);
    await run(async () => (await stored()).last_run_status === 'failed');
    await Bun.sleep(100);
    expect(mine()).toHaveLength(2);
  });

  it('the alert of the copy off the server goes to the addresses of the active schedules', async () => {
    const mailed = () => sendMail.mock.calls.map(([m]) => m.to);
    await send('PATCH', `/${id}`, { is_active: true, notify_on_failure: true });
    sendMail.mockClear();
    const sent = await mailOffsiteAlert(db, 'failed');
    expect(sent).toBe(mailed().length);
    expect(mailed()).toEqual(expect.arrayContaining(['a@example.com', 'b@example.com']));
    expect(sendMail.mock.calls[0]![0].subject).toContain('did not succeed');

    await send('PATCH', `/${id}`, { is_active: false });
    sendMail.mockClear();
    await mailOffsiteAlert(db, 'test').catch(() => 0);
    expect(mailed()).not.toContain('a@example.com');
  });

  it('an alert no address received is an error', async () => {
    await send('PATCH', `/${id}`, { is_active: true, notify_on_failure: true });
    sendMail.mockImplementation(async () => {
      throw new Error('relay refused');
    });
    try {
      await expect(mailOffsiteAlert(db, 'failed')).rejects.toThrow('relay refused');
    } finally {
      sendMail.mockImplementation(async () => ({ messageId: 'msg-1' }));
      await send('PATCH', `/${id}`, { is_active: false });
    }
  });
});
