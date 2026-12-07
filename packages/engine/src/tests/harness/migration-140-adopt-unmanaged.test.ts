/**
 * Migration 140 (ADR 0054 slice 4) adopts each unmanaged collection in place.
 *
 * Planted exactly as `developer/byod` 2.x left one (`introspectSchema`, deleted
 * with this migration): a registry row with `is_managed = false` and a
 * `security_invoker` view `public.zvd_<name>` over the operator's table. Before
 * 140 such a collection had no `tenant_id`, no engine trigger and no policy: the
 * view served the source to every tenant.
 *
 * After 140 and the boot reconcile, the adopted table must be the table a
 * collection created in Studio with the same fields is (ADR 0054 verify-first 8:
 * "any difference is a defect"), its rows copied, and the data API must serve
 * and write it as any other collection.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { sql } from 'kysely';
import type { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import { parseMigrationFile } from '../../db/migrations/index.js';
import { toJsonb } from '../../lib/jsonb.js';
import { DDLManager, reconcileColumnGuards, reconcileSealedColumns } from '../../lib/data/index.js';
import { resolveExtensionsBase } from '../../lib/extensions/index.js';
import {
  DEFAULT_TENANT_ID,
  reconcileDefaultGrants,
  reconcileRowRulePolicies,
  reconcileTenantIndexes,
  reconcileTenantRLS,
} from '../../lib/tenancy/index.js';
import {
  asDefaultTenant,
  catalogState,
  createGodSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = Date.now();
const SRC = `m140_src_${STAMP}`;
const NAME = `m140_${STAMP}`;
const UUIDS = `m140u_${STAMP}`;
const TWIN = `m140n_${STAMP}`;
const ROLLBACK = new Error('rollback');

const up = async () =>
  parseMigrationFile(
    await Bun.file(
      new URL('../../db/migrations/sql/140_adopt_unmanaged_collections.sql', import.meta.url),
    ).text(),
  ).up;

/** What byod 2.x wrote for a source column (`introspection.ts`, as it was). */
const field = (name: string, type: string, required = false) => ({
  name,
  type,
  required,
  unique: false,
  indexed: false,
  label: name.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
});

