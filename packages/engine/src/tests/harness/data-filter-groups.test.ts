/**
 * `_or` and `_and` in `?filter=` (ADR 0085): the same rows from the offset page,
 * its total, the cursor walk and the aggregate, and never one that a row rule or
 * a column permission withholds, however the group is written.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { START_CURSOR } from '../../lib/data/query-parse.js';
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
const COLL = `hgroup_${Date.now()}`;
type Rec = Record<string, unknown>;

d('filter groups (ADR 0085)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let member = '';

  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: JSON.stringify(body),
    });
  const read = async (filter: unknown, qs = '', cookie = member, door = '') => {
    const f = encodeURIComponent(JSON.stringify(filter));
    const res = await app.request(`/api/data/${COLL}${door}?filter=${f}${qs}`, {
      headers: { cookie },
    });
    return { status: res.status, body: (await res.json()) as Rec };
  };
  /** The titles every door answers for a filter; they must agree. */
  const titles = async (filter: unknown, cookie = member) => {
    const page = await read(filter, '&sort=title&order=asc', cookie);
    expect(page.status).toBe(200);
    const got = (page.body.records as Rec[]).map((r) => r.title as string);
    expect((page.body.pagination as Rec).total).toBe(got.length);

    const walked: string[] = [];
    let cursor: string | null = START_CURSOR;
    while (cursor) {
      const p = await read(filter, `&sort=title&order=asc&limit=2&cursor=${cursor}`, cookie);
      expect(p.status).toBe(200);
      walked.push(...(p.body.records as Rec[]).map((r) => r.title as string));
      cursor = p.body.next_cursor as string | null;
    }
    expect(walked).toEqual(got);

    const agg = await read(filter, '&fn=count', cookie, '/aggregate');
    expect(agg.status).toBe(200);
    expect(JSON.stringify(agg.body)).toContain(`"count":${got.length}`);
    return got;
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    const field = (name: string, type: string) => ({
      name,
      type,
      required: false,
      unique: false,
      indexed: false,
    });
    await DDLManager.createCollection(db, {
      name: COLL,
      fields: [
        field('title', 'text'),
        field('status', 'text'),
        field('due', 'number'),
        field('secret', 'text'),
      ],
    } as never);
    for (const [title, status, due] of [
      ['a', 'open', 9],
      ['b', 'closed', 1],
      ['c', 'closed', 9],
      ['d', null, 1],
      ['e', 'open', null],
      ['x', 'draft', 1],
    ] as const) {
      const res = await post(`/api/data/${COLL}`, { title, status, due, secret: `s-${title}` });
      expect(res.status).toBe(201);
    }
    // The member never reads `x`, nor the column `secret`.
    const rule = await post('/api/admin/rls', {
      collection: COLL,
      role: 'member',
      filter_field: 'title',
      filter_op: 'neq',
      filter_value_source: 'static:x',
    });
    expect(rule.status).toBe(201);
    await invalidateRlsCache(COLL);
    await db
      .insertInto('zvd_column_permissions')
      .values({
        collection_name: COLL,
        column_name: 'secret',
        role: 'member',
        can_read: false,
        can_write: false,
      })
      .execute();
    await invalidateColumnPermCache(COLL);
    ({ cookie: member } = await createMemberSession(app, db, {
      grants: [{ collection: COLL, actions: ['read'] }],
    }));
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    await sql`DELETE FROM zvd_rls_policies WHERE collection = ${COLL}`.execute(db);
    await invalidateRlsCache(COLL);
    await sql`DELETE FROM zvd_column_permissions WHERE collection_name = ${COLL}`.execute(db);
    await dropTestCollection(db, COLL);
  });

  it('open or late, beside another condition, and nested', async () => {
    // A row with no status, or no due, still matches by the other branch.
    expect(await titles({ _or: [{ status: 'open' }, { due: { lt: 5 } }] })).toEqual([
      'a',
      'b',
      'd',
      'e',
    ]);
    expect(
      await titles({ title: { in: ['a', 'b', 'c'] }, _or: [{ status: 'open' }, { due: 1 }] }),
    ).toEqual(['a', 'b']);
    expect(await titles({ _or: [{ status: 'closed', due: 1 }, { due: { null: true } }] })).toEqual([
      'b',
      'e',
    ]);
    expect(
      await titles({
        _and: [
          { _or: [{ status: 'open' }, { status: 'closed' }] },
          { _or: [{ due: 9 }, { title: 'b' }] },
        ],
      }),
    ).toEqual(['a', 'b', 'c']);
  });

  it('a group never reaches past the row rule', async () => {
    expect(await titles({ _or: [{ title: 'x' }, { title: 'a' }] })).toEqual(['a']);
    expect(await titles({ _or: [{ title: 'x' }, { title: { neq: 'x' } }] })).toHaveLength(5);
    expect(await titles({ _or: [{ title: 'x' }, { title: 'a' }] }, god)).toEqual(['a', 'x']);
  });

  it('a hidden column inside a group answers as one that does not exist', async () => {
    const ask = (f: string) => read({ _or: [{ title: 'a' }, { _and: [{ [f]: 's-a' }] }] });
    const [hidden, missing] = [await ask('secret'), await ask('nothere')];
    for (const [got, f] of [
      [hidden, 'secret'],
      [missing, 'nothere'],
    ] as const) {
      expect(got.status).toBe(400);
      expect(got.body.detail).toBe(`Unknown filter field: '${f}'`);
    }
    const agg = await read({ _or: [{ secret: 's-a' }] }, '&fn=count', member, '/aggregate');
    expect(agg.status).toBe(400);
  });

  it('refuses a group that would match everything', async () => {
    for (const f of [{ _or: [] }, { _or: [{ title: 'a' }, {}] }]) {
      expect((await read(f)).status).toBe(400);
    }
  });
});
