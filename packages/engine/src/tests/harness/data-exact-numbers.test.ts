/**
 * Through the data API, live: a whole number past 2^53 or a decimal past a
 * double's digits is answered as it is stored, so saving a record as it was
 * read changes nothing.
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
const COLL = `exactnum_${Date.now()}`;
const f = (name: string, type: string) => ({
  name,
  type,
  required: false,
  unique: false,
  indexed: false,
});

d('numbers a double cannot hold', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`/api/data/${COLL}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', cookie },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: COLL,
      fields: [f('big', 'integer'), f('amount', 'decimal'), f('small', 'integer')],
    } as never);
  });
  afterAll(async () => {
    if (db) await dropTestCollection(db, COLL);
  });

  it('come back digit for digit, and survive being saved as read', async () => {
    const sent = { big: '9007199254740993', amount: '12345678901234567.89', small: 7 };
    const made = await call('POST', '', sent);
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject(sent);
    const { big, amount, small } = (await call('GET', `/${made.body.id}`)).body;
    expect({ big, amount, small }).toEqual(sent);
    expect((await call('PATCH', `/${made.body.id}`, { big, amount, small })).status).toBe(200);
    const list = (await call('GET', '')).body as { records: Record<string, unknown>[] };
    expect(list.records[0]).toMatchObject(sent);
  });

  it('a total keeps its digits, an average is a number', async () => {
    await call('POST', '', { big: 1, amount: 1, small: 1 });
    await call('POST', '', { big: 1, amount: 1, small: 2 });
    const res = await call('GET', '/aggregate?fn=sum:big,sum:small,avg:small');
    const [row] = res.body.data as { values: Record<string, unknown> }[];
    expect(row!.values['sum:big']).toBe('9007199254740995');
    expect(row!.values['sum:small']).toBe(10);
    expect(row!.values['avg:small']).toBeCloseTo(10 / 3, 10);
  });
});
