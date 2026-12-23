/**
 * `POST /api/sync/held` (ADR 0084): the rows a client may hold, as the caller
 * reads them now. A row that leaves the caller's reach without changing has no
 * change for `pull` to send, so the device kept it.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { entityAccessRegistry } from '../../lib/tenancy/entity-access.js';
import { getEnforcer, invalidateUserPermCache } from '../../lib/tenancy/permissions.js';
import { invalidateRlsCache } from '../../lib/tenancy/rls.js';
import {
  createGodSession,
  createMemberSession,
  dropTestCollection,
  forgetRuleObjects,
  getTestApp,
  harnessAvailable,
  ruleObjects,
  syncPull,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const COLL = `hheld_${Date.now()}`;
const OWNER = 'harness-sync-held';

/** The client's half, as `heldGroups` in the SDK computes it. */
const groupsOf = (ids: string[]) => {
  const out: Record<string, number> = {};
  for (const id of ids) {
    const g = id.slice(0, 2);
    out[g] = Number(BigInt(out[g] ?? 0) ^ BigInt(`0x${id.slice(-12)}`));
  }
  return out;
};

d('the rows a client may hold (in-process)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let ruleId = '';
  let member: { cookie: string; userId: string };
  const mine: string[] = [];
  const theirs: string[] = [];

  const held = async (body: object, cookie = member.cookie) => {
    const res = await app.request('/api/sync/held', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify(body),
    });
    return {
      status: res.status,
      body: (await res.json()) as {
        groups?: Record<string, number>;
        ids?: string[];
        resync?: boolean;
      },
    };
  };
  const send = (method: string, path: string, body: object) =>
    app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    await ruleObjects(db, COLL);
    god = await createGodSession(app, db);
    member = await createMemberSession(app, db);
    await DDLManager.createCollection(db, {
      name: COLL,
      fields: [
        { name: 'title', type: 'text', required: false, unique: false, indexed: false },
        { name: 'bucket', type: 'text', required: false, unique: false, indexed: false },
      ],
    } as never);
    await (await getEnforcer()).addPolicy(member.userId, '*', COLL, 'read');
    await invalidateUserPermCache(member.userId);
    for (const [ids, bucket] of [
      // First, so that a position past the readable rows is past these too.
      [theirs, 'closed'],
      [mine, 'open'],
    ] as const) {
      for (let i = 0; i < 4; i++) {
        const res = await send('POST', `/api/data/${COLL}`, { title: `${i}`, bucket });
        const out = (await res.json()) as { id?: string; data?: { id: string } };
        ids.push((out.data?.id ?? out.id)!);
      }
    }
    const rule = await send('POST', '/api/admin/rls', {
      collection: COLL,
      role: 'member',
      filter_field: 'bucket',
      filter_op: 'eq',
      filter_value_source: 'static:open',
      description: 'sync held',
    });
    expect(rule.status).toBeLessThan(300);
    const made = (await rule.json()) as { id?: string; policy?: { id: string } };
    ruleId = (made.policy?.id ?? made.id)!;
    await invalidateRlsCache(COLL);
  }, 60_000);

  afterEach(() => entityAccessRegistry.unregisterAll(OWNER));

  afterAll(async () => {
    if (!db) return;
    await forgetRuleObjects(db, COLL);
    await sql`DELETE FROM zvd_rls_policies WHERE collection = ${COLL}`.execute(db);
    await invalidateRlsCache(COLL);
    await (await getEnforcer()).removeFilteredPolicy(0, member.userId);
    await dropTestCollection(db, COLL);
  });

  it('answers the groups of the rows a pull gives the caller, and names no other', async () => {
    const pulled = (await syncPull(app, member.cookie, { collections: [COLL] })).body as {
      changes: Array<{ id: string }>;
    };
    expect(pulled.changes.map((ch) => ch.id).sort()).toEqual([...mine].sort());
    expect((await held({ collection: COLL })).body).toEqual({ groups: groupsOf(mine) });
    // Either name of the collection, as `pull` takes them.
    expect((await held({ collection: `zvd_${COLL}` })).body).toEqual({ groups: groupsOf(mine) });
    const all = [...mine, ...theirs].map((id) => id.slice(0, 2));
    const listed = await held({ collection: COLL, groups: [...new Set(all)] });
    expect(listed.body.ids!.sort()).toEqual([...mine].sort());
  });

  it('tells a row lost, which a pull does not', async () => {
    const before = (await syncPull(app, member.cookie, { collections: [COLL] })).body as {
      cursors: Record<string, string>;
    };
    const lost = mine.pop()!;
    // Given to someone else by an administrator, whom the rule does not bind.
    const res = await send('PATCH', `/api/data/${COLL}/${lost}`, { bucket: 'closed' });
    expect(res.status).toBe(200);
    theirs.push(lost);
    const after = await app.request('/api/sync/pull', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: member.cookie },
      body: JSON.stringify({ collections: [COLL], cursors: before.cursors }),
    });
    expect(((await after.json()) as { changes: unknown[] }).changes).toEqual([]);
    const own = await held({ collection: COLL, groups: [lost.slice(0, 2)] });
    expect(own.body.ids).not.toContain(lost);
    expect((await held({ collection: COLL })).body).toEqual({ groups: groupsOf(mine) });
  });

  it('is empty for a collection the caller may not read, or that does not exist', async () => {
    const stranger = await createMemberSession(app, db);
    expect(await held({ collection: COLL }, stranger.cookie)).toEqual({
      status: 200,
      body: { groups: {} },
    });
    const ids = await held({ collection: COLL, groups: [mine[0]!.slice(0, 2)] }, stranger.cookie);
    expect(ids.body).toEqual({ ids: [] });
    expect((await held({ collection: 'no_such_thing' })).body).toEqual({ groups: {} });
    expect((await held({ collection: COLL }, '')).status).toBe(401);
  });

  it('sends the client back to a full pull where extension code judges each row', async () => {
    entityAccessRegistry.registerAs(OWNER, `zvd_${COLL}`, () => 'allow');
    expect((await held({ collection: COLL })).body).toEqual({ resync: true });
  });

  it('refuses a body it cannot read', async () => {
    for (const body of [
      {},
      { collection: 1 },
      { collection: COLL, groups: [] },
      { collection: COLL, groups: ["7f'"] },
      { collection: COLL, groups: Array(33).fill('7f') },
    ]) {
      expect((await held(body)).status).toBe(400);
    }
  });

  it('tells the rows gained when a rule goes, which a pull does not', async () => {
    const before = (await syncPull(app, member.cookie, { collections: [COLL] })).body as {
      cursors: Record<string, string>;
    };
    expect((await send('DELETE', `/api/admin/rls/${ruleId}`, {})).status).toBeLessThan(300);
    const after = await app.request('/api/sync/pull', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: member.cookie },
      body: JSON.stringify({ collections: [COLL], cursors: before.cursors }),
    });
    const { changes } = (await after.json()) as { changes: Array<{ id: string }> };
    expect(changes.map((ch) => ch.id)).not.toContain(theirs[0]);
    expect((await held({ collection: COLL })).body).toEqual({
      groups: groupsOf([...mine, ...theirs]),
    });
  });
});
