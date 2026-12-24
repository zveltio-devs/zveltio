/**
 * Through the data API, live: a `bytea` value is base64 both ways, and a value
 * too long for a `char` column answers 422, not 500 (ADR 0054 spike).
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { engineEvents } from '../../lib/runtime/index.js';
import {
  asDefaultTenant,
  createGodSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const COLLECTION = `hbyc_${Date.now()}`;
const f = (name: string, type: string) => ({
  name,
  type,
  required: false,
  unique: false,
  indexed: false,
});

d('bytea and char through the data API', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';
  const post = (body: unknown) =>
    app.request(`/api/data/${COLLECTION}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: COLLECTION,
      fields: [f('bin', 'bytea'), f('code', 'char')],
    } as never);
  });

  afterAll(async () => {
    if (!db) return;
    await sql
      .raw(`DROP TABLE IF EXISTS "zvd_${COLLECTION}" CASCADE`)
      .execute(db)
      .catch(() => {});
    await db
      .deleteFrom('zvd_collections')
      .where('name', '=', COLLECTION)
      .execute()
      .catch(() => {});
  });

  it('a base64 bytea is stored as its bytes and read back as the same base64', async () => {
    const res = await post({ bin: 'AAH+/w==' });
    expect([200, 201]).toContain(res.status);
    const { id } = (await res.json()) as { id: string };
    const raw = await asDefaultTenant(
      db,
      sql<{ n: number }>`
      SELECT octet_length(bin) AS n FROM ${sql.table(`zvd_${COLLECTION}`)} WHERE id = ${id}
    `,
    );
    expect(Number(raw.rows[0]?.n)).toBe(4);
    const read = await app.request(`/api/data/${COLLECTION}/${id}`, { headers: { cookie } });
    const body = (await read.json()) as { bin?: unknown; data?: { bin?: unknown } };
    expect(body.data?.bin ?? body.bin).toBe('AAH+/w==');
  });

  it('history, time travel, revert and the change event hold the base64', async () => {
    const before = await post({ bin: 'aGVsbG8=', code: 'a' });
    const { id } = (await before.json()) as { id: string };
    const at = new Date().toISOString();
    await Bun.sleep(20);
    const heard: unknown[] = [];
    const off = engineEvents.on('record.updated', (e) => {
      if (e.record?.id === id) heard.push(e.record.bin);
    });
    const send = (method: string, path: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: { 'Content-Type': 'application/json', cookie },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    expect((await send('PATCH', `/api/data/${COLLECTION}/${id}`, { bin: 'd29ybGQ=' })).status).toBe(
      200,
    );
    off();
    expect(heard).toEqual(['d29ybGQ=']);

    const then = await send('GET', `/api/data/${COLLECTION}/${id}?as_of=${encodeURIComponent(at)}`);
    const past = (await then.json()) as { record: { bin?: unknown } };
    expect(past.record.bin).toBe('aGVsbG8=');

    const history = (await (
      await send('GET', `/api/revisions?collection=${COLLECTION}&record_id=${id}`)
    ).json()) as { revisions: { id: string; action: string; data: { bin?: unknown } }[] };
    const created = history.revisions.find((r) => r.action === 'create')!;
    expect(created.data.bin).toBe('aGVsbG8=');
    expect((await send('POST', `/api/revisions/${created.id}/revert`)).status).toBe(200);
    const now = await send('GET', `/api/data/${COLLECTION}/${id}`);
    const live = (await now.json()) as { bin?: unknown; data?: { bin?: unknown } };
    expect(live.data?.bin ?? live.bin).toBe('aGVsbG8=');
  });

  it('a value that is not base64 is refused before the database', async () => {
    expect((await post({ bin: 'not base64!' })).status).toBe(422);
  });

  it('a number, boolean, object or list is refused, not stored or a 500', async () => {
    for (const bin of [5, true, { a: 1 }, [1, 2]]) {
      expect((await post({ bin })).status).toBe(422);
    }
  });

  it('a value too long for a char column answers 422', async () => {
    const res = await post({ code: 'too long' });
    expect(res.status).toBe(422);
  });
});
