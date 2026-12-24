/**
 * ADR 0079 d7: an m2m field filters through its junction on the list and the
 * aggregate — `[eq]` linked to it, `[in]` to any, `[null]` no link,
 * `[not_null]` some link — as the caller. Before: the field was not filterable
 * (`Unknown filter field`), so "rows linked to X" had no answer (P5).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { START_CURSOR } from '../../lib/data/query-parse.js';
import { invalidateColumnPermCache } from '../../lib/tenancy/column-permissions.js';
import {
  asDefaultTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const POST = `mf_post_${SFX}`;
const TAG = `mf_tag_${SFX}`;
const HID = `mf_hid_${SFX}`; // `tags` hidden from members
const FOR = `mf_for_${SFX}`; // a foreign junction

type List = { records: { id: string }[]; pagination: { total: number }; next_cursor?: string };

d('m2m filters (ADR 0079 d7)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let reader = '';
  let forJunction = '';
  const t = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const r: string[] = []; // r0: t0,t1 · r1: t2 · r2: none

  const get = async (path: string, cookie = god) => {
    const res = await app.request(path, { headers: { cookie } });
    return { status: res.status, body: (await res.json()) as never };
  };
  const ids = async (qs: string, cookie = god) => {
    const res = await get(`/api/data/${POST}?limit=10&${qs}`, cookie);
    expect(res.status).toBe(200);
    return (res.body as List).records.map((x) => x.id).sort();
  };
  const mk = (name: string) =>
    DDLManager.createCollection(db, {
      name,
      fields: [
        { name: 'title', type: 'text' },
        { name: 'tags', type: 'm2m', options: { related_collection: TAG } },
      ],
    } as never);

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: TAG,
      fields: [{ name: 'title', type: 'text' }],
    } as never);
    for (const c of [POST, HID, FOR]) await mk(c);
    forJunction = (
      await db
        .selectFrom('zvd_relations')
        .select('junction_table')
        .where('source_collection', '=', FOR)
        .executeTakeFirstOrThrow()
    ).junction_table as string;
    await sql`UPDATE zvd_relations SET junction_table = 'ext_foreign_links'
              WHERE source_collection = ${FOR}`.execute(db);
    await asDefaultTenant(db, (x) =>
      sql`INSERT INTO ${sql.id(`zvd_${TAG}`)} (id, title) VALUES
          (${t[0]}, 'zero'), (${t[1]}, 'one'), (${t[2]}, 'two')`.execute(x),
    );
    const links = [[t[0]!, t[1]!], [t[2]!], []];
    for (const tags of links) {
      const res = await app.request(`/api/data/${POST}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: god },
        body: JSON.stringify({ title: 'p', tags }),
      });
      expect(res.status).toBe(201);
      r.push(((await res.json()) as { id: string }).id);
    }
    reader = (
      await createMemberSession(app, db, {
        grants: [
          { collection: POST, actions: ['read'] },
          { collection: HID, actions: ['read'] },
        ],
      })
    ).cookie;
    await db
      .insertInto('zvd_column_permissions')
      .values({
        collection_name: HID,
        column_name: 'tags',
        role: 'member',
        can_read: false,
        can_write: false,
      })
      .execute();
    await invalidateColumnPermCache(HID);
  }, 120_000);

  afterAll(async () => {
    if (!db) return;
    await db.deleteFrom('zvd_column_permissions').where('collection_name', '=', HID).execute();
    await invalidateColumnPermCache(HID);
    // The engine's junction of FOR, which the relation no longer names.
    if (forJunction) await sql`DROP TABLE IF EXISTS ${sql.id(forJunction)} CASCADE`.execute(db);
    for (const c of [POST, HID, FOR, TAG]) await dropTestCollection(db, c).catch(() => {});
  });

  it('inside a group, on the list and the aggregate (ADR 0085)', async () => {
    const q = (f: object) => `filter=${encodeURIComponent(JSON.stringify(f))}`;
    const either = q({ _or: [{ tags: t[0] }, { tags: { null: true } }] });
    expect(await ids(either)).toEqual([r[0]!, r[2]!].sort());
    const agg = await get(`/api/data/${POST}/aggregate?fn=count&${either}`);
    expect(agg.status).toBe(200);
    expect(JSON.stringify(agg.body)).toContain('"count":2');
    // Linked to both, which one condition per field could not say.
    expect(await ids(q({ _and: [{ tags: t[0] }, { tags: t[1] }] }))).toEqual([r[0]!]);
    expect(await ids(q({ _and: [{ tags: t[0] }, { tags: t[2] }] }))).toEqual([]);
    // A relation that is not an engine junction stays refused, however deep.
    const foreign = q({ _or: [{ title: 'p' }, { _and: [{ tags: t[0] }] }] });
    expect((await get(`/api/data/${FOR}?${foreign}`)).status).toBe(400);
  });

  it('eq, in, null, not_null on the list, bracket and JSON', async () => {
    expect(await ids(`tags[eq]=${t[0]}`)).toEqual([r[0]!]);
    expect(await ids(`tags[in]=${t[1]},${t[2]}`)).toEqual([r[0]!, r[1]!].sort());
    expect(await ids('tags[null]=true')).toEqual([r[2]!]);
    expect(await ids('tags[not_null]=true')).toEqual([r[0]!, r[1]!].sort());
    const json = encodeURIComponent(JSON.stringify({ tags: { in: [t[2]] }, title: 'p' }));
    expect(await ids(`filter=${json}`)).toEqual([r[1]!]);
    expect(await ids(`filter=${encodeURIComponent(JSON.stringify({ tags: t[0] }))}`)).toEqual([
      r[0]!,
    ]);
    // Two conditions on the field are ANDed.
    const both = encodeURIComponent(JSON.stringify({ tags: { eq: t[0], not_null: true } }));
    expect(await ids(`filter=${both}`)).toEqual([r[0]!]);
  });

  it('the total counts the filtered rows; a member reads the same answer', async () => {
    const res = await get(`/api/data/${POST}?tags[not_null]=true`);
    expect((res.body as List).pagination.total).toBe(2);
    expect(await ids(`tags[eq]=${t[2]}`, reader)).toEqual([r[1]!]);
  });

  it('the cursor walk keeps the filter on every page', async () => {
    const seen: string[] = [];
    let page = await get(`/api/data/${POST}?limit=1&tags[not_null]=true&cursor=${START_CURSOR}`);
    for (let i = 0; i < 5 && page.status === 200; i++) {
      const body = page.body as List;
      seen.push(...body.records.map((x) => x.id));
      if (!body.next_cursor) break;
      page = await get(
        `/api/data/${POST}?limit=1&tags[not_null]=true&cursor=${encodeURIComponent(body.next_cursor)}`,
      );
    }
    expect(seen.sort()).toEqual([r[0]!, r[1]!].sort());
  });

  it('the aggregate counts through the same filter', async () => {
    const res = await get(`/api/data/${POST}/aggregate?fn=count&tags[null]=true`);
    expect(res.status).toBe(200);
    expect((res.body as { data: { values: { count: number } }[] }).data[0]!.values.count).toBe(1);
  });

  it('refused: another operator, a non-id value, a sort, a hidden or foreign field', async () => {
    for (const qs of [
      `tags[gt]=${t[0]}`,
      'tags[eq]=nope',
      'tags[in]=',
      `filter=${encodeURIComponent(JSON.stringify({ tags: [t[0]] }))}`,
      'sort=tags',
    ]) {
      expect((await get(`/api/data/${POST}?${qs}`)).status).toBe(400);
    }
    expect((await get(`/api/data/${POST}/aggregate?fn=count&group_by=tags`)).status).toBe(400);
    expect((await get(`/api/data/${HID}?tags[null]=true`, reader)).status).toBe(400);
    expect((await get(`/api/data/${HID}?tags[null]=true`)).status).toBe(200);
    expect((await get(`/api/data/${FOR}?tags[null]=true`)).status).toBe(400);
  });
});
