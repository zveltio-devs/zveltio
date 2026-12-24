/**
 * DELETE /api/tenants/:id — archive, then purge every row the tenant owns.
 *
 * Collection tables carry `tenant_id` with no foreign key to `zv_tenants`, so
 * deleting the tenant row alone left invisible orphans. The purge must reach
 * every table with the column, leave every other tenant's rows alone, and do it
 * as the production engine does: a non-superuser that FORCE RLS binds, which
 * sees only the default tenant unless a reach is published.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import { createDb, type Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { getStorage, safeLocalPath } from '../../lib/storage/index.js';
import {
  applyTenantRLS,
  createRequestScopedDb,
  DEFAULT_TENANT_ID,
  getTenantSchemaName,
  provisionEnvironment,
  purgeTenant,
  withTenantIsolation,
} from '../../lib/tenancy/index.js';
import { createRlsPolicy, deleteRlsPolicy } from '../../lib/tenancy/rls.js';
import {
  asTenant,
  connectedAsSuperuser,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = Date.now();
const OPEN_UPLOAD = `uploads/hpt/${SFX}-open`;
const COLL = `hpt_${SFX}`;
const TABLE = `zvd_${COLL}`;
// Sorts after TABLE, and references it: the first delete of TABLE hits 23503.
const REF_COLL = `hpt_${SFX}_z`;
const REF_TABLE = `zvd_${REF_COLL}`;
const OWNER = `hpt_owner_${SFX}`;

const mk = (tag: string) => ({ id: crypto.randomUUID(), slug: `hpt-${tag}-${SFX}` });
const A = mk('a'); // purged through the route
const B = mk('b'); // bystander
const P = mk('p'); // parent with a child
const Q = mk('q'); // P's child
const O = mk('o'); // purged by the non-superuser owner
// Slug extends A's: its legacy base schema `tenant_<A>_x` is spelled exactly as
// A's environment `x`. Purging A must not take it.
const X = { id: crypto.randomUUID(), slug: `${A.slug}-x` };
// The other direction: Z's legacy base schema is Y's environment `e`.
const Y = mk('y');
const Z = { id: crypto.randomUUID(), slug: `${Y.slug}-e` };
const S = mk('s'); // its rows under a `static:` row rule

d('tenant archive + purge', () => {
  let app: Hono;
  let db: Database;
  let owner: Database;
  let ownRole = false;
  let god = '';
  let userId = '';

  // Each tenant's rows written as that tenant: FORCE RLS binds the owner role.
  const seed = (tenantId: string, n: number) =>
    asTenant(db, tenantId, async (trx) => {
      await sql`
      INSERT INTO ${sql.id(TABLE)} (title, tenant_id)
      SELECT 'r' || g, ${tenantId}::uuid FROM generate_series(1, ${n}::int) g
    `.execute(trx);
      await sql`
      INSERT INTO ${sql.id(REF_TABLE)} (title, parent, tenant_id)
      SELECT 'x', id, tenant_id FROM ${sql.id(TABLE)} WHERE tenant_id = ${tenantId}::uuid LIMIT 1
    `.execute(trx);
      await sql`
      INSERT INTO zv_saved_queries (name, collection, tenant_id) VALUES ('q', ${COLL}, ${tenantId})
    `.execute(trx);
      await sql`
      INSERT INTO zv_tenant_users (tenant_id, user_id, role) VALUES (${tenantId}, ${userId}, 'member')
      ON CONFLICT DO NOTHING
    `.execute(trx);
    });

  /**
   * Rows carrying `tenantId`, per table, over EVERY table with the column — read
   * as that tenant, which sees them under RLS even once its zv_tenants row is gone.
   */
  const rowsOf = (tenantId: string) =>
    asTenant(db, tenantId, async (trx) => {
      const tables = await sql<{ t: string }>`
      SELECT table_name AS t FROM information_schema.columns
       WHERE table_schema = 'public' AND column_name = 'tenant_id' ORDER BY 1
    `.execute(trx);
      const out: Record<string, number> = {};
      for (const { t } of tables.rows) {
        const r = await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM ${sql.id(t)} WHERE tenant_id::text = ${tenantId}
      `.execute(trx);
        if (r.rows[0]?.n) out[t] = r.rows[0].n;
      }
      return out;
    });

  // What an engine before migration 043 made: a schema per environment, named
  // in its row. Purge still drops these; new environments have none.
  const legacySchema = (name: string) =>
    sql`CREATE SCHEMA IF NOT EXISTS ${sql.id(name)}`.execute(db);
  const legacyEnv = async (t: { id: string; slug: string }, env: string) => {
    const schema = `${getTenantSchemaName(t.slug)}_${env}`;
    await legacySchema(schema);
    await asTenant(db, t.id, (trx) =>
      sql`
      INSERT INTO zv_environments (tenant_id, name, slug, schema_name)
      VALUES (${t.id}, ${env}, ${env}, ${schema})
    `.execute(trx),
    );
  };
  const schemaExists = async (name: string) =>
    (
      await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = ${name}`.execute(db)
    ).rows[0]?.n === 1;

  const del = (id: string, q: string, cookie = god) =>
    app.request(`/api/tenants/${id}?${q}`, { method: 'DELETE', headers: { cookie } });

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    userId = (await createMemberSession(app, db)).userId;

    await DDLManager.createCollection(db, {
      name: COLL,
      fields: [{ name: 'title', type: 'text', required: false, unique: false, indexed: false }],
    } as never);
    await applyTenantRLS(db, TABLE);
    await DDLManager.createCollection(db, {
      name: REF_COLL,
      fields: [{ name: 'title', type: 'text', required: false, unique: false, indexed: false }],
    } as never);
    await applyTenantRLS(db, REF_TABLE);
    await sql`ALTER TABLE ${sql.id(REF_TABLE)} ADD COLUMN parent UUID REFERENCES ${sql.id(TABLE)}(id)`.execute(
      db,
    );

    for (const t of [A, B, P, O, X, Y, Z]) {
      await sql`INSERT INTO zv_tenants (id, slug, name) VALUES (${t.id}, ${t.slug}, 'hpt')`.execute(
        db,
      );
    }
    await sql`INSERT INTO zv_tenants (id, slug, name, parent_id) VALUES (${Q.id}, ${Q.slug}, 'hpt', ${P.id})`.execute(
      db,
    );
    for (const [t, n] of [
      [A, 5],
      [B, 7],
      [O, 4],
      [DEFAULT_TENANT_ID, 3],
    ] as const) {
      await seed(typeof t === 'string' ? t : t.id, n);
    }
    // A's legacy base schema and two legacy environments, one environment made
    // today (a row, no schema), and one media object.
    await legacySchema(getTenantSchemaName(A.slug));
    await legacyEnv(A, 'prod');
    await legacyEnv(A, 'x');
    await provisionEnvironment(A.id, 'dev', 'Development', false);
    // X's legacy base schema — the same name as A's `x` environment.
    await legacySchema(getTenantSchemaName(X.slug));
    await legacyEnv(Y, 'e');
    await legacySchema(getTenantSchemaName(Z.slug));
    await getStorage().put(`uploads/hpt/${SFX}.txt`, new TextEncoder().encode('a'));
    await asTenant(db, A.id, (trx) =>
      sql`
      INSERT INTO zv_media_files (filename, original_name, mimetype, storage_path, tenant_id)
      VALUES ('f', 'f', 'text/plain', ${`uploads/hpt/${SFX}.txt`}, ${A.id})
    `.execute(trx),
    );
    // An upload of A's that never finished (ADR 0083): its row is the only record of its parts.
    await getStorage().beginParts(OPEN_UPLOAD);
    await asTenant(db, A.id, (trx) =>
      sql`
      INSERT INTO zv_uploads (original_name, size, storage_path, tenant_id, expires_at)
      VALUES ('f', 9, ${OPEN_UPLOAD}, ${A.id}, now() + interval '1 day')
    `.execute(trx),
    );

    // The production shape: a plain role that FORCE RLS binds, owning the
    // collection — which the owner lane's harness connection already is.
    ownRole = await connectedAsSuperuser(db);
    if (!ownRole) {
      owner = db;
      return;
    }
    await sql.raw(`CREATE ROLE ${OWNER} LOGIN PASSWORD 'hpt' NOSUPERUSER NOBYPASSRLS`).execute(db);
    await sql.raw(`GRANT USAGE ON SCHEMA public TO ${OWNER}`).execute(db);
    await sql
      .raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${OWNER}`)
      .execute(db);
    await sql.raw(`ALTER TABLE ${TABLE} OWNER TO ${OWNER}`).execute(db);
    const url = new URL(String(process.env.TEST_DATABASE_URL || process.env.DATABASE_URL));
    url.username = OWNER;
    url.password = 'hpt';
    owner = createDb(url.toString());
  });

  afterAll(async () => {
    if (!db) return;
    if (ownRole) await owner?.destroy().catch(() => {});
    await sql
      .raw(`REASSIGN OWNED BY ${OWNER} TO CURRENT_USER`)
      .execute(db)
      .catch(() => {});
    await sql
      .raw(`DROP OWNED BY ${OWNER}`)
      .execute(db)
      .catch(() => {});
    await sql
      .raw(`DROP ROLE IF EXISTS ${OWNER}`)
      .execute(db)
      .catch(() => {});
    await dropTestCollection(db, REF_COLL).catch(() => {});
    await dropTestCollection(db, COLL).catch(() => {});
    for (const t of [X, Z]) {
      await sql`DROP SCHEMA IF EXISTS ${sql.id(getTenantSchemaName(t.slug))} CASCADE`
        .execute(db)
        .catch(() => {});
    }
    const ids = [A, B, P, Q, O, X, Y, Z, S].map((t) => t.id);
    for (const id of ids) {
      await asTenant(db, id, async (trx) => {
        await sql`DELETE FROM zv_saved_queries WHERE tenant_id = ${id}`.execute(trx);
        await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ${id}`.execute(trx);
      }).catch(() => {});
    }
    await sql`DELETE FROM zv_tenants WHERE id = ${Q.id}`.execute(db).catch(() => {});
    await sql`DELETE FROM zv_tenants WHERE id = ANY (${ids})`.execute(db).catch(() => {});
  });

  it('refuses anyone but god — an instance admin included', async () => {
    const admin = await createMemberSession(app, db, {
      grants: [{ collection: 'admin', actions: ['*'] }],
    });
    // The gate the other tenant routes use lets this user through.
    expect((await app.request('/api/tenants', { headers: { cookie: admin.cookie } })).status).toBe(
      200,
    );
    const res = await del(A.id, 'mode=archive', admin.cookie);
    expect(res.status).toBe(403);
    const t = await sql<{
      status: string;
    }>`SELECT status FROM zv_tenants WHERE id = ${A.id}`.execute(db);
    expect(t.rows[0]?.status).toBe('active');
  }, 60_000);

  it('never archives or purges the default tenant', async () => {
    expect((await del(DEFAULT_TENANT_ID, 'mode=archive')).status).toBe(409);
    expect((await del(DEFAULT_TENANT_ID, 'mode=purge&confirm=default')).status).toBe(409);
  }, 60_000);

  it('refuses to purge a tenant that was not archived first', async () => {
    const before = await rowsOf(A.id);
    const res = await del(A.id, `mode=purge&confirm=${A.slug}`);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { detail: string }).detail).toMatch(/archive it first/i);
    expect(await rowsOf(A.id)).toEqual(before);
  }, 60_000);

  it('archive blocks access, keeps the data, and is idempotent', async () => {
    const before = await rowsOf(A.id);
    expect(
      (await app.request('/api/health', { headers: { 'x-tenant-slug': A.slug } })).status,
    ).toBe(200);
    for (let i = 0; i < 2; i++) {
      const res = await del(A.id, 'mode=archive');
      expect(res.status).toBe(200);
      expect(((await res.json()) as { tenant: { status: string } }).tenant.status).toBe('deleted');
    }
    const blocked = await app.request('/api/me', {
      headers: { cookie: god, 'x-tenant-slug': A.slug },
    });
    expect(blocked.status).not.toBe(200);
    expect([403, 404]).toContain(blocked.status);
    // Every row kept; the tenant's trail and its hash chain gain the two archive events.
    const after = await rowsOf(A.id);
    const trail = { zv_audit_log: 0, zv_audit_chain: 0 };
    expect({ ...after, ...trail }).toEqual({ ...before, ...trail });
    expect(after.zv_audit_log ?? 0).toBe((before.zv_audit_log ?? 0) + 2);
    expect(after.zv_audit_chain ?? 0).toBe((before.zv_audit_chain ?? 0) + 2);
  }, 60_000);

  it('refuses a purge whose confirm is not the slug', async () => {
    const before = await rowsOf(A.id);
    expect((await del(A.id, 'mode=purge&confirm=wrong')).status).toBe(400);
    expect((await del(A.id, 'mode=purge')).status).toBe(400);
    expect(await rowsOf(A.id)).toEqual(before);
  }, 60_000);

  it('archives a parent without touching its child, and refuses to purge it', async () => {
    const res = await del(P.id, 'mode=archive');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { child_tenants: { slug: string; status: string }[] };
    expect(body.child_tenants).toEqual([{ id: Q.id, slug: Q.slug, status: 'active' }] as never);
    const purge = await del(P.id, `mode=purge&confirm=${P.slug}`);
    expect(purge.status).toBe(409);
    expect(((await purge.json()) as { detail: string }).detail).toContain(Q.slug);
    const left = await sql<{
      n: number;
    }>`SELECT count(*)::int AS n FROM zv_tenants WHERE id = ${P.id}`.execute(db);
    expect(left.rows[0]?.n).toBe(1);
  }, 60_000);

  it('refuses when another tenant’s row points at one of the target’s rows', async () => {
    const before = await rowsOf(A.id);
    // Written as B, reading A's row: B's write, A's row published for the read.
    const x = await asTenant(db, B.id, async (trx) => {
      await sql`SELECT set_config('zveltio.visible_tenants', ${`${A.id},${B.id}`}, true)`.execute(
        trx,
      );
      return sql<{ id: string }>`
      INSERT INTO ${sql.id(REF_TABLE)} (title, parent, tenant_id)
      SELECT 'cross', id, ${B.id}::uuid FROM ${sql.id(TABLE)} WHERE tenant_id = ${A.id}::uuid LIMIT 1
      RETURNING id
    `.execute(trx);
    });
    const res = await del(A.id, `mode=purge&confirm=${A.slug}`);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { detail: string }).detail).toContain(REF_TABLE);
    expect(await rowsOf(A.id)).toEqual(before);
    await asTenant(db, B.id, (trx) =>
      sql`DELETE FROM ${sql.id(REF_TABLE)} WHERE id = ${x.rows[0]?.id}`.execute(trx),
    );
  }, 60_000);

  it('purges every row of the target and nothing of anyone else', async () => {
    const others = {
      b: await rowsOf(B.id),
      def: await rowsOf(DEFAULT_TENANT_ID),
      o: await rowsOf(O.id),
    };
    const envSchema = `tenant_${A.slug.replace(/-/g, '_')}_prod`;
    const { zv_audit_log: trail, zv_audit_chain: chain } = await rowsOf(A.id);
    expect(trail).toBeGreaterThan(0);

    const res = await del(A.id, `mode=purge&confirm=${A.slug}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      deleted: Record<string, number>;
      files: { deleted: number; failed: string[] };
      dropped_schemas: string[];
    };
    expect(body.deleted[TABLE]).toBe(5);
    expect(body.deleted[REF_TABLE]).toBe(1);
    expect(body.deleted.zv_media_files).toBe(1);
    expect(body.deleted.zv_environments).toBe(3);
    expect(body.deleted.zv_uploads).toBe(1);
    expect(body.files).toEqual({ deleted: 2, failed: [] });
    expect(await Bun.file(`${safeLocalPath(OPEN_UPLOAD)}.parts`).exists()).toBe(false);
    expect(body.dropped_schemas.sort()).toEqual([getTenantSchemaName(A.slug), envSchema].sort());
    // A's `x` environment schema is X's legacy base too: X's, so it stays.
    const kept = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = ${getTenantSchemaName(X.slug)}
    `.execute(db);
    expect(kept.rows[0]?.n).toBe(1);

    // Every row but the audit trail and its hash chain, which are append-only
    // (ADR 0060): retention takes the trail.
    expect(body.deleted.zv_audit_log).toBeUndefined();
    expect(body.deleted.zv_audit_chain).toBeUndefined();
    expect(await rowsOf(A.id)).toEqual({ zv_audit_log: trail, zv_audit_chain: chain });
    const gone = await sql<{
      n: number;
    }>`SELECT count(*)::int AS n FROM zv_tenants WHERE id = ${A.id}`.execute(db);
    expect(gone.rows[0]?.n).toBe(0);
    const schemas = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = ANY (${body.dropped_schemas})
    `.execute(db);
    expect(schemas.rows[0]?.n).toBe(0);
    expect(await getStorage().get(`uploads/hpt/${SFX}.txt`)).toBeNull();
    expect(await rowsOf(B.id)).toEqual(others.b);
    expect(await rowsOf(DEFAULT_TENANT_ID)).toEqual(others.def);
    expect(await rowsOf(O.id)).toEqual(others.o);

    // A's own trail or the instance's: A is published, no tenant is running.
    const audit = await db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('zveltio.visible_tenants', ${A.id}, true)`.execute(trx);
      return sql<{ m: { deleted: Record<string, number> } }>`
      SELECT metadata AS m FROM zv_audit_log
       WHERE event_type = 'tenant.purged' AND resource_id = ${A.id}
    `.execute(trx);
    });
    expect(audit.rows[0]?.m.deleted[TABLE]).toBe(5);
  }, 60_000);

  it('never drops a schema another tenant’s environment names', async () => {
    await sql`UPDATE zv_tenants SET status = 'deleted' WHERE id = ${Z.id}`.execute(db);
    const result = await purgeTenant(db, Z.id, Z.slug);
    // Z's legacy base name is Y's environment `e`: Y's, so it stays.
    expect(result.droppedSchemas).toEqual([]);
    expect(await schemaExists(getTenantSchemaName(Z.slug))).toBe(true);
    const env = await asTenant(db, Y.id, (trx) =>
      sql<{ s: string | null }>`
      SELECT schema_name AS s FROM zv_environments WHERE tenant_id = ${Y.id}`.execute(trx),
    );
    expect(env.rows).toEqual([{ s: getTenantSchemaName(Z.slug) }]);
  }, 60_000);

  it('reaches every tenant’s rows as a NOSUPERUSER NOBYPASSRLS role under FORCE RLS', async () => {
    // Without a published reach this role reads the default tenant only.
    const blind = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM ${sql.id(TABLE)} WHERE tenant_id = ${O.id}::uuid
    `.execute(owner);
    expect(blind.rows[0]?.n).toBe(0);

    await sql`UPDATE zv_tenants SET status = 'deleted' WHERE id = ${O.id}`.execute(db);

    // The reference check must see the OTHER tenant's row, which this role
    // cannot either unless every tenant is published.
    const x = await asTenant(db, B.id, async (trx) => {
      await sql`SELECT set_config('zveltio.visible_tenants', ${`${O.id},${B.id}`}, true)`.execute(
        trx,
      );
      return sql<{ id: string }>`
      INSERT INTO ${sql.id(REF_TABLE)} (title, parent, tenant_id)
      SELECT 'cross', id, ${B.id}::uuid FROM ${sql.id(TABLE)} WHERE tenant_id = ${O.id}::uuid LIMIT 1
      RETURNING id
    `.execute(trx);
    });
    expect(x.rows).toHaveLength(1);
    await expect(purgeTenant(owner, O.id, O.slug)).rejects.toThrow(/other tenants/);
    await asTenant(db, B.id, (trx) =>
      sql`DELETE FROM ${sql.id(REF_TABLE)} WHERE id = ${x.rows[0]?.id}`.execute(trx),
    );

    // After the cleanup above, which leaves B a sync tombstone of its own.
    const others = { b: await rowsOf(B.id), def: await rowsOf(DEFAULT_TENANT_ID) };
    const result = await purgeTenant(owner, O.id, O.slug);

    expect(result.deleted[TABLE]).toBe(4);
    expect(result.deleted[REF_TABLE]).toBe(1);
    expect(result.deleted.zv_saved_queries).toBe(1);
    expect(await rowsOf(O.id)).toEqual({});
    expect(await rowsOf(B.id)).toEqual(others.b);
    expect(await rowsOf(DEFAULT_TENANT_ID)).toEqual(others.def);
  }, 60_000);

  it('purges the rows a `static:` and a per-actor row rule cover: its own work is no caller (ADR 0037, 0040)', async () => {
    await sql`INSERT INTO zv_tenants (id, slug, name) VALUES (${S.id}, ${S.slug}, 'hpt')`.execute(
      db,
    );
    await seed(S.id, 3);
    // A `static:` rule binds where there is no actor, so `r2` and `r3` are rows
    // no caller may delete. The purge has no actor and the exemption: decision 3.
    const rule = await createRlsPolicy({
      collection: COLL,
      role: '*',
      filter_field: 'title',
      filter_op: 'eq',
      filter_value_source: 'static:r1',
    });
    // A per-actor rule keeps every row (none has an author) from every actor,
    // extension work with no caller included (ADR 0040) — not from the purge.
    const own = await createRlsPolicy({
      collection: COLL,
      role: '*',
      filter_field: 'created_by',
      filter_op: 'eq',
      filter_value_source: 'user_id',
    });
    try {
      await sql`UPDATE zv_tenants SET status = 'deleted' WHERE id = ${S.id}`.execute(db);
      const result = await purgeTenant(owner, S.id, S.slug);
      expect(result.deleted[TABLE]).toBe(3);
      const left = await db.transaction().execute(async (trx) => {
        await sql`SELECT set_config('zveltio.visible_tenants', ${S.id}, true),
                         set_config('zveltio.rls_bypass', 'on', true)`.execute(trx);
        return sql<{ n: number }>`
          SELECT count(*)::int AS n FROM ${sql.id(TABLE)} WHERE tenant_id = ${S.id}::uuid
        `.execute(trx);
      });
      expect(left.rows[0]?.n).toBe(0);
    } finally {
      await deleteRlsPolicy(own.id);
      await deleteRlsPolicy(rule.id);
    }
  }, 60_000);

  it('refuses to run inside a request transaction, where its settings would outlive it', async () => {
    // `/api/tenants` opens no request transaction (TXN_SKIP_PREFIXES). Were the
    // purge joined to one, its set_config(…, true) — every tenant's reach,
    // rls_bypass=on — would last the rest of the request, and the media objects
    // the route deletes on return could outlive a rollback of their rows.
    const R = mk('r');
    await sql`INSERT INTO zv_tenants (id, slug, name, status) VALUES (${R.id}, ${R.slug}, 'hpt', 'deleted')`.execute(
      db,
    );
    try {
      const seen = await withTenantIsolation(DEFAULT_TENANT_ID, async (trx) => {
        const outcome = await purgeTenant(createRequestScopedDb(db), R.id, R.slug).then(
          () => 'purged',
          (e: Error) => e.message,
        );
        const s = await sql<{ bypass: string | null; tenant: string | null }>`
          SELECT current_setting('zveltio.rls_bypass', true) AS bypass,
                 current_setting('zveltio.current_tenant', true) AS tenant
        `.execute(trx);
        return { outcome, ...s.rows[0] };
      });
      expect(seen).toEqual({
        outcome: 'purgeTenant must not run inside a request transaction',
        bypass: 'off',
        tenant: DEFAULT_TENANT_ID,
      });
      const kept = await sql`SELECT 1 FROM zv_tenants WHERE id = ${R.id}`.execute(db);
      expect(kept.rows.length).toBe(1);
    } finally {
      await sql`DELETE FROM zv_tenants WHERE id = ${R.id}`.execute(db);
    }
  }, 60_000);
});
