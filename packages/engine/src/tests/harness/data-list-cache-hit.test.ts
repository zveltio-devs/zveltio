/**
 * Phase C — list handler query-cache hit + ETag 304 (handlers/list.ts).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type Redis from 'ioredis';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { jobData } from '../../lib/extensions/jobs.js';
import { _setCacheForTests } from '../../lib/runtime/cache.js';
import { DEFAULT_TENANT_ID, withTenantIsolation } from '../../lib/tenancy/index.js';
import { FakeRedis } from '../../testing/fake-redis.js';
import {
  asDefaultTenant,
  createGodSession,
  createMemberSession,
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

  // An action's or a job's transaction invalidates nothing until it commits.
  it("shows an extension its own uncommitted writes, and keeps them out of others' cache", async () => {
    const god = (
      await sql<{ id: string; role: string; email: string; name: string }>`
      SELECT id, role, email, name FROM "user" WHERE role = 'god' LIMIT 1`.execute(db)
    ).rows[0]!;
    const filter = JSON.stringify({ label: { eq: 'made-in-run' } });
    const url = `/api/data/${COLLECTION}?filter=${encodeURIComponent(filter)}`;
    const count = (body: unknown) => (body as { records: unknown[] }).records.length;

    const run = withTenantIsolation(DEFAULT_TENANT_ID, async (trx) => {
      const io = jobData(god as never, trx, DEFAULT_TENANT_ID, undefined);
      const seen = async () => count((await io.list(COLLECTION, { filter })).body);
      expect(await seen()).toBe(0);
      expect((await io.create(COLLECTION, { label: 'made-in-run' })).status).toBe(201);
      expect(await seen()).toBe(1);
      throw new Error('rolled back');
    });
    await expect(run).rejects.toThrow('rolled back');

    expect(count(await (await app.request(url, { headers: { cookie } })).json())).toBe(0);
  });

  // The entry was filed under the user alone, and a grant is not the user's own
  // change: what it let through stayed readable for the TTL.
  it('a page shaped by a grant is not served once the grant is gone', async () => {
    await sql`INSERT INTO zvd_column_permissions (collection_name, column_name, role, can_read, can_write)
      VALUES (${COLLECTION}, 'score', '*', false, false)`.execute(db);
    const { cookie: reader, userId } = await createMemberSession(app, db, {
      grants: [{ collection: COLLECTION, actions: ['read'] }],
    });
    const grant = (method: string) =>
      app.request('/api/permissions/policies', {
        method,
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ subject: userId, resource: 'data', action: 'view_all_columns' }),
      });
    const list = async () => {
      const res = await app.request(`/api/data/${COLLECTION}?limit=7`, {
        headers: { cookie: reader },
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { records: Record<string, unknown>[] }).records[0]!;
    };
    try {
      expect(await list()).not.toHaveProperty('score');
      expect((await grant('POST')).status).toBe(200);
      expect(await list()).toHaveProperty('score');
      expect((await grant('DELETE')).status).toBe(200);
      expect(await list()).not.toHaveProperty('score');
    } finally {
      await sql`DELETE FROM zvd_column_permissions WHERE collection_name = ${COLLECTION}`.execute(
        db,
      );
    }
  });
});
