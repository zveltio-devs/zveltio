/**
 * ADR 0079 d2: an m2m field is the set of target ids its engine junction holds,
 * on every answer that carries the row. Before: nothing read a junction, the
 * field was absent from every answer and `?expand=tags` returned nothing (P3).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { attachLinks } from '../../lib/data/m2m-read.js';
import { invalidateColumnPermCache } from '../../lib/tenancy/column-permissions.js';
import { withTenantIsolation } from '../../lib/tenancy/index.js';
import {
  asDefaultTenant,
  asTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
  syncPull,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const POST = `mr_post_${SFX}`;
const TAG = `mr_tag_${SFX}`;
const HID = `mr_hid_${SFX}`; // `tags` hidden from members
const FOR = `mr_for_${SFX}`; // a foreign junction
const TREE = `mr_tree_${SFX}`;
const STAMP = `mr79${SFX}`;
const ROOT = crypto.randomUUID();
const A = crypto.randomUUID();
const B = crypto.randomUUID();
const userOf = { [A]: `${STAMP}_a`, [B]: `${STAMP}_b` } as Record<string, string>;

type Rec = { id: string; tags?: string[]; tags_expanded?: { id: string; title: string }[] };

d('m2m links are served on read (ADR 0079 d2)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let reader = '';
  let blind = '';
  const t = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const rows: Record<string, string[]> = {};
  const jt: Record<string, string> = {};

  const junction = async (coll: string) =>
    String(
      (
        await db
          .selectFrom('zvd_relations')
          .select('junction_table')
          .where('source_collection', '=', coll)
          .executeTakeFirstOrThrow()
      ).junction_table,
    );
  const insertLink = async (
    coll: string,
    target: string,
    src: string,
    tgt: string,
    at: string,
    unit?: string,
  ) => {
    const q = (x: Database) =>
      sql`INSERT INTO ${sql.id(jt[coll]!)} (${sql.id(`${coll}_id`)}, ${sql.id(`${target}_id`)}, created_at)
          VALUES (${src}, ${tgt}, ${at}::timestamptz)`.execute(x);
    await (unit ? asTenant(db, unit, q) : asDefaultTenant(db, q));
  };
  const get = async (path: string, cookie = god) => {
    const res = await app.request(path, { headers: { cookie } });
    return { status: res.status, body: (await res.json()) as never };
  };
  const post = async (coll: string, title: string) => {
    const res = await app.request(`/api/data/${coll}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: JSON.stringify({ title }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const mk = (name: string, extra: object = {}) =>
    DDLManager.createCollection(db, {
      name,
      fields: [
        { name: 'title', type: 'text' },
        { name: 'tags', type: 'm2m', options: { related_collection: TAG } },
      ],
      ...extra,
    } as never);

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: TAG,
      fields: [{ name: 'title', type: 'text' }],
    } as never);
    for (const c of [POST, HID, FOR]) await mk(c);
    await mk(TREE, { readReach: 'tree', writeReach: 'tree' });
    for (const c of [POST, HID, FOR, TREE]) jt[c] = await junction(c);
    // A junction the engine did not make: served by no one.
    await sql`UPDATE zvd_relations SET junction_table = 'ext_foreign_links'
              WHERE source_collection = ${FOR}`.execute(db);

    await asDefaultTenant(db, (x) =>
      sql`INSERT INTO ${sql.id(`zvd_${TAG}`)} (id, title) VALUES
          (${t[0]}, 'zero'), (${t[1]}, 'one'), (${t[2]}, 'two')`.execute(x),
    );
    for (const c of [POST, HID, FOR]) rows[c] = [await post(c, `${c}-1`), await post(c, `${c}-2`)];
    // Link order is created_at: t2, t0, t1 for the first row; none for the second.
    await insertLink(POST, TAG, rows[POST]![0]!, t[2]!, '2020-01-01T00:00:01Z');
    await insertLink(POST, TAG, rows[POST]![0]!, t[0]!, '2020-01-01T00:00:02Z');
    await insertLink(POST, TAG, rows[POST]![0]!, t[1]!, '2020-01-01T00:00:03Z');
    await insertLink(HID, TAG, rows[HID]![0]!, t[0]!, '2020-01-01T00:00:01Z');
    // The foreign table does not exist: the engine must not touch it.

    reader = (
      await createMemberSession(app, db, {
        grants: [
          { collection: POST, actions: ['read'] },
          { collection: HID, actions: ['read'] },
          { collection: TAG, actions: ['read'] },
        ],
      })
    ).cookie;
    blind = (
      await createMemberSession(app, db, { grants: [{ collection: POST, actions: ['read'] }] })
    ).cookie; // no read on the target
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
    if (jt[FOR]) await sql`DROP TABLE IF EXISTS ${sql.id(jt[FOR])} CASCADE`.execute(db);
    for (const c of [POST, HID, FOR, TREE, TAG]) await dropTestCollection(db, c).catch(() => {});
    await sql`DELETE FROM zv_tenant_users WHERE user_id LIKE ${`${STAMP}%`}`.execute(db);
    await sql`DELETE FROM "user" WHERE id LIKE ${`${STAMP}%`}`.execute(db);
    await sql`DELETE FROM zv_tenants WHERE id IN (${A}::uuid, ${B}::uuid)`.execute(db);
    await sql`DELETE FROM zv_tenants WHERE id = ${ROOT}::uuid`.execute(db);
  });

  it('GET one and the list carry the ids in link order; a row with none carries []', async () => {
    const one = await get(`/api/data/${POST}/${rows[POST]![0]}`);
    expect(one.status).toBe(200);
    expect((one.body as Rec).tags).toEqual([t[2]!, t[0]!, t[1]!]);
    const list = await get(`/api/data/${POST}?limit=10`);
    const recs = (list.body as { records: Rec[] }).records;
    expect(recs.find((r) => r.id === rows[POST]![0])?.tags).toEqual([t[2]!, t[0]!, t[1]!]);
    expect(recs.find((r) => r.id === rows[POST]![1])?.tags).toEqual([]);
  });

  it('?expand=tags adds the target rows in link order (P3)', async () => {
    const one = await get(`/api/data/${POST}/${rows[POST]![0]}?expand=tags`);
    const rec = one.body as Rec;
    expect(rec.tags).toEqual([t[2]!, t[0]!, t[1]!]);
    expect(rec.tags_expanded?.map((r) => r.title)).toEqual(['two', 'zero', 'one']);
    const list = await get(`/api/data/${POST}?expand=tags`);
    const second = (list.body as { records: Rec[] }).records.find((r) => r.id === rows[POST]![1]);
    expect(second?.tags_expanded).toEqual([]);
  });

  it('a target the caller cannot read is left out of _expanded; its id stays', async () => {
    const readable = await get(`/api/data/${POST}/${rows[POST]![0]}?expand=tags`, reader);
    expect((readable.body as Rec).tags_expanded?.length).toBe(3);
    const hidden = await get(`/api/data/${POST}/${rows[POST]![0]}?expand=tags`, blind);
    expect(hidden.status).toBe(200);
    expect((hidden.body as Rec).tags).toEqual([t[2]!, t[0]!, t[1]!]);
    expect((hidden.body as Rec).tags_expanded).toEqual([]);
  });

  it('a column the caller may not read is not returned, nor expanded', async () => {
    const god1 = await get(`/api/data/${HID}/${rows[HID]![0]}?expand=tags`);
    expect((god1.body as Rec).tags).toEqual([t[0]!]);
    const member = await get(`/api/data/${HID}/${rows[HID]![0]}?expand=tags`, reader);
    expect(member.status).toBe(200);
    expect(member.body as object).not.toHaveProperty('tags');
    expect(member.body as object).not.toHaveProperty('tags_expanded');
  });

  it('a field whose junction is not the engine’s is omitted', async () => {
    const one = await get(`/api/data/${FOR}/${rows[FOR]![0]}?expand=tags`);
    expect(one.status).toBe(200);
    expect(one.body as object).not.toHaveProperty('tags');
    expect(one.body as object).not.toHaveProperty('tags_expanded');
  });

  it('sync pull rows carry the ids', async () => {
    const pull = await syncPull(app, god, { collections: [`zvd_${POST}`] });
    expect(pull.status).toBe(200);
    const changes = (pull.body as { changes: { data: Rec }[] }).changes;
    expect(changes.find((c) => c.data.id === rows[POST]![0])?.data.tags).toEqual([
      t[2]!,
      t[0]!,
      t[1]!,
    ]);
  });

  it('a write’s answer and its revision carry the set', async () => {
    const res = await app.request(`/api/data/${POST}/${rows[POST]![0]}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: JSON.stringify({ title: 'renamed' }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Rec).tags).toEqual([t[2]!, t[0]!, t[1]!]);
    const rev = await asDefaultTenant(db, (x) =>
      sql<{ data: Rec }>`SELECT data FROM zv_revisions WHERE collection = ${POST}
          AND record_id = ${rows[POST]![0]} AND action = 'update' ORDER BY created_at DESC LIMIT 1`.execute(
        x,
      ),
    );
    expect(rev.rows[0]?.data.tags).toEqual([t[2]!, t[0]!, t[1]!]);
  });

  it('a tree source: a sibling reads its row’s links through the read gate; a member source: not', async () => {
    await sql`INSERT INTO zv_tenants (id, slug, name, status) VALUES (${ROOT}::uuid, ${`${STAMP}-r`}, 'r', 'active')`.execute(
      db,
    );
    for (const u of [A, B]) {
      await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
                VALUES (${u}::uuid, ${`${STAMP}-${u.slice(0, 8)}`}, 'u', 'active', ${ROOT}::uuid)`.execute(
        db,
      );
      await sql`INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
                VALUES (${userOf[u]!}, 'u', ${`${userOf[u]}@test.local`}, true, now(), now())`.execute(
        db,
      );
      await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope)
                VALUES (${u}::uuid, ${userOf[u]!}, 'member', 'self')`.execute(db);
    }
    const tag = crypto.randomUUID();
    const treeRow = crypto.randomUUID();
    const memRow = crypto.randomUUID();
    await asTenant(db, B, async (trx) => {
      await sql`INSERT INTO ${sql.id(`zvd_${TAG}`)} (id) VALUES (${tag})`.execute(trx);
      await sql`INSERT INTO ${sql.id(`zvd_${TREE}`)} (id) VALUES (${treeRow})`.execute(trx);
      await sql`INSERT INTO ${sql.id(`zvd_${POST}`)} (id) VALUES (${memRow})`.execute(trx);
      await sql`INSERT INTO ${sql.id(jt[TREE]!)} (${sql.id(`${TREE}_id`)}, ${sql.id(`${TAG}_id`)})
                VALUES (${treeRow}, ${tag})`.execute(trx);
      await sql`INSERT INTO ${sql.id(jt[POST]!)} (${sql.id(`${POST}_id`)}, ${sql.id(`${TAG}_id`)})
                VALUES (${memRow}, ${tag})`.execute(trx);
    });
    const as = (unit: string, grants: string, coll: string, id: string) =>
      withTenantIsolation(
        unit,
        async (trx) => {
          const rec: Record<string, unknown> = { id };
          await attachLinks(trx, [rec], await DDLManager.getCollection(trx, coll));
          return rec.tags;
        },
        {
          userId: userOf[unit],
          identity: {
            userId: userOf[unit]!,
            email: `${userOf[unit]}@test.local`,
            role: 'member',
            roles: ['member'],
            bypass: false,
            collectionGrants: grants,
            collectionAll: false,
          },
        },
      );
    expect(await as(A, `,${TREE}:read,`, TREE, treeRow)).toEqual([tag]);
    expect(await as(B, `,${POST}:read,`, POST, memRow)).toEqual([tag]);
    expect(await as(A, `,${POST}:read,`, POST, memRow)).toEqual([]);
  }, 60_000);
});
