/**
 * The bus is lossy; the table is not. An instance that missed a policy message
 * must still converge on `zvd_permissions`.
 *
 * The realtime bus drops what is published while a subscriber is away (a Valkey
 * reconnect, a lost NOTIFY). Before `reconcilePolicies` an instance that missed a
 * REVOKE kept honouring it until the next change to the same rules or a restart.
 * Each test here changes the table behind the enforcer's back, exactly what a
 * missed message looks like from the receiving side, and runs one reconcile tick.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { realtimeBus, type RealtimeBusMessage } from '../../lib/runtime/index.js';
import {
  accessGeneration,
  checkPermission,
  clearLocalPermissionCache,
  getEnforcer,
  invalidateAllPermissionCaches,
  materializeDefaultGrants,
  reconcilePolicies,
} from '../../lib/tenancy/index.js';
import { runWithDomain } from '../../lib/tenancy/tenant-context.js';
import {
  _wsPermCacheForTests,
  broadcastEvent,
  revalidateWsSubscriptions,
} from '../../routes/ws.js';
import {
  createMemberSession,
  forgetRuleObjects,
  getTestApp,
  harnessAvailable,
  ruleObjects,
  wsUpgradeData,
} from '../../testing/app-harness.js';
import type { RealtimeScope } from '../../lib/data/read-scope.js';

/** A read gate that admits every row and hides no column. */
const openScope = (table: string): RealtimeScope => ({
  table,
  // Current whenever asked: these probes are not about a rule change.
  get generation() {
    return accessGeneration();
  },
  fingerprint: '',
  rls: [],
  columns: { hidden: new Set(), readOnly: new Set() },
  unserved: [],
  altersRestrict: false,
  entityChecks: false,
  query: (qb) => qb,
  keep: async (rows) => rows,
  admits: () => true,
  shape: (row) => row,
  readable: () => true,
  reaches: () => true,
});

const d = harnessAvailable() ? describe : describe.skip;
const TENANT = '00000000-0000-0000-0000-000000000001';
const tag = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
/** Rule objects: the database refuses a rule on an object that does not exist (migration 116). */
const OBJECTS = [
  `rc_other5_${tag}`,
  `rc_other8_${tag}`,
  `rc_res1_${tag}`,
  `rc_res2_${tag}`,
  `rc_res3_${tag}`,
  `rc_res4_${tag}`,
  `rc_res5_${tag}`,
  `rc_res5b_${tag}`,
  `rc_res7_${tag}`,
  `rc_res7a_${tag}`,
  `rc_res7b_${tag}`,
  `rc_res7k_${tag}`,
  `rc_res8_${tag}`,
  `rc_res8b_${tag}`,
];

