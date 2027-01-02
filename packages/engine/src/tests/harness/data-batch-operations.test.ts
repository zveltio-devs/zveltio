/**
 * `POST /api/data` (ADR 0086 slice a): several writes in one transaction, each
 * held to what the single request would answer, and nothing left behind when
 * one of them is refused: no row, revision, event or link.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { invalidateRulesCache } from '../../lib/validation-engine.js';
import { mapPgError } from '../../lib/data/write-pipeline.js';
import { realtimeBus } from '../../lib/runtime/index.js';
import { createRlsPolicy } from '../../lib/tenancy/index.js';
import { invalidateColumnPermCache } from '../../lib/tenancy/column-permissions.js';
import {
  asDefaultTenant,
  asEveryTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const ORD = `bo_ord_${SFX}`;
const LINE = `bo_line_${SFX}`;
const TAG = `bo_tag_${SFX}`;
const VIRT = `bo_virt_${SFX}`;
const VAULT = `bo_vault_${SFX}`;
type Rec = Record<string, unknown>;
type Answer = { status: number; body: Rec };

d('several writes in one request (ADR 0086 a)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let member = '';
  let key = '';
  let keyId = '';

  const call = async (
    method: string,
    path: string,
    body: unknown,
    headers: Record<string, string> = { cookie: god },
  ): Promise<Answer> => {
    const res = await app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Rec };
  };
  const batch = (operations: unknown, headers?: Record<string, string>) =>
    call('POST', '/api/data', { operations }, headers);
  const rows = async (coll: string) =>
    (await asEveryTenant(db, sql<Rec>`SELECT * FROM ${sql.id(`zvd_${coll}`)} ORDER BY name`)).rows;
  /** Everything a write leaves behind, counted. */
  const traces = async () => {
    const colls = [ORD, LINE, TAG];
    const n = async (q: ReturnType<typeof sql<{ n: number }>>) =>
      (await asEveryTenant(db, q)).rows[0]!.n;
    const junction = await db
      .selectFrom('zvd_relations')
      .select('junction_table')
      .where('source_collection', '=', ORD)
      .where('type', '=', 'm2m')
      .executeTakeFirstOrThrow();
    return {
      rows: (await Promise.all(colls.map(rows))).map((r) => r.length),
      revisions: await n(
        sql`SELECT count(*)::int AS n FROM zv_revisions WHERE collection = ANY(${colls})`,
      ),
      links: await n(
        sql`SELECT count(*)::int AS n FROM ${sql.table(junction.junction_table as string)}`,
      ),
    };
  };
  const pointers = (a: Answer) => (a.body.errors as Rec[]).map((e) => e.pointer);

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    const make = (
      name: string,
      fields: Rec[],
      owner?: { extension: string; defaultGrants: boolean },
    ) =>
      DDLManager.createCollection(
        db,
        {
          name,
          fields: [{ name: 'name', type: 'text', required: true }, ...fields],
        } as never,
        owner,
      );
    await make(TAG, [{ name: 'code', type: 'text', unique: true }]);
    await make(VAULT, [{ name: 'boss', type: 'm2o', options: { related_collection: TAG } }]);
    await make(ORD, [
      { name: 'status', type: 'text', required: true },
      { name: 'locked', type: 'text' },
      { name: 'extra', type: 'json' },
      { name: 'tags', type: 'm2m', options: { related_collection: TAG } },
      { name: 'parent', type: 'm2o', options: { related_collection: ORD } },
    ]);
    await make(
      LINE,
      [
        { name: 'order', type: 'm2o', options: { related_collection: ORD } },
        { name: 'qty', type: 'integer' },
        { name: 'source', type: 'uuid' },
        { name: 'state', type: 'text', writtenBy: 'actions' },
      ],
      { extension: `bo-${SFX}`, defaultGrants: false },
    );
    await sql`INSERT INTO zv_validation_rules
                (collection, field_name, rule_type, rule_config, error_message, is_active)
              VALUES (${LINE}, 'qty', 'transition',
                      '{"expression":"previous == null || value >= previous"}'::jsonb,
                      'Quantity cannot go down', TRUE)`.execute(db);
    invalidateRulesCache(LINE);
    await sql`INSERT INTO zvd_collections (name, display_name, fields, source_type, virtual_config)
              VALUES (${VIRT}, ${VIRT}, '[{"name":"name","type":"text"}]'::jsonb, 'virtual',
                      '{"source_url":"https://example.test"}'::jsonb)`.execute(db);

    const all = ['read', 'create', 'update', 'delete'];
    member = (
      await createMemberSession(app, db, {
        grants: [
          { collection: ORD, actions: all },
          { collection: LINE, actions: all },
          { collection: TAG, actions: ['read'] },
        ],
      })
    ).cookie;
    await createRlsPolicy({
      collection: ORD,
      role: 'member',
      filter_field: 'status',
      filter_op: 'neq',
      filter_value_source: 'static:secret',
    });
    await db
      .insertInto('zvd_column_permissions')
      .values({
        collection_name: ORD,
        column_name: 'locked',
        role: 'member',
        can_read: true,
        can_write: false,
      })
      .execute();
    await invalidateColumnPermCache(ORD);
    const minted = await call('POST', '/api/api-keys', {
      name: `bo ${SFX}`,
      scopes: [{ collection: ORD, actions: ['read', 'create'] }],
    });
    key = minted.body.key as string;
    keyId = minted.body.id as string;
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    await sql`DELETE FROM zv_validation_rules WHERE collection = ${LINE}`.execute(db);
    await sql`DELETE FROM zvd_rls_policies WHERE collection = ${ORD}`.execute(db);
    await sql`DELETE FROM zvd_column_permissions WHERE collection_name = ${ORD}`.execute(db);
    await sql`DELETE FROM zv_api_key_access_log WHERE api_key_id::text = ${keyId}`.execute(db);
    await sql`DELETE FROM zv_api_keys WHERE id::text = ${keyId}`.execute(db);
    await sql`DELETE FROM zvd_collections WHERE name = ${VIRT}`.execute(db);
    for (const c of [LINE, ORD, VAULT, TAG]) await dropTestCollection(db, c).catch(() => {});
  });

  it('a list of records, each named by its place in the list', async () => {
    const a = await batch([
      {
        op: 'create',
        collection: ORD,
        records: ['many1', 'many2'].map((name) => ({ name, status: 'open' })),
        as: 'orders',
      },
      {
        op: 'create',
        collection: LINE,
        records: [1, 0].map((index) => ({
          name: `of ${index}`,
          order: { $ref: 'orders', index },
          source: { $ref: 'orders', index },
        })),
      },
    ]);
    expect(a).toMatchObject({ status: 200 });
    const [orders, lines] = (a.body.results as { status: number; records: Rec[] }[]).map((r) => {
      expect(r.status).toBe(201);
      return r.records;
    });
    expect(lines!.map((r) => r.order)).toEqual([orders![1]!.id, orders![0]!.id]);
    expect(lines!.map((r) => r.source)).toEqual([orders![1]!.id, orders![0]!.id]);
    const gone = await batch([
      ...lines!.map((r) => ({ op: 'delete', collection: LINE, id: r.id })),
      ...orders!.map((r) => ({ op: 'delete', collection: ORD, id: r.id })),
    ]);
    expect(gone.status).toBe(200);
  });

  it('a refused record of a list undoes the whole request and says which', async () => {
    const before = await traces();
    const list = (records: Rec[], rest: Rec = {}) => ({
      op: 'create',
      collection: ORD,
      records,
      as: 'os',
      ...rest,
    });
    const fine = { name: 'x', status: 'open' };
    const late = await batch([
      list([fine]),
      { op: 'create', collection: LINE, records: [{ name: 'ok' }, { qty: 1 }] },
    ]);
    expect(late.status).toBe(422);
    expect(pointers(late)).toEqual(['/operations/1/records/1/name']);

    // The rules of a bulk insert hold: a member's row rule and read-only column.
    const asMember = { cookie: member };
    const ruled = await batch([list([fine, { name: 'y', status: 'secret' }])], asMember);
    expect(ruled.status).toBeGreaterThanOrEqual(400);
    const column = await batch([list([{ ...fine, locked: 'z' }])], asMember);
    expect(pointers(column)).toEqual(['/operations/0/records/0/locked']);
    const unseen = await batch(
      [{ op: 'create', collection: VAULT, records: [{ name: 'n' }] }],
      asMember,
    );
    expect(unseen.status).toBe(403);

    for (const [operations, pointer] of [
      [[list([fine], { data: fine })], '/operations/0/data'],
      [[list([])], '/operations/0/records'],
      [[list(Array(1001).fill(fine))], '/operations/0/records'],
      [
        [list([fine]), { op: 'update', collection: ORD, id: { $ref: 'os' }, data: {} }],
        '/operations/1/id',
      ],
      [
        [list([fine]), list([{ ...fine, parent: { $ref: 'os', index: 1 } }], { as: 'b' })],
        '/operations/1/records/0/parent',
      ],
    ] as [unknown[], string][]) {
      const a = await batch(operations);
      expect(a).toMatchObject({ status: 400, body: { code: 'invalid_batch' } });
      expect(pointers(a)).toEqual([pointer]);
    }
    expect(await traces()).toEqual(before);
  });

  it('an order, its lines and its tags, named by the operation that made them', async () => {
    const a = await batch([
      { op: 'create', collection: TAG, data: { name: 't1' }, as: 'tag' },
      {
        op: 'create',
        collection: ORD,
        data: { name: 'o1', status: 'open', tags: [{ $ref: 'tag' }] },
        as: 'order',
      },
      { op: 'create', collection: LINE, data: { name: 'l1', order: { $ref: 'order' }, qty: 1 } },
      { op: 'create', collection: LINE, data: { name: 'l2', order: { $ref: 'order' }, qty: 2 } },
      { op: 'update', collection: ORD, id: { $ref: 'order' }, data: { status: 'sent' } },
      { op: 'update', collection: ORD, id: { $ref: 'order' }, data: { tags: { add: [] } } },
    ]);
    expect(a).toMatchObject({ status: 200 });
    const results = a.body.results as { status: number; record: Rec }[];
    expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201, 200, 200]);
    const [tag, order, line, , updated] = results.map((r) => r.record);
    expect(order!.tags).toEqual([tag!.id]);
    expect(line!.order).toBe(order!.id);
    expect(updated).toMatchObject({ id: order!.id, status: 'sent' });
    expect((await rows(LINE)).map((r) => r.order)).toEqual([order!.id, order!.id]);

    const gone = await batch([
      ...results.slice(2, 4).map((r) => ({ op: 'delete', collection: LINE, id: r.record.id })),
      { op: 'delete', collection: ORD, id: order!.id },
      { op: 'delete', collection: TAG, id: tag!.id },
    ]);
    expect(gone.status).toBe(200);
    expect((await traces()).rows).toEqual([0, 0, 0]);
  });

  it('a refusal at any position leaves nothing: no row, revision, link or event', async () => {
    const tag = await call('POST', `/api/data/${TAG}`, { name: 'kept', code: 'K' });
    const good = [
      {
        op: 'create',
        collection: ORD,
        data: { name: 'a', status: 'open', tags: [tag.body.id] },
        as: 'a',
      },
      { op: 'update', collection: TAG, id: tag.body.id, data: { name: 'renamed' } },
      { op: 'create', collection: LINE, data: { name: 'b', order: { $ref: 'a' } } },
    ];
    const heard: string[] = [];
    const bus = realtimeBus();
    const publish = bus.publish;
    bus.publish = async (e) => void heard.push(e.collection);
    try {
      const before = await traces();
      for (let i = 0; i <= good.length; i++) {
        // A refusal by the engine, and one by the database, which aborts the transaction.
        for (const [bad, status, at] of [
          [{ op: 'create', collection: LINE, data: { qty: 'x' } }, 422, 'data/name'],
          [{ op: 'create', collection: TAG, data: { name: 'dup', code: 'K' } }, 409, 'data/code'],
          [{ op: 'delete', collection: LINE, id: crypto.randomUUID() }, 404, ''],
        ] as const) {
          const a = await batch([...good.slice(0, i), bad, ...good.slice(i)]);
          expect(a.status).toBe(status);
          expect(pointers(a)[0]).toBe(`/operations/${i}${at && `/${at}`}`);
          expect(await traces()).toEqual(before);
        }
      }
      expect((await rows(TAG))[0]!.name).toBe('kept');
      await Bun.sleep(50);
      expect(heard).toEqual([]);
      // The same operations without the refused one, so the test can hear an event.
      expect((await batch(good)).status).toBe(200);
      await Bun.sleep(50);
      expect(heard).toContain(ORD);
    } finally {
      bus.publish = publish;
    }
  });

  it('each operation is refused as its single request is', async () => {
    const as = { cookie: member };
    // Written past the engine: the rule's database policy holds an administrator too.
    const hidden = (
      await asDefaultTenant(
        db,
        sql<Rec>`INSERT INTO ${sql.id(`zvd_${ORD}`)} (name, status)
                     VALUES ('h', 'secret') RETURNING id`,
      )
    ).rows[0]!;
    const seen = await call('POST', `/api/data/${ORD}`, { name: 's', status: 'open' });
    const line = await call('POST', `/api/data/${LINE}`, { name: 'q', qty: 5 });
    const tag = (await rows(TAG))[0]!;
    const cases: [string, string, string | undefined, Rec | undefined][] = [
      // A row rule, on a row that is there and on the row that would be.
      ['update', ORD, hidden.id as string, { name: 'x' }],
      ['delete', ORD, hidden.id as string, undefined],
      ['create', ORD, undefined, { name: 'x', status: 'secret' }],
      ['update', ORD, seen.body.id as string, { status: 'secret' }],
      // A column, a permission, a collection, an unknown field, another unit.
      ['create', ORD, undefined, { name: 'x', status: 'open', locked: 'y' }],
      ['create', TAG, undefined, { name: 'x' }],
      ['update', TAG, tag.id as string, { name: 'x' }],
      ['delete', TAG, tag.id as string, undefined],
      ['create', VAULT, undefined, { name: 'x' }],
      ['create', `${VAULT}_none`, undefined, { name: 'x' }],
      ['create', ORD, undefined, { name: 'x', status: 'open', nope: 1 }],
      ['create', ORD, undefined, { name: 'x', status: 'open', tenant_id: crypto.randomUUID() }],
      ['update', ORD, 'not-an-id', { name: 'x' }],
      // A field only its extension writes, and a move a transition rule forbids.
      ['create', LINE, undefined, { name: 'x', state: 'paid' }],
      ['update', LINE, line.body.id as string, { qty: 4 }],
    ];
    const METHOD = { create: 'POST', update: 'PATCH', delete: 'DELETE' } as Record<string, string>;
    for (const [op, collection, id, data] of cases) {
      const alone = await call(
        METHOD[op]!,
        `/api/data/${collection}${id ? `/${id}` : ''}`,
        data ?? {},
        as,
      );
      expect(alone.status).toBeGreaterThanOrEqual(400);
      const inside = await batch([{ op, collection, id, data }], as);
      expect({ op, collection, data, ...inside }).toMatchObject({
        status: alone.status,
        body: Object.fromEntries(
          ['code', 'detail'].filter((k) => k in alone.body).map((k) => [k, alone.body[k]]),
        ),
      });
      const own = (alone.body.errors ?? []) as Rec[];
      expect(pointers(inside)).toEqual(
        own.length > 0 ? own.map((e) => `/operations/0/data${e.pointer}`) : ['/operations/0'],
      );
    }
  });

  it('a name is read only where a record id goes, and only from an earlier operation', async () => {
    const extra = { $ref: 'nobody' };
    const a = await batch([
      { op: 'create', collection: ORD, data: { name: 'j', status: 'open', extra } },
    ]);
    expect(a.status).toBe(200);
    expect((a.body.results as { record: Rec }[])[0]!.record.extra).toEqual(extra);

    const before = await traces();
    const order = { op: 'create', collection: ORD, data: { name: 'n', status: 'open' }, as: 'n' };
    const line = (ref: unknown) => ({
      op: 'create',
      collection: LINE,
      data: { name: 'l', order: ref },
    });
    for (const [ops, at] of [
      [[line({ $ref: 'n' }), order], '/operations/0/data/order'],
      [[order, line({ $ref: 'N' })], '/operations/1/data/order'],
      [
        [{ ...order, data: { name: 'n', status: 'open', parent: { $ref: 'n' } } }],
        '/operations/0/data/parent',
      ],
      [
        [{ ...order, data: { name: 'n', status: 'open', tags: { add: [{ $ref: 'x' }] } } }],
        '/operations/0/data/tags/add/0',
      ],
      [[{ op: 'update', collection: ORD, id: { $ref: 'x' }, data: {} }], '/operations/0/id'],
      [[order, order], '/operations/1/as'],
    ] as const) {
      const res = await batch(ops);
      expect(res).toMatchObject({ status: 400, body: { code: 'invalid_batch' } });
      expect(pointers(res)).toEqual([at]);
    }
    // To a caller who may not write it, the refusal does not say which field is a relation.
    const spy = await batch([{ op: 'create', collection: VAULT, data: { boss: { $ref: 'x' } } }], {
      cookie: member,
    });
    expect(spy.status).toBe(403);
    expect(await traces()).toEqual(before);
  });

  it('refuses what is not a batch, and a virtual collection, before writing', async () => {
    const before = await traces();
    const ok = { op: 'create', collection: ORD, data: { name: 'v', status: 'open' } };
    for (const ops of [undefined, [], {}, Array(101).fill(ok)]) {
      expect((await batch(ops)).status).toBe(400);
    }
    for (const [bad, at] of [
      [null, ''],
      [{ ...ok, op: 'merge' }, '/op'],
      [{ ...ok, op: 'constructor' }, '/op'],
      [{ ...ok, collection: 5 }, '/collection'],
      [{ ...ok, collection: VIRT }, '/collection'],
      [{ ...ok, id: crypto.randomUUID() }, '/id'],
      [{ ...ok, data: [] }, '/data'],
      [{ op: 'delete', collection: ORD }, '/id'],
      [{ op: 'delete', collection: ORD, id: crypto.randomUUID(), as: 'x' }, '/as'],
    ] as const) {
      const res = await batch([ok, bad]);
      expect(res).toMatchObject({ status: 400, body: { code: 'invalid_batch' } });
      expect(pointers(res)).toEqual([`/operations/1${at}`]);
    }
    const raw = await app.request('/api/data', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: '{',
    });
    expect(raw.status).toBe(400);
    expect(await traces()).toEqual(before);
  });

  it('a visitor is refused; an API key writes under its scopes', async () => {
    const order = { op: 'create', collection: ORD, data: { name: 'k', status: 'open' }, as: 'k' };
    expect((await batch([order], {})).status).toBe(401);
    const as = { 'X-API-Key': key };
    expect((await batch([order], as)).status).toBe(200);
    const before = await traces();
    const line = { op: 'create', collection: LINE, data: { name: 'k', order: { $ref: 'k' } } };
    expect((await batch([order, line], as)).status).toBe(403);
    expect(await traces()).toEqual(before);
  });

  it('an administrator’s batch is recorded against the tenant it wrote in', async () => {
    const since = new Date();
    await batch([{ op: 'create', collection: TAG, data: { name: 'audited' } }]);
    let row: Rec | undefined;
    for (let i = 0; i < 50 && !row; i++) {
      await Bun.sleep(50);
      row = (
        await asEveryTenant(
          db,
          sql<Rec>`SELECT tenant_id FROM zv_audit_log
                       WHERE metadata->>'path' = '/api/data' AND metadata->>'method' = 'POST'
                         AND created_at >= ${since}`,
        )
      ).rows[0];
    }
    expect(row?.tenant_id).toBeString();
  });

  it('of two requests in opposite order, the one PostgreSQL ends may be sent again', async () => {
    const [x, y] = await Promise.all(
      ['dx', 'dy'].map(
        async (name) => (await call('POST', `/api/data/${ORD}`, { name, status: 'open' })).body.id,
      ),
    );
    const upd = (id: unknown, name: string) => ({
      op: 'update',
      collection: ORD,
      id,
      data: { status: name },
    });
    // Enough rows between the two that they meet; a run with no deadlock is retried.
    let ended: Answer | undefined;
    for (let i = 0; i < 20 && !ended; i++) {
      const pad = (n: string) =>
        Array.from({ length: 5 }, (_, k) => ({
          op: 'create',
          collection: TAG,
          data: { name: `${n}${i}${k}` },
        }));
      const both = await Promise.all([
        batch([upd(x, `p${i}`), ...pad('p'), upd(y, `p${i}`)]),
        batch([upd(y, `q${i}`), ...pad('q'), upd(x, `q${i}`)]),
      ]);
      ended = both.find((b) => b.status !== 200);
    }
    expect(ended).toMatchObject({ status: 409, body: { code: 'write_conflict' } });
    expect(mapPgError({ code: '40P01' })?.status).toBe(409);
  }, 30_000);
});
