/**
 * `POST /api/collections` answers 202 and a job makes the table. Between the two
 * the data API answered 500; it says `collection_not_ready` and when to retry.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const NAME = `hnotready_${Date.now()}`;

d('a collection whose table is not made yet', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    // What the route has written when it answers 202, without the job.
    await DDLManager.registerMetadata(db, {
      name: NAME,
      fields: [{ name: 'title', type: 'text', required: true, unique: false, indexed: false }],
    } as any);
  });

  afterAll(async () => {
    await db?.deleteFrom('zvd_collections').where('name', '=', NAME).execute();
  });

  const ask = (path: string, method = 'GET', body?: unknown) =>
    app.request(`/api/data/${NAME}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', cookie },
      body: body ? JSON.stringify(body) : undefined,
    });

  const id = '00000000-0000-4000-8000-000000000001';
  for (const [what, call] of [
    ['a list', () => ask('')],
    ['one record', () => ask(`/${id}`)],
    ['a create', () => ask('', 'POST', { title: 'a' })],
    ['an update', () => ask(`/${id}`, 'PATCH', { title: 'a' })],
    ['a delete', () => ask(`/${id}`, 'DELETE')],
  ] as const) {
    it(`${what} answers 503 collection_not_ready`, async () => {
      const res = await call();
      expect((await res.json()).code).toBe('collection_not_ready');
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('1');
    });
  }
});
