/**
 * ADR 0074, what sits beside a `tree` collection's rows: its m2m links and its
 * revisions. A root and two sibling units (A, B), both `self`.
 *
 * REG reads and updates across the tree and has an m2m field to TAG.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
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
const unit = (k: string) => ({
  id: crypto.randomUUID(),
  slug: `t74s-${k}-${SFX.replace('_', '-')}`,
});
const ROOT = unit('root');
const A = unit('a');
const B = unit('b');
const TENANTS = [ROOT, A, B];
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
  let junction = '';
  let row = '';
  let tag = '';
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
                        ${t === ROOT ? null : ROOT.id}::uuid)`.execute(db);
    }
    await DDLManager.createCollection(db, {
      name: TAG,
      readReach: 'tree',
      fields: [text('name')],
    } as never);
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
    const grants = [REG, TAG].map((collection) => ({ collection, actions: all }));
    const enrol = async (t: Unit) => {
      const m = await createMemberSession(app, db, { grants });
      await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope)
                VALUES (${t.id}::uuid, ${m.userId}, 'member', 'self')`.execute(db);
      return m;
    };
    uA = await enrol(A);
    uB = await enrol(B);
    const tres = await call(uB, B, 'POST', `/api/data/${TAG}`, { name: 'b-tag' });
    tag = ((await tres.json()) as { id: string }).id;
    const res = await call(uB, B, 'POST', `/api/data/${REG}`, { name: 'b-original', tags: [tag] });
    expect(res.status).toBe(201);
    row = ((await res.json()) as { id: string }).id;
  }, 120_000);

  afterAll(async () => {
    if (!db) return;
    for (const c of [REG, TAG]) await dropTestCollection(db, c).catch(() => {});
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

  // OPEN, owner decision (`.failing` until then; flips red once fixed): every
  // history read filters `zv_revisions.tenant_id = <own unit>` and the table's
  // `tenant_isolation_zv_revisions` policy reads `zveltio_visible_tenants()`, so
  // on a tree collection each unit sees only the revisions its own unit wrote.
  // B's `?as_of=` answers its pre-edit value as current; A, which reads the row
  // live, has no history of it before its own edit.
  it.failing("(b) the record's history is read under the collection's reach", async () => {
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
});
