/**
 * The broadcast and connection routes, which `tenant-adversarial` skips: it
 * cannot synthesise a `{channel}`. A broadcast stays in its tenant, though the
 * channel has the same name in every one.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { _sseConnectionsForTests } from '../../routes/realtime.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = Date.now();
const CHANNEL = `audit-${STAMP}`;
const OTHER_TENANT = '00000000-0000-0000-0000-0000000000fe';
const OTHER_SLUG = `audit-other-${STAMP}`;

d('realtime broadcast routes (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await sql`
      INSERT INTO zv_tenants (id, name, slug, status)
      VALUES (${OTHER_TENANT}::uuid, ${`Other Co ${STAMP}`}, ${OTHER_SLUG}, 'active')
      ON CONFLICT (id) DO NOTHING
    `.execute(db);
  });

  afterAll(async () => {
    if (!db) return;
    await sql`DELETE FROM zv_tenants WHERE id = ${OTHER_TENANT}::uuid`.execute(db);
  });

  const broadcast = (headers: Record<string, string> = {}) =>
    app.request(`/api/realtime/broadcast/${CHANNEL}`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ event: 'audit.ping', payload: { at: STAMP } }),
    });

  it('a broadcast reaches the subscribers of its own tenant only', async () => {
    const res = await app.request(`/api/realtime/stream?channel=broadcast:${CHANNEL}`, {
      headers: { cookie },
    });
    const reader = res.body!.getReader();
    await reader.read(); // `connected`
    const sub = [..._sseConnectionsForTests().values()].flatMap((s) => [...s]).at(-1)!;
    const events: string[] = [];
    sub.stream.writeSSE = async (m: { event: string }) => void events.push(m.event);
    expect((await broadcast({ 'x-tenant-slug': OTHER_SLUG })).status).toBe(200);
    expect(events).toEqual([]);
    expect((await broadcast()).status).toBe(200);
    expect(events).toEqual(['audit.ping']);
    await reader.cancel().catch(() => {});
  });

  it('reports live connections', async () => {
    const res = await app.request('/api/realtime/connections', { headers: { cookie } });
    expect(res.status).toBe(200);
  });
});
