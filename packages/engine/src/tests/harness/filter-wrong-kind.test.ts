/**
 * A filter value of another kind than its column: it is compared as the text it
 * is, or the request is a 400. The driver sends a number with its own type, so
 * `text = 5` and `date > 2024` had no operator and answered 500.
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

d('a filter and a value of another kind (in-process)', () => {
  const name = `fkinds_${Date.now()}`;
  let app: Hono;
  let god = '';
  let db: Awaited<ReturnType<typeof getTestApp>>['db'];
  const send = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { cookie: god, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const list = async (query: string) => {
    const res = await send('GET', `/api/data/${name}?${query}`);
    const { records } = (await res.json()) as { records?: { code: string }[] };
    return { status: res.status, codes: records?.map((r) => r.code).sort() };
  };
  const filter = (f: unknown) => list(`filter=${encodeURIComponent(JSON.stringify(f))}`);

  beforeAll(async () => {
    const t = await getTestApp();
    app = t.app;
    db = t.db;
    god = await createGodSession(app, db);
    const made = await send('POST', '/api/collections', {
      name,
      fields: [
        { name: 'code', type: 'text' },
        { name: 'qty', type: 'integer' },
        { name: 'day', type: 'date' },
        { name: 'open', type: 'boolean' },
        { name: 'price', type: 'money' },
        { name: 'labels', type: 'tags' },
        { name: 'doc', type: 'xml' },
        { name: 'ratio', type: 'real' },
        { name: 'extra', type: 'json' },
        { name: 'raw', type: 'bytea' },
      ],
    });
    expect(made.status).toBeLessThan(300);
    const five = { code: '5', qty: 5, day: '2026-01-01', open: true, price: '5.00', doc: '<a/>' };
    const six = { code: '6', qty: 6, day: '2026-02-01', open: false, price: '6.50', doc: '<b/>' };
    for (const row of [
      { ...five, ratio: 0.1, extra: [1, 2], raw: 'AAE=' },
      { ...six, ratio: 3.3333333, extra: 7, raw: 'aGk=' },
    ]) {
      expect((await send('POST', `/api/data/${name}`, row)).status).toBe(201);
    }
  });
  afterAll(async () => {
    if (db) await dropTestCollection(db, name);
  });

  it.each([
    [{ code: 5 }, ['5']],
    [{ code: { in: [5, 6] } }, ['5', '6']],
    [{ qty: { lt: 5.5 } }, ['5']],
    [{ qty: { lt: '5.5' } }, ['5']],
    [{ qty: '6' }, ['6']],
    [{ open: true }, ['5']],
    [{ open: 'false' }, ['6']],
    [{ price: { gt: 5.5 } }, ['6']],
    [{ ratio: 0.1 }, ['5']],
    [{ ratio: { in: [0.1, 3.3333333] } }, ['5', '6']],
    [{ ratio: { gt: 0.1 } }, ['6']],
    [{ extra: { eq: [1, 2] } }, ['5']],
    [{ extra: 7 }, ['6']],
    [{ extra: { in: [7, 'x'] } }, ['6']],
    [{ extra: { not_in: [7] } }, ['5']],
    [{ _or: [{ code: 5 }, { price: 6.5 }] }, ['5', '6']],
  ])('%j matches', async (f, codes) => {
    expect(await filter(f)).toEqual({ status: 200, codes });
  });

  it.each([
    { qty: true },
    { day: 'soon' },
    { day: { gt: 2024 } },
    { day: '2020-13-45' },
    { open: 5 },
    { labels: { in: ['a'] } },
    { doc: '<a/>' },
    { raw: 'AAE=' },
  ])('%j is refused', async (f) => {
    expect((await filter(f)).status).toBe(400);
  });

  it('the bracket form too, and a sort by a type with no order', async () => {
    expect((await list('day[gt]=2024')).status).toBe(400);
    expect((await list('sort=doc')).status).toBe(400);
  });
});
