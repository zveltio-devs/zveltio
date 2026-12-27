/**
 * A cached list carries `m2o` ids and `m2m` id lists. Deleting the record they
 * name empties them in the database, and the list went on serving the dead id
 * until `query_cache_ttl_seconds`: only the deleted record's own collection
 * dropped its entries.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import type Redis from 'ioredis';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { _setCacheForTests } from '../../lib/runtime/cache.js';
import { _setTuningForTests } from '../../lib/tuning.js';
import {
  createGodSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';
import { FakeRedis } from '../../testing/fake-redis.js';

const d = harnessAvailable() ? describe : describe.skip;
const S = String(Date.now()).slice(-8);
const TARGET = `clt_${S}`;
const SOURCE = `cls_${S}`;

d('a cached list after the record it links to is deleted', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';
  let source = '';

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(res.status, `${method} ${path}`).toBeLessThan(300);
    return (await res.json()) as any;
  };
  const list = async () => (await call('GET', `/api/data/${SOURCE}`)).records[0];
  const linked = async () => {
    const made = await call('POST', `/api/data/${TARGET}`, { title: 't' });
    const id = (made.record ?? made).id as string;
    await call('PATCH', `/api/data/${SOURCE}/${source}`, { one: id, many: [id] });
    // Twice: the second answer is the cached one.
    await list();
    expect(await list()).toMatchObject({ one: id, many: [id] });
    return id;
  };

  beforeAll(async () => {
    _setTuningForTests({ query_cache_ttl_seconds: 30 });
    _setCacheForTests(new FakeRedis() as unknown as Redis);
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: TARGET,
      fields: [{ name: 'title', type: 'text' }],
    } as never);
    await DDLManager.createCollection(db, {
      name: SOURCE,
      fields: [
        {
          name: 'one',
          type: 'm2o',
          options: { related_collection: TARGET, on_delete: 'SET NULL' },
        },
        { name: 'many', type: 'm2m', options: { related_collection: TARGET } },
      ],
    } as never);
    const made = await call('POST', `/api/data/${SOURCE}`, {});
    source = (made.record ?? made).id;
  });

  afterAll(async () => {
    _setTuningForTests({});
    _setCacheForTests(null);
    if (!db) return;
    await dropTestCollection(db, SOURCE);
    await dropTestCollection(db, TARGET);
  });

  it('drops the id after a single delete', async () => {
    const id = await linked();
    await call('DELETE', `/api/data/${TARGET}/${id}`);
    expect(await list()).toMatchObject({ one: null, many: [] });
  });

  it('drops the id after a bulk delete', async () => {
    const id = await linked();
    await call('DELETE', `/api/data/${TARGET}/bulk`, { ids: [id] });
    expect(await list()).toMatchObject({ one: null, many: [] });
  });
});
