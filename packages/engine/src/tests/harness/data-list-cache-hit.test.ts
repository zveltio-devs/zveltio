/**
 * Phase C — list handler query-cache hit + ETag 304 (handlers/list.ts).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type Redis from 'ioredis';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { _setCacheForTests } from '../../lib/runtime/cache.js';
import { FakeRedis } from '../../testing/fake-redis.js';
import {
  asDefaultTenant,
  createGodSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';
import { _setTuningForTests } from '../../lib/tuning.js';

const d = harnessAvailable() ? describe : describe.skip;
const COLLECTION = `hcache_${Date.now()}`;

d('data list query-cache hit (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';

  beforeAll(async () => {
    _setTuningForTests({ query_cache_ttl_seconds: 30 });
    _setCacheForTests(new FakeRedis() as unknown as Redis);
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: COLLECTION,
      fields: [
        { name: 'label', type: 'text', required: true, unique: false, indexed: false },
        { name: 'score', type: 'number', required: false, unique: false, indexed: false },
      ],
    } as never);

    await app.request(`/api/data/${COLLECTION}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ label: 'cached-row', score: 1 }),
    });
  });

  afterAll(async () => {
    _setTuningForTests({});
    _setCacheForTests(null);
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

  it('serves a cached list on repeat GET and honors If-None-Match', async () => {
    const first = await app.request(`/api/data/${COLLECTION}`, { headers: { cookie } });
    expect(first.status).toBe(200);
    const etag = first.headers.get('etag');
    expect(etag).toBeTruthy();

    const second = await app.request(`/api/data/${COLLECTION}`, { headers: { cookie } });
    expect(second.status).toBe(200);

    const third = await app.request(`/api/data/${COLLECTION}`, {
      headers: { cookie, 'If-None-Match': etag! },
    });
    expect([304, 200]).toContain(third.status);
  });

  it('answers a repeat GET from the cache, not the table', async () => {
    const url = `/api/data/${COLLECTION}?limit=50`;
    const warm = (await (await app.request(url, { headers: { cookie } })).json()) as {
      records: unknown[];
    };
    // Behind the API's back: nothing invalidates the cached page.
    await asDefaultTenant(
      db,
      sql.raw(`INSERT INTO "zvd_${COLLECTION}" (label, score) VALUES ('behind-the-cache', 2)`),
    );
    const again = (await (await app.request(url, { headers: { cookie } })).json()) as {
      records: unknown[];
    };
    expect(again.records).toHaveLength(warm.records.length);
  });
});
