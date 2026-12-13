/**
 * ADR 0079 decisions 5 and 6: an m2m junction's policies are its source
 * collection's. SQL as the caller (`withTenantIsolation` with the identity a
 * request publishes), so what binds is the table, not a handler.
 *
 * Before: every junction read the member set and carried no collection
 * permission (`collectionReach` answered `member` for a table with no
 * `zvd_collections` row; `collection-permissions.ts` exempted `zvd_jnc_*`): a
 * sibling of a `readReach: "tree"` collection read none of its links, and a
 * caller without `read` on the source read them all.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { reconcileTenantRLS, withTenantIsolation } from '../../lib/tenancy/index.js';
import {
  asTenant,
  createGodSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const STAMP = `jp79${SFX}`;
const TREE = `jp_tree_${SFX}`; // readReach + writeReach tree
const MEM = `jp_mem_${SFX}`; // member
const TAG = `jp_tag_${SFX}`;
const LONG = `jp_${SFX}_${'l'.repeat(53 - 4 - SFX.length)}`; // 53 characters
const ROOT = crypto.randomUUID();
const A = crypto.randomUUID();
const B = crypto.randomUUID();
const userOf = { [A]: `${STAMP}_a`, [B]: `${STAMP}_b` } as Record<string, string>;
const sqlState = (e: unknown) => (e as { errno?: string }).errno;

d('m2m junction policies are the source collection’s (ADR 0079 d5)', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';
  const jt: Record<string, string> = {};
  const row: Record<string, string> = {};
  const tag = crypto.randomUUID();
  const tag2 = crypto.randomUUID();

  /** `fn` as a self-scope person of `unit` holding `grants` (`,coll:act,`), as a request publishes it. */
  const as = <T>(unit: string, grants: string, fn: (trx: Database) => Promise<T>) =>
    withTenantIsolation(unit, fn, {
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
    });
  const links = (unit: string, grants: string, coll: string) =>
    as(unit, grants, async (trx) =>
      Number(
        (await sql<{ n: number }>`SELECT count(*)::int AS n FROM ${sql.id(jt[coll]!)}`.execute(trx))
          .rows[0]?.n,
      ),
    );
  const read = (c: string) => `,${c}:read,`;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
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
    const title = [{ name: 'title', type: 'text' }] as never;
    await DDLManager.createCollection(db, { name: TAG, fields: title });
    await DDLManager.createCollection(db, {
      name: TREE,
      readReach: 'tree',
      writeReach: 'tree',
      fields: title,
    } as never);
    // One junction through the relation route, one through a collection created with the field.
    const res = await app.request('/api/relations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        name: `${TREE}_tags`,
        type: 'm2m',
        source_collection: TREE,
        source_field: 'tags',
        target_collection: TAG,
      }),
    });
    expect(res.status).toBe(201);
    jt[TREE] = (
      (await res.json()) as { relation: { junction_table: string } }
    ).relation.junction_table;
    await DDLManager.createCollection(db, {
      name: MEM,
      fields: [
        { name: 'title', type: 'text' },
        { name: 'tags', type: 'm2m', options: { related_collection: TAG } },
      ],
    } as never);
    jt[MEM] = String(
      (
        await db
          .selectFrom('zvd_relations')
          .select('junction_table')
          .where('source_collection', '=', MEM)
          .executeTakeFirstOrThrow()
      ).junction_table,
    );
    // Rows and links in B, written in B as the engine writes them.
    await asTenant(db, B, async (trx) => {
      await sql`INSERT INTO ${sql.id(`zvd_${TAG}`)} (id) VALUES (${tag}), (${tag2})`.execute(trx);
      for (const coll of [TREE, MEM]) {
        row[coll] = crypto.randomUUID();
        await sql`INSERT INTO ${sql.id(`zvd_${coll}`)} (id) VALUES (${row[coll]})`.execute(trx);
        await sql`INSERT INTO ${sql.id(jt[coll]!)} (${sql.id(`${coll}_id`)}, ${sql.id(`${TAG}_id`)})
                  VALUES (${row[coll]}, ${tag})`.execute(trx);
      }
    });
  }, 120_000);

  afterAll(async () => {
    if (!db) return;
    for (const c of [TREE, MEM, LONG, TAG]) await dropTestCollection(db, c).catch(() => {});
    await sql`DELETE FROM zv_tenant_users WHERE user_id LIKE ${`${STAMP}%`}`.execute(db);
    await sql`DELETE FROM "user" WHERE id LIKE ${`${STAMP}%`}`.execute(db);
    await sql`DELETE FROM zv_tenants WHERE id IN (${A}::uuid, ${B}::uuid)`.execute(db);
    await sql`DELETE FROM zv_tenants WHERE id = ${ROOT}::uuid`.execute(db);
  });

  it('a tree source: a sibling reads its links; a member source: it does not', async () => {
    expect(await links(B, read(TREE), TREE)).toBe(1);
    expect(await links(A, read(TREE), TREE)).toBe(1);
    expect(await links(B, read(MEM), MEM)).toBe(1);
    expect(await links(A, read(MEM), MEM)).toBe(0);
  });

  it('no `read` on the source: no links', async () => {
    expect(await links(B, read(TAG), MEM)).toBe(0);
    expect(await links(A, read(TAG), TREE)).toBe(0);
    expect(await links(B, `,${MEM}:create,${MEM}:update,`, MEM)).toBe(0);
  });

  it('linking and unlinking ask `update` on the source', async () => {
    // In a transaction rolled back: the answer rides on the error.
    const write = (grants: string, stmt: 'insert' | 'delete') =>
      as(B, grants, async (trx) => {
        const q =
          stmt === 'insert'
            ? sql`INSERT INTO ${sql.id(jt[MEM]!)} (${sql.id(`${MEM}_id`)}, ${sql.id(`${TAG}_id`)})
                  VALUES (${row[MEM]}, ${tag2})`
            : sql`DELETE FROM ${sql.id(jt[MEM]!)} WHERE ${sql.id(`${MEM}_id`)} = ${row[MEM]}`;
        const r = await q.execute(trx).then(
          (x) => Number(x.numAffectedRows ?? 0),
          (e) => sqlState(e),
        );
        throw Object.assign(new Error('rollback'), { r });
      }).catch((e) => (e as { r?: unknown }).r);
    // Read only: the insert is refused by the table, the delete reaches nothing.
    expect(await write(read(MEM), 'insert')).toBe('42501');
    expect(await write(read(MEM), 'delete')).toBe(0);
    expect(await write(`,${MEM}:read,${MEM}:update,`, 'insert')).toBe(1);
    expect(await write(`,${MEM}:read,${MEM}:update,`, 'delete')).toBe(1);
    expect(await links(B, read(MEM), MEM)).toBe(1);
  });

  it('a link is never moved: no tree-update policy or tenant_id trigger on a tree source’s junction', async () => {
    const r = await sql<{ n: number }>`
      SELECT (SELECT count(*) FROM pg_policies WHERE tablename = ${jt[TREE]!}
                AND policyname = 'tenant_tree_update')::int
           + (SELECT count(*) FROM pg_trigger WHERE tgrelid = ${jt[TREE]!}::regclass
                AND tgname = 'zv_tenant_id_fixed')::int AS n`.execute(db);
    expect(r.rows[0]?.n).toBe(0);
  });

  it('a reach change re-applies to the source’s junctions', async () => {
    await DDLManager.setReach(db, MEM, { readReach: 'tree' });
    expect(await links(A, read(MEM), MEM)).toBe(1);
    await DDLManager.setReach(db, MEM, { readReach: 'member' });
    expect(await links(A, read(MEM), MEM)).toBe(0);
  }, 60_000);

  it('the boot reconcile puts them back from the relation row', async () => {
    // As every engine before ADR 0079 left a junction: member read set, no
    // collection permission.
    for (const coll of [TREE, MEM]) {
      for (const p of ['zv_coll_read', 'zv_coll_create', 'zv_coll_update', 'zv_coll_delete']) {
        await sql`DROP POLICY IF EXISTS ${sql.id(p)} ON ${sql.id(jt[coll]!)}`.execute(db);
      }
    }
    await sql`ALTER POLICY tenant_isolation ON ${sql.id(jt[TREE]!)}
                USING (tenant_id = ANY ((SELECT zveltio_visible_tenants())::uuid[]))`.execute(db);
    expect(await links(A, read(TREE), TREE)).toBe(0);
    expect(await links(B, read(TAG), MEM)).toBe(1);

    await reconcileTenantRLS(db);
    expect(await links(A, read(TREE), TREE)).toBe(1);
    expect(await links(B, read(TAG), MEM)).toBe(0);
  }, 300_000);

  it('deleting a source row takes its links without `update` on it (the cascade is the key’s)', async () => {
    const left = await as(B, `,${TREE}:read,${TREE}:delete,`, async (trx) => {
      const del = await sql`DELETE FROM ${sql.id(`zvd_${TREE}`)} WHERE id = ${row[TREE]}`.execute(
        trx,
      );
      expect(Number(del.numAffectedRows)).toBe(1);
      return Number(
        (
          await sql<{ n: number }>`SELECT count(*)::int AS n FROM ${sql.id(jt[TREE]!)}
             WHERE ${sql.id(`${TREE}_id`)} = ${row[TREE]}`.execute(trx)
        ).rows[0]?.n,
      );
    });
    expect(left).toBe(0);
    const all = await asTenant(db, B, async (trx) => {
      await sql`SELECT set_config('zveltio.visible_tenants', ${B}, true)`.execute(trx);
      return (
        await sql<{ n: number }>`SELECT count(*)::int AS n FROM ${sql.id(jt[TREE]!)}`.execute(trx)
      ).rows[0]?.n;
    });
    expect(all).toBe(0);
  });

  it('refuses an m2m whose key column would pass 63 characters (422)', async () => {
    expect(LONG.length).toBe(53);
    await DDLManager.createCollection(db, {
      name: LONG,
      fields: [{ name: 'title', type: 'text' }],
    } as never);
    const res = await app.request('/api/relations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        name: `${LONG.slice(0, 40)}_rel`,
        type: 'm2m',
        source_collection: LONG,
        source_field: 'related',
        target_collection: LONG,
      }),
    });
    expect(res.status).toBe(422);
    expect(JSON.stringify(await res.json())).toContain('63-character');
    const none = await db
      .selectFrom('zvd_relations')
      .select('id')
      .where('source_collection', '=', LONG)
      .execute();
    expect(none).toEqual([]);
  });
});
