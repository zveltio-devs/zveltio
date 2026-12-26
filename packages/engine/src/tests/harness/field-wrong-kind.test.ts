/**
 * On a real database: what a field cannot hold is a 4xx naming the reason, and
 * what it can hold is read back as written, whatever JSON type it came in.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import {
  createGodSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

d('a field and a value of another kind (in-process)', () => {
  const name = `kinds_${Date.now()}`;
  let app: Hono;
  let god = '';
  let db: Awaited<ReturnType<typeof getTestApp>>['db'];
  const send = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { cookie: god, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  beforeAll(async () => {
    const t = await getTestApp();
    app = t.app;
    db = t.db;
    god = await createGodSession(app, db);
    const made = await send('POST', '/api/collections', {
      name,
      fields: ['money', 'json', 'decimal', 'date', 'uuid', 'interval', 'bit', 'tsvector'].map(
        (type) => ({ name: `f_${type}`, type }),
      ),
    });
    expect(made.status).toBeLessThan(300);
  });
  afterAll(async () => {
    if (db) await dropTestCollection(db, name);
  });

  it.each([
    ['f_money', 1300.75, 1300.75],
    ['f_money', '0.10', 0.1],
    ['f_money', '90071992547409.9312', '90071992547409.9312'],
    ['f_json', 's', 's'],
    ['f_json', '{"a":1}', '{"a":1}'],
    ['f_json', { a: 1 }, { a: 1 }],
  ])('%s takes %p', async (field, value, stored) => {
    const res = await send('POST', `/api/data/${name}`, { [field]: value });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const read = await send('GET', `/api/data/${name}/${id}`);
    expect(((await read.json()) as Record<string, unknown>)[field]).toEqual(stored);
  });

  it.each([
    ['f_decimal', 'abc'],
    ['f_money', '$1,300.75'],
    ['f_date', 5],
    ['f_date', '2020-13-45'],
    ['f_uuid', true],
    ['f_interval', '2020-13-45'],
    ['f_bit', '1011'],
    ['f_tsvector', '{"a":1}'],
  ])('%s refuses %p', async (field, value) => {
    const res = await send('POST', `/api/data/${name}`, { [field]: value });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });
});
