/**
 * What `lib/tenancy/permissions.ts` keeps between requests: the god flag, shared
 * in Valkey and signed, and the permission and role answers, in this process.
 */

import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Database } from '../../db/index.js';
import {
  __localPermissionCacheSize,
  checkPermission,
  clearLocalPermissionCache,
  getUserRoles,
  initPermissions,
  invalidateGodCache,
  invalidateUserPermCache,
  isGodUser,
  runWithDomain,
} from '../../lib/tenancy/index.js';
import { DEFAULT_TENANT_ID } from '../../lib/tenancy/tenant-manager.js';
import { _setCacheForTests } from '../../lib/runtime/cache.js';
import { CannedDb } from './fixtures/canned-db.js';

const POLICY_ROWS = [
  { ptype: 'p', v0: 'editor', v1: '*', v2: 'contacts', v3: 'read', v4: null, v5: null },
  { ptype: 'g', v0: 'u-editor', v1: 'editor', v2: '*', v3: null, v4: null, v5: null },
  { ptype: 'g', v0: 'u-a', v1: 'editor', v2: 'tenant-a', v3: null, v4: null, v5: null },
  // The `member` baseline every account gets (sign-up hook / migration 059).
  { ptype: 'g', v0: 'u-editor', v1: 'member', v2: '*', v3: null, v4: null, v5: null },
  { ptype: 'g', v0: 'u-a', v1: 'member', v2: '*', v3: null, v4: null, v5: null },
];

function secret(): string {
  return process.env.BETTER_AUTH_SECRET!;
}

function encodeGod(userId: string, isGod: boolean): string {
  const value = isGod ? '1' : '0';
  const hmac = createHmac('sha256', secret()).update(`god:${userId}:${value}`).digest('hex');
  return `${value}:${hmac}`;
}

function makeCache(store = new Map<string, string>()) {
  const sets = new Map<string, Set<string>>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    setex: async (key: string, _ttl: number, value: string) => {
      store.set(key, value);
      return 'OK';
    },
    sadd: async (setKey: string, member: string) => {
      if (!sets.has(setKey)) sets.set(setKey, new Set());
      sets.get(setKey)!.add(member);
      return 1;
    },
    smembers: async (setKey: string) => [...(sets.get(setKey) ?? [])],
    expire: async () => 1,
    del: async (...keys: string[]) => {
      for (const k of keys) store.delete(k);
      return keys.length;
    },
    pipeline: () => ({
      get() {
        return this;
      },
      setex() {
        return this;
      },
      del() {
        return this;
      },
      exec: async () => [],
    }),
  };
}

function seedDb(): CannedDb {
  const canned = new CannedDb();
  canned.when(/FROM zvd_permissions/i, POLICY_ROWS);
  canned.when(/SELECT role FROM "user" WHERE id = /i, (q) => [
    { role: q.parameters[0] === 'u-god' ? 'god' : 'member' },
  ]);
  return canned;
}

beforeAll(async () => {
  process.env.BETTER_AUTH_SECRET ??= 'unit-test-secret-minimum-32-characters-xx';
  await initPermissions(seedDb().kysely as unknown as Database);
});

afterAll(async () => {
  _setCacheForTests(null);
  await initPermissions(seedDb().kysely as unknown as Database);
});

describe('isGodUser cache', () => {
  it('returns a valid HMAC cache hit without querying the DB', async () => {
    const store = new Map<string, string>([['god:u-god', encodeGod('u-god', true)]]);
    _setCacheForTests(makeCache(store) as never);
    const db = seedDb();
    await initPermissions(db.kysely as unknown as Database);
    expect(await isGodUser('u-god')).toBe(true);
    expect(db.executed(/SELECT role FROM "user"/i)).toHaveLength(0);
  });

  it('ignores tampered god cache and repopulates from DB', async () => {
    const store = new Map<string, string>([['god:u-god', '1:deadbeef']]);
    _setCacheForTests(makeCache(store) as never);
    const db = seedDb();
    await initPermissions(db.kysely as unknown as Database);
    expect(await isGodUser('u-god')).toBe(true);
    expect(db.executed(/SELECT role FROM "user"/i)).toHaveLength(1);
  });

  // The right shape, so only the signature comparison stands in the way.
  it('refuses a well-formed god flag with a forged signature', async () => {
    _setCacheForTests(makeCache(new Map([['god:u-forged', `1:${'0'.repeat(64)}`]])) as never);
    expect(await isGodUser('u-forged')).toBe(false);
  });

  it('ignores a god flag whose signature is not hex', async () => {
    _setCacheForTests(makeCache(new Map([['god:u-editor', '1:not-valid-hex']])) as never);
    const db = seedDb();
    await initPermissions(db.kysely as unknown as Database);
    expect(await isGodUser('u-editor')).toBe(false);
    expect(db.executed(/SELECT role FROM "user"/i)).toHaveLength(1);
  });

  it('still resolves god status when the cache write cannot sign', async () => {
    const store = new Map<string, string>();
    _setCacheForTests(makeCache(store) as never);
    await initPermissions(seedDb().kysely as unknown as Database);
    const saved = process.env.BETTER_AUTH_SECRET;
    delete process.env.BETTER_AUTH_SECRET;
    try {
      expect(await isGodUser('u-god')).toBe(true);
      expect(store.has('god:u-god')).toBe(false);
    } finally {
      process.env.BETTER_AUTH_SECRET = saved;
    }
  });

  it('invalidateGodCache deletes the god key', async () => {
    const store = new Map<string, string>([['god:u-editor', encodeGod('u-editor', false)]]);
    _setCacheForTests(makeCache(store) as never);
    await invalidateGodCache('u-editor');
    expect(store.has('god:u-editor')).toBe(false);
  });
});

