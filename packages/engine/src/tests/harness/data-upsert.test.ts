/**
 * A write that names its record by a unique key (ADR 0086 slice b): `?on=` on
 * the single and the bulk create, and the `upsert` operation of a batch. It is
 * the create or the update a caller could have sent, never a third thing.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { createRlsPolicy, entityAccessRegistry } from '../../lib/tenancy/index.js';
import { invalidateColumnPermCache } from '../../lib/tenancy/column-permissions.js';
import { invalidateRulesCache } from '../../lib/validation-engine.js';
import {
  asDefaultTenant,
  asEveryTenant,
  asTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const C = `up_cust_${SFX}`;
const L = `up_line_${SFX}`;
const T = `up_tree_${SFX}`;
const V = `up_virt_${SFX}`;
type Rec = Record<string, unknown>;
type Answer = { status: number; body: Rec };

d('a write names its record by a unique key (ADR 0086 b)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let member = '';
  let writer = '';

  const call = async (method: string, path: string, body: unknown, cookie = god) => {
    const res = await app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Rec } as Answer;
  };
  const put = (data: unknown, cookie = god, on = 'code', coll = C) =>
    call('POST', `/api/data/${coll}?on=${on}`, data, cookie);
  const bulk = (records: unknown, cookie = god, on = 'code', coll = C) =>
    call('POST', `/api/data/${coll}/bulk?on=${on}`, { records }, cookie);
  const rows = async (coll = C) =>
    (await asEveryTenant(db, sql<Rec>`SELECT * FROM ${sql.id(`zvd_${coll}`)} ORDER BY id`)).rows;
  const byCode = async (code: string) => (await rows()).filter((r) => r.code === code);
  const revisions = async () =>
    (
      await asEveryTenant(
        db,
        sql<{ n: number }>`SELECT count(*)::int AS n FROM zv_revisions
                               WHERE collection = ${C}`,
      )
    ).rows[0]!.n;
  const pointers = (a: Answer) => ((a.body.errors ?? []) as Rec[]).map((e) => e.pointer);

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: C,
      fields: [
        { name: 'code', type: 'text', unique: true },
        { name: 'name', type: 'text', required: true },
        { name: 'state', type: 'text', defaultValue: 'open' },
        { name: 'level', type: 'integer' },
        { name: 'price', type: 'number', unique: true },
        { name: 'sealed', type: 'text', encrypted: true },
        { name: 'hidden', type: 'text', unique: true },
        { name: 'locked', type: 'text' },
      ],
    } as never);
    await DDLManager.createCollection(db, {
      name: L,
      fields: [
        { name: 'customer', type: 'm2o', options: { related_collection: C } },
        { name: 'pos', type: 'integer' },
        { name: 'qty', type: 'integer' },
      ],
    } as never);
    await DDLManager.setTenantUniqueKey(db, `zvd_${L}`, ['customer', 'pos'], true);
    await DDLManager.createCollection(db, {
      name: T,
      readReach: 'tree',
      fields: [
        { name: 'code', type: 'text', unique: true },
        { name: 'name', type: 'text' },
      ],
    } as never);
    await sql`INSERT INTO zvd_collections (name, display_name, fields, source_type, virtual_config)
              VALUES (${V}, ${V}, '[{"name":"code","type":"text"}]'::jsonb, 'virtual',
                      '{"source_url":"https://example.test"}'::jsonb)`.execute(db);
    const grants = (actions: string[]) => ({ grants: [{ collection: C, actions }] });
    member = (await createMemberSession(app, db, grants(['read', 'create', 'update']))).cookie;
    await createRlsPolicy({
      collection: C,
      role: 'member',
      filter_field: 'state',
      filter_op: 'neq',
      filter_value_source: 'static:secret',
    });
    await db
      .insertInto('zvd_column_permissions')
      .values([
        {
          collection_name: C,
          column_name: 'hidden',
          role: 'member',
          can_read: false,
          can_write: false,
        },
        {
          collection_name: C,
          column_name: 'locked',
          role: 'member',
          can_read: true,
          can_write: false,
        },
      ])
      .execute();
    await invalidateColumnPermCache(C);
    await sql`INSERT INTO zv_validation_rules
                (collection, field_name, rule_type, rule_config, error_message, is_active)
              VALUES (${C}, 'level', 'transition',
                      '{"expression":"previous == null || value >= previous"}'::jsonb,
                      'Level cannot go down', TRUE)`.execute(db);
    invalidateRulesCache(C);
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    await sql`DELETE FROM zv_validation_rules WHERE collection = ${C}`.execute(db);
    await sql`DELETE FROM zvd_rls_policies WHERE collection = ${C}`.execute(db);
    await sql`DELETE FROM zvd_column_permissions WHERE collection_name = ${C}`.execute(db);
    await sql`DELETE FROM zvd_collections WHERE name = ${V}`.execute(db);
    for (const c of [L, C, T]) await dropTestCollection(db, c).catch(() => {});
  });

  it('creates the record, then updates only the fields sent', async () => {
    const made = await put({ code: 'A', name: 'Ana', level: 1 }, member);
    expect(made).toMatchObject({ status: 201, body: { code: 'A', state: 'open' } });
    const again = await put({ code: 'A', level: 2 }, member);
    expect(again).toMatchObject({
      status: 200,
      body: { id: made.body.id, name: 'Ana', level: 2, state: 'open' },
    });
    expect(await byCode('A')).toHaveLength(1);
    const kept = await asEveryTenant(
      db,
      sql<Rec>`SELECT action FROM zv_revisions WHERE collection = ${C}
                                 AND record_id::text = ${made.body.id} ORDER BY created_at`,
    );
    expect(kept.rows.map((r) => r.action)).toEqual(['create', 'update']);
    // A create without the name is still a create, and refused as one.
    const refused = await put({ code: 'B' }, member);
    expect(refused.status).toBe(422);
    expect(pointers(refused)).toEqual(['/name']);
  });

  it('is refused as the create or the update it is', async () => {
    const id = (await byCode('A'))[0]!.id;
    for (const data of [{ level: 1 }, { locked: 'x' }, { nope: 1 }, { state: 'secret' }]) {
      const alone = await call('PATCH', `/api/data/${C}/${id}`, { code: 'A', ...data }, member);
      expect(alone.status).toBeGreaterThanOrEqual(400);
      const by = await put({ code: 'A', ...data }, member);
      expect([by.status, by.body.code, pointers(by)]).toEqual([
        alone.status,
        alone.body.code,
        pointers(alone),
      ]);
    }
    for (const data of [{ locked: 'x' }, { state: 'secret' }, { level: 'x' }]) {
      const alone = await call('POST', `/api/data/${C}`, { code: 'N', name: 'n', ...data }, member);
      expect(alone.status).toBeGreaterThanOrEqual(400);
      const by = await put({ code: 'N', name: 'n', ...data }, member);
      expect([by.status, by.body.code, pointers(by)]).toEqual([
        alone.status,
        alone.body.code,
        pointers(alone),
      ]);
    }
    expect(await byCode('N')).toHaveLength(0);
  });

  it('a record the caller may not read is not updated: the key is taken', async () => {
    await asDefaultTenant(
      db,
      sql`INSERT INTO ${sql.id(`zvd_${C}`)} (code, name, state)
              VALUES ('H', 'hidden one', 'secret')`,
    );
    const plain = await call('POST', `/api/data/${C}`, { code: 'H', name: 'x' }, member);
    expect(plain).toMatchObject({ status: 409, body: { code: 'unique_violation' } });
    expect(await put({ code: 'H', name: 'x' }, member)).toMatchObject({
      status: 409,
      body: { code: 'unique_violation', detail: plain.body.detail },
    });
    const many = await bulk(
      [
        { code: 'H1', name: 'x' },
        { code: 'H', name: 'x' },
      ],
      member,
    );
    expect(many).toMatchObject({ status: 409, body: { code: 'unique_violation' } });
    expect(pointers(many)).toEqual(['/records/1/code']);
    expect((await byCode('H'))[0]!.name).toBe('hidden one');
    expect(await byCode('H1')).toHaveLength(0);

    // So is one an extension's entity check hides.
    entityAccessRegistry.registerAs(`up-${SFX}`, `zvd_${C}`, (row: Rec) =>
      row.code === 'A' ? 'deny' : 'allow',
    );
    try {
      expect((await put({ code: 'A', name: 'x' }, member)).status).toBe(409);
    } finally {
      entityAccessRegistry.unregisterAll(`up-${SFX}`);
    }
    expect((await put({ code: 'A', name: 'Ana' }, member)).status).toBe(200);
  });

  it('needs read, create and update, whether the record exists or not', async () => {
    for (const actions of [
      ['create', 'update'],
      ['read', 'create'],
      ['read', 'update'],
    ]) {
      writer = (await createMemberSession(app, db, { grants: [{ collection: C, actions }] }))
        .cookie;
      for (const code of ['A', 'none']) {
        expect((await put({ code, name: 'x' }, writer)).status).toBe(403);
        expect((await bulk([{ code, name: 'x' }], writer)).status).toBe(403);
      }
    }
    // And read on the fields of the key.
    expect((await put({ hidden: 'x', name: 'x' }, member, 'hidden')).status).toBe(403);
    expect((await put({ hidden: 'x', name: 'x' }, god, 'hidden')).status).toBe(201);
  });

  it('refuses what is not a unique key, and a record that does not set it', async () => {
    for (const on of ['name', 'sealed', 'nope', '', 'id', 'tenant_id', 'code,name', 'code,code']) {
      const a = await put({ code: 'A', name: 'x', sealed: 's' }, god, on);
      expect([on, a.status, a.body.code]).toEqual([on, 400, 'not_a_unique_key']);
    }
    expect((await put({ customer: null, pos: 1 }, god, 'customer', L)).status).toBe(400);
    expect((await put({ code: 'x' }, god, 'code', V)).status).toBe(400);
    expect((await put({ code: 'x' }, god, 'code', `${V}_none`)).status).toBe(404);
    for (const data of [{ name: 'x' }, { code: null, name: 'x' }]) {
      const a = await put(data);
      expect(a).toMatchObject({ status: 400, body: { code: 'key_value_missing' } });
      expect(pointers(a)).toEqual(['/code']);
    }
  });

  it('a composite key, in any order, and a value as its column stores it', async () => {
    const customer = (await byCode('A'))[0]!.id;
    const first = await put({ customer, pos: 1, qty: 1 }, god, 'pos,customer', L);
    expect(first.status).toBe(201);
    expect(await put({ customer, pos: 1, qty: 5 }, god, 'customer,pos', L)).toMatchObject({
      status: 200,
      body: { id: first.body.id, qty: 5 },
    });
    expect((await put({ customer, pos: 2 }, god, 'customer,pos', L)).status).toBe(201);
    expect(await rows(L)).toHaveLength(2);
    expect((await put({ price: 10.5, name: 'p', code: 'P' }, god, 'price')).status).toBe(201);
    expect((await put({ price: '10.50', name: 'q' }, god, 'price')).status).toBe(200);
    expect(await byCode('P')).toHaveLength(1);
  });

  it('two requests creating one key at once leave one record, and both succeed', async () => {
    for (let i = 0; i < 10; i++) {
      const code = `R${i}`;
      const both = await Promise.all([put({ code, name: 'one' }), put({ code, name: 'two' })]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
      const lists = await Promise.all(
        ['a', 'b'].map((n) => bulk([1, 2, 3].map((k) => ({ code: `${code}-${k}`, name: n })))),
      );
      expect(lists.map((r) => r.status)).toEqual([200, 200]);
      expect(lists.map((r) => r.body.created).sort()).toEqual([0, 3]);
      expect(await byCode(code)).toHaveLength(1);
      expect(await byCode(`${code}-1`)).toHaveLength(1);
    }
  });

  it('in bulk: both kinds, answered in the order sent', async () => {
    const a = await bulk([
      { code: 'Z1', name: 'z1' },
      { code: 'A', name: 'Ana Maria' },
      { code: 'Z2', name: 'z2' },
    ]);
    expect(a).toMatchObject({ status: 200, body: { created: 2, updated: 1, errors: [] } });
    expect((a.body.records as Rec[]).map((r) => r.name)).toEqual(['z1', 'Ana Maria', 'z2']);
    expect((a.body.records as Rec[])[1]!.state).toBe('open');
  });

  it('in bulk: every refused row is named where it stands, and nothing is written', async () => {
    const before = { rows: await rows(), revisions: await revisions() };
    const refused = await bulk(
      [
        { code: 'Y1', name: 'ok' },
        { code: 'A', level: 'x' },
        { code: 'Y2' },
        { code: 'A2', name: 'ok' },
        { code: 'Z1', locked: 'x' },
      ],
      member,
    );
    expect(refused).toMatchObject({ status: 422, body: { code: 'bulk_refused' } });
    expect(pointers(refused).sort()).toEqual([
      '/records/1/level',
      '/records/2/name',
      '/records/4/locked',
    ]);
    for (const [records, at] of [
      [[{ code: 'Q', name: 'q' }, { name: 'q' }], ['/records/1/code']],
      [
        [
          { code: 'Q', name: 'q' },
          { code: 'W', name: 'w' },
          { code: 'Q', name: 'r' },
        ],
        ['/records/0/code', '/records/2/code'],
      ],
    ] as const) {
      const a = await bulk(records);
      expect(a.status).toBe(400);
      expect(pointers(a)).toEqual([...at]);
    }
    for (const records of [undefined, [], Array(501).fill({ code: 'x', name: 'x' })]) {
      expect((await bulk(records)).status).toBe(400);
    }
    expect((await bulk([null])).status).toBe(422);
    // The database refuses an update: another record's unique value.
    const clash = await bulk([
      { code: 'Q', name: 'q' },
      { code: 'A', price: 10.5 },
    ]);
    expect(clash.status).toBe(409);
    expect(pointers(clash)).toEqual(['/records/1/price']);
    expect({ rows: await rows(), revisions: await revisions() }).toEqual(before);
  });

  it('in a batch: a later operation names the record, created or found', async () => {
    const send = (name: string) =>
      call('POST', '/api/data', {
        operations: [
          { op: 'upsert', collection: C, on: ['code'], data: { code: 'BB', name }, as: 'c' },
          {
            op: 'upsert',
            collection: L,
            on: ['customer', 'pos'],
            data: { customer: { $ref: 'c' }, pos: 9, qty: 1 },
          },
        ],
      });
    const [first, second] = [await send('one'), await send('two')];
    const statuses = (a: Answer) => (a.body.results as Rec[]).map((r) => r.status);
    expect(statuses(first)).toEqual([201, 201]);
    expect(statuses(second)).toEqual([200, 200]);
    const [cust] = await byCode('BB');
    expect(cust!.name).toBe('two');
    expect((await rows(L)).filter((r) => r.customer === cust!.id)).toHaveLength(1);

    const refused = await call('POST', '/api/data', {
      operations: [
        { op: 'upsert', collection: C, on: ['code'], data: { code: 'BC', name: 'x' } },
        { op: 'upsert', collection: C, on: ['code'], data: { name: 'x' } },
      ],
    });
    expect(refused.status).toBe(400);
    expect(pointers(refused)).toEqual(['/operations/1/data/code']);
    expect(await byCode('BC')).toHaveLength(0);
    for (const on of [undefined, 'code', [], [1]]) {
      const a = await call('POST', '/api/data', {
        operations: [{ op: 'upsert', collection: C, on, data: { code: 'BC', name: 'x' } }],
      });
      expect(a).toMatchObject({ status: 400, body: { code: 'invalid_batch' } });
      expect(pointers(a)).toEqual(['/operations/0/on']);
    }
  });

  it('finds the record in the unit the row is written to, not in another it reads', async () => {
    const slug = `up${SFX.replace('_', '')}`.slice(0, 40);
    const other = (
      await sql<{ id: string }>`INSERT INTO zv_tenants (slug, name)
                                VALUES (${slug}, ${slug}) RETURNING id::text AS id`.execute(db)
    ).rows[0]!.id;
    try {
      await asTenant(db, other, (t) =>
        sql`INSERT INTO ${sql.id(`zvd_${C}`)} (code, name, state, tenant_id)
                VALUES ('U', 'theirs', 'open', ${other}::uuid)`.execute(t),
      );
      expect((await put({ code: 'U', name: 'ours' })).status).toBe(201);
      // An instance-wide key: the other unit's record is not ours to update.
      await asTenant(db, other, (t) =>
        sql`INSERT INTO ${sql.id(`zvd_${T}`)} (code, name, tenant_id)
                VALUES ('U', 'theirs', ${other}::uuid)`.execute(t),
      );
      expect((await put({ code: 'U', name: 'ours' }, god, 'code', T)).status).toBe(409);
      expect((await put({ code: 'mine', name: 'a' }, god, 'code', T)).status).toBe(201);
      expect((await put({ code: 'mine', name: 'b' }, god, 'code', T)).status).toBe(200);
      const names = (await byCode('U')).map((r) => r.name);
      expect(names.sort()).toEqual(['ours', 'theirs']);
    } finally {
      for (const c of [C, T]) {
        await asTenant(db, other, (t) => sql`DELETE FROM ${sql.id(`zvd_${c}`)}`.execute(t));
      }
      await sql`DELETE FROM zv_tenants WHERE id = ${other}::uuid`.execute(db);
    }
  });
});
