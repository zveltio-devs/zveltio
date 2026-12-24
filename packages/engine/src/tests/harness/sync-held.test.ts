/**
 * `POST /api/sync/held` (ADR 0084): the rows a client may hold, as the caller
 * reads them now. A row that leaves the caller's reach without changing has no
 * change for `pull` to send, so the device kept it.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager, queryAlterRegistry } from '../../lib/data/index.js';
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
      [theirs, 'closed'],
      [mine, 'open'],
    ] as const) {
      for (let i = 0; i < 4; i++) {
        const res = await send('POST', `/api/data/${COLL}`, { title: `${i}`, bucket });
        const out = (await res.json()) as { id?: string; data?: { id: string } };
        ids.push((out.data?.id ?? out.id)!);
      }
    }
  }, 60_000);

  afterEach(() => {
    entityAccessRegistry.unregisterAll(OWNER);
    queryAlterRegistry.unregisterAll(OWNER);
  });

  afterAll(async () => {
    if (!db) return;
    await forgetRuleObjects(db, COLL);
    await sql`DELETE FROM zvd_rls_policies WHERE collection = ${COLL}`.execute(db);
    await invalidateRlsCache(COLL);
    await (await getEnforcer()).removeFilteredPolicy(0, member.userId);
    await dropTestCollection(db, COLL);
  });

  /** What the next pull after `cursors` brings the member. */
  const changesAfter = async (cursors: Record<string, string>) => {
    const res = await app.request('/api/sync/pull', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: member.cookie },
      body: JSON.stringify({ collections: [COLL], cursors }),
    });
    return ((await res.json()) as { changes: unknown[] }).changes;
  };

  it('tells the rows lost to a new rule and gained when it goes, which a pull does not', async () => {
    const all = [...mine, ...theirs];
    let cursors: Record<string, string> = {};
    const seen = new Set<string>();
    // The newest rows wait for the transactions open beside this one.
    for (let i = 0; i < 50 && seen.size < all.length; i++) {
      const page = (await syncPull(app, member.cookie, { collections: [COLL], cursors })).body as {
        changes: Array<{ id: string }>;
        cursors: Record<string, string>;
      };
      for (const ch of page.changes) seen.add(ch.id);
      cursors = { ...cursors, ...page.cursors };
    }
    expect([...seen].sort()).toEqual([...all].sort());
    expect((await held({ collection: COLL })).body).toEqual({ groups: groupsOf(all) });

    const made = await send('POST', '/api/admin/rls', {
      collection: COLL,
      role: '*',
      filter_field: 'bucket',
      filter_op: 'eq',
      filter_value_source: 'static:open',
      description: 'sync held',
    });
    expect(made.status).toBe(201);
    const { policy } = (await made.json()) as { policy: { id: string } };
    expect(await changesAfter(cursors)).toEqual([]);
    expect((await held({ collection: COLL })).body).toEqual({ groups: groupsOf(mine) });
    // Either name of the collection, as `pull` takes them; no lost row is named.
    const groups = [...new Set(all.map((id) => id.slice(0, 2)))];
    const listed = await held({ collection: `zvd_${COLL}`, groups });
    expect(listed.body.ids!.sort()).toEqual([...mine].sort());

    expect((await send('DELETE', `/api/admin/rls/${policy.id}`, {})).status).toBe(200);
    expect(await changesAfter(cursors)).toEqual([]);
    expect((await held({ collection: COLL })).body).toEqual({ groups: groupsOf(all) });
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

  // The database hides unreadable rows by itself, so only the answer's shape
  // shows that the permission is asked first.
  it('does not tell a caller without the permission that extension code judges the rows', async () => {
    const stranger = await createMemberSession(app, db);
    entityAccessRegistry.registerAs(OWNER, `zvd_${COLL}`, () => 'allow');
    expect((await held({ collection: COLL }, stranger.cookie)).body).toEqual({ groups: {} });
  });

  it('leaves out the rows an extension query alter hides', async () => {
    queryAlterRegistry.registerAs(OWNER, `zvd_${COLL}`, (qb: any) =>
      qb.where('bucket', '=', 'open'),
    );
    expect((await held({ collection: COLL })).body).toEqual({ groups: groupsOf(mine) });
    const groups = [...new Set([...mine, ...theirs].map((id) => id.slice(0, 2)))];
    expect((await held({ collection: COLL, groups })).body.ids!.sort()).toEqual([...mine].sort());
  });

  it('refuses a comparison past the ceiling, and answers the next one', async () => {
    queryAlterRegistry.registerAs(OWNER, `zvd_${COLL}`, (qb: any) =>
      qb.where(sql`pg_sleep(6) IS NOT NULL`),
    );
    const slow = await held({ collection: COLL });
    expect(slow.status).toBe(422);
    expect(slow.body).toMatchObject({ code: 'held_too_costly' });
    expect(slow.body.groups).toBeUndefined();
    queryAlterRegistry.unregisterAll(OWNER);
    expect((await held({ collection: COLL })).body).toEqual({
      groups: groupsOf([...mine, ...theirs]),
    });
  }, 15_000);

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
});
