/**
 * ADR 0079 decisions 8 and 9: the junction's shape.
 *
 * Proven before the fix: a relation from a collection to itself failed 400
 * `column "<c>_id" specified more than once` (P4); a junction had no unique
 * pair, so the same link went in twice (P6); an m2m relation row stored
 * `on_delete: SET NULL` while both keys cascade (P7). Migration 148 brings the
 * existing junctions to the same shape.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { parseMigrationFile, splitSqlStatements } from '../../db/migrations/index.js';
import { DDLManager } from '../../lib/data/index.js';
import {
  asDefaultTenant,
  connectedAsSuperuser,
  createGodSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const POST = `j79_post_${SFX}`;
const TAG = `j79_tag_${SFX}`;
const BORN = `j79_born_${SFX}`;
const ROLLBACK = new Error('rollback');

const columnsOf = async (db: Database, table: string) =>
  (
    await sql<{ c: string }>`
      SELECT attname::text AS c FROM pg_attribute
       WHERE attrelid = ${table}::regclass AND attnum > 0 AND NOT attisdropped
       ORDER BY attnum`.execute(db)
  ).rows.map((r) => r.c);

/** Each index on `table`: `u ` (unique) or `- `, then its key columns. */
const indexesOf = async (db: Database, table: string) =>
  (
    await sql<{ k: string }>`
      SELECT (CASE WHEN i.indisunique THEN 'u ' ELSE '- ' END) ||
             (SELECT string_agg(a.attname, ',' ORDER BY k.n)
                FROM unnest(i.indkey) WITH ORDINALITY k(attnum, n)
                JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum) AS k
        FROM pg_index i WHERE i.indrelid = ${table}::regclass`.execute(db)
  ).rows
    .map((r) => r.k)
    .sort();

const sqlState = (e: unknown) => (e as { errno?: string }).errno;

