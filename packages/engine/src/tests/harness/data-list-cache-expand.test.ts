/**
 * A list that expands is not served from the query cache. Its entry held records
 * of the expanded collection and was dropped only with the listed one, so a
 * field hidden on the parent, a row rule on it or a write to it stayed readable
 * through `?expand=` until the TTL (up to an hour).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import type Redis from 'ioredis';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { _setCacheForTests } from '../../lib/runtime/cache.js';
import { _setTuningForTests } from '../../lib/tuning.js';
import { FakeRedis } from '../../testing/fake-redis.js';
import {
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const N = String(Date.now()).slice(-7);
const PARENT = `qcx_parent_${N}`;
const CHILD = `qcx_child_${N}`;

d('a cached list and ?expand=', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let member = '';
  let parentId = '';

  const call = async (cookie: string, method: string, path: string, body?: unknown) => {
    const res = await app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    expect(res.status, `${method} ${path}: ${text}`).toBeLessThan(300);
    return JSON.parse(text);
  };
  /** The parent inside the member's list. */
  const expanded = async (): Promise<Record<string, unknown>> =>
    (await call(member, 'GET', `/api/data/${CHILD}?expand=parent`)).records[0].parent_expanded;

  beforeAll(async () => {
    _setTuningForTests({ query_cache_ttl_seconds: 300 });
    _setCacheForTests(new FakeRedis() as unknown as Redis);
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: PARENT,
      fields: [
        { name: 'title', type: 'text' },
        { name: 'secret', type: 'text' },
      ],
    });
    await DDLManager.createCollection(db, {
      name: CHILD,
      fields: [{ name: 'parent', type: 'm2o', options: { related_collection: PARENT } }],
    });
    ({ cookie: member } = await createMemberSession(app, db, {
      grants: [PARENT, CHILD].map((collection) => ({ collection, actions: ['read'] })),
    }));
    const made = await call(god, 'POST', `/api/data/${PARENT}`, { title: 'old', secret: 's3cret' });
    parentId = (made.record ?? made).id;
    await call(god, 'POST', `/api/data/${CHILD}`, { parent: parentId });
  });

  afterAll(async () => {
    _setTuningForTests({});
    _setCacheForTests(null);
    if (!db) return;
    await dropTestCollection(db, CHILD);
    await dropTestCollection(db, PARENT);
  });

  it('shows a write to the parent, and hides a field closed on it, at once', async () => {
    expect(await expanded()).toMatchObject({ title: 'old', secret: 's3cret' });
    await call(god, 'PATCH', `/api/data/${PARENT}/${parentId}`, { title: 'new' });
    expect(await expanded()).toMatchObject({ title: 'new', secret: 's3cret' });
    await call(god, 'POST', '/api/admin/column-permissions', {
      collection_name: PARENT,
      column_name: 'secret',
      role: 'member',
      can_read: false,
      can_write: false,
    });
    const after = await expanded();
    expect(after.title).toBe('new');
    expect(JSON.stringify(after)).not.toContain('s3cret');
  });
});
