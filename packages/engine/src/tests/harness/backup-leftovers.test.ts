/**
 * What a backup leaves behind when it does not end well, and what the list shows.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import { Client } from 'pg';
import type { Database } from '../../db/index.js';
import { failInterruptedBackups } from '../../lib/backup/run-scheduled-backup.js';
import { resolveDumpTarget } from '../../routes/backup.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const TAG = `left-${Date.now()}`;

d('a backup that did not end well', () => {
  let app: Hono;
  let db: Database;
  let scheduleId = '';
  const dir = mkdtempSync(join(tmpdir(), 'zv-left-'));
  const dirBefore = process.env.BACKUP_DIR;

  const backup = async (name: string, status: string, mins: number, schedule?: string) => {
    const filename = `${TAG}-${name}.sql.gz`;
    await sql`
      INSERT INTO zv_backups (filename, status, notes, schedule_id, created_at)
      VALUES (${filename}, ${status}, ${TAG}, ${schedule ?? null}::uuid,
              NOW() - make_interval(mins => ${mins}))`.execute(db);
    writeFileSync(join(dir, filename), 'x');
    return filename;
  };
  const status = async (filename: string) =>
    (
      await sql<{ status: string }>`
        SELECT status FROM zv_backups WHERE filename = ${filename}`.execute(db)
    ).rows[0]?.status;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    process.env.BACKUP_DIR = dir;
    const s = await sql<{ id: string }>`
      INSERT INTO zv_backup_schedules (name, cron_expression, retention_count, last_run_status, created_by)
      VALUES (${TAG}, '0 3 * * *', 40, 'completed', 'harness') RETURNING id::text`.execute(db);
    scheduleId = s.rows[0]!.id;
  });

  afterAll(async () => {
    if (dirBefore === undefined) delete process.env.BACKUP_DIR;
    else process.env.BACKUP_DIR = dirBefore;
    rmSync(dir, { recursive: true, force: true });
    if (!db) return;
    await sql`DELETE FROM zv_backups WHERE notes = ${TAG}`.execute(db);
    await sql`DELETE FROM zv_backup_schedules WHERE id = ${scheduleId}::uuid`.execute(db);
  });

  it('is left alone while any pg_dump runs, then failed and its file deleted', async () => {
    const stopped = await backup('stopped', 'in_progress', 30, scheduleId);
    const starting = await backup('starting', 'in_progress', 1);

    const dump = new Client({
      connectionString: process.env.TEST_DATABASE_URL,
      application_name: 'pg_dump',
    });
    await dump.connect();
    try {
      await failInterruptedBackups(db);
      expect(await status(stopped)).toBe('in_progress');
    } finally {
      await dump.end();
    }
    // The server forgets a closed connection a moment after the client does.
    for (let i = 0; i < 50 && (await status(stopped)) === 'in_progress'; i++) {
      await Bun.sleep(20);
      await failInterruptedBackups(db);
    }

    expect(await status(stopped)).toBe('failed');
    expect(existsSync(join(dir, stopped))).toBe(false);
    expect(await status(starting)).toBe('in_progress');
    expect(existsSync(join(dir, starting))).toBe(true);
    const schedule = await sql<{ last_run_status: string }>`
      SELECT last_run_status FROM zv_backup_schedules WHERE id = ${scheduleId}::uuid`.execute(db);
    expect(schedule.rows[0]?.last_run_status).toBe('failed');
  });

  it('keeps the archive a restored database came from', async () => {
    const restored = await backup('restored', 'in_progress', 24 * 60);
    const cut = await backup('cut', 'in_progress', 24 * 60);
    const archive = Bun.gzipSync(
      Buffer.from(`${'-- rows\n'.repeat(400_000)}--\n-- PostgreSQL database dump complete\n--\n\n`),
    );
    writeFileSync(join(dir, restored), archive);
    writeFileSync(join(dir, cut), archive.subarray(0, archive.length - 20));

    await failInterruptedBackups(db);

    expect(await status(restored)).toBe('completed');
    expect(existsSync(join(dir, restored))).toBe(true);
    expect(await status(cut)).toBe('failed');
    expect(existsSync(join(dir, cut))).toBe(false);
  });

  it('does not push the completed ones out of the list', async () => {
    const kept = await backup('kept', 'completed', 90 * 24 * 60, scheduleId);
    for (let i = 0; i < 25; i++) await backup(`failed-${i}`, 'failed', i, scheduleId);
    const cookie = await createGodSession(app, db);
    const res = await app.request('/api/backup', { headers: { cookie } });
    const { backups } = (await res.json()) as { backups: { filename: string; status: string }[] };
    expect(backups.map((b) => b.filename)).toContain(kept);
    expect(backups.filter((b) => b.status !== 'completed')).toHaveLength(20);
  });
});

describe('resolveDumpTarget', () => {
  const NAMES = ['DATABASE_URL', 'NATIVE_DATABASE_URL', 'BACKUP_DB_USER'].concat(
    ['HOST', 'HOST_DIRECT', 'PORT', 'PORT_DIRECT', 'NAME', 'USER', 'PASSWORD'].map(
      (n) => `DATABASE_${n}`,
    ),
  );
  const before = NAMES.map((n) => [n, process.env[n]] as const);

  afterAll(() => {
    for (const [n, v] of before) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
  });

  it('reads every part of DATABASE_URL as the engine does', () => {
    for (const n of NAMES) delete process.env[n];
    process.env.DATABASE_URL = 'postgres://app%40srv:p%2Fw@[::1]:6432/my%20db';
    expect(resolveDumpTarget()).toEqual({
      host: '::1',
      port: '6432',
      name: 'my db',
      user: 'app@srv',
      password: 'p/w',
    });
  });
});