describe('permission and role answers', () => {
  /** A cache that holds `value` under every key and counts who asks. */
  function lyingCache(value: string) {
    const asked: string[] = [];
    const cache = {
      ...makeCache(),
      get: async (key: string) => {
        asked.push(key);
        return value;
      },
      mget: async (...keys: string[]) => {
        asked.push(...keys);
        return keys.map(() => value);
      },
    };
    return { cache, asked };
  }

  it('are never read from the shared cache, whatever it holds', async () => {
    clearLocalPermissionCache();
    const { cache, asked } = lyingCache('1:' + '0'.repeat(64));
    _setCacheForTests(cache as never);
    await runWithDomain(DEFAULT_TENANT_ID, async () => {
      expect(await checkPermission('u-editor', 'contacts', 'delete')).toBe(false);
      expect(await checkPermission('u-editor', 'contacts', 'read')).toBe(true);
      expect(await getUserRoles('u-editor')).toEqual(['editor', 'member']);
    });
    expect(asked.filter((k) => !/^(god|urole):/.test(k))).toEqual([]);
  });

  it('are not written to the shared cache either', async () => {
    clearLocalPermissionCache();
    const store = new Map<string, string>();
    _setCacheForTests(makeCache(store) as never);
    await runWithDomain(DEFAULT_TENANT_ID, async () => {
      expect(await checkPermission('u-editor', 'contacts', 'read')).toBe(true);
      expect(await getUserRoles('u-editor')).toEqual(['editor', 'member']);
    });
    expect([...store.keys()].filter((k) => !/^(god|urole):/.test(k))).toEqual([]);
  });

  it('are kept apart for each tenant', async () => {
    clearLocalPermissionCache();
    _setCacheForTests(makeCache() as never);
    for (const [tenant, roles, read] of [
      ['tenant-a', ['editor', 'member'], true],
      ['tenant-b', ['member'], false],
      ['tenant-a', ['editor', 'member'], true],
    ] as const) {
      await runWithDomain(tenant, async () => {
        expect(await getUserRoles('u-a')).toEqual([...roles]);
        expect(await checkPermission('u-a', 'contacts', 'read')).toBe(read);
      });
    }
  });

  it('file every resource no policy names under one entry', async () => {
    // The flood bound: invented names must not each cost an entry (and an
    // enforce()). A name a policy mentions keeps its own entry.
    clearLocalPermissionCache();
    for (const name of ['invented-a', 'invented-b', 'invented-c']) {
      expect(await checkPermission('u-editor', name, 'read')).toBe(false);
    }
    expect(__localPermissionCacheSize()).toBe(1);
    expect(await checkPermission('u-editor', 'contacts', 'read')).toBe(true);
    expect(__localPermissionCacheSize()).toBe(2);
  });

  it('a caller that changes the list it was given does not change the next answer', async () => {
    clearLocalPermissionCache();
    await runWithDomain(DEFAULT_TENANT_ID, async () => {
      (await getUserRoles('u-editor')).push('admin');
      expect(await getUserRoles('u-editor')).toEqual(['editor', 'member']);
    });
  });

  it('invalidateUserPermCache drops them with the shared god and role flags', async () => {
    const store = new Map<string, string>([
      ['god:u-editor', encodeGod('u-editor', false)],
      ['urole:u-editor', 'x'],
      ['user:perm-keys:u-editor', 'legacy'],
    ]);
    _setCacheForTests(makeCache(store) as never);
    await checkPermission('u-editor', 'contacts', 'read');
    expect(__localPermissionCacheSize()).toBeGreaterThan(0);

    await invalidateUserPermCache('u-editor');
    expect([...store.keys()]).toEqual([]);
    expect(__localPermissionCacheSize()).toBe(0);
  });
});
