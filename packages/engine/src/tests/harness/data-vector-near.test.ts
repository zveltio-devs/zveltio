/**
 * `near` on a `vector` field (ADR 0082): the list ordered by cosine distance,
 * under every rule a list reads by. A record the caller may not read is neither
 * answered nor usable as the point to measure from.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { entityAccessRegistry } from '../../lib/tenancy/entity-access.js';
import { invalidateColumnPermCache } from '../../lib/tenancy/column-permissions.js';
import { invalidateRlsCache } from '../../lib/tenancy/rls.js';
import {
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const COLL = `hvec_${Date.now()}`;
const OWNER = 'test/vector-near';
type Rec = Record<string, unknown>;

d('near on a vector field (ADR 0082)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let member = '';
  let ruleId = '';
  const ids: Record<string, string> = {};

  const send = async (method: string, path: string, body: unknown, cookie = god) => {
    const res = await app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Rec };
  };
  const near = async (value: unknown, qs = '', cookie = member, more: Rec = {}) => {
    const filter = encodeURIComponent(JSON.stringify({ embedding: { near: value }, ...more }));
    const res = await app.request(`/api/data/${COLL}?filter=${filter}${qs}`, {
      headers: { cookie },
    });
    const body = (await res.json()) as Rec & { records: Rec[]; pagination: Rec };
    return { status: res.status, body, titles: (body.records ?? []).map((r) => r.title) };
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    const field = (name: string, type: string, extra: Rec = {}) => ({
      name,
      type,
      required: false,
      unique: false,
      indexed: false,
      ...extra,
    });
    await DDLManager.createCollection(db, {
      name: COLL,
      fields: [
        field('title', 'text'),
        field('status', 'text'),
        field('embedding', 'vector', { options: { dimensions: 3 } }),
        field('hidden', 'vector', { options: { dimensions: 3 } }),
      ],
    } as never);
    for (const [title, status, embedding] of [
      ['east', 'open', [1, 0, 0]],
      ['east-ish', 'open', [2, 0.2, 0]],
      ['north', 'open', [0, 5, 0]],
      ['west', 'closed', [-1, 0, 0]],
      ['draft-east', 'draft', [1, 0, 0]],
      ['blank', 'open', null],
    ] as const) {
      const made = await send('POST', `/api/data/${COLL}`, {
        title,
        status,
        embedding,
        hidden: embedding,
      });
      expect(made.status).toBe(201);
      ids[title] = made.body.id as string;
    }
    const rule = await send('POST', '/api/admin/rls', {
      collection: COLL,
      role: '*',
      filter_field: 'status',
      filter_op: 'neq',
      filter_value_source: 'static:draft',
    });
    expect(rule.status).toBe(201);
    ruleId = (rule.body.policy as { id: string }).id;
    await invalidateRlsCache(COLL);
    await db
      .insertInto('zvd_column_permissions')
      .values({
        collection_name: COLL,
        column_name: 'hidden',
        role: '*',
        can_read: false,
        can_write: false,
      })
      .execute();
    await invalidateColumnPermCache(COLL);
    ({ cookie: member } = await createMemberSession(app, db, {
      grants: [{ collection: COLL, actions: ['read', 'create', 'update'] }],
    }));
  }, 60_000);

  afterEach(() => entityAccessRegistry.scope(OWNER).unregisterAll());

  afterAll(async () => {
    if (!db) return;
    if (ruleId) await sql`DELETE FROM zvd_rls_policies WHERE id = ${ruleId}::uuid`.execute(db);
    await invalidateRlsCache(COLL);
    await sql`DELETE FROM zvd_column_permissions WHERE collection_name = ${COLL}`.execute(db);
    await dropTestCollection(db, COLL);
  });

  it('answers the nearest first, with the distance, only the rows the caller may read', async () => {
    const got = await near({ vector: [1, 0, 0] });
    expect(got.status).toBe(200);
    // No `draft-east` (the row rule), no `blank` (no value).
    expect(got.titles).toEqual(['east', 'east-ish', 'north', 'west']);
    const distances = got.body.records.map((r) => r._distance as number);
    expect(distances[0]).toBeCloseTo(0, 5);
    expect(distances[2]).toBeCloseTo(1, 5);
    expect(distances[3]).toBeCloseTo(2, 5);
    expect(got.body.pagination.total).toBe(4);
    expect(got.body.next_cursor).toBeNull();
  });

  it('orders the rows a group chooses (ADR 0085)', async () => {
    const got = await near({ vector: [1, 0, 0] }, '', member, {
      _or: [{ title: 'west' }, { title: 'north' }, { status: 'draft' }],
    });
    expect(got.titles).toEqual(['north', 'west']);
    expect(got.body.pagination.total).toBe(2);
  });

  it('measures from a record, which is not among its own neighbours', async () => {
    const got = await near({ record: ids.east });
    expect(got.titles).toEqual(['east-ish', 'north', 'west']);
    const res = await app.request(`/api/data/${COLL}?embedding[near]=${ids.east}&limit=1`, {
      headers: { cookie: member },
    });
    expect(((await res.json()) as { records: Rec[] }).records.map((r) => r.title)).toEqual([
      'east-ish',
    ]);
  });

  it('refuses a record the caller may not read as one that does not exist', async () => {
    const missing = await near({ record: '00000000-0000-4000-8000-000000000000' });
    expect(missing.status).toBe(400);
    for (const title of ['draft-east', 'blank']) {
      const got = await near({ record: ids[title] });
      expect(got.status).toBe(400);
      expect(got.body.error).toBe(missing.body.error);
    }
    entityAccessRegistry.scope(OWNER).register({
      table: `zvd_${COLL}`,
      check: (record) => ((record as Rec).title === 'east' ? 'deny' : 'allow'),
    });
    const denied = await near({ record: ids.east });
    expect(denied.status).toBe(400);
    expect((await near({ vector: [1, 0, 0] })).titles).not.toContain('east');
  });

  it('combines with max, a filter, pages and fields', async () => {
    expect((await near({ vector: [1, 0, 0], max: 1 })).titles).toEqual([
      'east',
      'east-ish',
      'north',
    ]);
    const closed = await near({ vector: [1, 0, 0] }, '', member, { status: 'closed' });
    expect(closed.titles).toEqual(['west']);
    const second = await near({ vector: [1, 0, 0] }, '&limit=2&page=2');
    expect(second.titles).toEqual(['north', 'west']);
    const narrow = await near({ vector: [1, 0, 0] }, '&fields=title&limit=1&count=none');
    expect(Object.keys(narrow.body.records[0]!).sort()).toEqual(['_distance', 'id', 'title']);
    expect(narrow.body.pagination.total).toBeUndefined();
  });

  it('blends words and meaning: what either finds, what both find first (ADR 0098)', async () => {
    const blend = (vector: number[], search: string, qs = '', max?: number) =>
      near({ vector, blend: true, max }, `&search=${search}${qs}`);
    // Every row but `west` is `open`; `max` keeps the nearest two. `blank` has no vector.
    const both = await blend([1, 0, 0], 'blank', '', 0.5);
    expect([...both.titles].sort()).toEqual(['blank', 'east', 'east-ish']);
    expect(both.body.pagination.total).toBe(3);
    const blank = both.body.records.find((r) => r.title === 'blank')!;
    expect(blank).toMatchObject({ _distance: null, _score: 1 / 61 });
    // Third by meaning alone, first with the word.
    const north = await blend([1, 0, 0], 'north');
    expect(north.titles[0]).toBe('north');
    expect(north.body.records[0]!._score as number).toBeCloseTo(1 / 61 + 1 / 63, 10);
    // The same rules as any list: the draft matches both ways and is not there.
    const all = await blend([1, 0, 0], 'draft');
    expect(all.titles.sort()).toEqual(['east', 'east-ish', 'north', 'west']);
    const second = await blend([1, 0, 0], 'north', '&limit=2&page=2');
    expect(second.titles).toEqual(['east-ish', 'west']);
    expect((await near({ vector: [1, 0, 0], blend: true })).status).toBe(400);
    expect((await near({ vector: [1, 0, 0], blend: 1 }, '&search=x')).status).toBe(400);
  });

  it('refuses a sort, a cursor, as_of, an aggregate, a wrong length and a hidden field', async () => {
    for (const qs of ['&sort=title', '&cursor=start', `&as_of=${new Date().toISOString()}`]) {
      expect((await near({ vector: [1, 0, 0] }, qs)).status).toBe(400);
    }
    expect((await near({ vector: [1, 0] })).status).toBe(400);
    const status = async (path: string) =>
      (await app.request(`/api/data/${COLL}${path}`, { headers: { cookie: member } })).status;
    expect(await status(`/aggregate?fn=count&embedding[near]=${ids.east}`)).toBe(400);
    expect(await status(`?hidden[near]=${ids.east}`)).toBe(400);
  });

  it('refuses a value of another length with the field named, and keeps the dimensions', async () => {
    const bad = await send('POST', `/api/data/${COLL}`, { title: 'x', embedding: [1, 2] });
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.body)).toContain('3 dimensions, not 2');
    const { rows } = await sql<{ t: string }>`
      SELECT format_type(atttypid, atttypmod) AS t FROM pg_attribute
      WHERE attrelid = ${`zvd_${COLL}`}::regclass AND attname = 'embedding'`.execute(db);
    expect(rows[0]!.t).toBe('vector(3)');
  });
});
