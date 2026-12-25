/**
 * ADR 0089: a computed field is worked out by Postgres from the record's other
 * fields, and is read, filtered, sorted, aggregated and protected as a column.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import { applyColumnGuard, DDLManager } from '../../lib/data/index.js';
import { invalidateColumnPermCache } from '../../lib/tenancy/column-permissions.js';
import {
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
  jobOutcome,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const C = `hcomp_${Date.now()}`;

d('computed fields (ADR 0089)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let id = '';

  const call = async (method: string, path: string, body?: unknown, cookie = god) => {
    const res = await app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as any };
  };
  const field = (method: string, name: string, body?: unknown) =>
    call(method, `/api/collections/${C}/fields${name ? `/${name}` : ''}`, body);
  const formulaOf = async (name: string) =>
    ((await DDLManager.getCollection(db, C)).fields as any[]).find((f) => f.name === name)?.options
      .expression;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: C,
      fields: [
        // Before the fields it reads: the order of a table's columns does not matter.
        { name: 'total', type: 'computed', options: { expression: 'qty * price' }, indexed: true },
        { name: 'qty', type: 'integer' },
        { name: 'price', type: 'decimal' },
        { name: 'issued', type: 'date' },
        {
          name: 'late',
          type: 'computed',
          options: { expression: 'issued < date("2026-01-01")', result: 'boolean' },
        },
      ],
    });
    const made = await call('POST', `/api/data/${C}`, { qty: 3, price: 2.5, issued: '2025-05-01' });
    expect(made.status).toBe(201);
    id = made.body.id;
    // The write's own answer holds the values, as numbers and booleans.
    expect(made.body).toMatchObject({ total: 7.5, late: true });
    await call('POST', `/api/data/${C}`, { qty: 100, price: 1 });
  });

  afterAll(async () => {
    await dropTestCollection(db, C);
  });

  it('is worked out again on an update, and is empty when a field it needs is', async () => {
    const res = await call('PATCH', `/api/data/${C}/${id}`, { qty: 4 });
    expect(res.body.total).toBe(10);
    const empty = await call('PATCH', `/api/data/${C}/${id}`, { price: null });
    expect(empty.body.total).toBeNull();
    await call('PATCH', `/api/data/${C}/${id}`, { price: 2.5 });
  });

  it('is filtered, sorted and summed', async () => {
    const list = await call('GET', `/api/data/${C}?total[gt]=5&sort=total&order=desc`);
    expect(list.body.records.map((r: any) => r.total)).toEqual([100, 10]);
    const late = await call('GET', `/api/data/${C}?filter={"late":true}`);
    expect(late.body.records.map((r: any) => r.id)).toEqual([id]);
    const sum = await call('GET', `/api/data/${C}/aggregate?fn=sum:total`);
    expect(sum.status).toBe(200);
    expect(JSON.stringify(sum.body)).toContain('110');
  });

  it('refuses a value sent for it, on every write', async () => {
    for (const [method, path, body] of [
      ['POST', `/api/data/${C}`, { qty: 1, total: 5 }],
      ['PATCH', `/api/data/${C}/${id}`, { total: 5 }],
    ] as const) {
      const res = await call(method, path, body);
      expect(res.status).toBe(422);
      expect(res.body.errors).toEqual([
        expect.objectContaining({ pointer: '/total', code: 'computed_field' }),
      ]);
    }
  });

  it('a reverted record is worked out again', async () => {
    const { body } = await call('GET', `/api/revisions?collection=${C}&record_id=${id}`);
    const first = body.revisions.find((r: any) => r.action === 'create');
    const res = await call('POST', `/api/revisions/${first.id}/revert`);
    expect(res.status).toBe(200);
    expect(res.body.record).toMatchObject({ qty: 3, total: 7.5 });
  });

  it('a formula that cannot be used is refused before anything is created', async () => {
    const res = await call('POST', '/api/collections', {
      name: `${C}_bad`,
      fields: [{ name: 'x', type: 'computed', options: { expression: 'nope + 1' } }],
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('is not a field of this collection');
    const add = await field('POST', '', {
      name: 'bad',
      type: 'computed',
      options: { expression: 'total + 1' },
    });
    expect(add.status).toBe(400);
    expect(add.body.detail ?? add.body.error).toContain('is computed too');
  });

  it('added to a collection with rows, it has a value on each', async () => {
    const add = await field('POST', '', {
      name: 'code',
      type: 'computed',
      options: { expression: '"N-" + string(qty)', result: 'text' },
    });
    expect(add.status).toBe(200);
    const one = await call('GET', `/api/data/${C}/${id}`);
    expect(one.body.code).toBe('N-3');
  });

  it('its formula changes, follows a rename, and holds the fields it reads', async () => {
    const res = await app.request(`/api/collections/${C}/fields/total`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: JSON.stringify({ expression: 'qty * price * 2' }),
    });
    expect(res.status).toBe(202);
    await jobOutcome(app, res, { cookie: god });
    expect((await call('GET', `/api/data/${C}/${id}`)).body.total).toBe(15);

    expect((await field('PATCH', 'qty', { new_name: 'pieces' })).status).toBe(200);
    expect(await formulaOf('total')).toBe('pieces * price * 2');
    const after = await call('PATCH', `/api/data/${C}/${id}`, { pieces: 1 });
    expect(after.body).toMatchObject({ total: 5, code: 'N-1' });

    expect((await field('DELETE', 'pieces')).status).toBe(409);
    expect((await field('PATCH', 'price', { new_type: 'text' })).status).toBe(409);
    const wrong = await field('PATCH', 'total', { expression: 'string(price)' });
    expect(wrong.status).toBe(400);
    expect((await field('PATCH', 'price', { expression: 'pieces' })).status).toBe(400);
    expect((await field('PATCH', 'total', { required: true })).status).toBe(400);
  });

  it('a number the formula cannot hold refuses the write, naming why', async () => {
    await field('POST', '', {
      name: 'due',
      type: 'computed',
      options: { expression: 'issued + pieces', result: 'date' },
    });
    const res = await call('PATCH', `/api/data/${C}/${id}`, { pieces: 9_000_000_000 });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('invalid_value');
  });

  it('hidden or read-only for a role, it does not stop that role writing the row', async () => {
    const { cookie: member } = await createMemberSession(app, db, {
      grants: [{ collection: C, actions: ['read', 'update'] }],
    });
    for (const [column, can_read] of [
      ['total', false],
      ['code', true],
    ] as const) {
      await db
        .insertInto('zvd_column_permissions')
        .values({
          collection_name: C,
          column_name: column,
          role: 'member',
          can_read,
          can_write: false,
        } as never)
        .execute();
    }
    await applyColumnGuard(db, C);
    await invalidateColumnPermCache(C);
    const res = await call('PATCH', `/api/data/${C}/${id}`, { pieces: 7 }, member);
    expect(res.status).toBe(200);
    expect(res.body.code).toBe('N-7');
    expect(res.body).not.toHaveProperty('total');
    expect((await call('GET', `/api/data/${C}?total[gt]=1`, undefined, member)).status).toBe(400);
  });

  it('refuses a validation rule on it, which would never run', async () => {
    const res = await call('POST', '/api/validation/rules', {
      collection: C,
      field_name: 'total',
      rule_type: 'max',
      rule_config: { value: 10 },
      error_message: 'too much',
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('is computed');
  });

  it('goes when it is deleted, and frees its fields', async () => {
    for (const f of ['total', 'due', 'code']) expect((await field('DELETE', f)).status).toBe(200);
    expect((await field('DELETE', 'pieces')).status).toBe(200);
  });
});
