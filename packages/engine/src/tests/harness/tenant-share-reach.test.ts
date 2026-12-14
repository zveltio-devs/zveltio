/**
 * ADR 0080 slice b: a share opens the owner unit's rows of one collection to the
 * grantee unit, on the policies alone (SQL as the caller, every collection
 * grant, so only tenancy decides).
 *
 * Tree: ROOT -> {A (HR), B (Sales), C}; OTHER is a root of its own. B shares EMP
 * with A. AST is never shared. EMP has an m2m field to TAG, so it is the source
 * of a junction, which reads as EMP does (ADR 0079 d5).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import {
  applyTenantRLS,
  asIdentityOn,
  inRowUnit,
  publishEveryTenant,
  reconcileSatelliteTreeRead,
  requestShareUnits,
  shareTriggerRefusal,
  withTenantIsolation,
} from '../../lib/tenancy/index.js';
import {
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const EMP = `t80emp_${SFX}`;
const AST = `t80ast_${SFX}`;
const TAG = `t80tag_${SFX}`;
const unit = (k: string) => ({
  id: crypto.randomUUID(),
  slug: `t80-${k}-${SFX.replace('_', '-')}`,
});
const ROOT = unit('root');
const A = unit('a');
const B = unit('b');
const C = unit('c');
const OTHER = unit('other');
const D = unit('d');
const TENANTS = [ROOT, A, B, C, OTHER, D];
type Unit = { id: string; slug: string };
type Member = { cookie: string; userId: string };
const text = (name: string) => ({
  name,
  type: 'text',
  required: false,
  unique: false,
  indexed: false,
});
const MEMBER_QUAL =
  '(tenant_id = ANY (( SELECT zveltio_visible_tenants() AS zveltio_visible_tenants)::uuid[]))';
const shareQual = (c: string) =>
  `(tenant_id = ANY (( SELECT zveltio_share_tenants('${c}'::text) AS zveltio_share_tenants)::uuid[]))`;

d('a share opens one collection of the owner unit to the grantee (ADR 0080 b)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let uA: Member;
  let uB: Member;
  let uC: Member;
  let uO: Member;
  let uLapsed: Member;
  let junction = '';
  let shareId = '';
  let bEmp = '';
  let bGone = '';

  const call = (u: Member, t: Unit, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { cookie: u.cookie, 'x-tenant-slug': t.slug, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const admin = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { cookie: god, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const asUnit = <T>(u: Member | null, t: Unit, fn: (trx: Database) => Promise<T>) =>
    withTenantIsolation(
      t.id,
      fn,
      u === null
        ? undefined
        : {
            userId: u.userId,
            identity: {
              userId: u.userId,
              email: '',
              role: 'member',
              roles: ['member'],
              bypass: false,
              collectionAll: true,
              columnsAll: true,
            },
          },
    );
  /** The units whose rows of `table` the caller reads, sorted. */
  const units = async (u: Member | null, t: Unit, table: string, where = sql`true`) =>
    (
      await asUnit(u, t, (trx) =>
        sql<{ u: string }>`SELECT DISTINCT tenant_id::text AS u FROM ${sql.id(table)}
                            WHERE ${where} ORDER BY 1`.execute(trx),
      )
    ).rows.map((r) => r.u);
  const byUnit = (...us: Unit[]) => us.map((x) => x.id).sort();
  /** Rows a statement touched, or the SQLSTATE that refused it. */
  const outcome = async (u: Member, t: Unit, stmt: (trx: Database) => Promise<unknown>) => {
    try {
      const r = (await asUnit(u, t, stmt)) as { numAffectedRows?: bigint; rows?: unknown[] };
      return Number(r.numAffectedRows ?? r.rows?.length ?? 0);
    } catch (err) {
      return String((err as { errno?: string }).errno ?? (err as Error).message);
    }
  };
  const policies = async (table: string) =>
    (
      await sql<{ policyname: string; qual: string | null; with_check: string | null }>`
        SELECT policyname, qual, with_check FROM pg_policies
         WHERE tablename = ${table} AND policyname LIKE 'tenant%' ORDER BY 1`.execute(db)
    ).rows;
  const satellite = async (table: string) =>
    (
      await sql<{ n: number }>`SELECT count(*)::int AS n FROM pg_policies
                                WHERE tablename = ${table} AND policyname = 'tenant_share_read'`.execute(
        db,
      )
    ).rows[0]?.n;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    for (const t of TENANTS) {
      await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
                VALUES (${t.id}::uuid, ${t.slug}, ${t.slug}, 'active',
                        ${t === ROOT || t === OTHER ? null : ROOT.id}::uuid)`.execute(db);
    }
    await DDLManager.createCollection(db, { name: TAG, fields: [text('name')] } as never);
    await DDLManager.createCollection(db, { name: AST, fields: [text('name')] } as never);
    await DDLManager.createCollection(db, {
      name: EMP,
      fields: [
        text('name'),
        { name: 'tags', type: 'm2m', required: false, options: { related_collection: TAG } },
      ],
    } as never);
    junction = String(
      (
        await sql<{ j: string }>`SELECT junction_table AS j FROM zvd_relations
                                  WHERE source_collection = ${EMP}`.execute(db)
      ).rows[0]?.j ?? '',
    );
    const all = ['read', 'create', 'update', 'delete'];
    const grants = [
      ...[EMP, AST, TAG].map((collection) => ({ collection, actions: all })),
      { collection: 'admin', actions: ['*'] },
    ];
    const enrol = async (t: Unit, validTo?: string) => {
      const m = await createMemberSession(app, db, { grants });
      await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope, valid_from, valid_to)
                VALUES (${t.id}::uuid, ${m.userId}, 'member', 'self',
                        now() - interval '1 day', ${validTo ?? null}::timestamptz)`.execute(db);
      return m;
    };
    uA = await enrol(A);
    uB = await enrol(B);
    uC = await enrol(C);
    uO = await enrol(OTHER);
    uLapsed = await enrol(A, new Date(Date.now() - 60_000).toISOString());

    for (const [u, t] of [
      [uA, A],
      [uB, B],
      [uC, C],
      [uO, OTHER],
    ] as const) {
      const tag = await call(u, t, 'POST', `/api/data/${TAG}`, { name: `${t.slug}-tag` });
      const tagId = ((await tag.json()) as { id: string }).id;
      for (const n of ['1', '2']) {
        const r = await call(u, t, 'POST', `/api/data/${EMP}`, {
          name: `${t.slug}-emp-${n}`,
          tags: [tagId],
        });
        expect(r.status).toBe(201);
        if (t === B && n === '1') bEmp = ((await r.json()) as { id: string }).id;
        if (t === B && n === '2') bGone = ((await r.json()) as { id: string }).id;
      }
      expect((await call(u, t, 'POST', `/api/data/${AST}`, { name: `${t.slug}-ast` })).status).toBe(
        201,
      );
    }
    // B's satellites of EMP: a comment, and a sync delete (tombstone).
    const cm = await call(uB, B, 'POST', `/api/revisions/record/${EMP}/${bEmp}/comments`, {
      comment: 'b-on-emp',
    });
    expect(cm.status).toBe(201);
    expect((await call(uB, B, 'DELETE', `/api/data/${EMP}/${bGone}`)).status).toBeLessThan(300);
  }, 120_000);

  afterAll(async () => {
    if (!db) return;
    for (const c of [EMP, AST, TAG]) await dropTestCollection(db, c).catch(() => {});
    const ids = TENANTS.map((t) => t.id);
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ANY(${ids}::uuid[])`
      .execute(db)
      .catch(() => {});
    await sql`DELETE FROM zv_tenants WHERE id = ANY(${ids}::uuid[])`.execute(db).catch(() => {});
  });

  it('1. without a share every policy is the member one, and A reads its own unit only', async () => {
    expect(junction).toStartWith('zvd_jnc_');
    for (const t of [`zvd_${EMP}`, junction, `zvd_${AST}`]) {
      expect((await policies(t)).find((p) => p.policyname === 'tenant_isolation')?.qual).toBe(
        MEMBER_QUAL,
      );
    }
    expect(await units(uA, A, `zvd_${EMP}`)).toEqual([A.id]);
    expect(await units(uA, A, junction)).toEqual([A.id]);
  });

  it('2. upward and cross-tree shares are refused, and open nothing', async () => {
    const up = await admin('POST', `/api/tenants/${A.id}/shares`, {
      grantee_tenant_id: ROOT.id,
      collection: EMP,
      access: 'read',
    });
    expect(up.status).toBe(422);
    const cross = await admin('POST', `/api/tenants/${OTHER.id}/shares`, {
      grantee_tenant_id: A.id,
      collection: EMP,
      access: 'read',
    });
    expect(cross.status).toBe(422);
    expect((await policies(`zvd_${EMP}`))[0]?.qual).toBe(MEMBER_QUAL);
    expect(await units(uA, A, `zvd_${EMP}`)).toEqual([A.id]);
  });

  it('3. B shares EMP with A: A reads B rows of EMP and of its junction, nothing else', async () => {
    const res = await admin('POST', `/api/tenants/${B.id}/shares`, {
      grantee_tenant_id: A.id,
      collection: EMP,
      access: 'read',
    });
    expect(res.status).toBe(201);
    shareId = ((await res.json()) as { share: { id: string } }).share.id;

    // The first share rewrote EMP's read and its junction's; WITH CHECK and the
    // own-node policies did not move; AST is byte for byte the member policy.
    const emp = await policies(`zvd_${EMP}`);
    const ast = await policies(`zvd_${AST}`);
    expect(emp.find((p) => p.policyname === 'tenant_isolation')).toEqual({
      policyname: 'tenant_isolation',
      qual: shareQual(EMP),
      with_check: 'zveltio_tenant_write_ok(tenant_id)',
    });
    expect(emp.filter((p) => p.policyname !== 'tenant_isolation')).toEqual(
      ast.filter((p) => p.policyname !== 'tenant_isolation'),
    );
    expect(ast.find((p) => p.policyname === 'tenant_isolation')?.qual).toBe(MEMBER_QUAL);
    expect((await policies(junction)).find((p) => p.policyname === 'tenant_isolation')?.qual).toBe(
      shareQual(EMP),
    );

    expect(await units(uA, A, `zvd_${EMP}`)).toEqual(byUnit(A, B));
    expect(await units(uA, A, junction)).toEqual(byUnit(A, B));
    expect(await units(uA, A, `zvd_${AST}`)).toEqual([A.id]);
    expect(await units(uA, A, `zvd_${TAG}`)).toEqual([A.id]);
    // A request of A with no user (an API key, a job) holds the unit's share too.
    expect(await units(null, A, `zvd_${EMP}`)).toEqual(byUnit(A, B));
    // Not symmetric, not for a sibling, not across trees, not for a lapsed member.
    expect(await units(uB, B, `zvd_${EMP}`)).toEqual([B.id]);
    expect(await units(uC, C, `zvd_${EMP}`)).toEqual([C.id]);
    expect(await units(uO, OTHER, `zvd_${EMP}`)).toEqual([OTHER.id]);
    expect(await units(uLapsed, A, `zvd_${EMP}`)).toEqual([]);
  });

  it('4. the satellites of B rows of EMP follow, those of other collections do not', async () => {
    for (const t of ['zv_revisions', 'zv_record_comments', 'zv_sync_tombstones']) {
      expect(await satellite(t)).toBe(1);
    }
    const ofEmp = (c: string) => sql`collection = ${c}`;
    expect(await units(uA, A, 'zv_revisions', ofEmp(EMP))).toEqual(byUnit(A, B));
    expect(await units(uA, A, 'zv_record_comments', ofEmp(EMP))).toEqual([B.id]);
    expect(await units(uA, A, 'zv_sync_tombstones', ofEmp(`zvd_${EMP}`))).toEqual([B.id]);
    expect(await units(uA, A, 'zv_revisions', ofEmp(AST))).toEqual([A.id]);
    expect(await units(uC, C, 'zv_revisions', ofEmp(EMP))).toEqual([C.id]);
    expect(await units(uC, C, 'zv_record_comments', ofEmp(EMP))).toEqual([]);
  });

  it('5. a read share writes nothing of B', async () => {
    const own = sql`tenant_id = ${B.id}::uuid`;
    expect(
      await outcome(uA, A, (trx) =>
        sql`UPDATE ${sql.id(`zvd_${EMP}`)} SET name = 'x' WHERE ${own}`.execute(trx),
      ),
    ).toBe(0);
    expect(
      await outcome(uA, A, (trx) =>
        sql`DELETE FROM ${sql.id(`zvd_${EMP}`)} WHERE ${own}`.execute(trx),
      ),
    ).toBe(0);
    expect(
      await outcome(uA, A, (trx) => sql`DELETE FROM ${sql.id(junction)} WHERE ${own}`.execute(trx)),
    ).toBe(0);
    expect(
      await outcome(uA, A, (trx) =>
        sql`INSERT INTO ${sql.id(`zvd_${EMP}`)} (name, tenant_id) VALUES ('x', ${B.id}::uuid)`.execute(
          trx,
        ),
      ),
    ).toBe('42501');
    expect(await units(uB, B, `zvd_${EMP}`, sql`name = 'x'`)).toEqual([]);
  });

  it('6. the share sets reach the engine, and every narrower scope clears the published one', async () => {
    const seen = await asUnit(uA, A, async (trx) => {
      const guc = async () =>
        (
          await sql<{
            v: string;
          }>`SELECT current_setting('zveltio.share_tenants', true) AS v`.execute(trx)
        ).rows[0]?.v;
      return {
        published: await guc(),
        read: requestShareUnits(EMP, 'read'),
        write: requestShareUnits(EMP, 'read_write'),
        other: requestShareUnits(AST, 'read'),
        window: await inRowUnit(trx, A.id, C.id, guc),
        identity: await asIdentityOn(
          trx,
          { userId: '', email: '', role: '', roles: [], bypass: false },
          guc,
        ),
        // The request role reads no share itself: its own reach holds none.
        ownReach: (
          await sql<{ s: string | null }>`SELECT share_csv AS s
                                           FROM zveltio_tenant_reach(${uA.userId}, ${A.id})`.execute(
            trx,
          )
        ).rows[0]?.s,
        every: await (async () => {
          await publishEveryTenant(trx);
          return guc();
        })(),
      };
    });
    expect(seen).toEqual({
      published: `|${EMP}:${B.id}|`,
      read: [B.id],
      write: [],
      other: [],
      window: '',
      identity: '',
      ownReach: null,
      every: '',
    });
    expect(await outcome(uA, A, (trx) => sql`SELECT 1 FROM zv_tenant_shares`.execute(trx))).toBe(
      '42501',
    );
    // `read_write` is the engine's alone: upserted, it reaches the store, and
    // the policy (first share already written) does not change.
    const rw = await admin('POST', `/api/tenants/${B.id}/shares`, {
      grantee_tenant_id: A.id,
      collection: EMP,
      access: 'read_write',
    });
    expect(rw.status).toBe(200);
    expect(await asUnit(uA, A, async () => requestShareUnits(EMP, 'read_write'))).toEqual([B.id]);
    expect((await policies(`zvd_${EMP}`))[0]?.qual).toBe(shareQual(EMP));
  });

  it('7. the boot reconcile puts a drifted share policy back', async () => {
    await sql`ALTER POLICY tenant_isolation ON ${sql.id(`zvd_${EMP}`)}
              USING (tenant_id = ANY ((SELECT zveltio_visible_tenants())::uuid[]))`.execute(db);
    await sql`DROP POLICY tenant_share_read ON zv_revisions`.execute(db);
    expect(await units(uA, A, `zvd_${EMP}`)).toEqual([A.id]);
    await applyTenantRLS(db, `zvd_${EMP}`, { deferIndexes: true });
    await reconcileSatelliteTreeRead(db);
    expect((await policies(`zvd_${EMP}`))[0]?.qual).toBe(shareQual(EMP));
    expect(await satellite('zv_revisions')).toBe(1);
    expect(await units(uA, A, `zvd_${EMP}`)).toEqual(byUnit(A, B));
    // Compared before rewriting: a reconcile that changes nothing rewrites nothing.
    const oids = async () =>
      (
        await sql<{ oid: string }>`SELECT string_agg(oid::text, ',' ORDER BY oid) AS oid
                                    FROM pg_policy WHERE polname = 'tenant_share_read'`.execute(db)
      ).rows[0]?.oid;
    const before = await oids();
    await reconcileSatelliteTreeRead(db);
    expect(await oids()).toBe(before);
  });

  it('8. an expired share stops reaching on the next request; its policy stays', async () => {
    await sql`UPDATE zv_tenant_shares SET expires_at = now() - interval '1 second'
               WHERE id = ${shareId}::uuid`.execute(db);
    expect(await units(uA, A, `zvd_${EMP}`)).toEqual([A.id]);
    expect(await units(uA, A, junction)).toEqual([A.id]);
    expect(await units(uA, A, 'zv_record_comments', sql`collection = ${EMP}`)).toEqual([]);
    expect(await asUnit(uA, A, async () => requestShareUnits(EMP, 'read'))).toEqual([]);
    expect((await policies(`zvd_${EMP}`))[0]?.qual).toBe(shareQual(EMP));
    await sql`UPDATE zv_tenant_shares SET expires_at = now() + interval '1 day'
               WHERE id = ${shareId}::uuid`.execute(db);
    expect(await units(uA, A, `zvd_${EMP}`)).toEqual(byUnit(A, B));
  });

  it('9. removing the last share puts every policy back as it was', async () => {
    const del = await admin('DELETE', `/api/tenants/${B.id}/shares/${shareId}`);
    expect(del.status).toBe(200);
    for (const t of [`zvd_${EMP}`, junction]) {
      expect((await policies(t)).find((p) => p.policyname === 'tenant_isolation')?.qual).toBe(
        MEMBER_QUAL,
      );
    }
    for (const t of ['zv_revisions', 'zv_record_comments', 'zv_sync_tombstones']) {
      expect(await satellite(t)).toBe(0);
    }
    expect(await units(uA, A, `zvd_${EMP}`)).toEqual([A.id]);
  });

  it('10. a move that prunes the last share puts the policy back in the same commit', async () => {
    const res = await admin('POST', `/api/tenants/${B.id}/shares`, {
      grantee_tenant_id: A.id,
      collection: EMP,
      access: 'read',
    });
    expect(res.status).toBe(201);
    expect((await policies(`zvd_${EMP}`))[0]?.qual).toBe(shareQual(EMP));
    const mv = await admin('PATCH', `/api/tenants/${B.id}`, { parent_id: OTHER.id });
    expect(mv.status).toBe(200);
    expect((await policies(`zvd_${EMP}`))[0]?.qual).toBe(MEMBER_QUAL);
    expect(await satellite('zv_revisions')).toBe(0);
    expect(await units(uA, A, `zvd_${EMP}`)).toEqual([A.id]);
    await sql`UPDATE zv_tenants SET parent_id = ${ROOT.id}::uuid WHERE id = ${B.id}::uuid`.execute(
      db,
    );
  });

  it('11. the database refuses a cross-tree or upward share whoever writes it', async () => {
    const write = async (owner: Unit, grantee: Unit) => {
      try {
        await sql`INSERT INTO zv_tenant_shares (owner_tenant_id, grantee_tenant_id, collection, access)
                  VALUES (${owner.id}::uuid, ${grantee.id}::uuid, ${AST}, 'read')`.execute(db);
        return 'written';
      } catch (err) {
        return shareTriggerRefusal(err) ?? String((err as Error).message);
      }
    };
    expect(await write(OTHER, A)).toBe('cross_tree');
    expect(await write(A, ROOT)).toBe('upward');
    // Moving an existing share's grantee upward is refused the same way.
    expect(await write(A, C)).toBe('written');
    let moved = '';
    try {
      await sql`UPDATE zv_tenant_shares SET grantee_tenant_id = ${ROOT.id}::uuid
                 WHERE owner_tenant_id = ${A.id}::uuid AND collection = ${AST}`.execute(db);
    } catch (err) {
      moved = shareTriggerRefusal(err) ?? String(err);
    }
    expect(moved).toBe('upward');
    await sql`DELETE FROM zv_tenant_shares WHERE collection = ${AST}`.execute(db);
    await reconcileSatelliteTreeRead(db);
  });

  it('12. purging a unit that held the last share of a collection puts its member policy back', async () => {
    const res = await admin('POST', `/api/tenants/${D.id}/shares`, {
      grantee_tenant_id: A.id,
      collection: EMP,
      access: 'read',
    });
    expect(res.status).toBe(201);
    expect((await policies(`zvd_${EMP}`))[0]?.qual).toBe(shareQual(EMP));
    expect(await satellite('zv_revisions')).toBe(1);
    expect((await admin('DELETE', `/api/tenants/${D.id}?mode=archive`)).status).toBe(200);
    const purge = await admin('DELETE', `/api/tenants/${D.id}?mode=purge&confirm=${D.slug}`);
    expect(purge.status).toBe(200);
    for (const t of [`zvd_${EMP}`, junction]) {
      expect((await policies(t)).find((p) => p.policyname === 'tenant_isolation')?.qual).toBe(
        MEMBER_QUAL,
      );
    }
    expect(await satellite('zv_revisions')).toBe(0);
  });
});
