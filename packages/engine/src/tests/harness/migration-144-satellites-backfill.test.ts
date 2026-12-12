/**
 * ADR 0075 decision 7. Before 143 a unit that wrote another unit's row filed
 * the revision and the comment under its own unit. Migration 144 moves them to
 * the row's unit (the writer's goes to `actor_tenant_id`), and the purge then
 * takes exactly the purged unit's rows' satellites: purging B left B's row data
 * in A-tagged revisions, and purging B erased the history of A's row B edited.
 *
 * The backfill runs as a table owner FORCE RLS binds, with the RESTRICTIVE
 * own-node policies every booted instance carries (B09): under them an UPDATE
 * that moves a row to another unit skips it without an error, which is how the
 * first version of 144 changed nothing in CI. `zveltio_rls`, made the owner of
 * both tables, on a superuser lane; the harness role itself on the owner lane.
 * In a transaction that is rolled back.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { parseMigrationFile, splitSqlStatements } from '../../db/migrations/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { purgeTenant } from '../../lib/tenancy/tenant-purge.js';
import {
  asEveryTenant,
  asTenant,
  connectedAsSuperuser,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const ROLLBACK = new Error('rollback');
const SFX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const unit = (k: string) => ({
  id: crypto.randomUUID(),
  slug: `m144-${k}-${SFX.replace('_', '-')}`,
});
const ROOT = unit('root');
const A = unit('a');
const B = unit('b');
type Unit = { id: string; slug: string };

const backfill = async (trx: Database) => {
  const { up } = parseMigrationFile(
    await Bun.file(
      new URL('../../db/migrations/sql/144_satellites_follow_row_backfill.sql', import.meta.url),
    ).text(),
  );
  for (const stmt of splitSqlStatements(up)) await sql.raw(stmt).execute(trx);
};
const SATELLITES = ['zv_revisions', 'zv_record_comments'];

d('migration 144: satellites written by another unit move to the row unit', () => {
  it('re-tags revisions and comments, deletes a purged unit’s, leaves the rest, twice', async () => {
    const { db } = await getTestApp();
    const superuser = await connectedAsSuperuser(db);
    const coll = `m144_raw_${SFX}`;
    const table = `zvd_${coll}`;
    const gone = crypto.randomUUID();
    const [rB, rA, rDel] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    type Rev = { k: string; t: string; actor: string | null };
    let after: { revs: Rev[]; again: Rev[]; comments: { k: string; t: string }[] } | undefined;
    const run = db.transaction().execute(async (trx) => {
      const as = (t: string) =>
        sql`SELECT set_config('zveltio.current_tenant', ${t}, true)`.execute(trx);
      for (const t of [A, B]) {
        await sql`INSERT INTO zv_tenants (id, slug, name) VALUES (${t.id}, ${t.slug}, ${t.slug})`.execute(
          trx,
        );
      }
      // Shaped like a collection table (tenant-manager.ts, tenant_isolation).
      await sql`CREATE TABLE ${sql.id(table)} (id uuid PRIMARY KEY, tenant_id uuid NOT NULL)`.execute(
        trx,
      );
      await sql`ALTER TABLE ${sql.id(table)} ENABLE ROW LEVEL SECURITY`.execute(trx);
      await sql`ALTER TABLE ${sql.id(table)} FORCE ROW LEVEL SECURITY`.execute(trx);
      await sql`CREATE POLICY tenant_isolation ON ${sql.id(table)}
        USING (tenant_id = ANY (zveltio_visible_tenants()))
        WITH CHECK (zveltio_tenant_write_ok(tenant_id))`.execute(trx);
      for (const [id, t] of [
        [rB, B.id],
        [rA, A.id],
      ] as const) {
        await as(t);
        await sql`INSERT INTO ${sql.id(table)} (id, tenant_id) VALUES (${id}, ${t})`.execute(trx);
      }
      // `k` names each planted row: [row unit in data]-[tag].
      const rev = async (k: string, tag: string, data: unknown, actor: string | null = null) => {
        await as(tag);
        await sql`INSERT INTO zv_revisions (collection, record_id, action, data, tenant_id, actor_tenant_id)
                  VALUES (${coll}, ${k}, 'update', ${JSON.stringify(data)}::text::jsonb, ${tag}, ${actor})`.execute(
          trx,
        );
      };
      await rev('b-by-a', A.id, { id: rB, tenant_id: B.id }); // A edited B's row
      await rev('a-by-b', B.id, { id: rA, tenant_id: A.id }); // B edited A's row
      await rev('b-own', B.id, { id: rB, tenant_id: B.id });
      await rev('b-new', B.id, { id: rB, tenant_id: B.id }, A.id); // written since 143
      await rev('gone-by-a', A.id, { id: rDel, tenant_id: gone }); // its unit was purged
      await rev('none-by-a', A.id, { id: rA }); // a table without tenant_id
      await rev('text-by-a', A.id, { id: rA, tenant_id: 'acme' });
      await as(A.id);
      await sql`INSERT INTO zv_revisions (collection, record_id, action, data, tenant_id)
                VALUES (${coll}, 'string-by-a', 'update',
                        ${JSON.stringify(JSON.stringify({ tenant_id: B.id }))}::text::jsonb, ${A.id})`.execute(
        trx,
      );
      const comment = async (k: string, tag: string, c: string, record: string) => {
        await as(tag);
        await sql`INSERT INTO zv_record_comments (collection, record_id, comment, tenant_id)
                  VALUES (${c}, ${record}, ${k}, ${tag})`.execute(trx);
      };
      await comment('rb-by-a', A.id, coll, rB);
      await comment('ra-by-b', B.id, coll, rA);
      await comment('rb-own', B.id, coll, rB);
      await comment('deleted-row', A.id, coll, rDel);
      await comment('not-a-uuid', A.id, coll, 'x');
      await comment('no-table', A.id, `m144_absent_${SFX}`, rB);

      // What the boot reconcile adds (`applyOwnNodeWrites`), whether or not it has run here.
      for (const t of SATELLITES) {
        for (const cmd of ['UPDATE', 'DELETE']) {
          const name = sql.id(`tenant_own_node_${cmd.toLowerCase()}`);
          await sql`DROP POLICY IF EXISTS ${name} ON ${sql.id(t)}`.execute(trx);
          await sql`CREATE POLICY ${name} ON ${sql.id(t)} AS RESTRICTIVE FOR ${sql.raw(cmd)}
            USING (zveltio_tenant_write_ok(tenant_id)
                   OR (SELECT NULLIF(current_setting('zveltio.current_tenant', true), '') IS NULL))`.execute(
            trx,
          );
        }
      }
      if (superuser) {
        await sql`GRANT SELECT ON ${sql.id(table)}, zv_tenants TO zveltio_rls`.execute(trx);
        for (const t of SATELLITES) {
          await sql`ALTER TABLE ${sql.id(t)} OWNER TO zveltio_rls`.execute(trx);
        }
      }
      const migrate = async () => {
        if (superuser) await sql`SET LOCAL ROLE zveltio_rls`.execute(trx);
        await backfill(trx);
        if (superuser) await sql`RESET ROLE`.execute(trx);
      };
      const read = async () => {
        await sql`SELECT set_config('zveltio.visible_tenants', ${`${A.id},${B.id},${gone}`}, true)`.execute(
          trx,
        );
        return (
          await sql<Rev>`
            SELECT record_id AS k, tenant_id::text AS t, actor_tenant_id::text AS actor
              FROM zv_revisions WHERE collection = ${coll} ORDER BY record_id`.execute(trx)
        ).rows;
      };
      await migrate();
      const revs = await read();
      await migrate();
      after = {
        revs,
        again: await read(),
        comments: (
          await sql<{ k: string; t: string }>`
            SELECT comment AS k, tenant_id::text AS t FROM zv_record_comments
             WHERE collection LIKE ${`m144_%${SFX}`} ORDER BY comment`.execute(trx)
        ).rows,
      };
      throw ROLLBACK;
    });
    await expect(run).rejects.toBe(ROLLBACK);
    expect(after?.revs).toEqual([
      { k: 'a-by-b', t: A.id, actor: B.id },
      { k: 'b-by-a', t: B.id, actor: A.id },
      { k: 'b-new', t: B.id, actor: A.id },
      { k: 'b-own', t: B.id, actor: null },
      { k: 'none-by-a', t: A.id, actor: null },
      { k: 'string-by-a', t: A.id, actor: null },
      { k: 'text-by-a', t: A.id, actor: null },
    ]);
    expect(after?.again).toEqual(after?.revs ?? []);
    expect(after?.comments).toEqual([
      { k: 'deleted-row', t: A.id },
      { k: 'no-table', t: A.id },
      { k: 'not-a-uuid', t: A.id },
      { k: 'ra-by-b', t: A.id },
      { k: 'rb-by-a', t: B.id },
      { k: 'rb-own', t: B.id },
    ]);
  }, 60_000);
});

d('purge after 144: the purged unit’s rows lose their satellites, nobody else’s do', () => {
  const REG = `m144_reg_${SFX}`;
  let app: Hono;
  let db: Database;
  let rA = '';
  let rB = '';
  const call = (cookie: string, t: Unit, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { cookie, 'x-tenant-slug': t.slug, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  // Read as the three units: B's rows stay readable after B's row in zv_tenants goes.
  const everyone = <T>(fn: (trx: Database) => Promise<T>) =>
    asTenant(db, ROOT.id, async (trx) => {
      await sql`SELECT set_config('zveltio.visible_tenants', ${`${ROOT.id},${A.id},${B.id}`}, true)`.execute(
        trx,
      );
      return fn(trx);
    });

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    await createGodSession(app, db);
    for (const t of [ROOT, A, B]) {
      await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
                VALUES (${t.id}::uuid, ${t.slug}, ${t.slug}, 'active',
                        ${t === ROOT ? null : ROOT.id}::uuid)`.execute(db);
    }
    await DDLManager.createCollection(db, {
      name: REG,
      readReach: 'tree',
      writeReach: 'tree',
      fields: [{ name: 'name', type: 'text', required: false, unique: false, indexed: false }],
    } as never);
    const grants = [{ collection: REG, actions: ['read', 'create', 'update', 'delete'] }];
    const enrol = async (t: Unit) => {
      const m = await createMemberSession(app, db, { grants });
      await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope)
                VALUES (${t.id}::uuid, ${m.userId}, 'member', 'self')`.execute(db);
      return m.cookie;
    };
    const uA = await enrol(A);
    const uB = await enrol(B);
    const create = async (cookie: string, t: Unit, name: string) => {
      const res = await call(cookie, t, 'POST', `/api/data/${REG}`, { name });
      expect(res.status).toBe(201);
      return String(((await res.json()) as { id: string }).id);
    };
    rA = await create(uA, A, 'a-row');
    rB = await create(uB, B, 'b-row');
    for (const [cookie, t, id, name] of [
      [uA, A, rB, 'b-row-by-a'],
      [uB, B, rA, 'a-row-by-b'],
    ] as const) {
      expect((await call(cookie, t, 'PATCH', `/api/data/${REG}/${id}`, { name })).status).toBe(200);
    }
    expect(
      (await call(uA, A, 'POST', `/api/revisions/record/${REG}/${rB}/comments`, { comment: 'c' }))
        .status,
    ).toBe(201);

    // Back to how the engine filed them before 143: under the writer's unit. No
    // unit may move a row under the tables' policies (that is what broke the
    // first 144), so as the owner with RLS lifted; each must move exactly one.
    const moved = await db.transaction().execute(async (trx) => {
      for (const t of SATELLITES) {
        await sql`ALTER TABLE ${sql.id(t)} NO FORCE ROW LEVEL SECURITY`.execute(trx);
      }
      const n = async (q: ReturnType<typeof sql>) => (await q.execute(trx)).rows.length;
      const out = [
        await n(sql`UPDATE zv_revisions SET tenant_id = ${A.id}, actor_tenant_id = NULL
                     WHERE record_id = ${rB} AND actor_tenant_id = ${A.id} RETURNING 1`),
        await n(sql`UPDATE zv_revisions SET tenant_id = ${B.id}, actor_tenant_id = NULL
                     WHERE record_id = ${rA} AND actor_tenant_id = ${B.id} RETURNING 1`),
        await n(sql`UPDATE zv_record_comments SET tenant_id = ${A.id}
                     WHERE record_id = ${rB} RETURNING 1`),
      ];
      for (const t of SATELLITES) {
        await sql`ALTER TABLE ${sql.id(t)} FORCE ROW LEVEL SECURITY`.execute(trx);
      }
      return out;
    });
    expect(moved).toEqual([1, 1, 1]);

    await db.transaction().execute((trx) => backfill(trx));
  }, 120_000);

  afterAll(async () => {
    if (!db) return;
    await dropTestCollection(db, REG).catch(() => {});
    const ids = [ROOT.id, A.id, B.id];
    // No unit set: the own-node DELETE policy stands aside for the engine's own work.
    await asEveryTenant(db, sql`DELETE FROM zv_revisions WHERE collection = ${REG}`).catch(
      () => {},
    );
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ANY(${ids}::uuid[])`
      .execute(db)
      .catch(() => {});
    await sql`DELETE FROM zv_tenants WHERE id = ANY(${ids}::uuid[]) AND parent_id IS NOT NULL`
      .execute(db)
      .catch(() => {});
    await sql`DELETE FROM zv_tenants WHERE id = ${ROOT.id}::uuid`.execute(db).catch(() => {});
  });

  it('purging B removes its row’s history and comments and keeps A’s row’s, B’s edit included', async () => {
    await sql`UPDATE zv_tenants SET status = 'deleted' WHERE id = ${B.id}::uuid`.execute(db);
    await purgeTenant(db, B.id, B.slug);
    const left = await everyone(async (trx) => ({
      revisions: (
        await sql<{ row: string; t: string; actor: string | null; name: string }>`
          SELECT CASE record_id WHEN ${rA} THEN 'a' ELSE 'b' END AS row, tenant_id::text AS t,
                 actor_tenant_id::text AS actor, data->>'name' AS name
            FROM zv_revisions WHERE collection = ${REG} ORDER BY created_at`.execute(trx)
      ).rows,
      comments: (
        await sql<{ n: number }>`
          SELECT count(*)::int AS n FROM zv_record_comments WHERE collection = ${REG}`.execute(trx)
      ).rows[0]?.n,
    }));
    expect(left).toEqual({
      revisions: [
        { row: 'a', t: A.id, actor: null, name: 'a-row' },
        { row: 'a', t: A.id, actor: B.id, name: 'a-row-by-b' },
      ],
      comments: 0,
    });
  });
});