d('policy reconcile', () => {
  let db: Database;
  let principal: unknown;
  const sent: Array<Omit<RealtimeBusMessage, 'originId'>> = [];
  const bus = realtimeBus();
  const origPublish = bus.publish;

  const check = (user: string, resource: string) =>
    runWithDomain(TENANT, () => checkPermission(user, resource, 'read'));

  /** A rule written or removed by "another instance" whose message never arrived. */
  const insertRow = (rule: string[]) =>
    sql`INSERT INTO zvd_permissions (ptype, v0, v1, v2, v3)
        VALUES ('p', ${rule[0]}, ${rule[1]}, ${rule[2]}, ${rule[3]})`.execute(db);
  const deleteRow = (rule: string[]) =>
    sql`DELETE FROM zvd_permissions WHERE ptype = 'p' AND v0 = ${rule[0]} AND v1 = ${rule[1]}
          AND v2 = ${rule[2]} AND v3 = ${rule[3]}`.execute(db);

  beforeAll(async () => {
    const { app, db: testDb } = await getTestApp();
    db = testDb;
    await ruleObjects(db, ...OBJECTS);
    // A live session for the hand-built sockets: the sweep closes one without.
    const member = await createMemberSession(app, db);
    principal = (await wsUpgradeData(app, { cookie: member.cookie }))?.principal;
    bus.publish = async (payload) => {
      sent.push(payload);
    };
    // Whatever earlier suites left behind, start from a settled enforcer.
    await reconcilePolicies();
  });

  afterAll(async () => {
    await forgetRuleObjects(db, ...OBJECTS);
    bus.publish = origPublish;
    await sql`DELETE FROM zvd_permissions WHERE v0 LIKE ${`%${tag}%`} OR v2 LIKE ${`%${tag}%`}`.execute(
      db,
    );
    await reconcilePolicies();
    clearLocalPermissionCache();
  });

  it('a revoke whose message was lost stops being honoured at the next tick', async () => {
    const e = await getEnforcer();
    const user = `rc-u1-${tag}`;
    const role = `rc_role1_${tag}`;
    const rule = [role, '*', `rc_res1_${tag}`, 'read'];
    await e.addRoleForUser(user, role, TENANT);
    await e.addPolicy(...rule);
    await reconcilePolicies();
    expect(await check(user, rule[2]!)).toBe(true);

    await deleteRow(rule);
    expect(await check(user, rule[2]!)).toBe(true); // stale, as a replica that missed it

    expect(await reconcilePolicies()).toBe(true);
    expect(await check(user, rule[2]!)).toBe(false);
    expect((await getEnforcer()).getModel().hasPolicy('p', 'p', rule)).toBe(false);
  });

  it('a grant whose message was lost arrives at the next tick', async () => {
    const e = await getEnforcer();
    const user = `rc-u2-${tag}`;
    const role = `rc_role2_${tag}`;
    const rule = [role, '*', `rc_res2_${tag}`, 'read'];
    await e.addRoleForUser(user, role, TENANT);
    await reconcilePolicies();

    await insertRow(rule);
    expect(await check(user, rule[2]!)).toBe(false);

    expect(await reconcilePolicies()).toBe(true);
    expect(await check(user, rule[2]!)).toBe(true);
  });

  it('a lost revoke and a lost grant in the same tick both land', async () => {
    // What a bulk permission replace on another instance looks like when its
    // messages are lost: one rule gone, another added, the count unchanged. A
    // comparison that only counted rules, or only checked one direction, would
    // call the stale model current and keep the revoked rule live.
    const e = await getEnforcer();
    const user = `rc-u7-${tag}`;
    const role = `rc_role7_${tag}`;
    const revoked = [role, '*', `rc_res7a_${tag}`, 'read'];
    const granted = [role, '*', `rc_res7b_${tag}`, 'read'];
    await e.addRoleForUser(user, role, TENANT);
    await e.addPolicy(...revoked);
    await reconcilePolicies();
    expect(await check(user, revoked[2]!)).toBe(true);

    await deleteRow(revoked);
    await insertRow(granted);

    expect(await reconcilePolicies()).toBe(true);
    expect(await check(user, revoked[2]!)).toBe(false);
    expect(await check(user, granted[2]!)).toBe(true);
  });

  it('a write to an enforcer a reconcile already replaced reaches the live one', async () => {
    // A request fetched the enforcer, a tick swapped it, then the request wrote.
    // The table has the rule; the live model must get it without waiting for
    // the next tick.
    const stale = await getEnforcer();
    const user = `rc-u8-${tag}`;
    const role = `rc_role8_${tag}`;
    const rule = [role, '*', `rc_res8_${tag}`, 'read'];
    await stale.addRoleForUser(user, role, TENANT);
    await insertRow([`rc_other8_${tag}`, '*', `rc_res8b_${tag}`, 'read']);
    expect(await reconcilePolicies()).toBe(true);
    expect(await getEnforcer()).not.toBe(stale);

    await stale.addPolicy(...rule);

    const deadline = Date.now() + 3_000;
    while (!(await getEnforcer()).getModel().hasPolicy('p', 'p', rule) && Date.now() < deadline) {
      await Bun.sleep(20);
    }
    expect(await check(user, rule[2]!)).toBe(true);
  });

  it('a tick after a change the bus did deliver rebuilds nothing', async () => {
    const e = await getEnforcer();
    await reconcilePolicies();
    await e.addPolicy(`rc_role3_${tag}`, '*', `rc_res3_${tag}`, 'read'); // table and model agree
    expect(await reconcilePolicies()).toBe(false);
    expect(await getEnforcer()).toBe(e);
  });

  it('a tick with nothing changed rebuilds nothing', async () => {
    await reconcilePolicies();
    const before = await getEnforcer();
    expect(await reconcilePolicies()).toBe(false);
    expect(await getEnforcer()).toBe(before);
  });

  it('a check that straddles the swap does not cache the pre-swap answer', async () => {
    const e = await getEnforcer();
    const user = `rc-u4-${tag}`;
    const role = `rc_role4_${tag}`;
    const rule = [role, '*', `rc_res4_${tag}`, 'read'];
    await e.addRoleForUser(user, role, TENANT);
    await e.addPolicy(...rule);
    await reconcilePolicies();
    clearLocalPermissionCache();

    // The tick lands while the check is between reading roles and policies.
    const live = await getEnforcer();
    const orig = live.getImplicitRolesForUser.bind(live);
    live.getImplicitRolesForUser = async (...args: Parameters<typeof orig>) => {
      const roles = await orig(...args);
      // Only the check under test: a background socket re-check on the shared
      // enforcer would otherwise fire the tick first (see ws-broadcast-authorisation).
      if (args[0] !== user) return roles;
      await deleteRow(rule);
      expect(await reconcilePolicies()).toBe(true);
      return roles;
    };
    try {
      await check(user, rule[2]!); // either answer is right for THIS request
    } finally {
      live.getImplicitRolesForUser = orig;
    }
    expect(await check(user, rule[2]!)).toBe(false);
  });

  it('a local write that overlaps a rebuild is not swapped away', async () => {
    const e = await getEnforcer();
    const user = `rc-u5-${tag}`;
    const role = `rc_role5_${tag}`;
    const rule = [role, '*', `rc_res5_${tag}`, 'read'];
    await e.addRoleForUser(user, role, TENANT);
    await e.addPolicy(...rule);
    await reconcilePolicies();
    expect(await check(user, rule[2]!)).toBe(true); // also warms the god memo

    // Something for the tick to rebuild for: a grant whose message was lost.
    await insertRow([`rc_other5_${tag}`, '*', `rc_res5b_${tag}`, 'read']);

    // Hold the row, so the revoke below is in flight for the whole tick.
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => {
      locked = r;
    });
    const lock = db.transaction().execute(async (trx) => {
      await sql`SELECT 1 FROM zvd_permissions WHERE ptype = 'p' AND v0 = ${role} FOR UPDATE`.execute(
        trx,
      );
      locked();
      await held;
    });
    await isLocked;

    // An admin request, on the enforcer it fetched — the live one.
    const revoke = (await getEnforcer()).removePolicy(...rule);
    await reconcilePolicies();
    release();
    await lock;
    await revoke;

    // Answered before any follow-up reconcile could run: the live enforcer must
    // be the one the revoke went to.
    expect(await check(user, rule[2]!)).toBe(false);
    expect(await reconcilePolicies()).toBe(true);
    expect(await check(user, rule[2]!)).toBe(false);
  });

  it('refuses a transaction handle rather than announce grants before they commit', async () => {
    const res = `rc_trx_${tag}`;
    sent.length = 0;
    await db
      .transaction()
      .execute(async (trx) => {
        await expect(materializeDefaultGrants(trx, [res])).rejects.toThrow(
          /not inside a transaction/,
        );
        throw new Error('rollback');
      })
      .catch(() => {});
    expect(sent).toHaveLength(0);
    expect((await getEnforcer()).getModel().getFilteredPolicy('p', 'p', 2, res)).toHaveLength(0);
  });

  it('an open WebSocket subscription ends when its read is revoked', async () => {
    const e = await getEnforcer();
    const user = `rc-u7-${tag}`;
    const role = `rc_role7_${tag}`;
    const res = `rc_res7_${tag}`;
    const kept = `rc_res7k_${tag}`;
    await e.addRoleForUser(user, role, TENANT);
    await e.addPolicy(role, '*', res, 'read');
    await e.addPolicy(role, '*', kept, 'read');

    const { connections, indexSubscription } = _wsPermCacheForTests();
    const frames: string[] = [];
    const connId = `rc-ws-${tag}`;
    connections.set(connId, {
      userId: user,
      user: { id: user, role: 'member' } as never,
      tenantId: TENANT,
      ws: { send: (f: string) => frames.push(f) },
      subscriptions: new Set([res, `${res}:insert`, kept]),
      connectedAt: Date.now(),
      authType: 'session',
      principal: principal as never,
      access: new Map([
        [res, openScope(res)],
        [kept, openScope(kept)],
      ]),
    });
    for (const ch of [res, `${res}:insert`, kept]) indexSubscription(ch, connId);
    try {
      broadcastEvent(res, 'insert', { id: 'before' }, TENANT);
      expect(frames.join('')).toContain('"before"');

      // DELETE /policies: the rule, then the route's invalidation.
      await e.removePolicy(role, '*', res, 'read');
      await invalidateAllPermissionCaches();
      await revalidateWsSubscriptions();

      const conn = connections.get(connId)!;
      expect([...conn.subscriptions]).toEqual([kept]);
      expect(frames.some((f) => f.includes('"unsubscribed"') && f.includes(res))).toBe(true);
      frames.length = 0;
      broadcastEvent(res, 'insert', { id: 'after' }, TENANT);
      broadcastEvent(kept, 'insert', { id: 'still' }, TENANT);
      expect(frames.join('')).not.toContain('"after"');
      expect(frames.join('')).toContain('"still"');
    } finally {
      connections.delete(connId);
    }
  });

  it('a WebSocket re-check that throws keeps the subscription; the retry lands a revoke', async () => {
    const e = await getEnforcer();
    const user = `rc-u8-${tag}`;
    const role = `rc_role8_${tag}`;
    const res = `rc_res8_${tag}`;
    await e.addRoleForUser(user, role, TENANT);
    await e.addPolicy(role, '*', res, 'read');

    const { connections, indexSubscription } = _wsPermCacheForTests();
    const frames: string[] = [];
    const connId = `rc-ws8-${tag}`;
    connections.set(connId, {
      userId: user,
      user: { id: user, role: 'member' } as never,
      tenantId: TENANT,
      ws: { send: (f: string) => frames.push(f) },
      subscriptions: new Set([res]),
      connectedAt: Date.now(),
      authType: 'session',
      principal: principal as never,
      access: new Map([[res, openScope(res)]]),
    });
    indexSubscription(res, connId);
    const subs = () => [...connections.get(connId)!.subscriptions];
    try {
      // The policy lookup fails — an outage, not a revoke.
      e.getPolicy = async () => {
        throw new Error('policy lookup down');
      };
      await invalidateAllPermissionCaches();
      expect(await revalidateWsSubscriptions()).toBe(true);
      expect(subs()).toEqual([res]);
      expect(frames.some((f) => f.includes('"unsubscribed"'))).toBe(false);

      // Revoked during the outage: that sweep fails too and schedules the retry.
      await e.removePolicy(role, '*', res, 'read');
      await invalidateAllPermissionCaches();
      await Bun.sleep(100);
      expect(subs()).toEqual([res]);

      // Lookups recover and no further policy change arrives: only the retry
      // sweep can end the subscription now.
      Reflect.deleteProperty(e, 'getPolicy');
      for (let i = 0; i < 80 && subs().length > 0; i++) await Bun.sleep(100);
      expect(subs()).toEqual([]);
      expect(frames.some((f) => f.includes('"forbidden"') && f.includes(res))).toBe(true);
    } finally {
      Reflect.deleteProperty(e, 'getPolicy');
      connections.delete(connId);
    }
  }, 15_000);
});
