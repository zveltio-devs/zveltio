/**
 * `POST /api/backup/pitr/restore` answers the steps of a point-in-time restore.
 * They named `recovery.conf`, a file PostgreSQL 12 and newer refuses to start
 * with, and `wal-g fetch LATEST`, which may be newer than the target.
 */

import { beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

d('point-in-time restore steps', () => {
  let app: Hono;
  let cookie: string;
  const send = (method: string, path: string, body: unknown) =>
    app.request(`/api/backup/pitr/${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    const t = await getTestApp();
    app = t.app;
    cookie = await createGodSession(app, t.db);
  });

  it('uses recovery.signal, the configured archive and the target time', async () => {
    const set = await send('PATCH', 'config', { wal_archive_path: '/srv/wal' });
    expect(set.status).toBe(200);
    const res = await send('POST', 'restore', { target_time: '2026-05-18T03:14:00Z' });
    expect(res.status).toBe(200);
    const steps = ((await res.json()) as { instructions: string[] }).instructions.join('\n');
    expect(steps).toContain('recovery.signal');
    expect(steps).toContain("restore_command = 'cp /srv/wal/%f %p'");
    expect(steps).toContain("recovery_target_time = '2026-05-18T03:14:00Z'");
    expect(steps).not.toContain('wal-g');
    await send('PATCH', 'config', { wal_archive_path: null });
  });
});
