/**
 * A `date` field reads back as it is written, `2026-12-28`, on every read path
 * (ADR 0104). It was an instant, so `===` against a day never held.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { DDLManager } from '../../lib/data/index.js';
import type { Database } from '../../db/index.js';
import {
  createGodSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const C = `day_${Date.now()}`;
const DAY = '2026-12-28';
type Rec = Record<string, any>;

d('a date is a day', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';
  const call = async (path: string, method = 'GET', body?: unknown): Promise<Rec> => {
    const res = await app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(res.status).toBeLessThan(300);
    return (await res.json()) as Rec;
  };
  let id = '';

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    const field = (name: string, type: string, options?: object) => ({ name, type, options });
    await DDLManager.createCollection(db, {
      name: C,
      fields: [
        field('due', 'date'),
        field('at', 'datetime'),
        field('later', 'computed', { expression: 'due + 4', result: 'date' }),
        field('parent', 'm2o', { related_collection: C }),
      ],
    } as never);
    const first = await call(`/api/data/${C}`, 'POST', { due: DAY, at: `${DAY}T10:30:00Z` });
    id = first.id;
    expect(first.due).toBe(DAY);
    await call(`/api/data/${C}`, 'POST', { due: null, parent: id });
  });
  afterAll(() => dropTestCollection(db, C));

  it('in a record, a list, an expanded relation and a formula', async () => {
    const one = await call(`/api/data/${C}/${id}`);
    expect([one.due, one.later]).toEqual([DAY, '2027-01-01']);
    // An instant stays one.
    expect(one.at).toBe(`${DAY}T10:30:00.000Z`);
    const list = (await call(`/api/data/${C}?expand=parent&sort=due`)).records as Rec[];
    expect(list.map((r) => r.due).sort()).toEqual([DAY, null].sort());
    expect(list.find((r) => r.id !== id)?.parent_expanded.due).toBe(DAY);
  });

  it('in a filter and a write that send back what was read', async () => {
    const { due } = await call(`/api/data/${C}/${id}`);
    const found = (await call(`/api/data/${C}?filter=${JSON.stringify({ due })}`)).records as Rec[];
    expect(found.map((r) => r.id)).toEqual([id]);
    expect((await call(`/api/data/${C}/${id}`, 'PATCH', { due })).due).toBe(DAY);
  });

  it('in an aggregate, as a group and as a value', async () => {
    const { data } = await call(`/api/data/${C}/aggregate?fn=max:due&group_by=due`);
    const row = (data as Rec[]).find((r) => r.group.due !== null);
    expect(row).toEqual({ group: { due: DAY }, values: { 'max:due': DAY } });
  });

  it('in the history of a record', async () => {
    await call(`/api/data/${C}/${id}`, 'PATCH', { due: '2026-12-29' });
    const text = JSON.stringify(await call(`/api/revisions?collection=${C}&record_id=${id}`));
    expect(text).toContain('"2026-12-29"');
    expect(text).not.toContain('T00:00:00');
  });
});
