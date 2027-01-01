/**
 * ADR 0079 d3/d4: an m2m field is written with its row. Before: `processInput`
 * skipped the virtual field, so `POST {tags:[id]}` answered 201 and wrote no
 * link (P1), and `PATCH {tags}` alone answered 404 on an existing row (P2).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { dataApiWriteDetached } from '../../lib/data/api-write.js';
import type { RequestUser } from '../../lib/data/types.js';
import { DEFAULT_TENANT_ID } from '../../lib/route-db.js';
import { engineEvents } from '../../lib/runtime/index.js';
import { invalidateColumnPermCache } from '../../lib/tenancy/column-permissions.js';
import { withTenantIsolation } from '../../lib/tenancy/index.js';
import {
  ALL_COLLECTIONS_ACTOR,
  asDefaultTenant,
  asEveryTenant,
  asTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const POST = `mw_post_${SFX}`;
const TAG = `mw_tag_${SFX}`;
const REQ = `mw_req_${SFX}`; // `tags` required
const COLW = `mw_colw_${SFX}`; // `tags` read-only for members
const FOR = `mw_for_${SFX}`; // a foreign junction
const TREE = `mw_tree_${SFX}`;
const unit = (k: string) => ({ id: crypto.randomUUID(), slug: `mw-${k}-${SFX.replace('_', '-')}` });
const ROOT = unit('root');
const A = unit('a');
const B = unit('b');

type Rec = { id: string; title?: string; tags?: string[]; updated_at?: string };
type Res = { status: number; body: Record<string, unknown> };

d('m2m links are written with the row (ADR 0079 d3, d4)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let godUser: RequestUser;
  const t = Array.from({ length: 4 }, () => crypto.randomUUID());
  const jt: Record<string, string> = {};

  const call = async (
    method: string,
    path: string,
    body?: unknown,
    cookie = god,
    slug?: string,
  ): Promise<Res> => {
    const res = await app.request(path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        cookie,
        ...(slug ? { 'x-tenant-slug': slug } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : {} };
  };
  const links = (coll: string, id: string) =>
    asEveryTenant(db, (x) =>
      sql<{ tgt: string; tenant: string }>`
        SELECT ${sql.id(`${TAG}_id`)}::text AS tgt, tenant_id::text AS tenant
          FROM ${sql.id(jt[coll]!)} WHERE ${sql.id(`${coll}_id`)} = ${id}
         ORDER BY created_at, id`.execute(x),
    ).then((r) => r.rows);
  const revisions = (coll: string, id: string) =>
    asEveryTenant(db, (x) =>
      sql<{ action: string; data: Rec; delta: Rec | null; tenant: string }>`
        SELECT action, data, delta, tenant_id::text AS tenant FROM zv_revisions
         WHERE collection = ${coll} AND record_id = ${id} ORDER BY created_at, id`.execute(x),
    ).then((r) => r.rows);
  const create = async (coll: string, body: object, cookie = god) => {
    const res = await call('POST', `/api/data/${coll}`, body, cookie);
    expect(res.status).toBe(201);
    return res.body as Rec;
  };
  const mk = (name: string, extra: object = {}, tags: object = {}) =>
    DDLManager.createCollection(db, {
      name,
      fields: [
        { name: 'title', type: 'text' },
        { name: 'tags', type: 'm2m', options: { related_collection: TAG }, ...tags },
      ],
      ...extra,
    } as never);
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

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    const session = await app.request('/api/auth/get-session', { headers: { cookie: god } });
    godUser = ((await session.json()) as { user: RequestUser }).user;
    await DDLManager.createCollection(db, {
      name: TAG,
      fields: [{ name: 'title', type: 'text' }],
    } as never);
    await mk(POST);
    await mk(REQ, {}, { required: true });
    await mk(COLW);
    await mk(FOR);
    await mk(TREE, { readReach: 'tree', writeReach: 'tree' });
    for (const c of [POST, REQ, COLW, FOR, TREE]) jt[c] = await junction(c);
    await sql`UPDATE zvd_relations SET junction_table = 'ext_foreign_links'
              WHERE source_collection = ${FOR}`.execute(db);
    await asDefaultTenant(db, (x) =>
      sql`INSERT INTO ${sql.id(`zvd_${TAG}`)} (id, title) VALUES
          (${t[0]}, 'zero'), (${t[1]}, 'one'), (${t[2]}, 'two'), (${t[3]}, 'three')`.execute(x),
    );
    await db
      .insertInto('zvd_column_permissions')
      .values({
        collection_name: COLW,
        column_name: 'tags',
        role: 'member',
        can_read: true,
        can_write: false,
      })
      .execute();
    await invalidateColumnPermCache(COLW);
  }, 120_000);

  afterAll(async () => {
    if (!db) return;
    await db.deleteFrom('zvd_column_permissions').where('collection_name', '=', COLW).execute();
    await invalidateColumnPermCache(COLW);
    // The engine's junction of FOR, which the relation no longer names.
    if (jt[FOR]) await sql`DROP TABLE IF EXISTS ${sql.id(jt[FOR])} CASCADE`.execute(db);
    for (const c of [POST, REQ, COLW, FOR, TREE, TAG]) {
      await dropTestCollection(db, c).catch(() => {});
    }
    const ids = [A.id, B.id, ROOT.id];
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ANY(${ids}::uuid[])`
      .execute(db)
      .catch(() => {});
    await sql`DELETE FROM zv_tenants WHERE id = ANY(${ids}::uuid[])`.execute(db).catch(() => {});
  });

  it('POST writes the links in the order sent; the answer and the revision carry them (P1)', async () => {
    const rec = await create(POST, { title: 'p', tags: [t[1], t[0], t[1]] });
    expect(rec.tags).toEqual([t[1]!, t[0]!]);
    expect((await links(POST, rec.id)).map((l) => l.tgt)).toEqual([t[1]!, t[0]!]);
    const revs = await revisions(POST, rec.id);
    expect(revs.map((r) => r.action)).toEqual(['create']);
    expect(revs[0]!.data.tags).toEqual([t[1]!, t[0]!]);
  });

  it('PATCH with only the field is an update of the row: stamped, one revision, one event (P2)', async () => {
    const rec = await create(POST, { title: 'p2', tags: [t[0]] });
    const seen: string[] = [];
    const off = engineEvents.on('record.updated', (p) => {
      if (p.collection === POST && p.record?.id === rec.id) seen.push(p.record.id);
    });
    try {
      await Bun.sleep(5);
      const res = await call('PATCH', `/api/data/${POST}/${rec.id}`, { tags: [t[2], t[3]] });
      expect(res.status).toBe(200);
      expect((res.body as Rec).tags).toEqual([t[2]!, t[3]!]);
      expect((res.body as Rec).updated_at).not.toBe(rec.updated_at);
    } finally {
      off();
    }
    expect(seen.length).toBe(1);
    const revs = await revisions(POST, rec.id);
    expect(revs.map((r) => r.action)).toEqual(['create', 'update']);
    expect(revs[1]!.data.tags).toEqual([t[2]!, t[3]!]);
    expect(revs[1]!.delta?.tags).toEqual([t[2]!, t[3]!]);
  });

  it('{add, remove} changes the set; [] and null clear it; a key left out leaves it', async () => {
    const rec = await create(POST, { title: 'd', tags: [t[0], t[1]] });
    const path = `/api/data/${POST}/${rec.id}`;
    let res = await call('PATCH', path, { tags: { add: [t[2], t[0]], remove: [t[1]] } });
    expect(res.status).toBe(200);
    expect((res.body as Rec).tags).toEqual([t[0]!, t[2]!]);
    res = await call('PATCH', path, { tags: { remove: [t[0]] } });
    expect((res.body as Rec).tags).toEqual([t[2]!]);
    res = await call('PUT', path, { title: 'put' });
    expect(res.status).toBe(200);
    expect((res.body as Rec).tags).toEqual([t[2]!]);
    res = await call('PUT', path, { title: 'put', tags: [] });
    expect((res.body as Rec).tags).toEqual([]);
    res = await call('PATCH', path, { tags: [t[3]] });
    res = await call('PATCH', path, { tags: null });
    expect((res.body as Rec).tags).toEqual([]);
    expect(await links(POST, rec.id)).toEqual([]);
  });

  it('a bad value is a field error at its pointer, and writes nothing', async () => {
    const rec = await create(POST, { title: 'e', tags: [t[0]] });
    const path = `/api/data/${POST}/${rec.id}`;
    const cases: [unknown, string][] = [
      [['not-a-uuid'], '/tags/0'],
      [{ add: [t[1]], remove: [t[1]] }, '/tags/remove/0'],
      [{ add: [t[1]], other: [] }, '/tags'],
      ['x', '/tags'],
      [[t[1], crypto.randomUUID()], '/tags/1'],
    ];
    for (const [tags, pointer] of cases) {
      const res = await call('PATCH', path, { title: 'changed', tags });
      expect(res.status).toBe(422);
      const errors = (res.body as { errors: { pointer: string }[] }).errors;
      expect(errors.map((e) => e.pointer)).toContain(pointer);
    }
    const missing = await call('POST', `/api/data/${POST}`, {
      title: 'f',
      tags: [t[0], crypto.randomUUID()],
    });
    expect(missing.status).toBe(422);
    expect((missing.body as { code: string }).code).toBe('foreign_key_violation');
    expect((await call('GET', path)).body).toMatchObject({ title: 'e', tags: [t[0]] });
  });

  it('required means at least one link after the write', async () => {
    expect((await call('POST', `/api/data/${REQ}`, { title: 'r' })).status).toBe(422);
    expect((await call('POST', `/api/data/${REQ}`, { title: 'r', tags: [] })).status).toBe(422);
    const rec = await create(REQ, { title: 'r', tags: [t[0]] });
    const path = `/api/data/${REQ}/${rec.id}`;
    const res = await call('PATCH', path, { tags: { remove: [t[0]] } });
    expect(res.status).toBe(422);
    expect((res.body as { errors: { pointer: string }[] }).errors[0]?.pointer).toBe('/tags');
    expect((await links(REQ, rec.id)).map((l) => l.tgt)).toEqual([t[0]!]);
    expect((await call('PATCH', path, { title: 'ok' })).status).toBe(200);
  });

  it('a field whose junction is not the engine’s is refused', async () => {
    const res = await call('POST', `/api/data/${FOR}`, { title: 'x', tags: [t[0]] });
    expect(res.status).toBe(422);
    expect((res.body as { errors: { pointer: string }[] }).errors[0]?.pointer).toBe('/tags');
  });

  it('writing the field needs the column write permission', async () => {
    const m = await createMemberSession(app, db, {
      grants: [{ collection: COLW, actions: ['read', 'create', 'update'] }],
    });
    expect((await call('POST', `/api/data/${COLW}`, { title: 'c' }, m.cookie)).status).toBe(201);
    const res = await call('POST', `/api/data/${COLW}`, { title: 'c', tags: [t[0]] }, m.cookie);
    expect(res.status).toBe(403);
  });

  it('a caller with create but not update links the row it creates; not an existing one', async () => {
    const m = await createMemberSession(app, db, {
      grants: [
        { collection: POST, actions: ['read', 'create'] },
        { collection: TAG, actions: ['read'] },
      ],
    });
    const rec = await create(POST, { title: 'c', tags: [t[0], t[1]] }, m.cookie);
    expect(rec.tags).toEqual([t[0]!, t[1]!]);
    expect((await links(POST, rec.id)).length).toBe(2);
    const res = await call('PATCH', `/api/data/${POST}/${rec.id}`, { tags: [t[2]] }, m.cookie);
    expect(res.status).toBe(403);
  });

  it('a caller with update but not read writes the links; the revision holds them', async () => {
    const rec = await create(POST, { title: 'w', tags: [t[0]] });
    const m = await createMemberSession(app, db, {
      grants: [
        { collection: POST, actions: ['update'] },
        { collection: TAG, actions: ['read'] },
      ],
    });
    const res = await call(
      'PATCH',
      `/api/data/${POST}/${rec.id}`,
      { tags: { add: [t[1]] } },
      m.cookie,
    );
    expect(res.status).toBe(200);
    expect((await links(POST, rec.id)).map((l) => l.tgt)).toEqual([t[0]!, t[1]!]);
    expect((await revisions(POST, rec.id)).at(-1)?.data.tags).toEqual([t[0]!, t[1]!]);
  });

  it('a delete’s revision carries the links the row held', async () => {
    const one = await create(POST, { title: 'del', tags: [t[1], t[2]] });
    expect((await call('DELETE', `/api/data/${POST}/${one.id}`)).status).toBe(200);
    expect((await revisions(POST, one.id)).at(-1)?.data.tags).toEqual([t[1]!, t[2]!]);
    const two = await create(POST, { title: 'bulkdel', tags: [t[3]] });
    const res = await call('DELETE', `/api/data/${POST}/bulk`, { ids: [two.id] });
    expect(res.status).toBe(200);
    expect((await revisions(POST, two.id)).at(-1)?.data.tags).toEqual([t[3]!]);
  });

  it('bulk create and bulk patch write each row’s links', async () => {
    const res = await call('POST', `/api/data/${POST}/bulk`, {
      records: [
        { title: 'b1', tags: [t[0], t[1]] },
        { title: 'b2' },
        { title: 'b3', tags: [t[2]] },
      ],
    });
    expect(res.status).toBe(201);
    const recs = (res.body as { records: Rec[] }).records;
    expect(recs.map((r) => r.tags)).toEqual([[t[0]!, t[1]!], [], [t[2]!]]);
    const up = await call('PATCH', `/api/data/${POST}/bulk`, {
      records: [
        { id: recs[0]!.id, tags: { remove: [t[0]] } },
        { id: recs[1]!.id, tags: [t[3]] },
        { id: recs[2]!.id, title: 'b3x' },
      ],
    });
    expect(up.status).toBe(200);
    expect((up.body as { records: Rec[] }).records.map((r) => r.tags)).toEqual([
      [t[1]!],
      [t[3]!],
      [t[2]!],
    ]);
    expect((await revisions(POST, recs[1]!.id)).at(-1)?.data.tags).toEqual([t[3]!]);
    // Each row's delta, as a single PATCH records it: the set the write left for
    // an m2m field (not the `{remove}` asked), and only the fields written.
    expect((await revisions(POST, recs[0]!.id)).at(-1)?.delta?.tags).toEqual([t[1]!]);
    expect((await revisions(POST, recs[1]!.id)).at(-1)?.delta?.tags).toEqual([t[3]!]);
    const b3 = (await revisions(POST, recs[2]!.id)).at(-1)?.delta;
    expect(b3?.title).toBe('b3x');
    expect(b3 && 'tags' in b3).toBe(false);
    const bad = await call('PATCH', `/api/data/${POST}/bulk`, {
      records: [
        { id: recs[0]!.id, tags: [t[0]] },
        { id: recs[1]!.id, tags: [t[0], crypto.randomUUID()] },
      ],
    });
    expect(bad.status).toBe(422);
    expect((bad.body as { errors: { pointer: string }[] }).errors[0]?.pointer).toBe(
      '/records/1/tags/1',
    );
    expect((await links(POST, recs[0]!.id)).map((l) => l.tgt)).toEqual([t[1]!]);
  });

  it('sync push creates and updates write the links', async () => {
    const id = crypto.randomUUID();
    const push = (operations: object[]) => call('POST', '/api/sync/push', { operations });
    let res = await push([
      { collection: `zvd_${POST}`, operation: 'create', recordId: id, payload: { tags: [t[2]] } },
    ]);
    expect((res.body as { results: { status: string }[] }).results[0]?.status).toBe('ok');
    expect((await links(POST, id)).map((l) => l.tgt)).toEqual([t[2]!]);
    res = await push([
      {
        collection: `zvd_${POST}`,
        operation: 'update',
        recordId: id,
        payload: { tags: { add: [t[0]] } },
      },
    ]);
    expect((res.body as { results: { status: string }[] }).results[0]?.status).toBe('ok');
    expect((await links(POST, id)).map((l) => l.tgt)).toEqual([t[2]!, t[0]!]);
    expect((await revisions(POST, id)).at(-1)?.data.tags).toEqual([t[2]!, t[0]!]);
    res = await push([{ collection: `zvd_${POST}`, operation: 'delete', recordId: id }]);
    expect((res.body as { results: { status: string }[] }).results[0]?.status).toBe('ok');
    expect((await revisions(POST, id)).at(-1)).toMatchObject({
      action: 'delete',
      data: { tags: [t[2]!, t[0]!] },
    });
  });

  it('a sync push refusal after the write points at the operation’s field (ADR 0072)', async () => {
    const push = (operations: object[]) => call('POST', '/api/sync/push', { operations });
    type Out = { recordId: string; status: string; errors?: { pointer: string; code?: string }[] };
    const results = async (operations: object[]) =>
      ((await push(operations)).body as { results: Out[] }).results;
    const [ok, gone] = [crypto.randomUUID(), crypto.randomUUID()];
    // Two creates in one group: the refused one carries its own pointers, the other lands.
    let out = await results([
      { collection: `zvd_${POST}`, operation: 'create', recordId: ok, payload: { tags: [t[0]] } },
      {
        collection: `zvd_${POST}`,
        operation: 'create',
        recordId: gone,
        payload: { tags: [t[1], crypto.randomUUID()] },
      },
    ]);
    const byId = (id: string) => out.find((r) => r.recordId === id)!;
    expect(byId(gone)).toMatchObject({
      status: 'error',
      errors: [{ pointer: '/operations/1/payload/tags/1', code: 'foreign_key_violation' }],
    });
    expect(byId(ok).status).toBe('ok');
    expect(byId(ok).errors).toBeUndefined();
    // An update: a missing target, and `required` emptied by a remove.
    const other = (await create(REQ, { title: 'r', tags: [t[0]] })).id;
    out = await results([
      {
        collection: `zvd_${POST}`,
        operation: 'update',
        recordId: crypto.randomUUID(),
        payload: { title: 'nobody' },
      },
      {
        collection: `zvd_${REQ}`,
        operation: 'update',
        recordId: other,
        payload: { tags: { add: [crypto.randomUUID()] } },
      },
      {
        collection: `zvd_${REQ}`,
        operation: 'update',
        recordId: other,
        payload: { tags: { remove: [t[0]] } },
      },
    ]);
    expect(out[1]?.errors?.map((e) => e.pointer)).toEqual(['/operations/1/payload/tags/add/0']);
    expect(out[2]?.errors).toEqual([
      expect.objectContaining({ pointer: '/operations/2/payload/tags', code: 'required' }),
    ]);
    expect((await links(REQ, other)).map((l) => l.tgt)).toEqual([t[0]!]);
  });

  it('a revert restores the revision’s set', async () => {
    const rec = await create(POST, { title: 'rv', tags: [t[0]] });
    await call('PATCH', `/api/data/${POST}/${rec.id}`, { tags: [t[1], t[2]] });
    const first = await asEveryTenant(db, (x) =>
      sql<{ id: string }>`SELECT id FROM zv_revisions WHERE collection = ${POST}
          AND record_id = ${rec.id} AND action = 'create'`.execute(x),
    );
    const res = await call('POST', `/api/revisions/${first.rows[0]!.id}/revert`, {});
    expect(res.status).toBe(200);
    expect((await links(POST, rec.id)).map((l) => l.tgt)).toEqual([t[0]!]);
  });

  it('a revert leaves out a record deleted since, and names it', async () => {
    const gone = await create(TAG, { title: 'gone' });
    const rec = await create(POST, { title: 'before', tags: [t[0], gone.id] });
    await call('PATCH', `/api/data/${POST}/${rec.id}`, { title: 'after', tags: [] });
    expect((await call('DELETE', `/api/data/${TAG}/${gone.id}`)).status).toBe(200);
    const first = await asEveryTenant(db, (x) =>
      sql<{ id: string }>`SELECT id FROM zv_revisions WHERE collection = ${POST}
          AND record_id = ${rec.id} AND action = 'create'`.execute(x),
    );
    const res = await call('POST', `/api/revisions/${first.rows[0]!.id}/revert`, {});
    expect(res).toMatchObject({
      status: 200,
      body: { record: { title: 'before' }, skipped: [{ field: 'tags', ids: [gone.id] }] },
    });
    expect((await links(POST, rec.id)).map((l) => l.tgt)).toEqual([t[0]!]);
  });

  it('expect naming an m2m field is refused', async () => {
    const rec = await create(POST, { title: 'x', tags: [t[0]] });
    const res = await withTenantIsolation(
      DEFAULT_TENANT_ID,
      (trx) =>
        dataApiWriteDetached('update', db, {
          collection: POST,
          id: rec.id,
          body: async () => ({ title: 'y' }),
          user: godUser,
          authType: 'session',
          trx,
          tenantId: DEFAULT_TENANT_ID,
          expect: { tags: [t[0]!] },
        }),
      {
        userId: godUser.id,
        identity: { ...ALL_COLLECTIONS_ACTOR, userId: godUser.id, anonymous: false },
      },
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'expect_unsupported' });
  });

  it('a tree sibling reads a row’s links and writes them in the row’s unit', async () => {
    for (const u of [ROOT, A, B]) {
      await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
                VALUES (${u.id}::uuid, ${u.slug}, ${u.slug}, 'active',
                        ${u === ROOT ? null : ROOT.id}::uuid)`.execute(db);
    }
    const enrol = async (u: typeof A) => {
      const m = await createMemberSession(app, db, {
        grants: [
          { collection: TREE, actions: ['read', 'create', 'update'] },
          { collection: TAG, actions: ['read'] },
        ],
      });
      await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope)
                VALUES (${u.id}::uuid, ${m.userId}, 'member', 'self')`.execute(db);
      return m.cookie;
    };
    // A link needs a target its writer can read (ADR 0102): each unit has a tag of its own.
    const [tagA, tagB] = [crypto.randomUUID(), crypto.randomUUID()];
    for (const [u, id] of [
      [A, tagA],
      [B, tagB],
    ] as const) {
      await asTenant(db, u.id, (x) =>
        sql`INSERT INTO ${sql.id(`zvd_${TAG}`)} (id, title, tenant_id)
            VALUES (${id}, ${u.slug}, ${u.id}::uuid)`.execute(x),
      );
    }
    const ua = await enrol(A);
    const ub = await enrol(B);
    const made = await call('POST', `/api/data/${TREE}`, { title: 'b', tags: [tagB] }, ub, B.slug);
    expect(made.status).toBe(201);
    const id = (made.body as Rec).id;
    const read = await call('GET', `/api/data/${TREE}/${id}`, undefined, ua, A.slug);
    expect(read.status).toBe(200);
    expect((read.body as Rec).tags).toEqual([tagB]);
    const res = await call(
      'PATCH',
      `/api/data/${TREE}/${id}`,
      { tags: { add: [tagA] } },
      ua,
      A.slug,
    );
    expect(res.status).toBe(200);
    expect((res.body as Rec).tags).toEqual([tagB, tagA]);
    expect(await links(TREE, id)).toEqual([
      { tgt: tagB, tenant: B.id },
      { tgt: tagA, tenant: B.id },
    ]);
    const revs = await revisions(TREE, id);
    expect(revs.at(-1)).toMatchObject({ action: 'update', tenant: B.id });
    expect(revs.at(-1)?.data.tags).toEqual([tagB, tagA]);
  }, 60_000);
});
