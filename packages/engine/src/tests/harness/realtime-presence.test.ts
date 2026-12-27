/**
 * Who has a record open (`lib/data/presence.ts`): the channel
 * `record:<collection>:<id>`, for whoever may read that record, over the
 * WebSocket and the SSE stream. The list of people is what must not leak: it is
 * asked for by record, so it is gated by the record.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { _presenceForTests, receivePresence } from '../../lib/data/presence.js';
import { PRESENCE_EVENT, realtimeBus } from '../../lib/runtime/index.js';
import { __sweepIdle, createRlsPolicy, DEFAULT_TENANT_ID } from '../../lib/tenancy/index.js';
import { _sseConnectionsForTests, broadcastDataEvent } from '../../routes/realtime.js';
import { websocketHandler } from '../../routes/ws.js';
import {
  asDefaultTenant,
  asTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
  wsUpgradeData,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const DOC = `pr_doc_${SFX}`;
const TREE = `pr_tree_${SFX}`;
const CLOSED = `pr_closed_${SFX}`;
const T = { id: crypto.randomUUID(), slug: `pr-${SFX.replace('_', '-')}` };
type Rec = Record<string, unknown>;

d('presence on a record', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let ana: { cookie: string; userId: string };
  let bob: { cookie: string; userId: string };
  let sockets = 0;
  const open: { data: { id: string } }[] = [];
  const published: Rec[] = [];
  const bus = realtimeBus();
  const { publish } = bus;

  const call = async (method: string, path: string, body?: unknown, headers: Rec = {}) => {
    const res = await app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie: god, ...headers } as never,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as Rec };
  };
  const doc = async (more: Rec = {}) =>
    (await call('POST', `/api/data/${DOC}`, { name: 'n', state: 'open', ...more })).body
      .id as string;
  const channel = (id: string, coll = DOC) => `record:${coll}:${id}`;

  /** A socket through the real upgrade, and the frames it was sent. */
  async function socket(headers: Record<string, string>) {
    const data = (await wsUpgradeData(app, headers)) as Rec;
    const frames: Rec[] = [];
    const ws = {
      data: { ...data, id: `ws_pr_${++sockets}_${SFX}` },
      send: (p: string) => frames.push(JSON.parse(p)),
      close: () => {},
    };
    open.push(ws);
    websocketHandler.open(ws as never);
    const say = (msg: Rec) => websocketHandler.message(ws as never, JSON.stringify(msg));
    return {
      frames,
      say,
      join: async (ch: string) => {
        await say({ type: 'subscribe', channel: ch });
        return frames.some((f) => f.type === 'subscribed' && f.channel === ch);
      },
      leave: (ch: string) => say({ type: 'unsubscribe', channel: ch }),
      close: () => websocketHandler.close(ws as never),
      /** The people on `ch` as last told, or null when told none. */
      people: (ch: string) => {
        const f = frames.filter((x) => x.type === 'presence' && x.channel === ch).at(-1);
        return f ? (f.users as { id: string }[]).map((u) => u.id).sort() : null;
      },
      off: (ch: string) =>
        frames.some((f) => f.type === 'unsubscribed' && f.channel === ch && f.reason),
    };
  }
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 100 && !done(); i++) await Bun.sleep(20);
    expect(done()).toBe(true);
  };
  const ids = (...people: { userId: string }[]) => people.map((p) => p.userId).sort();

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    const text = (name: string) => ({ name, type: 'text' });
    for (const name of [DOC, CLOSED]) {
      await DDLManager.createCollection(db, {
        name,
        fields: [text('name'), text('state')],
      } as never);
    }
    await DDLManager.createCollection(db, {
      name: TREE,
      readReach: 'tree',
      fields: [text('name')],
    } as never);
    const read = [DOC, TREE].map((collection) => ({ collection, actions: ['read', 'update'] }));
    ana = await createMemberSession(app, db, { grants: read });
    bob = await createMemberSession(app, db, { grants: read });
    await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
              VALUES (${T.id}::uuid, ${T.slug}, 'pr', 'active', ${DEFAULT_TENANT_ID}::uuid)`.execute(
      db,
    );
    await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role)
              VALUES (${T.id}::uuid, ${bob.userId}, 'member')`.execute(db);
    await createRlsPolicy({
      collection: DOC,
      role: 'member',
      filter_field: 'state',
      filter_op: 'neq',
      filter_value_source: 'static:secret',
    });
    await __sweepIdle();
    bus.publish = async (e) => {
      if (e.event === PRESENCE_EVENT) published.push(e as never);
    };
  }, 60_000);

  afterAll(async () => {
    bus.publish = publish;
    for (const ws of open) websocketHandler.close(ws as never);
    if (!db) return;
    await sql`DELETE FROM zvd_rls_policies WHERE collection = ${DOC}`.execute(db);
    for (const c of [DOC, TREE, CLOSED]) await dropTestCollection(db, c).catch(() => {});
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ${T.id}::uuid`.execute(db);
    await sql`DELETE FROM zv_tenants WHERE id = ${T.id}::uuid`.execute(db);
  });

  it('each person hears who has the record open, by id and name alone', async () => {
    const ch = channel(await doc());
    const a = await socket({ cookie: ana.cookie });
    const b = await socket({ cookie: bob.cookie });
    const b2 = await socket({ cookie: bob.cookie });
    expect(await a.join(ch)).toBe(true);
    expect(a.people(ch)).toEqual(ids(ana));
    expect(await b.join(ch)).toBe(true);
    expect(a.people(ch)).toEqual(ids(ana, bob));
    expect(b.people(ch)).toEqual(ids(ana, bob));
    const users = a.frames.at(-1)!.users as Rec[];
    for (const u of users) expect(Object.keys(u).sort()).toEqual(['id', 'name']);
    expect(JSON.stringify(a.frames)).not.toContain('@test.local');

    // A second tab is the same person: nobody came, and closing one, nobody left.
    const told = a.frames.length;
    await b2.join(ch);
    expect(b2.people(ch)).toEqual(ids(ana, bob));
    b.close();
    expect(a.frames).toHaveLength(told);
    await b2.leave(ch);
    expect(a.people(ch)).toEqual(ids(ana));
    a.close();
    expect(_presenceForTests.members.has(ch)).toBe(false);
    expect(_presenceForTests.wanted.size).toBe(0);
  });

  it('is refused for a record the person may not read, as for one that is not there', async () => {
    const hidden = (
      await asDefaultTenant(
        db,
        sql<{ id: string }>`INSERT INTO ${sql.id(`zvd_${DOC}`)} (name, state)
                                VALUES ('h', 'secret') RETURNING id::text AS id`,
      )
    ).rows[0]!.id;
    const other = (
      await asTenant(db, T.id, (t) =>
        sql<{ id: string }>`INSERT INTO ${sql.id(`zvd_${DOC}`)} (name, state, tenant_id)
                                VALUES ('t', 'open', ${T.id}::uuid) RETURNING id::text AS id`.execute(
          t,
        ),
      )
    ).rows[0]!.id;
    const closed = (await call('POST', `/api/data/${CLOSED}`, { name: 'c' })).body.id as string;
    const a = await socket({ cookie: ana.cookie });
    const nobody = crypto.randomUUID();
    for (const ch of [
      channel(hidden),
      channel(other),
      channel(closed, CLOSED),
      channel(nobody),
      channel(nobody, `${DOC}_none`),
    ]) {
      expect(await a.join(ch)).toBe(false);
      expect(a.frames.at(-1)).toEqual({
        type: 'error',
        channel: ch,
        message: `No read permission for "${ch}"`,
      });
      expect(_presenceForTests.members.has(ch)).toBe(false);
    }
    // Not a record's channel: an ordinary one, which names no collection of ours.
    expect(await a.join(`record:${DOC}:nope`)).toBe(false);
    a.close();
  });

  it('an API key has no presence', async () => {
    const id = await doc();
    const minted = await call('POST', '/api/api-keys', {
      name: `pr ${SFX}`,
      scopes: [{ collection: DOC, actions: ['read'] }],
    });
    const key = { 'X-API-Key': minted.body.key as string };
    const k = await socket(key);
    expect(await k.join(channel(id))).toBe(false);
    const res = await app.request(`/api/realtime/stream?collection=${DOC}&channel=${channel(id)}`, {
      headers: key,
    });
    const reader = res.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain(`"denied":["${channel(id)}"]`);
    await reader.cancel();
    await sql`DELETE FROM zv_api_key_access_log WHERE api_key_id::text = ${minted.body.id}`.execute(
      db,
    );
    await sql`DELETE FROM zv_api_keys WHERE id::text = ${minted.body.id}`.execute(db);
  });

  it('ends when the record changes out of reach, is deleted, or a rule takes it away', async () => {
    const [moved, gone, ruled] = [await doc(), await doc(), await doc({ name: 'ruled' })];
    const a = await socket({ cookie: ana.cookie });
    const g = await socket({ cookie: god });
    for (const id of [moved, gone, ruled]) {
      expect(await a.join(channel(id))).toBe(true);
      expect(await g.join(channel(id))).toBe(true);
    }
    // A change that keeps the record readable keeps the person.
    await call('PATCH', `/api/data/${DOC}/${moved}`, { name: 'still' });
    await Bun.sleep(100);
    expect(a.off(channel(moved))).toBe(false);

    await asDefaultTenant(
      db,
      sql`UPDATE ${sql.id(`zvd_${DOC}`)} SET state = 'secret' WHERE id = ${moved}`,
    );
    const { broadcastEvent } = await import('../../routes/ws.js');
    broadcastEvent(DOC, 'update', { id: moved, state: 'secret' }, DEFAULT_TENANT_ID);
    await until(() => a.off(channel(moved)));

    await call('DELETE', `/api/data/${DOC}/${gone}`);
    await until(() => a.off(channel(gone)) && g.off(channel(gone)));

    await createRlsPolicy({
      collection: DOC,
      role: 'member',
      filter_field: 'name',
      filter_op: 'neq',
      filter_value_source: 'static:ruled',
    });
    await __sweepIdle();
    expect(a.off(channel(ruled))).toBe(true);
    // The others hear that the person is gone.
    expect(g.people(channel(ruled))).toHaveLength(1);
    await sql`DELETE FROM zvd_rls_policies WHERE collection = ${DOC}
               AND filter_field = 'name'`.execute(db);
    a.close();
    g.close();
  });

  it('people of two units who read one record do not see each other', async () => {
    const made = await call(
      'POST',
      `/api/data/${TREE}`,
      { name: 'shared' },
      { 'x-tenant-slug': T.slug },
    );
    const ch = channel(made.body.id as string, TREE);
    const root = await socket({ cookie: ana.cookie });
    const unit = await socket({ cookie: bob.cookie, 'x-tenant-slug': T.slug });
    expect(await root.join(ch)).toBe(true);
    expect(await unit.join(ch)).toBe(true);
    expect(root.people(ch)).toEqual(ids(ana));
    expect(unit.people(ch)).toEqual(ids(bob));
    root.close();
    unit.close();
  });

  it('over SSE, on its own and beside a collection; it is not the wildcard stream', async () => {
    const id = await doc();
    const ch = channel(id);
    const b = await socket({ cookie: bob.cookie });
    await b.join(ch);
    const res = await app.request(
      `/api/realtime/stream?channel=${ch},${channel(crypto.randomUUID())}`,
      { headers: { cookie: ana.cookie } },
    );
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    let text = '';
    const read = async (part: string) => {
      while (!text.includes(part)) text += new TextDecoder().decode((await reader.read()).value);
    };
    await read('event: presence');
    expect(text.indexOf('event: connected')).toBeLessThan(text.indexOf('event: presence'));
    const connected = JSON.parse(/data: (.*)/.exec(text)![1]!) as Rec;
    expect(connected.channels).toEqual([ch]);
    expect(connected.denied).toHaveLength(1);
    expect(b.people(ch)).toEqual(ids(ana, bob));

    const sub = [..._sseConnectionsForTests().values()].flatMap((s) => [...s]).at(-1)!;
    const writes: string[] = [];
    const write = sub.stream.writeSSE.bind(sub.stream);
    sub.stream.writeSSE = (m: { data: string }) => {
      writes.push(m.data);
      return write(m);
    };
    broadcastDataEvent(DOC, 'update', { id, state: 'open' }, DEFAULT_TENANT_ID);
    broadcastDataEvent(CLOSED, 'insert', { id: 'x' }, DEFAULT_TENANT_ID);
    await Bun.sleep(50);
    expect(writes).toEqual([]);

    await reader.cancel();
    await until(() => b.people(ch)?.length === 1);
    b.close();
  });

  it('between instances: asks, answers, and forgets one that went silent', async () => {
    const id = await doc();
    const ch = channel(id);
    published.length = 0;
    const a = await socket({ cookie: ana.cookie });
    await a.join(ch);
    const base = { event: PRESENCE_EVENT, collection: DOC, record_id: id };
    expect(published).toMatchObject([
      { ...base, tenantId: DEFAULT_TENANT_ID, data: { ask: true, users: [{ id: ana.userId }] } },
    ]);
    const from = (originId: string, data: object, tenantId = DEFAULT_TENANT_ID) =>
      receivePresence({ ...base, originId, tenantId, data, timestamp: '' });
    const there = { users: [{ id: 'zed', name: 'Zed' }], ask: true };
    from('eng-other', there);
    expect(a.people(ch)).toEqual([ana.userId, 'zed'].sort());
    expect(published).toHaveLength(2);
    // Another tenant's people, and a channel nobody has open here, are not kept.
    from('eng-other', { users: [{ id: 'eve', name: 'Eve' }], ask: true }, T.id);
    receivePresence({ ...base, record_id: 'x', originId: 'eng-other', data: there, timestamp: '' });
    expect(a.people(ch)).toEqual([ana.userId, 'zed'].sort());
    expect(_presenceForTests.elsewhere.size).toBe(1);
    expect(published).toHaveLength(2);

    from('eng-other', { users: [] });
    expect(a.people(ch)).toEqual(ids(ana));
    from('eng-other', there);
    _presenceForTests.heartbeat(Date.now() + 60_000);
    expect(a.people(ch)).toHaveLength(2);
    _presenceForTests.heartbeat(Date.now() + 80_000);
    expect(a.people(ch)).toEqual(ids(ana));

    a.close();
    expect(published.at(-1)).toMatchObject({ ...base, data: { users: [] } });
    expect(_presenceForTests.elsewhere.size).toBe(0);
  });

  it('a person who leaves while the gate is asked is not put there; 20 records at once', async () => {
    const a = await socket({ cookie: ana.cookie });
    const ch = channel(await doc());
    const joining = a.join(ch);
    await a.leave(ch);
    await joining;
    expect(_presenceForTests.members.has(ch)).toBe(false);
    const closing = a.join(ch);
    a.close();
    await closing;
    expect(_presenceForTests.members.has(ch)).toBe(false);
    expect(_presenceForTests.wanted.size).toBe(0);

    const g = await socket({ cookie: ana.cookie });
    const made = await call('POST', `/api/data/${DOC}/bulk`, {
      records: Array.from({ length: 21 }, () => ({ name: 'many', state: 'open' })),
    });
    const joined: boolean[] = [];
    for (const r of made.body.records as Rec[]) joined.push(await g.join(channel(String(r.id))));
    expect(joined.filter(Boolean)).toHaveLength(20);
    g.close();
  });
});
