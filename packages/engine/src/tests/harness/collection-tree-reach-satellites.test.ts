/**
 * ADR 0074, what sits beside a `tree` collection's rows: its m2m links and its
 * revisions, comments and sync deletes. A root and two sibling units (A, B),
 * both `self`; the root also holds a `subtree` reader (R). OTHER is a tree of
 * its own.
 *
 * REG reads and updates across the tree and has an m2m field to TAG. MEM is a
 * `member` collection: R reads B's rows through its own reach.
 *
 * ADR 0075 decision 2: a satellite is read by the row's read set, so each read
 * here has the live read of the row as its control.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import {
  reconcileExtensionTenantRLS,
  reconcileSatelliteTreeRead,
  withTenantIsolation,
} from '../../lib/tenancy/index.js';
import {
  asTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const REG = `t74sreg_${SFX}`;
const TAG = `t74stag_${SFX}`;
const MEM = `t74smem_${SFX}`;
const unit = (k: string) => ({
  id: crypto.randomUUID(),
  slug: `t74s-${k}-${SFX.replace('_', '-')}`,
});
const ROOT = unit('root');
const A = unit('a');
const B = unit('b');
const OTHER = unit('other');
const TENANTS = [ROOT, A, B, OTHER];
type Member = { cookie: string; userId: string };
type Unit = { id: string; slug: string };
const text = (name: string) => ({
  name,
  type: 'text',
  required: false,
  unique: false,
  indexed: false,
});

d('beside a tree collection: m2m links and revisions (ADR 0074)', () => {
  let app: Hono;
  let db: Database;
  let uA: Member;
  let uB: Member;
  let uR: Member;
  let uO: Member;
  let junction = '';
  let row = '';
  let tag = '';
  let mem = '';
  const call = (u: Member, t: Unit, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { cookie: u.cookie, 'x-tenant-slug': t.slug, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    await createGodSession(app, db);
    for (const t of TENANTS) {
      await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
                VALUES (${t.id}::uuid, ${t.slug}, ${t.slug}, 'active',
                        ${t === ROOT || t === OTHER ? null : ROOT.id}::uuid)`.execute(db);
    }
    await DDLManager.createCollection(db, {
      name: TAG,
      readReach: 'tree',
      fields: [text('name')],
    } as never);
    await DDLManager.createCollection(db, { name: MEM, fields: [text('name')] } as never);
    await DDLManager.createCollection(db, {
      name: REG,
      readReach: 'tree',
      writeReach: 'tree',
      fields: [
        text('name'),
        { name: 'tags', type: 'm2m', required: false, options: { related_collection: TAG } },
      ],
    } as never);
    junction = String(
      (
        await sql<{ j: string }>`SELECT junction_table AS j FROM zvd_relations
                                  WHERE source_collection = ${REG}`.execute(db)
      ).rows[0]?.j ?? '',
    );
    const all = ['read', 'create', 'update', 'delete'];
    // `admin` for `/api/revisions`, which only a tenant admin browses.
    const grants = [
      ...[REG, TAG, MEM].map((collection) => ({ collection, actions: all })),
      { collection: 'admin', actions: ['*'] },
    ];
    const enrol = async (t: Unit, scope = 'self') => {
      const m = await createMemberSession(app, db, { grants });
      await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope)
                VALUES (${t.id}::uuid, ${m.userId}, 'member', ${scope})`.execute(db);
      return m;
    };
    uA = await enrol(A);
    uB = await enrol(B);
    uR = await enrol(ROOT, 'subtree');
    uO = await enrol(OTHER);
    const tres = await call(uB, B, 'POST', `/api/data/${TAG}`, { name: 'b-tag' });
    tag = ((await tres.json()) as { id: string }).id;
    const res = await call(uB, B, 'POST', `/api/data/${REG}`, { name: 'b-original', tags: [tag] });
    expect(res.status).toBe(201);
    row = ((await res.json()) as { id: string }).id;
    const mres = await call(uB, B, 'POST', `/api/data/${MEM}`, { name: 'b-mem' });
    expect(mres.status).toBe(201);
    mem = ((await mres.json()) as { id: string }).id;
    for (const [coll, id] of [
      [MEM, mem],
      [REG, row],
    ] as const) {
      const r = await call(uB, B, 'POST', `/api/revisions/record/${coll}/${id}/comments`, {
        comment: `b-on-${coll === MEM ? 'mem' : 'reg'}`,
      });
      expect(r.status).toBe(201);
    }
  }, 120_000);

  afterAll(async () => {
    if (!db) return;
    for (const c of [REG, TAG, MEM]) await dropTestCollection(db, c).catch(() => {});
    const ids = TENANTS.map((t) => t.id);
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ANY(${ids}::uuid[])`
      .execute(db)
      .catch(() => {});
    await sql`DELETE FROM zv_tenants WHERE id = ANY(${ids}::uuid[])`.execute(db).catch(() => {});
  });

  // Unreachable today, and that is why the junction keeps member RLS: an m2m
  // field is virtual (no column), the write pipeline skips it and no read path
  // joins a `zvd_jnc_*` table. The day an API writes or serves links, this
  // fails: the junction must then follow its source collection's reach
  // (`collectionReach` answers `member` for a table with no `zvd_collections` row).
  it('(a) no API path writes or serves m2m links, so the junction holds none to scope', async () => {
    expect(junction).toStartWith('zvd_jnc_');
    const links = await asTenant(db, B.id, (trx) =>
      sql<{ n: number }>`SELECT count(*)::int AS n FROM ${sql.id(junction)}`.execute(trx),
    );
    expect(links.rows[0]?.n).toBe(0);
    const got = await call(uB, B, 'GET', `/api/data/${REG}/${row}`);
    expect(Object.keys((await got.json()) as object)).not.toContain('tags');
  });

  let mid = '';
  it("(b) a sibling's update is a revision, tagged with the writer's unit", async () => {
    await Bun.sleep(50);
    mid = new Date().toISOString();
    await Bun.sleep(50);
    const res = await call(uA, A, 'PATCH', `/api/data/${REG}/${row}`, { name: 'a-edited' });
    expect(res.status).toBe(200);
    // ADR 0074 §2 "with the user and their unit": WITH CHECK allows no other tag.
    const tagged = await asTenant(db, A.id, (trx) =>
      sql<{ t: string }>`SELECT tenant_id::text AS t FROM zv_revisions
        WHERE collection = ${REG} AND record_id = ${row} AND action = 'update'`.execute(trx),
    );
    expect(tagged.rows.map((r) => r.t)).toEqual([A.id]);
  });

  // Every history read filtered `zv_revisions.tenant_id = <own unit>` and the
  // table's policy read the visible set, so each unit saw only the revisions its
  // own unit wrote: B's `?as_of=` answered its pre-edit value as current, and A
  // had no history of the row before its own edit. Now the equality goes when
  // the read set is not one unit, and `tenant_tree_read` reads the tree.
  it("(b) the record's history is read under the collection's reach", async () => {
    const now = new Date(Date.now() + 1000).toISOString();
    const at = async (u: Member, t: Unit, when = now) => {
      const r = await call(
        u,
        t,
        'GET',
        `/api/data/${REG}/${row}?as_of=${encodeURIComponent(when)}`,
      );
      return {
        status: r.status,
        name: ((await r.json()) as { record?: { name?: string } }).record?.name,
      };
    };
    const listAt = async (u: Member, t: Unit, when: string) => {
      const r = await call(u, t, 'GET', `/api/data/${REG}?as_of=${encodeURIComponent(when)}`);
      return ((await r.json()) as { records?: { name: string }[] }).records?.map((x) => x.name);
    };
    expect({
      bNow: await at(uB, B),
      aNow: await at(uA, A),
      aBefore: await at(uA, A, mid),
      bBefore: await at(uB, B, mid),
      aListBefore: await listAt(uA, A, mid),
    }).toEqual({
      bNow: { status: 200, name: 'a-edited' },
      aNow: { status: 200, name: 'a-edited' },
      aBefore: { status: 200, name: 'b-original' },
      bBefore: { status: 200, name: 'b-original' },
      aListBefore: ['b-original'],
    });
  });

  const revisions = async (u: Member, t: Unit, coll: string, id: string) => {
    const r = await call(u, t, 'GET', `/api/revisions?collection=${coll}&record_id=${id}`);
    const rows = (((await r.json()) as { revisions?: { action: string }[] }).revisions ?? []) as {
      action: string;
    }[];
    return { status: r.status, actions: rows.map((x) => x.action).sort() };
  };
  const comments = async (u: Member, t: Unit, coll: string, id: string) => {
    const r = await call(u, t, 'GET', `/api/revisions/record/${coll}/${id}/comments`);
    const rows = (((await r.json()) as { comments?: { comment: string }[] }).comments ?? []) as {
      comment: string;
    }[];
    return { status: r.status, comments: rows.map((x) => x.comment).sort() };
  };

  it("(c) a subtree reader reads a child's member row with its history and comments", async () => {
    const asOf = encodeURIComponent(new Date(Date.now() + 1000).toISOString());
    const live = await call(uR, ROOT, 'GET', `/api/data/${MEM}/${mem}`);
    const single = await call(uR, ROOT, 'GET', `/api/data/${MEM}/${mem}?as_of=${asOf}`);
    const list = await call(uR, ROOT, 'GET', `/api/data/${MEM}?as_of=${asOf}`);
    const names = (((await list.json()) as { records?: { name: string }[] }).records ?? []).map(
      (x) => x.name,
    );
    expect({
      live: live.status,
      single: single.status,
      list: names.includes('b-mem'),
      history: await revisions(uR, ROOT, MEM, mem),
      comments: await comments(uR, ROOT, MEM, mem),
    }).toEqual({
      live: 200,
      single: 200,
      list: true,
      history: { status: 200, actions: ['create'] },
      comments: { status: 200, comments: ['b-on-mem'] },
    });
  });

  it("(c) a sibling reads none of a member row's satellites, as it reads no row", async () => {
    const asOf = encodeURIComponent(new Date(Date.now() + 1000).toISOString());
    expect({
      live: (await call(uA, A, 'GET', `/api/data/${MEM}/${mem}`)).status,
      single: (await call(uA, A, 'GET', `/api/data/${MEM}/${mem}?as_of=${asOf}`)).status,
      history: await revisions(uA, A, MEM, mem),
      comments: (await comments(uA, A, MEM, mem)).status,
    }).toEqual({
      live: 404,
      single: 404,
      history: { status: 200, actions: [] },
      comments: 404,
    });
  });

  it("(d) every unit of the tree reads a tree row's whole history and comments", async () => {
    const both = { status: 200, actions: ['create', 'update'] };
    const said = await call(uA, A, 'POST', `/api/revisions/record/${REG}/${row}/comments`, {
      comment: 'a-on-reg',
    });
    expect(said.status).toBe(201);
    expect({
      a: await revisions(uA, A, REG, row),
      b: await revisions(uB, B, REG, row),
      root: await revisions(uR, ROOT, REG, row),
      aComments: (await comments(uA, A, REG, row)).comments,
      bComments: (await comments(uB, B, REG, row)).comments,
    }).toEqual({
      a: both,
      b: both,
      root: both,
      aComments: ['a-on-reg', 'b-on-reg'],
      bComments: ['a-on-reg', 'b-on-reg'],
    });
  });

  it('(d) a unit outside the tree reads neither the row nor its satellites', async () => {
    expect({
      live: (await call(uO, OTHER, 'GET', `/api/data/${REG}/${row}`)).status,
      history: await revisions(uO, OTHER, REG, row),
      comments: (await comments(uO, OTHER, REG, row)).status,
    }).toEqual({ live: 404, history: { status: 200, actions: [] }, comments: 404 });
  });

  it("(e) a tree row its owner deletes reaches a sibling's sync pull as a delete", async () => {
    type Pull = { changes: { id: string; operation: string }[]; cursors?: Record<string, string> };
    let cursors: Record<string, string> = {};
    const pull = async () => {
      const r = await call(uA, A, 'POST', '/api/sync/pull', {
        collections: [`zvd_${REG}`],
        cursors,
      });
      const body = (await r.json()) as Pull;
      cursors = { ...cursors, ...body.cursors };
      return body.changes;
    };
    const res = await call(uB, B, 'POST', `/api/data/${REG}`, { name: 'b-doomed' });
    const doomed = ((await res.json()) as { id: string }).id;
    // The pull serves deletes only after a position, so it holds one first.
    for (let i = 0; i < 20 && !cursors[`zvd_${REG}`]; i++) {
      await Bun.sleep(100);
      await pull();
    }
    expect((await call(uB, B, 'DELETE', `/api/data/${REG}/${doomed}`)).status).toBeLessThan(300);
    let deleted = false;
    for (let i = 0; i < 20 && !deleted; i++) {
      await Bun.sleep(100);
      deleted = (await pull()).some((c) => c.id === doomed && c.operation === 'delete');
    }
    expect(deleted).toBe(true);
  });

  it("(d) a unit deletes no comment of another unit's, and says so", async () => {
    const listed = async (u: Member, t: Unit) =>
      (
        (await (
          await call(u, t, 'GET', `/api/revisions/record/${REG}/${row}/comments`)
        ).json()) as {
          comments: { id: string; comment: string }[];
        }
      ).comments;
    const of = (rows: { id: string; comment: string }[], text: string) =>
      rows.find((x) => x.comment === text)?.id ?? '';
    const before = await listed(uA, A);
    // A reads B's comment through the tree, and may not delete it: writes stay on the own node.
    const foreign = await call(
      uA,
      A,
      'DELETE',
      `/api/revisions/record/comments/${of(before, 'b-on-reg')}`,
    );
    // Control: A deletes its own.
    const own = await call(
      uA,
      A,
      'DELETE',
      `/api/revisions/record/comments/${of(before, 'a-on-reg')}`,
    );
    expect({
      foreign: foreign.status,
      own: own.status,
      left: (await listed(uB, B)).map((x) => x.comment),
    }).toEqual({ foreign: 403, own: 200, left: ['b-on-reg'] });
  });

  // A name that left the tree must leave the policy, whatever removed its row: a
  // member collection created under it later would otherwise be read tree-wide.
  it('(g) a member collection reusing a tree name is read by its own unit only', async () => {
    const leaked = async (name: string) => {
      await asTenant(db, B.id, async (trx) => {
        await sql`INSERT INTO zv_revisions (collection, record_id, action, data, tenant_id)
                  VALUES (${name}, 'r1', 'create', '{}'::jsonb, ${B.id}::uuid)`.execute(trx);
        await sql`INSERT INTO zv_record_comments (collection, record_id, comment, tenant_id)
                  VALUES (${name}, 'r1', 'b', ${B.id}::uuid)`.execute(trx);
        await sql`INSERT INTO zv_sync_tombstones (tenant_id, collection, row_id)
                  VALUES (${B.id}::uuid, ${`zvd_${name}`}, ${crypto.randomUUID()}::uuid)`.execute(
          trx,
        );
      });
      return withTenantIsolation(
        A.id,
        async (trx) => ({
          revisions: (
            await sql`SELECT record_id FROM zv_revisions WHERE collection = ${name}`.execute(trx)
          ).rows.length,
          comments: (
            await sql`SELECT id FROM zv_record_comments WHERE collection = ${name}`.execute(trx)
          ).rows.length,
          tombstones: (
            await sql`SELECT row_id FROM zv_sync_tombstones
                       WHERE collection = ${`zvd_${name}`}`.execute(trx)
          ).rows.length,
        }),
        { userId: uA.userId },
      );
    };
    const none = { revisions: 0, comments: 0, tombstones: 0 };
    const tree = (name: string) =>
      DDLManager.createCollection(db, {
        name,
        readReach: 'tree',
        fields: [text('name')],
      } as never);
    const member = (name: string) =>
      DDLManager.createCollection(db, { name, fields: [text('name')] } as never);
    // The engine's drop.
    const X = `t74sx_${SFX}`;
    await tree(X);
    await DDLManager.dropCollection(db, X, { force: true });
    await member(X);
    // The row alone, as the failed-create cleanup (ddl-queue) and the POST rollback
    // (routes/collections) remove it, and as an operator's SQL would.
    const Y = `t74sy_${SFX}`;
    await tree(Y);
    await sql`DROP TABLE ${sql.table(`zvd_${Y}`)} CASCADE`.execute(db);
    await sql`DELETE FROM zvd_collections WHERE name = ${Y}`.execute(db);
    await member(Y);
    try {
      expect({ dropped: await leaked(X), rowDeleted: await leaked(Y) }).toEqual({
        dropped: none,
        rowDeleted: none,
      });
    } finally {
      for (const n of [X, Y]) {
        await sql`DELETE FROM zv_revisions WHERE collection = ${n}`.execute(db);
        await sql`DELETE FROM zv_record_comments WHERE collection = ${n}`.execute(db);
        await sql`DELETE FROM zv_sync_tombstones WHERE collection = ${`zvd_${n}`}`.execute(db);
        await dropTestCollection(db, n);
      }
    }
  });

  // Last: it takes the tree off REG and TAG.
  it('(f) tenant_tree_read names exactly the tree collections; boot puts it back', async () => {
    const satellites = ['zv_record_comments', 'zv_revisions', 'zv_sync_tombstones'];
    const policies = async () =>
      (
        await sql<{ t: string; qual: string }>`
          SELECT tablename AS t, qual FROM pg_policies
           WHERE schemaname = 'public' AND policyname = 'tenant_tree_read'
             AND tablename = ANY (${satellites}::text[])
           ORDER BY 1`.execute(db)
      ).rows;
    const named = (await policies()).map((p) => [
      p.t,
      p.qual.includes(p.t === 'zv_sync_tombstones' ? `zvd_${REG}` : `${REG}`),
    ]);
    expect(named).toEqual(satellites.map((t) => [t, true]));

    // The boot reconcile restores a policy that went missing.
    await sql`DROP POLICY tenant_tree_read ON zv_revisions`.execute(db);
    await reconcileExtensionTenantRLS(db);
    expect((await policies()).map((p) => p.t)).toEqual(satellites);

    // And rewrites nothing that already holds: a DROP + CREATE is an ACCESS
    // EXCLUSIVE lock on zv_revisions, at every boot and every reach write.
    const oids = async () =>
      (
        await sql<{ oid: string }>`
          SELECT oid::text FROM pg_policy WHERE polname = 'tenant_tree_read'
             AND polrelid = ANY (${satellites}::regclass[]) ORDER BY 1`.execute(db)
      ).rows.map((r) => r.oid);
    const held = await oids();
    await reconcileSatelliteTreeRead(db);
    await reconcileExtensionTenantRLS(db);
    // A reach write that leaves the tree set as it is.
    await DDLManager.setReach(db, REG, { writeReach: 'member' });
    expect(await oids()).toEqual(held);

    // A name only SQL round the engine can store is refused, never left out in silence.
    const odd = `Odd-${SFX}`;
    await sql`INSERT INTO zvd_collections (name, read_reach) VALUES (${odd}, 'tree')`.execute(db);
    try {
      await expect(reconcileSatelliteTreeRead(db)).rejects.toThrow('cannot be named in a policy');
    } finally {
      await sql`DELETE FROM zvd_collections WHERE name = ${odd}`.execute(db);
    }

    await DDLManager.setReach(db, REG, { readReach: 'member', writeReach: 'member' });
    await DDLManager.dropCollection(db, TAG, { force: true });
    const left = await policies();
    expect(left.filter((p) => p.qual.includes(REG) || p.qual.includes(TAG))).toEqual([]);
    // Absent, not empty, once no collection reads the tree: member policies unchanged.
    const tree = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM zvd_collections WHERE read_reach = 'tree'`.execute(db);
    expect(left.length).toBe((tree.rows[0]?.n ?? 0) > 0 ? 3 : 0);
  });
});
