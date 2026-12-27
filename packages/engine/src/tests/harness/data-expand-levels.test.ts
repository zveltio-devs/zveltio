/**
 * `?expand=` backwards and two levels deep (ADR 0099): each level under the
 * read gate of the collection it reads.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql, type RawBuilder } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { EXPAND_BACK_LIMIT, EXPAND_MAX_RECORDS } from '../../lib/data/expand.js';
import { invalidateColumnPermCache } from '../../lib/tenancy/column-permissions.js';
import {
  DEFAULT_TENANT_ID,
  entityAccessRegistry,
  invalidateRlsCache,
} from '../../lib/tenancy/index.js';
import {
  asTenant,
  createGodSession,
  createMemberSession,
  forgetRuleObjects,
  getTestApp,
  harnessAvailable,
  ruleObjects,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const S = Date.now();
const REGION = `hxl_region_${S}`;
const CUSTOMER = `hxl_customer_${S}`;
const INVOICE = `hxl_invoice_${S}`;
const LINE = `hxl_line_${S}`;
const TAG = `hxl_tag_${S}`;
const ALL = [REGION, TAG, CUSTOMER, INVOICE, LINE];
const READ = ['read'];

type Row = Record<string, unknown> & { id: string };
const rows = (v: unknown) => v as Row[];
const row = (v: unknown) => v as Row;

d('expand backwards and two levels (in-process)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  /** Reads everything. */
  let reader = '';
  /** Reads all but the regions and the invoices. */
  let partial = '';
  const id: Record<string, string> = {};

  const get = async (path: string, cookie = god) => {
    const res = await app.request(`/api/data/${path}`, { headers: { cookie } });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const add = async (collection: string, body: unknown) => {
    const res = await app.request(`/api/data/${collection}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as Row).id;
  };
  const hide = async (collection: string, column: string) => {
    const rule = await db
      .insertInto('zvd_column_permissions')
      .values({
        collection_name: collection,
        column_name: column,
        role: '*',
        can_read: false,
        can_write: true,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await invalidateColumnPermCache(collection);
    return async () => {
      await db.deleteFrom('zvd_column_permissions').where('id', '=', rule.id).execute();
      await invalidateColumnPermCache(collection);
    };
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    await ruleObjects(db, ...ALL);
    god = await createGodSession(app, db);
    ({ cookie: reader } = await createMemberSession(app, db, {
      grants: ALL.map((collection) => ({ collection, actions: READ })),
    }));
    ({ cookie: partial } = await createMemberSession(app, db, {
      grants: [TAG, CUSTOMER, LINE].map((collection) => ({ collection, actions: READ })),
    }));
    const text = (name: string) => ({ name, type: 'text' });
    const to = (name: string, related_collection: string, type = 'm2o') => ({
      name,
      type,
      options: { related_collection },
    });
    const make = (name: string, ...fields: unknown[]) =>
      DDLManager.createCollection(db, { name, fields } as never);
    await make(REGION, text('name'), text('secret'));
    await make(TAG, text('name'));
    await make(CUSTOMER, text('name'), to('region', REGION), to('tags', TAG, 'm2m'));
    await make(INVOICE, text('number'), to('customer', CUSTOMER), to('payer', CUSTOMER));
    await make(LINE, text('what'), to('invoice', INVOICE));

    id.region = await add(REGION, { name: 'North', secret: 'x' });
    id.tag = await add(TAG, { name: 'vip' });
    id.customer = await add(CUSTOMER, { name: 'Ana', region: id.region, tags: [id.tag] });
    id.lonely = await add(CUSTOMER, { name: 'Dan' });
    id.first = await add(INVOICE, { number: '1', customer: id.customer });
    id.second = await add(INVOICE, { number: '2', customer: id.customer });
    id.line = await add(LINE, { what: 'cable', invoice: id.second });
  });

  afterAll(async () => {
    if (!db) return;
    await forgetRuleObjects(db, ...ALL);
    // `force`: the junction of `tags` holds keys to both its ends.
    for (const name of [...ALL].reverse()) {
      await DDLManager.dropCollection(db, name, { force: true });
    }
  });

  it('follows a relation, and one of the record it finds', async () => {
    const path = `${INVOICE}/${id.first}?expand=customer.region,customer.tags`;
    const { status, body } = await get(path, reader);
    expect(status).toBe(200);
    const customer = row(body.customer_expanded);
    expect(customer).toMatchObject({ name: 'Ana', _label: 'Ana' });
    expect(row(customer.region_expanded)).toMatchObject({ id: id.region, name: 'North' });
    expect(rows(customer.tags_expanded).map((t) => t.name)).toEqual(['vip']);
  });

  it('brings the records that point at one, newest first, by their collection', async () => {
    const { status, body } = await get(`${INVOICE}?expand=${LINE}`, reader);
    expect(status).toBe(200);
    const of = (one: string) => rows(body.records).find((r) => r.id === one)!;
    expect(rows(of(id.second!)[`${LINE}_expanded`]).map((l) => l.what)).toEqual(['cable']);
    expect(of(id.first!)[`${LINE}_expanded`]).toEqual([]);
    expect(of(id.second!)).not.toHaveProperty(`${LINE}_more`);
  });

  it('two fields that point here: names them, and an o2m field chooses', async () => {
    const both = await get(`${CUSTOMER}/${id.customer}?expand=${INVOICE}`, reader);
    expect(both.status).toBe(400);
    expect(both.body.code).toBe('expand_ambiguous');
    expect(both.body.detail).toContain('customer and payer');

    // Of the two, one hidden: the other is meant, and the hidden one is not named.
    const show = await hide(INVOICE, 'payer');
    const one = await get(`${CUSTOMER}/${id.customer}?expand=${INVOICE}`, reader);
    await show();
    expect(rows(one.body[`${INVOICE}_expanded`]).map((i) => i.number)).toEqual(['2', '1']);

    const field = await app.request(`/api/relations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: JSON.stringify({
        name: `hxl_rel_${S}`,
        type: 'o2m',
        source_collection: CUSTOMER,
        source_field: 'bills',
        target_collection: INVOICE,
        target_field: 'customer',
      }),
    });
    expect(field.status).toBeLessThan(300);
    const path = `${CUSTOMER}?expand=bills.${LINE}&fields=name,bills.number,bills.${LINE}.what`;
    const { status, body } = await get(path, reader);
    expect(status).toBe(200);
    const ana = rows(body.records).find((r) => r.id === id.customer)!;
    expect(Object.keys(ana).sort()).toEqual(['bills_expanded', 'id', 'name']);
    const bills = rows(ana.bills_expanded);
    expect(bills.map((b) => b.number)).toEqual(['2', '1']);
    expect(bills[0]).toEqual({
      id: id.second!,
      number: '2',
      _label: id.second!.slice(0, 8),
      [`${LINE}_expanded`]: [{ id: id.line, what: 'cable', _label: id.line!.slice(0, 8) }],
    });
  });

  it('a collection the caller may not read adds nothing, at either level', async () => {
    const { status, body } = await get(`${CUSTOMER}/${id.customer}?expand=region,bills`, partial);
    expect(status).toBe(200);
    expect(body).not.toHaveProperty('region_expanded');
    expect(body).not.toHaveProperty('bills_expanded');
    // By name it answers as one that does not exist, two keys or not.
    const named = await get(`${CUSTOMER}/${id.customer}?expand=${INVOICE},nothing`, partial);
    expect(named.status).toBe(200);
    expect(named.body).not.toHaveProperty(`${INVOICE}_expanded`);
    expect(
      (await get(`${CUSTOMER}?expand=${INVOICE}&fields=${INVOICE}.number`, partial)).body.detail,
    ).toBe(`Unknown field: '${INVOICE}.number'`);
  });

  it('a hidden column stays hidden, and a hidden key is not followed', async () => {
    const secret = await hide(REGION, 'secret');
    const deep = await get(`${INVOICE}/${id.first}?expand=customer.region`, reader);
    expect(row(row(deep.body.customer_expanded).region_expanded)).not.toHaveProperty('secret');
    const named = await get(
      `${INVOICE}?expand=customer.region&fields=customer.region.secret`,
      reader,
    );
    await secret();
    expect(named.status).toBe(400);
    expect(named.body.detail).toBe("Unknown field: 'customer.region.secret'");

    const key = await hide(INVOICE, 'customer');
    const back = await get(`${CUSTOMER}/${id.customer}?expand=bills`, reader);
    await key();
    expect(back.body).not.toHaveProperty('bills_expanded');

    const link = await hide(CUSTOMER, 'region');
    const mid = await get(`${INVOICE}/${id.first}?expand=customer.region`, reader);
    await link();
    expect(row(mid.body.customer_expanded).name).toBe('Ana');
    expect(mid.body.customer_expanded).not.toHaveProperty('region_expanded');

    const own = await hide(CUSTOMER, 'bills');
    const hidden = await get(`${CUSTOMER}/${id.customer}?expand=bills`, reader);
    await own();
    expect(hidden.body).not.toHaveProperty('bills_expanded');
  });

  it('a row rule holds backwards and at the second level', async () => {
    const rule = async (collection: string, field: string) => {
      const { rows: made } = await sql<{ id: string }>`
        INSERT INTO zvd_rls_policies
          (collection, role, filter_field, filter_op, filter_value_source, is_enabled)
        VALUES (${collection}, '*', ${field}, 'eq', 'user_email', TRUE)
        RETURNING id
      `.execute(db);
      await invalidateRlsCache(collection);
      return async () => {
        await sql`DELETE FROM zvd_rls_policies WHERE id = ${made[0]!.id}::uuid`.execute(db);
        await invalidateRlsCache(collection);
      };
    };
    const invoices = await rule(INVOICE, 'number');
    const back = await get(`${CUSTOMER}/${id.customer}?expand=bills`, reader);
    await invoices();
    const regions = await rule(REGION, 'name');
    const deep = await get(`${INVOICE}/${id.first}?expand=customer.region`, reader);
    await regions();
    expect(back.body.bills_expanded).toEqual([]);
    expect(row(deep.body.customer_expanded).name).toBe('Ana');
    expect(deep.body.customer_expanded).not.toHaveProperty('region_expanded');
  });

  it('a third level is refused', async () => {
    const { status, body } = await get(`${LINE}?expand=invoice.customer.region`, reader);
    expect(status).toBe(400);
    expect(body.code).toBe('expand_too_deep');
  });

  it('stops at the limit per record and says so, and refuses past the total', async () => {
    // Its rows are the default firm's, and the owner role sees only a firm it names.
    const seed = (statement: RawBuilder<unknown>) =>
      asTenant(db, DEFAULT_TENANT_ID, (trx) => statement.execute(trx));
    const full = EXPAND_BACK_LIMIT + 1;
    await seed(sql`
      INSERT INTO ${sql.table(`zvd_${INVOICE}`)} (number, customer, tenant_id, created_at)
      SELECT 'b' || n, ${id.lonely}::uuid, c.tenant_id, now() - n * interval '1 minute'
        FROM generate_series(1, ${full}) n, ${sql.table(`zvd_${CUSTOMER}`)} c
       WHERE c.id = ${id.lonely}::uuid
    `);
    const { body } = await get(`${CUSTOMER}/${id.lonely}?expand=bills`, reader);
    expect(body.bills_more).toBe(true);
    expect(rows(body.bills_expanded)).toHaveLength(EXPAND_BACK_LIMIT);
    expect(rows(body.bills_expanded)[0]!.number).toBe('b1');
    expect(
      (await get(`${CUSTOMER}/${id.lonely}?expand=bills&fields=name`, reader)).body.bills_more,
    ).toBe(true);

    // Records an extension's check hides take no place, and are not the others `_more` speaks of.
    const showing = async (hidden: (n: number) => boolean) => {
      entityAccessRegistry.registerAs(`hxl-${S}`, `zvd_${INVOICE}`, (r: { number?: string }) =>
        hidden(Number(r.number?.slice(1))) ? 'deny' : 'allow',
      );
      try {
        const seen = (await get(`${CUSTOMER}/${id.lonely}?expand=bills`, reader)).body;
        const numbers = rows(seen.bills_expanded).map((r) => r.number);
        return { first: numbers[0], count: numbers.length, more: seen.bills_more };
      } finally {
        entityAccessRegistry.unregisterAll(`hxl-${S}`);
      }
    };
    expect(await showing((n) => n > full - 1)).toEqual({
      first: 'b1',
      count: 100,
      more: undefined,
    });
    expect(await showing((n) => n === 3)).toEqual({ first: 'b1', count: 100, more: undefined });
    await seed(sql`
      INSERT INTO ${sql.table(`zvd_${INVOICE}`)} (number, customer, tenant_id, created_at)
      SELECT 'b' || n, ${id.lonely}::uuid, c.tenant_id, now() - n * interval '1 minute'
        FROM generate_series(${full + 1}, 250) n, ${sql.table(`zvd_${CUSTOMER}`)} c
       WHERE c.id = ${id.lonely}::uuid
    `);
    expect(await showing((n) => n <= 120)).toEqual({ first: 'b121', count: 100, more: true });
    expect(await showing((n) => n > 5)).toEqual({ first: 'b1', count: 5, more: undefined });

    const parents = Math.floor(EXPAND_MAX_RECORDS / EXPAND_BACK_LIMIT) + 1;
    await seed(sql`
      WITH p AS (
        INSERT INTO ${sql.table(`zvd_${CUSTOMER}`)} (name, tenant_id)
        SELECT 'many', c.tenant_id FROM generate_series(1, ${parents}) n, ${sql.table(`zvd_${CUSTOMER}`)} c
         WHERE c.id = ${id.lonely}::uuid
        RETURNING id, tenant_id
      )
      INSERT INTO ${sql.table(`zvd_${INVOICE}`)} (number, tenant_id, customer)
      SELECT 'x', tenant_id, id FROM p, generate_series(1, ${EXPAND_BACK_LIMIT}) n
    `);
    const many = await get(`${CUSTOMER}?expand=bills&limit=500`, reader);
    expect(many.status).toBe(422);
    expect(many.body.code).toBe('expand_too_large');
  });
});
