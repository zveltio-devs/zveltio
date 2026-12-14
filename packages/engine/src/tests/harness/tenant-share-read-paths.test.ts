/**
 * ADR 0080 slice c: every read path follows a share. Tree ROOT -> {A (HR),
 * B (Sales), C}. B shares EMP with A (`read`); AST is never shared, TAG is the
 * m2m target of EMP and is not shared either. A reads B's EMP rows on every
 * path — list, get, aggregate, sync pull and its deletes, Electric, realtime,
 * history, comments, the file a row owns, m2m links — and C reads none.
 * Casbin, a row rule and a masked column still hold; expiry and revocation
 * close it, on open subscriptions too.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager, realtimeScope } from '../../lib/data/index.js';
import {
  __sweepIdle,
  accessGeneration,
  createRlsPolicy,
  deleteRlsPolicy,
  putColumnPermission,
  withTenantIsolation,
} from '../../lib/tenancy/index.js';
import { _wsPermCacheForTests, broadcastEvent, websocketHandler } from '../../routes/ws.js';
import {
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
const EMP = `t80cemp_${SFX}`;
const AST = `t80cast_${SFX}`;
const TAG = `t80ctag_${SFX}`;
const unit = (k: string) => ({
  id: crypto.randomUUID(),
  slug: `t80c-${k}-${SFX.replace('_', '-')}`,
});
const ROOT = unit('root');
const A = unit('a');
const B = unit('b');
const C = unit('c');
const TENANTS = [ROOT, A, B, C];
type Unit = { id: string; slug: string };
type Member = { cookie: string; userId: string };
const text = (name: string) => ({
  name,
  type: 'text',
  required: false,
  unique: false,
  indexed: false,
});

d('every read path follows a share (ADR 0080 c)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let uA: Member;
  let uB: Member;
  let uC: Member;
  /** In A, no grant on EMP. */
  let uNoGrant: Member;
  let ruleId = '';
  let shareId = '';
  let bEmp = '';
  let bHidden = '';
  let bGone = '';
  let bTag = '';
  let attached = '';
  let loose = '';
  const probes: string[] = [];

  const call = (u: Member, t: Unit, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { cookie: u.cookie, 'x-tenant-slug': t.slug, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const admin = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { cookie: god, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const share = async (expires_at?: string) => {
    const res = await admin('POST', `/api/tenants/${B.id}/shares`, {
      grantee_tenant_id: A.id,
      collection: EMP,
      access: 'read',
      ...(expires_at ? { expires_at } : {}),
    });
    expect(res.status).toBeLessThan(300);
    shareId = ((await res.json()) as { share: { id: string } }).share.id;
  };
  const create = async (u: Member, t: Unit, coll: string, body: Record<string, unknown>) => {
    const res = await call(u, t, 'POST', `/api/data/${coll}`, body);
    const out = (await res.json()) as { id: string };
    expect({ coll, status: res.status, out }).toMatchObject({ status: 201 });
    return out.id;
  };
  const names = async (u: Member, t: Unit, coll: string) => {
    const res = await call(u, t, 'GET', `/api/data/${coll}?limit=100`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { records: { name: string }[] };
    return body.records.map((r) => r.name).sort();
  };
  const count = async (u: Member, t: Unit, coll: string) => {
    const res = await call(u, t, 'GET', `/api/data/${coll}/aggregate?fn=count`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { values: Record<string, unknown> }[] };
    return Number(body.data[0]?.values.count);
  };
  const history = async (u: Member, t: Unit, id: string) => {
    const r = await call(u, t, 'GET', `/api/revisions?collection=${EMP}&record_id=${id}`);
    const rows = ((await r.json()) as { revisions?: { action: string }[] }).revisions ?? [];
    return rows.map((x) => x.action).sort();
  };
  const comments = async (u: Member, t: Unit, id: string) => {
    const r = await call(u, t, 'GET', `/api/revisions/record/${EMP}/${id}/comments`);
    if (r.status !== 200) return r.status;
    return (((await r.json()) as { comments: { comment: string }[] }).comments ?? []).map(
      (x) => x.comment,
    );
  };
  const asOfList = async (u: Member, t: Unit) => {
    const when = encodeURIComponent(new Date(Date.now() + 1000).toISOString());
    const r = await call(u, t, 'GET', `/api/data/${EMP}?as_of=${when}`);
    return (((await r.json()) as { records?: { name: string }[] }).records ?? [])
      .map((x) => x.name)
      .sort();
  };

  /** `POST /api/sync/pull` of EMP by `u` in `t`: the row ids, past the watermark fail-safe. */
  async function pulled(u: Member, t: Unit): Promise<string[]> {
    for (let attempt = 0; ; attempt++) {
      const res = await call(u, t, 'POST', '/api/sync/pull', { collections: [`zvd_${EMP}`] });
      expect(res.status).toBe(200);
      const ids = ((await res.json()) as { changes: { id: string }[] }).changes.map((c) => c.id);
      if (ids.length || attempt === 20) return ids;
      await Bun.sleep(100);
    }
  }

  /** A WebSocket subscription of `u` in `t` to `coll`: the frames it is sent. */
  async function subscribe(u: Member, t: Unit, coll: string) {
    const data = await wsUpgradeData(app, { cookie: u.cookie, 'x-tenant-slug': t.slug });
    expect(data).toBeDefined();
    const id = `ws_t80c_${probes.length}_${SFX}`;
    probes.push(id);
    const sent: string[] = [];
    const ws = { data: { ...data, id }, send: (p: string) => sent.push(p), close: () => {} };
    websocketHandler.open(ws as never);
    await websocketHandler.message(
      ws as never,
      JSON.stringify({ type: 'subscribe', collections: [coll] }),
    );
    expect(sent.join('\n')).toContain('"type":"subscribed"');
    return sent;
  }
  let n = 0;
  async function hears(sent: string[], coll: string, t: Unit): Promise<boolean> {
    const rid = `ev${n++}-${SFX}`;
    sent.length = 0;
    broadcastEvent(coll, 'insert', { id: rid, name: rid }, t.id);
    for (let i = 0; i < 50 && !sent.join('').includes(rid); i++) await Bun.sleep(10);
    return sent.join('').includes(rid);
  }

  /** The Electric shape the engine builds for `u` in `t`: the tenants it names. */
  async function shapeTenants(u: Member, t: Unit, coll: string): Promise<string[]> {
    const env = { url: process.env.ELECTRIC_URL, secret: process.env.ELECTRIC_SECRET };
    process.env.ELECTRIC_URL = 'http://127.0.0.1:9';
    process.env.ELECTRIC_SECRET = 'harness-secret';
    const realFetch = globalThis.fetch;
    let asked = '';
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).startsWith('http://127.0.0.1:9')) return realFetch(input, init);
      asked = String(input);
      return Promise.resolve(
        new Response('[]', {
          status: 200,
          headers: {
            'electric-offset': '0_0',
            'electric-handle': 'h',
            'content-type': 'application/json',
          },
        }),
      );
    }) as typeof fetch;
    try {
      const qs = new URLSearchParams({ collection: coll, offset: '-1' });
      const res = await app.request(`/api/electric/v1/shape?${qs}`, {
        headers: { cookie: u.cookie, 'x-tenant-slug': t.slug },
      });
      expect(res.status).toBe(200);
    } finally {
      globalThis.fetch = realFetch;
      for (const [k, v] of Object.entries({ ELECTRIC_URL: env.url, ELECTRIC_SECRET: env.secret })) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    return [...new URL(asked).searchParams.entries()]
      .filter(([k]) => k.startsWith('params['))
      .map(([, v]) => v)
      .filter((v) => TENANTS.some((x) => x.id === v))
      .sort();
  }

  /** The realtime scope as the SSE door resolves it: inside `u`'s request transaction in `t`. */
  const sseReaches = (u: Member, t: Unit, coll: string, from: Unit) =>
    withTenantIsolation(
      t.id,
      async (trx) =>
        (
          await realtimeScope(trx, coll, { id: u.userId, email: '' } as never, 'session', t.id)
        ).reaches(from.id),
      {
        userId: u.userId,
        identity: {
          userId: u.userId,
          email: '',
          role: 'member',
          roles: ['member'],
          bypass: false,
          collectionAll: false,
          columnsAll: false,
        },
      },
    );

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    for (const t of TENANTS) {
      await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
                VALUES (${t.id}::uuid, ${t.slug}, ${t.slug}, 'active',
                        ${t === ROOT ? null : ROOT.id}::uuid)`.execute(db);
    }
    await DDLManager.createCollection(db, { name: TAG, fields: [text('name')] } as never);
    await DDLManager.createCollection(db, { name: AST, fields: [text('name')] } as never);
    await DDLManager.createCollection(db, {
      name: EMP,
      fields: [
        text('name'),
        text('note'),
        { ...text('doc'), type: 'file', ownsFile: true },
        { name: 'tags', type: 'm2m', required: false, options: { related_collection: TAG } },
      ],
    } as never);
    const all = ['read', 'create', 'update', 'delete'];
    // `admin` for `/api/revisions`, which only a tenant admin browses.
    const grants = [
      ...[EMP, AST, TAG].map((collection) => ({ collection, actions: all })),
      { collection: 'admin', actions: ['*'] },
    ];
    const enrol = async (t: Unit, g = grants) => {
      const m = await createMemberSession(app, db, { grants: g });
      await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope)
                VALUES (${t.id}::uuid, ${m.userId}, 'member', 'self')`.execute(db);
      return m;
    };
    uA = await enrol(A);
    uB = await enrol(B);
    uC = await enrol(C);
    uNoGrant = await enrol(A, [{ collection: AST, actions: ['read'] }]);

    const upload = async (name: string) => {
      const form = new FormData();
      form.append('file', new File([`${name}-${SFX}`], `${name}.txt`, { type: 'text/plain' }));
      const res = await app.request('/api/storage/upload', {
        method: 'POST',
        headers: { cookie: uB.cookie, 'x-tenant-slug': B.slug },
        body: form,
      });
      expect(res.status).toBe(201);
      const id = ((await res.json()) as { file: { id: string } }).file.id;
      await asTenant(db, B.id, (trx) =>
        sql`UPDATE zv_media_files SET visibility = 'tenant' WHERE id = ${id}::uuid`.execute(trx),
      );
      return id;
    };
    attached = await upload('attached');
    loose = await upload('loose');

    bTag = await create(uB, B, TAG, { name: 'b-tag' });
    bEmp = await create(uB, B, EMP, {
      name: 'b-emp',
      note: 'secret',
      doc: { id: attached },
      tags: [bTag],
    });
    bHidden = await create(uB, B, EMP, { name: 'b-hidden' });
    bGone = await create(uB, B, EMP, { name: 'b-gone' });
    await create(uA, A, EMP, { name: 'a-emp' });
    await create(uC, C, EMP, { name: 'c-emp' });
    await create(uB, B, AST, { name: 'b-ast' });
    const cm = await call(uB, B, 'POST', `/api/revisions/record/${EMP}/${bEmp}/comments`, {
      comment: 'b-on-emp',
    });
    expect(cm.status).toBe(201);
    // After the rows: the masked column and the row rule hold writes too.
    await putColumnPermission(db, {
      collection_name: EMP,
      column_name: 'note',
      role: 'member',
      can_read: false,
      can_write: false,
    });
    ruleId = (
      await createRlsPolicy({
        collection: EMP,
        role: '*',
        filter_field: 'name',
        filter_op: 'neq',
        filter_value_source: 'static:b-hidden',
      })
    ).id;
  }, 120_000);

  afterAll(async () => {
    const { connections } = _wsPermCacheForTests();
    for (const id of probes) connections.delete(id);
    if (!db) return;
    if (ruleId) await deleteRlsPolicy(ruleId).catch(() => {});
    await sql`DELETE FROM zvd_column_permissions WHERE collection_name = ${EMP}`
      .execute(db)
      .catch(() => {});
    for (const c of [EMP, AST, TAG]) await dropTestCollection(db, c).catch(() => {});
    const ids = TENANTS.map((t) => t.id);
    for (const t of TENANTS) {
      await asTenant(db, t.id, (trx) =>
        sql`DELETE FROM zv_media_files WHERE tenant_id = ${t.id}::uuid`.execute(trx),
      ).catch(() => {});
    }
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ANY(${ids}::uuid[])`
      .execute(db)
      .catch(() => {});
    await sql`DELETE FROM zv_tenants WHERE id = ANY(${ids}::uuid[])`.execute(db).catch(() => {});
  });

  it('1. without a share A reads its own unit only (and its list is cached)', async () => {
    expect(await names(uA, A, EMP)).toEqual(['a-emp']);
    expect(await names(uA, A, EMP)).toEqual(['a-emp']);
    expect(await count(uA, A, EMP)).toBe(1);
    expect(await shapeTenants(uA, A, EMP)).toEqual([A.id]);
    expect((await call(uA, A, 'GET', `/api/storage/${attached}`)).status).toBe(404);
  });

  it('2. sharing re-resolves open subscriptions (a sweep, here and on the bus)', async () => {
    const sent = await subscribe(uA, A, EMP);
    expect(await hears(sent, EMP, B)).toBe(false);
    const before = accessGeneration();
    await share();
    expect(accessGeneration()).toBeGreaterThan(before);
    await __sweepIdle();
    expect(await hears(sent, EMP, B)).toBe(true);
    expect(await hears(sent, EMP, C)).toBe(false);
    expect(await hears(sent, AST, B)).toBe(false);
  });

  it('3. A reads B: list (not from the cache), get, aggregate, as_of, sync pull', async () => {
    expect(await names(uA, A, EMP)).toEqual(['a-emp', 'b-emp', 'b-gone']);
    // Each list row names its unit, so a client can mark the shared ones
    // (Studio grid) with no API change.
    const listed = (await (await call(uA, A, 'GET', `/api/data/${EMP}?limit=100`)).json()) as {
      records: { name: string; tenant_id: string }[];
    };
    expect(Object.fromEntries(listed.records.map((r) => [r.name, r.tenant_id]))).toEqual({
      'a-emp': A.id,
      'b-emp': B.id,
      'b-gone': B.id,
    });
    expect(await count(uA, A, EMP)).toBe(3);
    expect(await asOfList(uA, A)).toEqual(['a-emp', 'b-emp', 'b-gone']);
    expect((await call(uA, A, 'GET', `/api/data/${EMP}/${bEmp}`)).status).toBe(200);
    expect(await pulled(uA, A)).toContain(bEmp);
    // An unshared collection, and C, as before.
    expect(await names(uA, A, AST)).toEqual([]);
    expect(await names(uC, C, EMP)).toEqual(['c-emp']);
    expect(await count(uC, C, EMP)).toBe(1);
    expect(await pulled(uC, C)).not.toContain(bEmp);
  });

  it('4. Electric and the SSE door (resolved inside the request) reach B for A only', async () => {
    expect(await shapeTenants(uA, A, EMP)).toEqual([A.id, B.id].sort());
    expect(await shapeTenants(uA, A, AST)).toEqual([A.id]);
    expect(await shapeTenants(uC, C, EMP)).toEqual([C.id]);
    expect(await sseReaches(uA, A, EMP, B)).toBe(true);
    expect(await sseReaches(uA, A, AST, B)).toBe(false);
    expect(await sseReaches(uC, C, EMP, B)).toBe(false);
  });

  it('5. history, comments, the owned file and m2m links follow; the m2m target does not', async () => {
    expect(await history(uA, A, bEmp)).toEqual(['create']);
    expect(await comments(uA, A, bEmp)).toEqual(['b-on-emp']);
    expect(await history(uC, C, bEmp)).toEqual([]);
    expect(await comments(uC, C, bEmp)).toBe(404);
    expect((await call(uA, A, 'GET', `/api/storage/${attached}`)).status).toBe(200);
    expect((await call(uA, A, 'GET', `/api/storage/${loose}`)).status).toBe(404);
    expect((await call(uC, C, 'GET', `/api/storage/${attached}`)).status).toBe(404);
    const row = (await (await call(uA, A, 'GET', `/api/data/${EMP}/${bEmp}`)).json()) as {
      tags?: string[];
    };
    expect(row.tags).toEqual([bTag]);
    expect((await call(uA, A, 'GET', `/api/data/${TAG}/${bTag}`)).status).toBe(404);
    // `?expand=` reads TAG under TAG's own set; B's owner reads it expanded.
    const expanded = async (u: Member, t: Unit) =>
      (await (await call(u, t, 'GET', `/api/data/${EMP}/${bEmp}?expand=tags`)).text()).includes(
        'b-tag',
      );
    expect({ a: await expanded(uA, A), b: await expanded(uB, B) }).toEqual({ a: false, b: true });
  });

  it('6. Casbin, a row rule and a masked column still hold; a read share writes nothing', async () => {
    expect((await call(uNoGrant, A, 'GET', `/api/data/${EMP}`)).status).toBe(403);
    const row = (await (await call(uA, A, 'GET', `/api/data/${EMP}/${bEmp}`)).json()) as Record<
      string,
      unknown
    >;
    expect(row).toHaveProperty('name', 'b-emp');
    expect(row).not.toHaveProperty('note');
    expect((await call(uA, A, 'GET', `/api/data/${EMP}/${bHidden}`)).status).toBe(404);
    const upd = await call(uA, A, 'PATCH', `/api/data/${EMP}/${bEmp}`, { name: 'x' });
    expect(upd.status).toBeGreaterThanOrEqual(400);
    const said = await call(uA, A, 'POST', `/api/revisions/record/${EMP}/${bEmp}/comments`, {
      comment: 'a-on-b',
    });
    expect(said.status).toBe(403);
  });

  it("7. B's delete reaches A's sync pull as a delete", async () => {
    type Pull = { changes: { id: string; operation: string }[]; cursors?: Record<string, string> };
    let cursors: Record<string, string> = {};
    const pull = async () => {
      const r = await call(uA, A, 'POST', '/api/sync/pull', {
        collections: [`zvd_${EMP}`],
        cursors,
      });
      const body = (await r.json()) as Pull;
      cursors = { ...cursors, ...body.cursors };
      return body.changes;
    };
    for (let i = 0; i < 20 && !cursors[`zvd_${EMP}`]; i++) {
      await Bun.sleep(100);
      await pull();
    }
    expect((await call(uB, B, 'DELETE', `/api/data/${EMP}/${bGone}`)).status).toBeLessThan(300);
    let deleted = false;
    for (let i = 0; i < 20 && !deleted; i++) {
      await Bun.sleep(100);
      deleted = (await pull()).some((c) => c.id === bGone && c.operation === 'delete');
    }
    expect(deleted).toBe(true);
  });

  it('8. an expired share closes every path, the open subscription with no sweep', async () => {
    const sent = await subscribe(uA, A, EMP);
    await share(new Date(Date.now() + 1500).toISOString());
    await __sweepIdle();
    const fresh = await subscribe(uA, A, EMP);
    expect(await hears(sent, EMP, B)).toBe(true);
    expect(await hears(fresh, EMP, B)).toBe(true);
    expect(await names(uA, A, EMP)).toEqual(['a-emp', 'b-emp']);
    await Bun.sleep(1600);
    expect(await hears(sent, EMP, B)).toBe(false);
    expect(await hears(fresh, EMP, B)).toBe(false);
    expect(await hears(fresh, EMP, A)).toBe(true);
    expect(await names(uA, A, EMP)).toEqual(['a-emp']);
    expect(await shapeTenants(uA, A, EMP)).toEqual([A.id]);
    expect(await sseReaches(uA, A, EMP, B)).toBe(false);
    expect((await call(uA, A, 'GET', `/api/storage/${attached}`)).status).toBe(404);
  });

  it('9. revoking closes it again, open subscriptions included', async () => {
    await share();
    await __sweepIdle();
    const sent = await subscribe(uA, A, EMP);
    expect(await hears(sent, EMP, B)).toBe(true);
    expect(await names(uA, A, EMP)).toEqual(['a-emp', 'b-emp']);
    const before = accessGeneration();
    expect((await admin('DELETE', `/api/tenants/${B.id}/shares/${shareId}`)).status).toBe(200);
    expect(accessGeneration()).toBeGreaterThan(before);
    await __sweepIdle();
    expect(await hears(sent, EMP, B)).toBe(false);
    expect(await hears(sent, EMP, A)).toBe(true);
    // Not served from a cache entry written while the share stood.
    expect(await names(uA, A, EMP)).toEqual(['a-emp']);
    expect(await names(uA, A, EMP)).toEqual(['a-emp']);
    expect(await history(uA, A, bEmp)).toEqual([]);
    expect((await call(uA, A, 'GET', `/api/storage/${attached}`)).status).toBe(404);
    expect(await shapeTenants(uA, A, EMP)).toEqual([A.id]);
  });
});