d('m2m junction shape (ADR 0079 d8)', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';
  const post = (body: Record<string, unknown>) =>
    app.request('/api/relations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    for (const name of [POST, TAG]) {
      await DDLManager.createCollection(db, {
        name,
        fields: [{ name: 'title', type: 'text' } as never],
      });
    }
  });

  afterAll(async () => {
    for (const name of [BORN, POST, TAG]) {
      await DDLManager.dropCollection(db, name, { force: true }).catch(() => {});
    }
  });

  it('a relation from a collection to itself creates; its target column is related_<c>_id', async () => {
    const res = await post({
      name: `${POST}_related`,
      type: 'm2m',
      source_collection: POST,
      source_field: 'related',
      target_collection: POST,
    });
    expect(res.status).toBe(201);
    const { relation } = (await res.json()) as {
      relation: { junction_table: string; on_delete: string };
    };
    expect(relation.on_delete).toBe('CASCADE');
    expect(await columnsOf(db, relation.junction_table)).toEqual([
      'id',
      `${POST}_id`,
      `related_${POST}_id`,
      'created_at',
      'tenant_id',
    ]);
  });

  it('a pair is stored once: UNIQUE (source, target), no plain source index', async () => {
    const res = await post({
      name: `${POST}_tags`,
      type: 'm2m',
      source_collection: POST,
      source_field: 'tags',
      target_collection: TAG,
    });
    expect(res.status).toBe(201);
    const { relation } = (await res.json()) as {
      relation: { id: string; junction_table: string; on_delete: string };
    };
    const jt = relation.junction_table;
    expect(relation.on_delete).toBe('CASCADE');
    const indexes = await indexesOf(db, jt);
    expect(indexes).toContain(`u ${POST}_id,${TAG}_id`);
    expect(indexes).toContain(`- ${TAG}_id`);
    expect(indexes).not.toContain(`- ${POST}_id`);

    const [p, t] = [crypto.randomUUID(), crypto.randomUUID()];
    // In a unit, as the engine writes: FORCE RLS binds a non-superuser owner.
    await asDefaultTenant(db, sql`INSERT INTO ${sql.id(`zvd_${POST}`)} (id) VALUES (${p})`);
    await asDefaultTenant(db, sql`INSERT INTO ${sql.id(`zvd_${TAG}`)} (id) VALUES (${t})`);
    const link = () =>
      asDefaultTenant(
        db,
        sql`INSERT INTO ${sql.id(jt)} (${sql.id(`${POST}_id`)}, ${sql.id(`${TAG}_id`)})
            VALUES (${p}, ${t})`,
      );
    await link();
    const second = await link().then(
      () => 'inserted',
      (e) => sqlState(e),
    );
    expect(second).toBe('23505');

    // P7: an m2m stores what its keys do, whatever is sent, on create and on PATCH.
    const setNull = await post({
      name: `${POST}_more`,
      type: 'm2m',
      source_collection: POST,
      source_field: 'more',
      target_collection: TAG,
      on_delete: 'SET NULL',
    });
    expect(setNull.status).toBe(201);
    const made = (await setNull.json()) as { relation: { on_delete: string } };
    expect(made.relation.on_delete).toBe('CASCADE');
    const patch = await app.request(`/api/relations/${relation.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ on_delete: 'RESTRICT' }),
    });
    expect(patch.status).toBe(200);
    const stored = await db
      .selectFrom('zvd_relations')
      .select('on_delete')
      .where('id', '=', relation.id)
      .executeTakeFirstOrThrow();
    expect(stored.on_delete).toBe('CASCADE');
  });

  it('the table refuses an m2m row that does not record CASCADE (migration 177)', async () => {
    for (const onDelete of ['SET NULL', null]) {
      const row = sql`INSERT INTO zvd_relations
          (name, type, source_collection, source_field, target_collection, on_delete)
        VALUES ('m2m-check', 'm2m', 'a', 'b', 'c', ${onDelete})`.execute(db);
      await expect(row).rejects.toThrow(/zvd_relations_m2m_cascade/);
    }
  });

  it('a collection created with an m2m field records CASCADE', async () => {
    await DDLManager.createCollection(db, {
      name: BORN,
      fields: [{ name: 'tags', type: 'm2m', options: { related_collection: TAG } } as never],
    });
    const row = await db
      .selectFrom('zvd_relations')
      .select(['on_delete', 'junction_table'])
      .where('source_collection', '=', BORN)
      .executeTakeFirstOrThrow();
    expect(row.on_delete).toBe('CASCADE');
    expect(await indexesOf(db, String(row.junction_table))).toContain(`u ${BORN}_id,${TAG}_id`);
  });
});

/**
 * Migration 148 on a junction in the shape every engine before it made: a plain
 * index on each key, links tagged with the unit that wrote them, duplicates,
 * and a relation row saying SET NULL. Run as a table owner RLS binds (the
 * junction's own-node policies would skip a move silently, as they did in the
 * first 144): `zveltio_rls` on a superuser lane. Twice; rolled back.
 */
d('migration 148: existing junctions get the source unit, one row per pair, the unique key', () => {
  it('re-tags, dedupes keeping the oldest, builds the key, drops the source index, twice', async () => {
    const { db } = await getTestApp();
    const superuser = await connectedAsSuperuser(db);
    const [src, tgt, jt] = [
      `m148_s_${SFX}`,
      `m148_t_${SFX}`,
      `zvd_jnc_m148_s_${SFX}_m148_t_${SFX}`,
    ];
    const [A, B] = [crypto.randomUUID(), crypto.randomUUID()];
    const [s1, s2, t1, t2] = Array.from({ length: 4 }, () => crypto.randomUUID());
    type Link = { s: string; t: string; tenant: string; at: string };
    let seen: { links: Link[]; again: Link[]; indexes: string[]; onDelete: unknown } | undefined;

    const run = db.transaction().execute(async (trx) => {
      // 177's check refuses the row 148 repaired; gone with this transaction.
      await sql`ALTER TABLE zvd_relations DROP CONSTRAINT zvd_relations_m2m_cascade`.execute(trx);
      const as = (t: string) =>
        sql`SELECT set_config('zveltio.current_tenant', ${t}, true)`.execute(trx);
      for (const t of [A, B]) {
        await sql`INSERT INTO zv_tenants (id, slug, name) VALUES (${t}, ${`m148-${t}`}, ${t})`.execute(
          trx,
        );
      }
      for (const name of [src, tgt]) {
        const t = sql.id(`zvd_${name}`);
        await sql`CREATE TABLE ${t} (id uuid PRIMARY KEY, tenant_id uuid NOT NULL)`.execute(trx);
        await sql`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`.execute(trx);
        await sql`ALTER TABLE ${t} FORCE ROW LEVEL SECURITY`.execute(trx);
        await sql`CREATE POLICY tenant_isolation ON ${t}
          USING (tenant_id = ANY (zveltio_visible_tenants()))
          WITH CHECK (zveltio_tenant_write_ok(tenant_id))`.execute(trx);
      }
      const S = sql.id(`zvd_${src}`);
      const T = sql.id(`zvd_${tgt}`);
      for (const [tbl, id, t] of [
        [S, s1, A],
        [S, s2, B],
        [T, t1, A],
        [T, t2, B],
      ] as const) {
        await as(t);
        await sql`INSERT INTO ${tbl} (id, tenant_id) VALUES (${id}, ${t})`.execute(trx);
      }
      // The shape `createJunctionTable` made before ADR 0079, with the policies
      // the boot reconcile puts on it.
      const J = sql.id(jt);
      const [sc, tc] = [sql.id(`${src}_id`), sql.id(`${tgt}_id`)];
      await sql`CREATE TABLE ${J} (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          ${sc} uuid REFERENCES ${S}(id) ON DELETE CASCADE,
          ${tc} uuid REFERENCES ${T}(id) ON DELETE CASCADE,
          created_at timestamptz NOT NULL DEFAULT now(),
          tenant_id uuid NOT NULL)`.execute(trx);
      await sql`CREATE INDEX ${sql.id(`i148s_${SFX}`)} ON ${J} (${sc})`.execute(trx);
      await sql`CREATE INDEX ${sql.id(`i148t_${SFX}`)} ON ${J} (${tc})`.execute(trx);
      await sql`ALTER TABLE ${J} ENABLE ROW LEVEL SECURITY`.execute(trx);
      await sql`ALTER TABLE ${J} FORCE ROW LEVEL SECURITY`.execute(trx);
      await sql`CREATE POLICY tenant_isolation ON ${J}
        USING (tenant_id = ANY (zveltio_visible_tenants()))
        WITH CHECK (zveltio_tenant_write_ok(tenant_id))`.execute(trx);
      for (const cmd of ['UPDATE', 'DELETE']) {
        await sql`CREATE POLICY ${sql.id(`tenant_own_node_${cmd.toLowerCase()}`)} ON ${J}
          AS RESTRICTIVE FOR ${sql.raw(cmd)}
          USING (zveltio_tenant_write_ok(tenant_id)
                 OR (SELECT NULLIF(current_setting('zveltio.current_tenant', true), '') IS NULL))`.execute(
          trx,
        );
      }
      const link = async (s: string, t: string, tenant: string, at: string) => {
        await as(tenant);
        await sql`INSERT INTO ${J} (${sc}, ${tc}, tenant_id, created_at)
                  VALUES (${s}, ${t}, ${tenant}, ${at}::timestamptz)`.execute(trx);
      };
      await link(s1, t1, A, '2026-01-01'); // in its unit
      await link(s1, t1, A, '2026-01-03'); // its duplicate, newer
      await link(s2, t1, A, '2026-01-02'); // B's row, linked by A: moves to B
      await link(s2, t1, B, '2026-01-01'); // and its older twin in B: the one kept
      await link(s1, t2, B, '2026-01-01'); // A's row, linked by B: moves to A
      await sql`SELECT set_config('zveltio.current_tenant', '', true)`.execute(trx);
      await sql`INSERT INTO zvd_relations (name, type, source_collection, source_field,
                  target_collection, target_field, junction_table, on_delete)
                VALUES (${`m148_${SFX}`}, 'm2m', ${src}, 'tags', ${tgt}, 'id', ${jt}, 'SET NULL')`.execute(
        trx,
      );

      if (superuser) {
        // It runs over every junction here; the role must own each, as the engine's does.
        const all = await sql<{ jt: string }>`
          SELECT DISTINCT junction_table AS jt FROM zvd_relations
           WHERE type = 'm2m' AND to_regclass(format('public.%I', junction_table)) IS NOT NULL`.execute(
          trx,
        );
        for (const { jt: name } of all.rows) {
          await sql`ALTER TABLE ${sql.id(name)} OWNER TO zveltio_rls`.execute(trx);
        }
        await sql`GRANT SELECT, UPDATE ON zvd_relations TO zveltio_rls`.execute(trx);
        await sql`GRANT SELECT ON ${S}, ${T}, zv_tenants TO zveltio_rls`.execute(trx);
        // The owner builds the key's index in the schema, as the engine's role does.
        await sql`GRANT CREATE ON SCHEMA public TO zveltio_rls`.execute(trx);
      }
      const { up } = parseMigrationFile(
        await Bun.file(
          new URL('../../db/migrations/sql/148_junction_unique_pair.sql', import.meta.url),
        ).text(),
      );
      const migrate = async () => {
        if (superuser) await sql`SET LOCAL ROLE zveltio_rls`.execute(trx);
        for (const stmt of splitSqlStatements(up)) await sql.raw(stmt).execute(trx);
        if (superuser) await sql`RESET ROLE`.execute(trx);
      };
      // Both units published: the junction is FORCE again, and binds an owner.
      const read = async () => {
        await sql`SELECT set_config('zveltio.visible_tenants', ${`${A},${B}`}, true)`.execute(trx);
        return (
          await sql<Link>`
            SELECT ${sc}::text AS s, ${tc}::text AS t, tenant_id::text AS tenant,
                   to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS at
              FROM ${J} ORDER BY ${sc}::text COLLATE "C", ${tc}::text COLLATE "C"`.execute(trx)
        ).rows;
      };
      await migrate();
      const links = await read();
      await migrate();
      seen = {
        links,
        again: await read(),
        indexes: await indexesOf(trx, jt),
        onDelete: (
          await sql<{
            o: string;
          }>`SELECT on_delete AS o FROM zvd_relations WHERE junction_table = ${jt}`.execute(trx)
        ).rows[0]?.o,
      };
      throw ROLLBACK;
    });
    await expect(run).rejects.toBe(ROLLBACK);

    const want = [
      { s: s1, t: t1, tenant: A, at: '2026-01-01' },
      { s: s1, t: t2, tenant: A, at: '2026-01-01' },
      { s: s2, t: t1, tenant: B, at: '2026-01-01' },
    ].sort((x, y) => (x.s + x.t < y.s + y.t ? -1 : 1));
    expect(seen?.links).toEqual(want);
    expect(seen?.again).toEqual(want);
    expect(seen?.indexes).toEqual(['u id', `- ${tgt}_id`, `u ${src}_id,${tgt}_id`].sort());
    expect(seen?.onDelete).toBe('CASCADE');
  }, 60_000);
});
