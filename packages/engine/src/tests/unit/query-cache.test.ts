/**
 * Query-response cache (lib/data/query-cache.ts): the key, the no-op guards when
 * no cache backend is configured, and what an invalidation makes unreachable.
 */

import { describe, it, expect, afterEach, beforeEach } from 'bun:test';
import type Redis from 'ioredis';
import {
  buildQueryCacheKey,
  getQueryCache,
  invalidateQueryCache,
  invalidateQueryCacheForCollection,
  invalidateUserQueryCache,
  setQueryCache,
} from '../../lib/data/query-cache.js';
import { _setCacheForTests } from '../../lib/runtime/cache.js';
import { FakeRedis } from '../../testing/fake-redis.js';

let redis: FakeRedis;
beforeEach(() => {
  redis = new FakeRedis();
  _setCacheForTests(redis as unknown as Redis);
});
afterEach(() => {
  _setCacheForTests(null);
});

const key = async (...a: Parameters<typeof buildQueryCacheKey>) =>
  (await buildQueryCacheKey(...a))!;

describe('buildQueryCacheKey', () => {
  it('is the same for the same question, and names the tenant and the collection', async () => {
    const k = await key('orders', 'u1', '?x=1', 't1');
    expect(k).toBe(await key('orders', 'u1', '?x=1', 't1'));
    expect(k.startsWith('qc:t1:orders:')).toBe(true);
  });

  it('changes with the query string, user, tenant, and collection', async () => {
    const base = await key('c', 'u', '?q=1', 't');
    for (const other of [
      ['c', 'u', '?q=2', 't'],
      ['c', 'u2', '?q=1', 't'],
      ['c', 'u', '?q=1', 't2'],
      ['c', 'u', '?q=1', null],
      ['c2', 'u', '?q=1', 't'],
    ] as Parameters<typeof buildQueryCacheKey>[]) {
      expect(await key(...other)).not.toBe(base);
    }
  });
});

describe('without a backend', () => {
  it('caches nothing and throws nothing', async () => {
    _setCacheForTests(null);
    expect(await buildQueryCacheKey('c', 'u', '?q=1', 't')).toBeNull();
    expect(await getQueryCache('qc:_:c:abc')).toBeNull();
    await setQueryCache('qc:_:c:abc', { rows: [1, 2] }, 'u1');
    await invalidateUserQueryCache('u1');
    await invalidateQueryCache('contacts', 't1');
    await invalidateQueryCache('contacts');
  });
});

describe('with a backend', () => {
  it('round-trips a payload and indexes it under its user', async () => {
    const k = await key('contacts', 'u1', '?limit=5', 'tenant-a');
    await setQueryCache(k, { rows: [{ id: 1 }] }, 'u1');
    expect(await getQueryCache(k)).toEqual({ rows: [{ id: 1 }] });
    expect(redis.sets.get('user:qc-keys:u1')?.has(k)).toBe(true);
  });

  it('returns null for corrupt JSON in the cache', async () => {
    redis.store.set('qc:_:c:badhash', 'not-json{');
    expect(await getQueryCache('qc:_:c:badhash')).toBeNull();
  });

  it('skips caching oversized payloads', async () => {
    const k = await key('big', 'u1', '?all=1', null);
    await setQueryCache(k, { rows: 'x'.repeat(600 * 1024) }, 'u1');
    expect(redis.store.has(k)).toBe(false);
  });

  it('invalidateUserQueryCache drops indexed keys', async () => {
    const k = await key('orders', 'u9', '?q=1', 't1');
    await setQueryCache(k, { rows: [] }, 'u9');
    await invalidateUserQueryCache('u9');
    expect(redis.store.has(k)).toBe(false);
  });

  it('a write makes its tenant ask for another key, and only its tenant', async () => {
    const mine = await key('items', 'u1', '?a=1', 'tenant-x');
    const other = await key('items', 'u1', '?a=1', 'tenant-y');
    await invalidateQueryCache('items', 'tenant-x');
    expect(await key('items', 'u1', '?a=1', 'tenant-x')).not.toBe(mine);
    expect(await key('items', 'u1', '?a=1', 'tenant-y')).toBe(other);
  });

  it('a list read before a write and filed after it is never served', async () => {
    const before = await key('items', 'u1', '?a=1', 't');
    await invalidateQueryCache('items', 't');
    await setQueryCache(before, { rows: ['as it was'] }, 'u1');
    expect(await getQueryCache(await key('items', 'u1', '?a=1', 't'))).toBeNull();
  });

  it('invalidateQueryCacheForCollection reaches every tenant', async () => {
    const a = await key('shared', 'u1', '?x=1', 't-a');
    const b = await key('shared', 'u2', '?x=1', 't-b');
    await invalidateQueryCacheForCollection('shared');
    expect(await key('shared', 'u1', '?x=1', 't-a')).not.toBe(a);
    expect(await key('shared', 'u2', '?x=1', 't-b')).not.toBe(b);
  });
});
