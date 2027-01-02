/**
 * A filter condition on a related record (ADR 0085 slice b): `customer.city`.
 * It reads a second collection, so it asks that collection's whole read gate,
 * and no answer, total or refusal may tell a record, a column or a collection
 * the caller may not read from one that is not there.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager, readScope, rowFilter } from '../../lib/data/index.js';
import { queryAlterRegistry } from '../../lib/data/query-alter.js';
import { START_CURSOR } from '../../lib/data/query-parse.js';
import { createRlsPolicy, DEFAULT_TENANT_ID, getEnforcer } from '../../lib/tenancy/index.js';
import { invalidateColumnPermCache } from '../../lib/tenancy/column-permissions.js';
import { entityAccessRegistry } from '../../lib/tenancy/entity-access.js';
import { invalidateUserPermCache } from '../../lib/tenancy/permissions.js';
import {
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
  syncPull,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const CUST = `rf_cust_${SFX}`;
const TAG = `rf_tag_${SFX}`;
const VAULT = `rf_vault_${SFX}`; // never granted to the member
const ORD = `rf_ord_${SFX}`;
const OWNER = `rf-ext-${SFX}`;
type Rec = Record<string, unknown>;
type Filter = Record<string, unknown>;

d('conditions on a related record (ADR 0085 b)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let member = '';
  let key = '';
  let keyId = '';
  const id: Record<string, string> = {};

  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie: god },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as Rec };
  };
  const make = async (coll: string, name: string, body: Rec) => {
    const res = await send('POST', `/api/data/${coll}`, { name, ...body });
    expect({ name, ...res }).toMatchObject({ status: 201 });
    id[name] = res.body.id as string;
  };
  const get = async (qs: string, headers: Record<string, string>, coll = ORD) => {
    const res = await app.request(`/api/data/${coll}${qs}`, { headers });
    return { status: res.status, body: (await res.json()) as Rec };
  };
  const as = (cookie: string) => ({ cookie });
  const q = (f: Filter) => `filter=${encodeURIComponent(JSON.stringify(f))}`;

  /** The names every reader answers for a filter: page, total, cursor walk, aggregate. */
  const names = async (filter: Filter, who = as(member) as Record<string, string>) => {
    const page = await get(`?${q(filter)}&sort=name&order=asc`, who);
    expect(page).toMatchObject({ status: 200 });
    const got = (page.body.records as Rec[]).map((r) => r.name as string);
    expect((page.body.pagination as Rec).total).toBe(got.length);
    const walked: string[] = [];
    let cursor: string | null = START_CURSOR;
    while (cursor) {
      const p = await get(`?${q(filter)}&sort=name&order=asc&limit=2&cursor=${cursor}`, who);
      expect(p.status).toBe(200);
      walked.push(...(p.body.records as Rec[]).map((r) => r.name as string));
      cursor = p.body.next_cursor as string | null;
    }
    expect(walked).toEqual(got);
    const agg = await get(`/aggregate?fn=count&${q(filter)}`, who);
    expect(agg.status).toBe(200);
    expect(JSON.stringify(agg.body)).toContain(`"count":${got.length}`);
    return got.join('');
  };
  const refusal = async (filter: Filter, who = as(member) as Record<string, string>) => {
    const page = await get(`?${q(filter)}`, who);
    const agg = await get(`/aggregate?fn=count&${q(filter)}`, who);
    expect([page.status, agg.status]).toEqual([400, 400]);
    expect(agg.body.detail).toBe(page.body.detail);
    return page.body.detail as string;
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    const create = (name: string, fields: Rec[]) =>
      DDLManager.createCollection(db, {
        name,
        fields: [{ name: 'name', type: 'text' }, ...fields],
      } as never);
    await create(TAG, [{ name: 'kind', type: 'text' }]);
    await create(VAULT, [{ name: 'code', type: 'text' }]);
    await create(CUST, [
      { name: 'city', type: 'text' },
      { name: 'score', type: 'integer' },
      { name: 'secret', type: 'text' },
      { name: 'parent', type: 'm2o', options: { related_collection: CUST } },
      { name: 'labels', type: 'm2m', options: { related_collection: TAG } },
    ]);
    await create(ORD, [
      { name: 'status', type: 'text' },
      { name: 'city', type: 'text' },
      { name: 'customer', type: 'm2o', options: { related_collection: CUST } },
      { name: 'hidden_ref', type: 'm2o', options: { related_collection: CUST } },
      { name: 'vault', type: 'm2o', options: { related_collection: VAULT } },
      { name: 'tags', type: 'm2m', options: { related_collection: TAG } },
    ]);

    await make(TAG, 'red', { kind: 'color' });
    await make(TAG, 'blue', { kind: 'color' });
    await make(TAG, 'big', { kind: 'size' });
    await make(VAULT, 'v1', { code: '42' });
    await make(CUST, 'ana', { city: 'Cluj', score: 5, secret: 's1', labels: [id.red] });
    await make(CUST, 'bob', { city: 'Iasi', score: 9, secret: 's2', parent: id.ana });
    await make(CUST, 'nil', {}); // readable, every field empty
    await make(CUST, 'ghost', { city: 'Cluj', score: 5, secret: 's1' }); // row rule
    const order = (name: string, customer: string | null, tags: string[], more: Rec = {}) =>
      make(ORD, name, {
        customer: customer && id[customer],
        tags: tags.map((t) => id[t]),
        ...more,
      });
    // `city` is a field of both: the condition must ask the customer's.
    await order('A', 'ana', ['red', 'big'], { status: 'open', city: 'Iasi', vault: id.v1 });
    await order('B', 'bob', ['blue'], { status: 'open', city: 'Cluj' });
    await order('C', 'nil', [], { status: 'late' });
    await order('D', null, ['big'], { status: 'late' });
    await order('G', 'ghost', ['red'], { status: 'done', hidden_ref: id.ana });

    const m = await createMemberSession(app, db, {
      grants: [CUST, TAG, ORD].map((collection) => ({ collection, actions: ['read'] })),
    });
    member = m.cookie;
    await createRlsPolicy({
      collection: CUST,
      role: 'member',
      filter_field: 'name',
      filter_op: 'neq',
      filter_value_source: 'static:ghost',
    });
    for (const [collection_name, column_name] of [
      [CUST, 'secret'],
      [ORD, 'hidden_ref'],
    ]) {
      await db
        .insertInto('zvd_column_permissions')
        .values({
          collection_name: collection_name!,
          column_name: column_name!,
          role: 'member',
          can_read: false,
          can_write: false,
        })
        .execute();
      await invalidateColumnPermCache(collection_name!);
    }
    const minted = await send('POST', '/api/api-keys', {
      name: `rf ${SFX}`,
      scopes: [{ collection: ORD, actions: ['read'] }],
    });
    expect(minted.status).toBeLessThan(300);
    key = minted.body.key as string;
    keyId = minted.body.id as string;
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    entityAccessRegistry.unregisterAll(OWNER);
    queryAlterRegistry.unregisterAll(OWNER);
    await sql`DELETE FROM zvd_rls_policies WHERE collection = ${CUST}`.execute(db);
    await sql`DELETE FROM zvd_column_permissions WHERE collection_name IN (${CUST}, ${ORD})`.execute(
      db,
    );
    await sql`DELETE FROM zv_api_key_access_log WHERE api_key_id::text = ${keyId}`.execute(db);
    await sql`DELETE FROM zv_api_keys WHERE id::text = ${keyId}`.execute(db);
    for (const c of [ORD, CUST, TAG, VAULT]) await dropTestCollection(db, c).catch(() => {});
  });

  it('every operator asks the related record, never the order', async () => {
    expect(await names({ 'customer.city': 'Cluj' })).toBe('A');
    expect(await names({ 'customer.city': { neq: 'Cluj' } })).toBe('B');
    expect(await names({ 'customer.city': { contains: 'as' } })).toBe('B');
    expect(await names({ 'customer.city': { in: ['Cluj', 'Iasi'] } })).toBe('AB');
    expect(await names({ 'customer.city': { null: true } })).toBe('C');
    expect(await names({ 'customer.score': { gt: 4, lt: 9 } })).toBe('A');
    expect(await names({ 'customer.labels': id.red })).toBe('A');
    expect(await names({ 'customer.parent': id.ana })).toBe('B');
    expect(await names({ 'customer.id': id.bob })).toBe('B');
    expect(await names({ 'customer.city': {} })).toBe('ABCDG');
  });

  it('beside, inside and across groups', async () => {
    expect(await names({ status: 'open', 'customer.city': 'Iasi' })).toBe('B');
    expect(await names({ _or: [{ 'customer.city': 'Cluj' }, { status: 'late' }] })).toBe('ACD');
    expect(await names({ _or: [{ 'customer.city': 'Cluj' }, { customer: { null: true } }] })).toBe(
      'AD',
    );
  });

  it('m2m: one object speaks of one record, two objects of two', async () => {
    expect(await names({ 'tags.kind': 'size', 'tags.name': 'red' })).toBe('');
    expect(await names({ 'tags.kind': 'color', 'tags.name': 'red' })).toBe('AG');
    expect(await names({ _and: [{ 'tags.kind': 'size' }, { 'tags.name': 'red' }] })).toBe('A');
  });

  it('the bracket form, and JSON over it on the same field', async () => {
    const list = async (qs: string) => {
      const res = await get(`?${qs}&sort=name&order=asc`, as(member));
      expect(res.status).toBe(200);
      return (res.body.records as Rec[]).map((r) => r.name).join('');
    };
    expect(await list('customer.city[eq]=Cluj')).toBe('A');
    expect(await list('customer.city[in]=Cluj,Iasi&customer.score[gte]=9')).toBe('B');
    expect(await list('customer.score[gt]=4&customer.score[lt]=9')).toBe('A');
    expect(await list(`customer.city[eq]=Cluj&${q({ 'customer.city': 'Iasi' })}`)).toBe('B');
    expect((await get('?customer.city[nope]=1', as(member))).status).toBe(400);
  });

  it('a record the caller may not read is as if there were none, whatever is asked', async () => {
    // G's customer matches each of these for one who may read it.
    for (const f of [
      { 'customer.city': 'Cluj' },
      { 'customer.city': { neq: 'Iasi' } },
      { 'customer.city': { not_null: true } },
      { 'customer.score': { null: true } },
      { 'customer.name': 'ghost' },
      { 'customer.id': id.ghost },
      { 'customer.city': { not_contains: 'zz' } },
      { 'customer.city': { not_in: ['zz'] } },
    ]) {
      expect(await names(f)).not.toContain('G');
    }
    expect(await names({ 'customer.city': 'Cluj' }, as(god))).toBe('AG');
  });

  it('a hidden column, collection or relation answers as one that does not exist', async () => {
    const missing = (f: string) => `Unknown filter field: '${f}'`;
    for (const f of [
      'customer.nothere',
      'customer.secret',
      'vault.code',
      'vault.nothere',
      'hidden_ref.city',
      'nothere.city',
      'status.city',
      'customer.parent.city',
      'customer.',
      'customer.__proto__',
      '__proto__.city',
      'customer.tenant_id',
    ]) {
      // From text: an object literal would take `__proto__` for its prototype.
      const raw = encodeURIComponent(`{"${f}":{"eq":"x"}}`);
      const res = await get(`?filter=${raw}`, as(member));
      expect({ f, status: res.status, detail: res.body.detail }).toEqual({
        f,
        status: 400,
        detail: missing(f),
      });
      expect(await refusal({ _or: [{ status: 'open' }, { [f]: { eq: 'x' } }] })).toBe(missing(f));
    }
    expect(await names({ 'vault.code': '42' }, as(god))).toBe('A');
  });

  it('an API key asks under its own scopes', async () => {
    const who = { 'X-API-Key': key };
    expect(await names({ status: 'open' }, who)).toBe('AB');
    expect(await refusal({ 'customer.city': 'Cluj' }, who)).toBe(
      "Unknown filter field: 'customer.city'",
    );
  });

  it('a visitor asks as `public`', async () => {
    const e = await getEnforcer();
    const grant = async (coll: string) => {
      await e.addPolicy('public', DEFAULT_TENANT_ID, coll, 'read');
      await invalidateUserPermCache('public');
    };
    try {
      await grant(ORD);
      expect(await refusal({ 'customer.city': 'Cluj' }, {})).toBe(
        "Unknown filter field: 'customer.city'",
      );
      await grant(CUST);
      expect(await names({ 'customer.city': 'Cluj' }, {})).toBe('AG');
    } finally {
      for (const c of [ORD, CUST]) await e.removePolicy('public', DEFAULT_TENANT_ID, c, 'read');
      await invalidateUserPermCache('public');
    }
  });

  it("an extension's alter narrows the related records; a rule in code refuses", async () => {
    const table = DDLManager.getTableName(CUST);
    queryAlterRegistry.registerAs(OWNER, table, (qb) => qb.where('name', '!=', 'ana'));
    try {
      expect(await names({ 'customer.city': { in: ['Cluj', 'Iasi'] } })).toBe('B');
    } finally {
      queryAlterRegistry.unregisterAll(OWNER);
    }
    entityAccessRegistry.scope(OWNER).register({ table, check: () => true } as never);
    try {
      expect(await refusal({ 'customer.city': 'Cluj' })).toContain('related_filter_unavailable');
      const res = await get(`?${q({ 'customer.city': 'Cluj' })}`, as(member));
      expect(res.body.code).toBe('related_filter_unavailable');
    } finally {
      entityAccessRegistry.unregisterAll(OWNER);
    }
  });

  it('limits: four related records, one step, no `near`', async () => {
    const five = Array.from({ length: 5 }, () => ({ 'customer.city': 'Cluj' }));
    expect(await refusal({ _or: five })).toContain('at most 4');
    expect(await names({ _or: five.slice(1) })).toBe('A');
    expect(await refusal({ _or: [{ 'customer.city': {} }] })).toContain('no condition');
    expect(await refusal({ 'customer.city': ['Cluj'] })).toContain("'customer.city'");
    expect(await refusal({ 'customer.city': null })).toContain("'customer.city'");
    expect(await refusal({ 'customer.score': { near: '1,2,3' } })).toContain("'customer.score'");
  });

  it('a costly one answers 422 on every door, and the request transaction survives', async () => {
    // The sleep is asked of the customer, inside the subquery.
    queryAlterRegistry.registerAs(OWNER, DDLManager.getTableName(CUST), (qb) =>
      qb.where(sql`pg_sleep(6) IS NOT NULL`),
    );
    try {
      const f = q({ 'customer.city': 'Cluj' });
      const [page, walk, pull] = await Promise.all([
        get(`?${f}`, as(member)),
        get(`?${f}&cursor=${START_CURSOR}`, as(member)),
        syncPull(app, member, {
          collections: [ORD],
          filters: { [ORD]: { 'customer.city': 'Cluj' } },
        }),
      ]);
      expect([page.status, walk.status, pull.status]).toEqual([422, 422, 422]);
      expect(page.body.code).toBe('filter_too_costly');
    } finally {
      queryAlterRegistry.unregisterAll(OWNER);
    }
    expect(await names({ 'customer.city': 'Cluj' })).toBe('A');
  }, 20_000);

  it('a write to the related record shows at once: the answer is not cached', async () => {
    const ask = async () => {
      const r = await get(`?${q({ 'customer.city': 'Oradea' })}`, as(member));
      return (r.body.records as Rec[]).length;
    };
    expect(await ask()).toBe(0);
    await send('PATCH', `/api/data/${CUST}/${id.bob}`, { city: 'Oradea' });
    expect(await ask()).toBe(1);
    await send('PATCH', `/api/data/${CUST}/${id.bob}`, { city: 'Iasi' });
    expect(await ask()).toBe(0);
  });

  it('sync pull and its held set answer the same rows, and refuse the same names', async () => {
    const pull = (filter: Filter) =>
      syncPull(app, member, { collections: [ORD], filters: { [ORD]: filter } });
    const res = await pull({ 'customer.city': 'Cluj' });
    expect(res.status).toBe(200);
    const changes = (res.body as { changes: { id: string }[] }).changes;
    expect(changes.map((c) => c.id)).toEqual([id.A!]);
    const held = await app.request('/api/sync/held', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: member },
      body: JSON.stringify({
        collection: ORD,
        groups: [id.A!.slice(0, 2), id.G!.slice(0, 2)],
        filter: { 'customer.city': 'Cluj' },
      }),
    });
    expect(await held.json()).toEqual({ ids: [id.A!] });
    expect((await pull({ 'customer.secret': 's1' })).status).toBe(400);
  });

  it('asks with IN, never EXISTS (ten times slower inside an OR)', async () => {
    const user = { id: 'public', name: '', role: 'public' };
    const e = await getEnforcer();
    for (const c of [CUST, TAG]) await e.addPolicy('public', DEFAULT_TENANT_ID, c, 'read');
    await invalidateUserPermCache('public');
    try {
      const def = (await DDLManager.getCollection(db, ORD))!;
      const scope = await readScope(db, ORD, user, 'anonymous');
      const out = await rowFilter(
        db,
        def as never,
        scope,
        { _or: [{ status: 'open' }, { 'customer.city': 'Cluj' }, { 'tags.kind': 'size' }] },
        { user, authType: 'anonymous' },
      );
      if (!out.ok) throw new Error(out.error);
      const text = sql`SELECT 1 WHERE ${out.matches}`.compile(db).sql;
      expect(text).toContain('"customer" IN (select "id"');
      expect(text.toUpperCase()).not.toContain('EXISTS');
    } finally {
      for (const c of [CUST, TAG]) await e.removePolicy('public', DEFAULT_TENANT_ID, c, 'read');
      await invalidateUserPermCache('public');
    }
  });
});
