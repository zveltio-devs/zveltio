/**
 * Transparent query result cache backed by Valkey (Redis).
 *
 * Cache keys: `qc:{tenantId}:{collection}:{hash}` where hash is a
 * deterministic fingerprint of (userId, URL and what the caller may read, the
 * collection's generation). Tenant is part of the KEY namespace (not just the
 * hash input) so:
 *   1. Invalidation can be tenant-scoped (a write in tenant A doesn't
 *      churn tenant B's hot cache).
 *   2. The same userId switching between tenants via X-Tenant-Slug
 *      cannot retrieve another tenant's cached response — without this
 *      the same user+URL combination across tenants collided on the
 *      same key and the second tenant would receive the first's rows.
 *
 * TTL: the `query_cache_ttl_seconds` setting (default 10 s, 0 = off; lib/tuning.ts).
 * Invalidation: a write gives the collection a new generation in its tenant, and
 * every key of the old one is never asked for again. The key is made BEFORE the
 * rows are read, so a list read just before a write and filed just after it is
 * lost too; dropping the keys left that one served for the TTL.
 */

import { cacheHits, cacheMisses, getCache } from '../runtime/index.js';
import { onAfterCommit } from '../tenancy/index.js';
import { createHash, randomUUID } from 'crypto';
import { tuning } from '../tuning.js';

const MAX_VALUE_BYTES = 512 * 1024; // 512KB — don't cache huge responses

// Sentinel used when no tenant context is present (single-tenant mode).
// `_` is invalid in tenant slugs/uuids so there's no collision with a
// real tenant.
const NO_TENANT = '_';

function hashKey(parts: string[]): string {
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16);
}

/** Longer than any entry lives: `query_cache_ttl_seconds` is an hour at most. */
const GENERATION_TTL_SECONDS = 3605;
/** In place of a tenant: the generation of a collection's lists in every tenant. */
const EVERY_TENANT = '*';
const generationKey = (tenant: string, collection: string) => `qcg:${tenant}:${collection}`;

/** Null: nothing is cached now. Made before the rows are read (see above). */
export async function buildQueryCacheKey(
  collection: string,
  userId: string,
  queryString: string,
  tenantId: string | null = null,
): Promise<string | null> {
  const cache = getCache();
  if (!cache || tuning('query_cache_ttl_seconds') <= 0) return null;
  const t = tenantId ?? NO_TENANT;
  try {
    const generations = await cache.mget(
      generationKey(t, collection),
      generationKey(EVERY_TENANT, collection),
    );
    return `qc:${t}:${collection}:${hashKey([userId, queryString, ...generations.map(String)])}`;
  } catch {
    return null;
  }
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export async function getQueryCache(key: string): Promise<any | null> {
  const cache = getCache();
  const ttl = tuning('query_cache_ttl_seconds');
  if (!cache || ttl <= 0) return null;
  try {
    const val = await cache.get(key);
    if (!val) {
      cacheMisses.inc({});
      return null;
    }
    cacheHits.inc({});
    return JSON.parse(val);
  } catch {
    cacheMisses.inc({});
    return null;
  }
}

export async function setQueryCache(
  key: string,
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  value: any,
  userId?: string | null,
): Promise<void> {
  const cache = getCache();
  const ttl = tuning('query_cache_ttl_seconds');
  if (!cache || ttl <= 0) return;
  try {
    const serialized = JSON.stringify(value);
    if (serialized.length > MAX_VALUE_BYTES) return; // skip oversized responses
    await cache.setex(key, ttl, serialized);
    // Indexed by user (the cached rows are RLS-filtered + column-masked for
    // THIS user's role) so a role grant/revoke can drop just their entries —
    // the key hashes userId, so it can't be pattern-matched otherwise.
    if (userId) {
      const userIndex = `user:qc-keys:${userId}`;
      await cache.sadd(userIndex, key);
      await cache.expire(userIndex, ttl + 5);
    }
  } catch {
    // Non-critical — just skip caching
  }
}

/**
 * Invalidate every cached query response computed for a user. Called when the
 * user's authorization changes (Casbin role grant/revoke, membership change) —
 * the cache holds rows already shaped by their old role, so without this a
 * viewer→admin promotion (or the reverse) is served stale for up to the TTL.
 */
export async function invalidateUserQueryCache(userId: string): Promise<void> {
  const cache = getCache();
  if (!cache) return;
  try {
    const userIndex = `user:qc-keys:${userId}`;
    const keys = await cache.smembers(userIndex);
    if (keys.length > 0) await cache.del(...keys, userIndex);
    else await cache.del(userIndex);
  } catch {
    // Non-critical
  }
}

export async function invalidateQueryCache(
  collection: string,
  tenantId: string | null = null,
): Promise<void> {
  const cache = getCache();
  if (!cache) return;
  try {
    await cache.setex(
      generationKey(tenantId ?? NO_TENANT, collection),
      GENERATION_TTL_SECONDS,
      randomUUID(),
    );
  } catch {
    // Non-critical
  }
}

/**
 * After a delete commits: the cached lists of the collections it `reached`
 * through a foreign key (`cascadeRefusal`). They name the deleted record in an
 * m2o or m2m field, or hold a row that went with it. In every unit: a tree's
 * shared record is named from the units under it.
 */
export function dropReachedLists(reached: Set<string>): void {
  for (const collection of reached) {
    onAfterCommit(() => invalidateQueryCacheForCollection(collection));
  }
}

/**
 * Invalidate a collection's query cache across ALL tenants: a delete reached it,
 * or a row policy or column permission on it changed.
 */
export const invalidateQueryCacheForCollection = (collection: string): Promise<void> =>
  invalidateQueryCache(collection, EVERY_TENANT);