/** The unmanaged collection byod 2.x registered over `SRC.<table>`. */
async function plantUnmanaged(trx: Database, name: string, table: string, fields: object[]) {
  const view = sql.id('public', `zvd_${name}`);
  await sql`CREATE VIEW ${view} WITH (security_invoker = true)
            AS SELECT * FROM ${sql.id(SRC, table)}`.execute(trx);
  await sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ${view} TO zveltio_rls`.execute(trx);
  await sql`INSERT INTO zvd_collections (name, display_name, fields, is_managed, source_type)
            VALUES (${name}, ${name}, ${toJsonb(fields)}, false, 'table')`.execute(trx);
}

/** The migration, in `trx`, with the constraint it adds taken off first so a row can be planted. */
async function runUp(trx: Database, plant: (trx: Database) => Promise<void>) {
  await sql`ALTER TABLE zvd_collections DROP CONSTRAINT zvd_collections_managed_only`.execute(trx);
  await plant(trx);
  await sql.raw(await up()).execute(trx);
}

/** What `index.ts` runs after the migrations, in its order, for every collection. */
async function bootReconcile(db: Database) {
  await DDLManager.reconcileSearchTriggers(db);
  await reconcileTenantRLS(db);
  await reconcileDefaultGrants(db, resolveExtensionsBase());
  await reconcileRowRulePolicies(db);
  await reconcileColumnGuards(db);
  await reconcileSealedColumns(db);
  await reconcileTenantIndexes(db);
  DDLManager.invalidateCache();
}

d('migration 140: an unmanaged collection is adopted in place', () => {
  let app: Hono;
  let db: Database;
  let god: string;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    for (const q of [
      `CREATE SCHEMA ${SRC}`,
      `CREATE TABLE ${SRC}.customers (id serial PRIMARY KEY, name text NOT NULL, balance numeric(12,2),
         seen_at timestamp, meta jsonb, tags text[], created_at timestamptz)`,
      `INSERT INTO ${SRC}.customers (name, balance, seen_at, meta, tags, created_at) VALUES
         ('Ana', 12345678.91, '2026-01-01 10:00:00', '{"a":1}', '{x,y}', '2020-05-05T00:00:00Z'),
         ('Bob', NULL, NULL, NULL, NULL, NULL)`,
      `CREATE TABLE ${SRC}.devices (id uuid PRIMARY KEY, label text)`,
      `INSERT INTO ${SRC}.devices VALUES ('11111111-1111-4111-8111-111111111111', 'phone')`,
      `GRANT USAGE ON SCHEMA ${SRC} TO zveltio_rls`,
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${SRC} TO zveltio_rls`,
    ]) {
      await sql.raw(q).execute(db);
    }
  }, 120_000);

  afterAll(async () => {
    for (const c of [NAME, UUIDS, TWIN, `${NAME}_ask`]) await dropTestCollection(db, c);
    await sql.raw(`DROP SCHEMA IF EXISTS ${SRC} CASCADE`).execute(db);
    DDLManager.invalidateCache();
  });

  it('copies the rows into a managed table equal to a native one, and leaves the source', async () => {
    await db.transaction().execute((trx) =>
      runUp(trx, async (t) => {
        await plantUnmanaged(t, NAME, 'customers', [
          field('id', 'number'),
          field('name', 'text', true),
          field('balance', 'number'),
          field('seen_at', 'datetime'),
          field('meta', 'json'),
          field('tags', 'text'),
          field('created_at', 'datetime'),
        ]);
        await plantUnmanaged(t, UUIDS, 'devices', [
          field('id', 'uuid', true),
          field('label', 'text'),
        ]);
      }),
    );
    await bootReconcile(db);

    const meta = await sql<{ is_managed: boolean; fields: { name: string; type: string }[] }>`
      SELECT is_managed, fields FROM zvd_collections WHERE name = ${NAME}`.execute(db);
    expect(meta.rows[0]!.is_managed).toBe(true);
    // System-named columns are kept under `source_`, nothing dropped.
    expect(meta.rows[0]!.fields.map((f) => `${f.name}:${f.type}`)).toEqual([
      'source_id:number',
      'name:text',
      'balance:number',
      'seen_at:datetime',
      'meta:json',
      'tags:text',
      'source_created_at:datetime',
    ]);

    const rows = await asDefaultTenant(db, (trx) =>
      sql<Record<string, unknown>>`
        SELECT tenant_id::text, source_id::int, name, balance::text, seen_at, meta, tags,
               source_created_at FROM ${sql.id(`zvd_${NAME}`)} ORDER BY source_id`.execute(trx),
    );
    expect(rows.rows).toEqual([
      {
        tenant_id: DEFAULT_TENANT_ID,
        source_id: 1,
        name: 'Ana',
        balance: '12345678.91',
        seen_at: new Date('2026-01-01T10:00:00Z'),
        meta: { a: 1 },
        tags: '{x,y}',
        source_created_at: new Date('2020-05-05T00:00:00Z'),
      },
      {
        tenant_id: DEFAULT_TENANT_ID,
        source_id: 2,
        name: 'Bob',
        balance: null,
        seen_at: null,
        meta: null,
        tags: null,
        source_created_at: null,
      },
    ]);
    // A unique, never-NULL uuid id stays the row id.
    const device = await asDefaultTenant(db, (trx) =>
      sql<{ id: string }>`SELECT id::text FROM ${sql.id(`zvd_${UUIDS}`)}`.execute(trx),
    );
    expect(device.rows).toEqual([{ id: '11111111-1111-4111-8111-111111111111' }]);
    // The operator's table is not touched.
    const src = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM ${sql.id(SRC, 'customers')}`.execute(db);
    expect(src.rows[0]!.n).toBe(2);

    // Verify-first 8: the same fields, created in Studio, give the same catalog.
    await DDLManager.createCollection(db, { name: TWIN, fields: meta.rows[0]!.fields } as never);
    const same = (lines: string[], from: string) =>
      lines
        .filter((l) => !l.startsWith('17 planner stats'))
        // Some PostgreSQL builds (CI's) stamp each column with a per-table
        // `pg_attver` option: equal before and after on one table, never
        // between two tables, so it says nothing about the adoption.
        .map((l) => l.replaceAll(from, NAME).replace(/pg_attver=\d+/g, 'pg_attver=*'));
    expect(same(await catalogState(db, `zvd_${NAME}`), NAME)).toEqual(
      same(await catalogState(db, `zvd_${TWIN}`), TWIN),
    );
  }, 180_000);

  it('serves and writes the adopted collection through the data API', async () => {
    const headers = { 'Content-Type': 'application/json', cookie: god };
    const list = await app.request(`/api/data/${NAME}?sort=source_id&order=asc`, { headers });
    expect(list.status).toBe(200);
    const { records } = (await list.json()) as { records: { name: string }[] };
    expect(records.map((r) => r.name)).toEqual(['Ana', 'Bob']);

    const created = await app.request(`/api/data/${NAME}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Cid' }),
    });
    expect(created.status).toBe(201);
    const row = (await created.json()) as { id: string; updated_at: string };
    await Bun.sleep(5);
    const patched = await app.request(`/api/data/${NAME}/${row.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ name: 'Cid 2' }),
    });
    expect(patched.status).toBe(200);
    const after = (await patched.json()) as { name: string; updated_at: string };
    expect(after.name).toBe('Cid 2');
    // The updated_at trigger the migration created.
    expect(new Date(after.updated_at) > new Date(row.updated_at)).toBe(true);
  }, 60_000);

  it('refuses, changing nothing, what it cannot adopt exactly, naming each', async () => {
    const message = await db
      .transaction()
      .execute(async (trx) => {
        await runUp(trx, async (t) => {
          // An import before beta.102 made no view: it never served a row.
          await sql`INSERT INTO zvd_collections (name, display_name, fields, is_managed)
                    VALUES (${`${NAME}_noview`}, 'x', '[]'::jsonb, false)`.execute(t);
          await sql.raw(`CREATE TABLE ${SRC}."Odd" ("Bad Col" text)`).execute(t);
          await sql
            .raw(`CREATE VIEW public.zvd_${NAME}_odd AS SELECT * FROM ${SRC}."Odd"`)
            .execute(t);
          await sql`INSERT INTO zvd_collections (name, display_name, fields, is_managed)
                    VALUES (${`${NAME}_odd`}, 'x', '[]'::jsonb, false)`.execute(t);
        });
        throw ROLLBACK;
      })
      .then(
        () => 'adopted',
        (e: Error) => (e === ROLLBACK ? 'adopted' : e.message),
      );
    expect(message).toContain('nothing was changed');
    expect(message).toContain(`${NAME}_noview: public.zvd_${NAME}_noview is not the view`);
    expect(message).toContain(`${NAME}_odd: column "Bad Col" is not a field name`);
    expect(message).toContain('zveltio adopt');
  }, 60_000);

  it('refuses an unmanaged registry row from now on', async () => {
    const errno = await sql`INSERT INTO zvd_collections (name, display_name, fields, is_managed)
                            VALUES (${`${NAME}_late`}, 'x', '[]'::jsonb, false)`
      .execute(db)
      .then(
        () => 'inserted',
        (e: { errno?: string }) => e.errno,
      );
    expect(errno).toBe('23514');
  });

  /** Runs `body` in a transaction that is always rolled back; answers its value or the error's message. */
  const inRollback = async <T>(body: (trx: Database) => Promise<T>): Promise<T | string> => {
    let out: T | undefined;
    const msg = await db
      .transaction()
      .execute(async (trx) => {
        out = await body(trx);
        throw ROLLBACK;
      })
      .then(
        () => '',
        (e: unknown) => (e === ROLLBACK ? '' : `${(e as Error)?.message || String(e)}`),
      );
    if (msg !== '') return msg;
    if (out === undefined) return 'rolled back before the body answered';
    return out;
  };

  it('reads a zone-less datetime as UTC whatever the session TimeZone', async () => {
    const at = await inRollback(async (trx) => {
      await sql.raw(`CREATE TABLE ${SRC}.tz (stamp text, day date)`).execute(trx);
      await sql
        .raw(`INSERT INTO ${SRC}.tz VALUES ('2026-01-01 10:00:00', '2026-03-01')`)
        .execute(trx);
      await sql`SET LOCAL TimeZone = 'America/New_York'`.execute(trx);
      await runUp(trx, (t) =>
        plantUnmanaged(t, `${NAME}_tz`, 'tz', [
          field('stamp', 'datetime'),
          field('day', 'datetime'),
        ]),
      );
      // The adopted table is FORCE RLS with no policy until the boot reconcile
      // (fail-closed): a non-superuser owner reads nothing. Lift FORCE inside
      // this rolled-back transaction so the owner reads what was copied.
      await sql.raw(`ALTER TABLE zvd_${NAME}_tz NO FORCE ROW LEVEL SECURITY`).execute(trx);
      const r = await sql<{ stamp: string; day: string }>`
        SELECT to_char(stamp AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS stamp,
               to_char(day AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS day
          FROM ${sql.id(`zvd_${NAME}_tz`)}`.execute(trx);
      return r.rows[0];
    });
    expect(at).toEqual({ stamp: '2026-01-01 10:00', day: '2026-03-01 00:00' });
  }, 60_000);

  it('refuses a source under row-level security at any depth below the view', async () => {
    // Run as a role RLS binds (the documented NOSUPERUSER NOBYPASSRLS owner is
    // one): through two invoker views it would copy only the rows the policy shows.
    const message = await inRollback(async (trx) => {
      for (const q of [
        `CREATE TABLE ${SRC}.secret (v text)`,
        `INSERT INTO ${SRC}.secret VALUES ('shown'), ('hidden')`,
        `ALTER TABLE ${SRC}.secret ENABLE ROW LEVEL SECURITY`,
        `CREATE POLICY only_shown ON ${SRC}.secret USING (v = 'shown')`,
        `CREATE VIEW ${SRC}.inner_v WITH (security_invoker = true) AS SELECT * FROM ${SRC}.secret`,
        `GRANT SELECT ON ${SRC}.secret, ${SRC}.inner_v TO zveltio_rls`,
      ]) {
        await sql.raw(q).execute(trx);
      }
      await sql`ALTER TABLE zvd_collections DROP CONSTRAINT zvd_collections_managed_only`.execute(
        trx,
      );
      await plantUnmanaged(trx, `${NAME}_deep`, 'inner_v', [field('v', 'text')]);
      await sql`SET LOCAL ROLE zveltio_rls`.execute(trx);
      await sql.raw(await up()).execute(trx);
      return 'passed';
    });
    expect(message).toContain(`${NAME}_deep: ${SRC}.secret has row-level security`);
  }, 60_000);

  it('holds the source against writes from its first check to the commit', async () => {
    const locks = await inRollback(async (trx) => {
      await runUp(trx, (t) =>
        plantUnmanaged(t, `${NAME}_lock`, 'devices', [field('label', 'text')]),
      );
      // Another connection: what this transaction holds on the operator's table.
      const r = await sql<{ mode: string }>`
        SELECT mode FROM pg_locks
         WHERE relation = ${`${SRC}.devices`}::regclass AND granted`.execute(db);
      return r.rows.map((x) => x.mode).sort();
    });
    expect(locks).toContain('ShareLock');
  }, 60_000);

  it('changes nothing on an instance with no unmanaged collection', async () => {
    const state = (h: Database) =>
      sql<{ s: string }>`
        SELECT md5(string_agg(name || fields::text || updated_at::text || is_managed::text, ','
                              ORDER BY name)) AS s
          FROM zvd_collections`
        .execute(h)
        .then((r) => r.rows[0]!.s);
    const result = await inRollback(async (trx) => {
      const before = await state(trx);
      await runUp(trx, async () => {});
      const kept = await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM pg_constraint
         WHERE conname = 'zvd_collections_managed_only'`.execute(trx);
      return { same: (await state(trx)) === before, constraint: kept.rows[0]!.n };
    });
    expect(result).toEqual({ same: true, constraint: 1 });
  }, 60_000);

  it('refuses a collection definition that asks to be unmanaged, rather than dropping the key', async () => {
    for (const ask of [{ isManaged: false }, { is_managed: false }]) {
      const res = await app.request('/api/collections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: god },
        body: JSON.stringify({ name: `${NAME}_ask`, fields: [field('title', 'text')], ...ask }),
      });
      expect(res.status).toBe(400);
    }
  });
});
