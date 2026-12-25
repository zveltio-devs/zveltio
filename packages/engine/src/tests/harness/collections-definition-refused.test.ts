/**
 * A collection that cannot be made is a 400 that names the field. It was a 202:
 * the create job failed afterwards, and the collection stayed in the list with
 * no table behind it. A relation to a collection that is not there was worse: the
 * job passed, with a field that had no column.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import {
  createGodSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

d('a collection that cannot be made (in-process)', () => {
  const name = `hdref_${Date.now()}`;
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
  });
  afterAll(async () => {
    if (db) await dropTestCollection(db, name);
  });

  const to = (related_collection: string) => ({ options: { related_collection } });
  it.each([
    ['a default that is not a date', { type: 'date', defaultValue: 'soon' }, '/fields/1'],
    ['a unique point', { type: 'location', unique: true }, '/fields/1'],
    ['an indexed XML text', { type: 'xml', indexed: true }, '/fields/1'],
    ['a unique password', { type: 'password', unique: true }, '/fields/1'],
    ['a unique secret', { type: 'secret', unique: true }, '/fields/1'],
    ['an encrypted number', { type: 'integer', encrypted: true }, '/fields/1'],
    ['a relation to nothing', { type: 'm2o' }, '/fields/1/options/related_collection'],
    [
      'a relation to a collection that is not there',
      { type: 'm2m', ...to('no_such') },
      '/fields/1/options/related_collection',
    ],
    ['a second field of a name', { name: 'code', type: 'text' }, '/fields/1/name'],
    ['a name PostgreSQL cuts', { name: 'v'.repeat(64), type: 'text' }, '/fields/1/name'],
  ])('%s', async (_case, field, pointer) => {
    const body = {
      name,
      fields: [
        { name: 'code', type: 'text' },
        { name: 'v', ...field },
      ],
    };
    for (const path of ['/api/collections', '/api/collections/preview']) {
      const res = await send('POST', path, body);
      expect(res.status).toBe(400);
      const { errors } = (await res.json()) as { errors: { pointer: string }[] };
      expect(errors.map((e) => e.pointer)).toEqual([pointer]);
    }
    expect((await send('GET', `/api/collections/${name}`)).status).toBe(404);
  });

  it('a name whose table PostgreSQL would cut', async () => {
    const res = await send('POST', '/api/collections', {
      name: 'c'.repeat(60),
      fields: [{ name: 'code', type: 'text' }],
    });
    expect(res.status).toBe(400);
  });

  it('one that points at itself is made, and leaves no trial table', async () => {
    const res = await send('POST', '/api/collections', {
      name,
      fields: [
        { name: 'day', type: 'date', defaultValue: '2026-01-31', indexed: true, unique: true },
        { name: 'parent', type: 'm2o', ...to(name) },
      ],
    });
    expect(res.status).toBe(202);
    const made = await send('POST', `/api/data/${name}`, {});
    expect(made.status).toBe(201);
    const { id } = (await made.json()) as { id: string };
    const child = await send('POST', `/api/data/${name}`, { parent: id, day: '2026-02-01' });
    expect(child.status).toBe(201);
    const { rows } = await sql`SELECT 1 FROM pg_tables WHERE tablename LIKE 'zvt\\_%'`.execute(db);
    expect(rows).toEqual([]);
  });
});
