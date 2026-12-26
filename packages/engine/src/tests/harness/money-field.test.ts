/**
 * A `money` field is an exact decimal amount: it is answered as a number, it is
 * totalled, sorted and used in a formula, and more than two decimals are kept.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import {
  createGodSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const C = `money_${String(Date.now()).slice(-7)}`;

d('a money field', () => {
  let app: Hono;
  let db: Database;
  let god = '';

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`/api/data/${C}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', cookie: god },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: C,
      fields: [
        { name: 'price', type: 'money' },
        { name: 'qty', type: 'integer' },
        { name: 'total', type: 'computed', options: { expression: 'price * qty' } },
      ],
    });
    for (const [price, qty] of [
      [1250.5, 2],
      ['9.125', 4],
      [-3, 1],
    ]) {
      expect((await call('POST', '', { price, qty })).status).toBe(201);
    }
  });

  afterAll(async () => {
    if (db) await dropTestCollection(db, C);
  });

  it('is answered as a number, sorted by amount, and read by a formula', async () => {
    const { body } = await call('GET', '?sort=price&order=asc');
    const rows = body.records as { price: number; total: number }[];
    expect(rows.map((r) => [r.price, r.total])).toEqual([
      [-3, -3],
      [9.125, 36.5],
      [1250.5, 2501],
    ]);
  });

  it('is totalled', async () => {
    const { status, body } = await call('GET', '/aggregate?fn=sum:price,max:price');
    expect(status, JSON.stringify(body)).toBe(200);
    expect(JSON.stringify(body)).toContain('1256.625');
    expect(JSON.stringify(body)).toContain('1250.5');
  });
});
