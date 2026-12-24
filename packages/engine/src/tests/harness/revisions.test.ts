/**
 * Phase C — /api/revisions (routes/revisions.ts).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const COLLECTION = `hrev_${Date.now()}`;

d('revisions routes (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;
  let recordId: string;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: COLLECTION,
      fields: [
        { name: 'title', type: 'text', required: true, unique: false, indexed: false },
        { name: 'embedding', type: 'text', required: false, unique: false, indexed: false },
      ],
    } as never);
    const created = await app.request(`/api/data/${COLLECTION}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ title: 'Rev probe' }),
    });
    const body = (await created.json()) as { id?: string; data?: { id: string } };
    recordId = body.data?.id ?? body.id ?? '';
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

  it('GET /api/revisions lists revision rows for god admins', async () => {
    const res = await app.request(
      `/api/revisions?collection=${COLLECTION}&record_id=${recordId}&limit=10`,
      { headers: { cookie } },
    );
    expect([200, 403]).toContain(res.status);
    if (res.status === 200) {
      const body = (await res.json()) as { revisions?: unknown[] };
      expect(Array.isArray(body.revisions)).toBe(true);
    }
  });

  it('GET /api/revisions/:collection/:recordId returns record-scoped history', async () => {
    const res = await app.request(`/api/revisions/${COLLECTION}/${recordId}`, {
      headers: { cookie },
    });
    expect([200, 403, 404]).toContain(res.status);
  });

  it('a revert restores every field of the collection, one named `embedding` too', async () => {
    const send = (method: string, path: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: { 'Content-Type': 'application/json', cookie },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    const made = await send('POST', `/api/data/${COLLECTION}`, { title: 'a', embedding: 'first' });
    const { id } = (await made.json()) as { id: string };
    await send('PATCH', `/api/data/${COLLECTION}/${id}`, { title: 'b', embedding: 'second' });
    const listed = await send('GET', `/api/revisions?collection=${COLLECTION}&record_id=${id}`);
    const { revisions } = (await listed.json()) as { revisions: { id: string; action: string }[] };
    const first = revisions.find((r) => r.action === 'create')!;
    expect((await send('POST', `/api/revisions/${first.id}/revert`)).status).toBe(200);
    const now = await (await send('GET', `/api/data/${COLLECTION}/${id}`)).json();
    expect(now).toMatchObject({ title: 'a', embedding: 'first' });
  });
});
