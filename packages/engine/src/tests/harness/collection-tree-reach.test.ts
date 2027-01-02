/**
 * ADR 0074: a collection can widen its reach to the whole tree — reading
 * (`readReach: "tree"`), and updating in place (`writeReach: "tree"`).
 *
 * The ANSVSA shape on real rows: a root unit and two sibling counties (A, B),
 * every county `self`, the root `subtree`, and a second tree (OTHER) on the
 * same instance. Three collections: a register read and updated across the tree
 * (REG), work sites read across it (SITE), inspections that stay with the
 * county (INSP). Each numbered `it` is one Acceptance item of the ADR.
 *
 * Refusals that the ADR says come from RLS are asked of the database directly,
 * as the member in their unit (`asUnit`), not of the API.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager, reconcileUniqueKeys } from '../../lib/data/index.js';
import { applySchema, planInstanceSchema } from '../../lib/schema-artifact/apply.js';
import { exportSchema, serialize } from '../../lib/schema-artifact/export.js';
import {
  __sweepIdle,
  createRlsPolicy,
  deleteRlsPolicy,
  putColumnPermission,
  reconcileTenantRLS,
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
const REG = `t74reg_${SFX}`;
const SITE = `t74site_${SFX}`;
const INSP = `t74insp_${SFX}`;
const DOCS = `t74docs_${SFX}`;
const unit = (k: string) => ({
  id: crypto.randomUUID(),
  slug: `t74-${k}-${SFX.replace('_', '-')}`,
});
const ROOT = unit('root');
const A = unit('a');
const B = unit('b');
const OTHER = unit('other');
const TENANTS = [ROOT, A, B, OTHER];

type Member = { cookie: string; userId: string };
type Unit = { id: string; slug: string };
const text = (name: string, unique = false) => ({
  name,
  type: 'text',
  required: false,
  unique,
  indexed: false,
});

d('a collection widens its reach to the tree (ADR 0074)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let uA: Member;
  let uB: Member;
  let uRoot: Member;
  let uOther: Member;
  /** In A, `read` alone on REG. */
  let uReadOnly: Member;
  /** In A, no grant on REG at all. */
  let uNoGrant: Member;
  let ruleId = '';
  const rows: Record<string, string> = {};
  let attached = '';
  let loose = '';
  let memDoc = '';
  const probes: string[] = [];

  const H = (u: Member, t: Unit) => ({
    cookie: u.cookie,
    'x-tenant-slug': t.slug,
    'content-type': 'application/json',
  });
  const call = (u: Member, t: Unit, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: H(u, t),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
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
  const patchCollection = (coll: string, body: Record<string, unknown>) =>
    app.request(`/api/collections/${coll}`, {
      method: 'PATCH',
      headers: { cookie: god, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  /** As `u` in `t`, on the policies alone: every collection grant, so only tenancy decides. */
  const asUnit = <T>(u: Member, t: Unit, fn: (trx: Database) => Promise<T>) =>
    withTenantIsolation(t.id, fn, {
      userId: u.userId,
      identity: {
        userId: u.userId,
        email: '',
        role: 'member',
        roles: ['member'],
        bypass: false,
        collectionAll: true,
        columnsAll: true,
      },
    });
  /** Rows a statement touched, or the SQLSTATE that refused it. */
  const outcome = async (u: Member, t: Unit, stmt: (trx: Database) => Promise<unknown>) => {
    try {
      const r = (await asUnit(u, t, stmt)) as { numAffectedRows?: bigint; rows?: unknown[] };
      return Number(r.numAffectedRows ?? r.rows?.length ?? 0);
    } catch (err) {
      return String((err as { errno?: string; code?: string }).errno ?? (err as Error).message);
    }
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    for (const t of TENANTS) {
      await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
                VALUES (${t.id}::uuid, ${t.slug}, ${t.slug}, 'active',
                        ${t === A || t === B ? ROOT.id : null}::uuid)`.execute(db);
    }
    // Created with the widest reach on the create path, the others widened by PATCH below.
    await DDLManager.createCollection(db, {
      name: REG,
      readReach: 'tree',
      writeReach: 'tree',
      fields: [
        text('name'),
        text('cui', true),
        text('note'),
        {
          name: 'doc',
          type: 'file',
          ownsFile: true,
          required: false,
          unique: false,
          indexed: false,
        },
      ],
    } as never);
    for (const name of [SITE, INSP]) {
      await DDLManager.createCollection(db, {
        name,
        fields: [text('name'), text('cui', true)],
      } as never);
    }
    // A member collection that owns a file (ADR 0075 decision 4).
    await DDLManager.createCollection(db, {
      name: DOCS,
      fields: [text('name'), { ...text('doc'), type: 'file', ownsFile: true }],
    } as never);
    const all = ['read', 'create', 'update', 'delete'];
    const grants = [REG, SITE, INSP, DOCS].map((collection) => ({ collection, actions: all }));
    const enrol = async (t: Unit, scope: string, g = grants) => {
      const m = await createMemberSession(app, db, { grants: g });
      await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope)
                VALUES (${t.id}::uuid, ${m.userId}, 'member', ${scope})`.execute(db);
      return m;
    };
    uA = await enrol(A, 'self');
    uB = await enrol(B, 'self');
    uRoot = await enrol(ROOT, 'subtree');
    uOther = await enrol(OTHER, 'self');
    uReadOnly = await enrol(A, 'self', [{ collection: REG, actions: ['read'] }]);
    uNoGrant = await enrol(A, 'self', [{ collection: SITE, actions: ['read'] }]);

    // SITE reads the tree; INSP stays with the member's reach.
    expect((await patchCollection(SITE, { readReach: 'tree' })).status).toBe(200);

    await putColumnPermission(db, {
      collection_name: REG,
      column_name: 'note',
      role: 'member',
      can_read: false,
      can_write: false,
    });

    // B's shared document, then the register row that owns it.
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
    memDoc = await upload('mem-doc');
    await create(uB, B, DOCS, { name: 'b-doc', doc: { id: memDoc } });

    rows.regB = await create(uB, B, REG, { name: 'b-reg', cui: 'RO1', doc: { id: attached } });
    rows.regHidden = await create(uB, B, REG, { name: 'b-hidden', cui: 'RO2' });
    rows.regRoot = await create(uRoot, ROOT, REG, { name: 'root-code', cui: 'RO3' });
    rows.regOther = await create(uOther, OTHER, REG, { name: 'other-reg', cui: 'RO4' });
    rows.siteB = await create(uB, B, SITE, { name: 'b-site' });
    rows.inspB = await create(uB, B, INSP, { name: 'b-insp', cui: 'X1' });
    rows.inspRoot = await create(uRoot, ROOT, INSP, { name: 'root-insp' });
    rows.inspA = await create(uA, A, INSP, { name: 'a-insp', cui: 'X1' });
    // After the rows: a row rule holds writes too, and `b-hidden` must exist to be hidden.
    ruleId = (
      await createRlsPolicy({
        collection: REG,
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
    await sql`DELETE FROM zvd_column_permissions WHERE collection_name = ${REG}`
      .execute(db)
      .catch(() => {});
    for (const c of [REG, SITE, INSP, DOCS]) await dropTestCollection(db, c).catch(() => {});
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

  /** `POST /api/sync/pull` of `coll` by `u` in `t`: the row ids, past the watermark fail-safe. */
  async function pulled(u: Member, t: Unit, coll: string): Promise<string[]> {
    for (let attempt = 0; ; attempt++) {
      const res = await call(u, t, 'POST', '/api/sync/pull', { collections: [`zvd_${coll}`] });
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
    const id = `ws_t74_${probes.length}_${SFX}`;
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
    const url = new URL(asked);
    return [...url.searchParams.entries()]
      .filter(([k]) => k.startsWith('params['))
      .map(([, v]) => v)
      .filter((v) => TENANTS.some((x) => x.id === v))
      .sort();
  }

  it('GET returns the reach; writeReach "tree" without readReach "tree" is refused', async () => {
    const got = async (c: string) =>
      (
        (await (
          await app.request(`/api/collections/${c}`, { headers: { cookie: god } })
        ).json()) as { collection: { read_reach: string; write_reach: string } }
      ).collection;
    expect(await got(REG)).toMatchObject({ read_reach: 'tree', write_reach: 'tree' });
    expect(await got(SITE)).toMatchObject({ read_reach: 'tree', write_reach: 'member' });
    expect(await got(INSP)).toMatchObject({ read_reach: 'member', write_reach: 'member' });
    const writeOnly = await patchCollection(INSP, { writeReach: 'tree' });
    expect(writeOnly.status).toBe(422);
    // The refusal says why (it once answered 422 with no text: zod's `.refine`
    // had taken `message` out of the shared params object).
    const refusal = (await writeOnly.json()) as { detail?: string; error?: string };
    expect(refusal.detail ?? refusal.error).toContain('writeReach "tree" needs readReach "tree"');
    expect((await patchCollection(SITE, { readReach: 'member', writeReach: 'tree' })).status).toBe(
      422,
    );
    expect(await got(INSP)).toMatchObject({ read_reach: 'member', write_reach: 'member' });
  });

  it('1. sibling A reads B: list, get, aggregate, sync pull, Electric, realtime, the attached file', async () => {
    expect(await names(uA, A, REG)).toEqual(['b-reg', 'root-code']);
    expect(await names(uA, A, SITE)).toEqual(['b-site']);
    const one = await call(uA, A, 'GET', `/api/data/${REG}/${rows.regB}`);
    expect(one.status).toBe(200);
    expect(await count(uA, A, REG)).toBe(2);
    expect(await count(uA, A, SITE)).toBe(1);

    expect(await pulled(uA, A, SITE)).toContain(rows.siteB);
    expect(await pulled(uA, A, INSP)).not.toContain(rows.inspB);

    expect(await shapeTenants(uA, A, REG)).toEqual([ROOT.id, A.id, B.id].sort());
    expect(await shapeTenants(uA, A, INSP)).toEqual([A.id]);

    const sent = await subscribe(uA, A, REG);
    expect(await hears(sent, REG, B)).toBe(true);
    expect(await hears(sent, REG, OTHER)).toBe(false);

    // The file B's row owns, through the same door B uses; a shared file no tree row holds is not.
    expect((await call(uA, A, 'GET', `/api/storage/${attached}`)).status).toBe(200);
    expect((await call(uA, A, 'GET', `/api/storage/${loose}`)).status).toBe(404);

    // `?expand=` reads the related collection under its own reach: nothing here relates, so the
    // export door is the list above — data/export reads through host.collections, i.e. this list.
  });

  it('2. A cannot insert into, update or delete B in a readReach-only collection (RLS)', async () => {
    const t = sql.table(`zvd_${SITE}`);
    expect(
      await outcome(uA, A, (trx) =>
        sql`INSERT INTO ${t} (tenant_id, name) VALUES (${B.id}::uuid, 'forged')`.execute(trx),
      ),
    ).toBe('42501');
    expect(
      await outcome(uA, A, (trx) =>
        sql`UPDATE ${t} SET name = 'edited' WHERE id = ${rows.siteB}::uuid`.execute(trx),
      ),
    ).toBe(0);
    expect(
      await outcome(uA, A, (trx) =>
        sql`DELETE FROM ${t} WHERE id = ${rows.siteB}::uuid`.execute(trx),
      ),
    ).toBe(0);
    // A still adds its own row.
    await create(uA, A, SITE, { name: 'a-site' });
    expect(await names(uB, B, SITE)).toEqual(['a-site', 'b-site']);
  });

  it('3. writeReach "tree": A updates B in place, cannot move or delete it', async () => {
    const res = await call(uA, A, 'PATCH', `/api/data/${REG}/${rows.regB}`, {
      name: 'b-reg-moved',
    });
    expect(res.status).toBe(200);
    expect(await names(uB, B, REG)).toContain('b-reg-moved');
    const t = sql.table(`zvd_${REG}`);
    expect(
      await outcome(uA, A, (trx) =>
        sql`UPDATE ${t} SET tenant_id = ${A.id}::uuid WHERE id = ${rows.regB}::uuid`.execute(trx),
      ),
    ).toBe('42501');
    expect(
      await outcome(uA, A, (trx) =>
        sql`DELETE FROM ${t} WHERE id = ${rows.regB}::uuid`.execute(trx),
      ),
    ).toBe(0);
    expect((await call(uA, A, 'DELETE', `/api/data/${REG}/${rows.regB}`)).status).not.toBe(200);
    // Insert stays on the own node.
    expect(
      await outcome(uA, A, (trx) =>
        sql`INSERT INTO ${t} (tenant_id, name) VALUES (${B.id}::uuid, 'forged')`.execute(trx),
      ),
    ).toBe('42501');
    // The ADR (§2, Acceptance 3) says the root deletes it, describing today's
    // `tenant_own_node_delete` as "the own node and the units above it with
    // subtree". It is not: B09 holds deletes to the own node, a parent included.
    // Left as it is, for the owner; pinned so a change is a decision, not a drift.
    expect(
      await outcome(uRoot, ROOT, (trx) =>
        sql`DELETE FROM ${t} WHERE id = ${rows.regB}::uuid`.execute(trx),
      ),
    ).toBe(0);
    expect(
      await outcome(uB, B, (trx) =>
        sql`SELECT id FROM ${t} WHERE id = ${rows.regB}::uuid`.execute(trx),
      ),
    ).toBe(1);
  });

  it('4/5. a member collection keeps the member reach: A, self, sees neither B nor the root', async () => {
    expect(await names(uA, A, INSP)).toEqual(['a-insp']);
    expect((await call(uA, A, 'GET', `/api/data/${INSP}/${rows.inspB}`)).status).toBe(404);
    expect((await call(uA, A, 'GET', `/api/data/${INSP}/${rows.inspRoot}`)).status).toBe(404);
    expect(await count(uA, A, INSP)).toBe(1);
    const sent = await subscribe(uA, A, INSP);
    expect(await hears(sent, INSP, B)).toBe(false);
    expect(await hears(sent, INSP, A)).toBe(true);
    // The root reads its subtree as before.
    expect(await names(uRoot, ROOT, INSP)).toEqual(['a-insp', 'b-insp', 'root-insp']);
    // ADR 0075 decision 4: the file B's member row owns follows the row to the
    // root, which reads that row; not to A, which does not; a shared file no
    // readable row holds stays B's.
    expect((await call(uRoot, ROOT, 'GET', `/api/storage/${memDoc}`)).status).toBe(200);
    expect((await call(uA, A, 'GET', `/api/storage/${memDoc}`)).status).toBe(404);
    expect((await call(uRoot, ROOT, 'GET', `/api/storage/${loose}`)).status).toBe(404);
    // The 200 above is what 145 changed; the 404s below held before it too.
    // Reading the row is the collection's grant too: a subtree reader without it gets no file.
    const noDocs = await createMemberSession(app, db, {
      grants: [{ collection: SITE, actions: ['read'] }],
    });
    await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope)
              VALUES (${ROOT.id}::uuid, ${noDocs.userId}, 'member', 'subtree')`.execute(db);
    expect((await call(noDocs, ROOT, 'GET', `/api/storage/${memDoc}`)).status).toBe(404);
    // A file column hidden from the reader's role holds no file for it.
    await putColumnPermission(db, {
      collection_name: DOCS,
      column_name: 'doc',
      role: 'member',
      can_read: false,
      can_write: false,
    });
    expect((await call(uRoot, ROOT, 'GET', `/api/storage/${memDoc}`)).status).toBe(404);
    // So on a tree collection: 142 read the table and served it.
    await putColumnPermission(db, {
      collection_name: REG,
      column_name: 'doc',
      role: 'member',
      can_read: false,
      can_write: false,
    });
    expect((await call(uA, A, 'GET', `/api/storage/${attached}`)).status).toBe(404);
  });

  it('6. a unit of another tree reads and updates nothing of the first', async () => {
    expect(await names(uOther, OTHER, REG)).toEqual(['other-reg']);
    expect(await names(uOther, OTHER, SITE)).toEqual([]);
    expect(await shapeTenants(uOther, OTHER, REG)).toEqual([OTHER.id]);
    const t = sql.table(`zvd_${REG}`);
    expect(
      await outcome(uOther, OTHER, (trx) =>
        sql`UPDATE ${t} SET name = 'x' WHERE id = ${rows.regB}::uuid`.execute(trx),
      ),
    ).toBe(0);
    // Nor does A read the other tree.
    expect(await names(uA, A, REG)).not.toContain('other-reg');
  });

  it('6b. unique on a tree collection is instance-wide; on a member one per unit', async () => {
    // The boot reconcile that widens single-column keys to `(tenant_id, col)` leaves a tree's alone.
    await reconcileUniqueKeys(db);
    const dup = await call(uA, A, 'POST', `/api/data/${REG}`, { name: 'dup', cui: 'RO1' });
    expect(dup.status).toBeGreaterThanOrEqual(400);
    const otherTree = await call(uOther, OTHER, 'POST', `/api/data/${REG}`, {
      name: 'd',
      cui: 'RO2',
    });
    expect(otherTree.status).toBeGreaterThanOrEqual(400);
    // INSP holds X1 in A and in B: the key cannot become instance-wide.
    const refused = await patchCollection(INSP, { readReach: 'tree' });
    expect(refused.status).toBe(409);
    expect(JSON.stringify(await refused.json())).toContain('cui');
    expect(await names(uA, A, INSP)).toEqual(['a-insp']);
  });

  it('6c. the records that stand in the way are listed, by id and unit, to the instance administrator', async () => {
    const ask = (cookie: string) =>
      app.request(`/api/collections/${INSP}/reach-keys`, { headers: { cookie } });
    const res = await ask(god);
    expect(res.status).toBe(200);
    const { keys } = (await res.json()) as {
      keys: { fields: string[]; repeated: number; records: { id: string; tenant_id: string }[] }[];
    };
    expect(keys.map((k) => [k.fields, k.repeated])).toEqual([[['cui'], 1]]);
    expect(keys[0]!.records.map((r) => r.tenant_id).sort()).toEqual([A.id, B.id].sort());
    expect(JSON.stringify(keys)).not.toContain('X1');
    expect((await ask(uA.cookie)).status).toBe(403);
  });

  it('7. Casbin, a row rule and a masked column still hold on a tree collection', async () => {
    expect((await call(uNoGrant, A, 'GET', `/api/data/${REG}`)).status).toBe(403);
    expect((await call(uReadOnly, A, 'GET', `/api/data/${REG}`)).status).toBe(200);
    const upd = await call(uReadOnly, A, 'PATCH', `/api/data/${REG}/${rows.regB}`, { name: 'n' });
    expect(upd.status).toBe(403);
    // The row rule hides `b-hidden` (asserted by the lists above), and `note` is masked.
    const one = await call(uA, A, 'GET', `/api/data/${REG}/${rows.regB}`);
    const row = (await one.json()) as Record<string, unknown>;
    expect(row).toHaveProperty('name');
    expect(row).not.toHaveProperty('note');
    expect((await call(uA, A, 'GET', `/api/data/${REG}/${rows.regHidden}`)).status).toBe(404);
  });

  it('8. back to member hides the other units again, on open subscriptions and files too', async () => {
    const sent = await subscribe(uA, A, REG);
    expect(await hears(sent, REG, B)).toBe(true);
    expect((await patchCollection(REG, { readReach: 'member', writeReach: 'member' })).status).toBe(
      200,
    );
    await __sweepIdle();
    expect(await hears(sent, REG, B)).toBe(false);
    expect(await hears(sent, REG, A)).toBe(true);
    expect(await names(uA, A, REG)).toEqual([]);
    expect((await call(uA, A, 'GET', `/api/storage/${attached}`)).status).toBe(404);
    expect(await shapeTenants(uA, A, REG)).toEqual([A.id]);
    // Its unique key is per unit again.
    await create(uA, A, REG, { name: 'a-dup', cui: 'RO1' });
  });

  it('8b. schema as code: export writes the reach, plan says what it narrows, apply sets it', async () => {
    // Drift (a policy rewritten by hand) is repaired by the boot reconcile, from the stored reach.
    await sql`DROP POLICY tenant_isolation ON ${sql.table(`zvd_${SITE}`)}`.execute(db);
    await sql`CREATE POLICY tenant_isolation ON ${sql.table(`zvd_${SITE}`)}
              USING (tenant_id = ANY ((SELECT zveltio_visible_tenants())::uuid[]))
              WITH CHECK (zveltio_tenant_write_ok(tenant_id))`.execute(db);
    expect(await names(uA, A, SITE)).toEqual(['a-site']);
    await reconcileTenantRLS(db);
    expect(await names(uA, A, SITE)).toEqual(['a-site', 'b-site']);
    const files = await exportSchema(db);
    const site = JSON.parse(files[`collections/${SITE}.json`]!) as Record<string, unknown>;
    expect(site).toMatchObject({ readReach: 'tree' });
    expect(site).not.toHaveProperty('writeReach');
    // REG, back to member above, writes neither: `member` is the default.
    expect(JSON.parse(files[`collections/${REG}.json`]!)).not.toHaveProperty('readReach');
    const { readReach: _, ...narrowed } = site;
    const desired = { ...files, [`collections/${SITE}.json`]: serialize(narrowed) };
    const steps = await planInstanceSchema(db, desired);
    expect(steps.map((st) => `${st.target} ${st.action}`)).toEqual([
      `${SITE} set readReach tree → member: narrows reading to each reader's own reach`,
    ]);
    const widened = {
      ...files,
      [`collections/${INSP}.json`]: serialize({
        ...JSON.parse(files[`collections/${INSP}.json`]!),
        readReach: 'tree',
        writeReach: 'tree',
      }),
    };
    expect((await planInstanceSchema(db, widened)).map((st) => st.action)).toEqual([
      'set readReach member → tree: widens reading to every unit of the tree; ' +
        'set writeReach member → tree: widens updating to every unit of the tree',
    ]);
    // §5: a file field without ownsFile is named where the widening is planned.
    const inspFile = JSON.parse(files[`collections/${INSP}.json`]!) as { fields: unknown[] };
    const withFile = {
      ...files,
      [`collections/${INSP}.json`]: serialize({
        ...inspFile,
        readReach: 'tree',
        fields: [...inspFile.fields, { name: 'scan', type: 'file' }],
      }),
    };
    expect((await planInstanceSchema(db, withFile)).map((st) => st.action).join('\n')).toContain(
      'files of scan stay readable by the uploading unit only (no ownsFile)',
    );
    // Apply runs the change, and the collision refuses it there too.
    await expect(applySchema(db, widened, undefined)).rejects.toThrow(/cui/);
    await applySchema(db, desired, undefined);
    expect(await names(uA, A, SITE)).toEqual(['a-site']);
  });

  it('9. the policies of a member collection are those of every collection before ADR 0074', async () => {
    const pol = await sql<{ policyname: string; qual: string | null; with_check: string | null }>`
      SELECT policyname, qual, with_check FROM pg_policies
       WHERE tablename = ${`zvd_${INSP}`} AND policyname LIKE 'tenant%' ORDER BY 1`.execute(db);
    const own = `(zveltio_tenant_write_ok(tenant_id) OR ( SELECT (NULLIF(current_setting('zveltio.current_tenant'::text, true), ''::text) IS NULL)))`;
    expect(pol.rows).toEqual([
      {
        policyname: 'tenant_isolation',
        qual: '(tenant_id = ANY (( SELECT zveltio_visible_tenants() AS zveltio_visible_tenants)::uuid[]))',
        with_check: 'zveltio_tenant_write_ok(tenant_id)',
      },
      { policyname: 'tenant_own_node_delete', qual: own, with_check: null },
      { policyname: 'tenant_own_node_update', qual: own, with_check: null },
    ]);
    // REG, back to member, is again exactly that, with no tree trigger left behind.
    const reg = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM pg_policies
       WHERE tablename = ${`zvd_${REG}`} AND (qual LIKE '%tree%' OR with_check LIKE '%tree%'
             OR policyname = 'tenant_tree_update')`.execute(db);
    expect(reg.rows[0]?.n).toBe(0);
    const trig = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM pg_trigger
       WHERE tgrelid = ${`public.zvd_${REG}`}::regclass AND tgname = 'zv_tenant_id_fixed'`.execute(
      db,
    );
    expect(trig.rows[0]?.n).toBe(0);
  });
});
