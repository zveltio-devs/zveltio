/**
 * Per-tenant validation rules, tighten-only (migration 092), through
 * `/api/validation` — the one writer since developer/validation was retired.
 *
 * A rule with `tenant_id` NULL binds every tenant; a rule with a tenant id binds
 * that tenant's writes only, ANDed on top of the instance rules. A tenant admin
 * writes, toggles and deletes rules of their own tenant (the engine sets the
 * tenant) and cannot touch an instance rule or another tenant's: those answer
 * 404, as rules that do not exist. A rule group (instance-wide) never lets a
 * tenant rule satisfy it, so a tenant rule cannot relax an instance rule.
 * `validation-admin.test.ts` pins the rest of the route (members refused, test
 * cases and imports per firm, a duplicate instance rule is 409).
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { parseMigrationFile, splitSqlStatements } from '../../db/migrations/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { processInput } from '../../lib/data/write-pipeline.js';
import { exportSchema } from '../../lib/schema-artifact/export.js';
import { invalidateRulesCache } from '../../lib/validation-engine.js';
import { _settleAuditWrites } from '../../lib/audit.js';
import {
  getEnforcer,
  invalidateUserPermCache,
  withTenantIsolation,
} from '../../lib/tenancy/index.js';
import {
  ALL_COLLECTIONS_ACTOR,
  asAuditOwner,
  createGodSession,
  createMemberSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = Date.now();
const COLL = `vrpt_${STAMP}`;
const A = { id: crypto.randomUUID(), slug: `vrpt-a-${STAMP}` };
const B = { id: crypto.randomUUID(), slug: `vrpt-b-${STAMP}` };

d('validation rules per tenant, tighten-only', () => {
  let engine: Hono;
  let db: Database;
  let god: Record<string, string> = {};
  let adminA: Record<string, string> = {};
  let adminB: Record<string, string> = {};
  const userIds: string[] = [];

  const call = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
    engine.request(`/api/validation${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const create = async (headers: Record<string, string>, rule: object) => {
    const res = await call('POST', '/rules', headers, { collection: COLL, ...rule });
    return { status: res.status, body: (await res.json()) as { rule?: Record<string, unknown> } };
  };
  const rule = (id: string) =>
    sql<{ is_active: boolean; tenant_id: string | null }>`
      SELECT is_active, tenant_id FROM zv_validation_rules WHERE id = ${id}::uuid`
      .execute(db)
      .then((r) => r.rows[0]);
  /** The errors a write of `code` gets in `tenant` (null: no tenant transaction). */
  const errorsIn = async (tenant: string | null, code: string) => {
    const def = await DDLManager.getCollection(db, COLL);
    const run = () =>
      processInput({ code }, def, false, null).then((r) =>
        r.errors.map((e) => `${e.pointer.slice(1)}: ${e.detail}`),
      );
    return tenant ? withTenantIsolation(tenant, run, { identity: ALL_COLLECTIONS_ACTOR }) : run();
  };

  beforeAll(async () => {
    ({ app: engine, db } = await getTestApp());
    god = { cookie: await createGodSession(engine, db) };
    for (const t of [A, B]) {
      await sql`INSERT INTO zv_tenants (id, slug, name, status)
                VALUES (${t.id}::uuid, ${t.slug}, 'vrpt', 'active')`.execute(db);
    }
    for (const [t, set] of [
      [A, (h: Record<string, string>) => (adminA = h)],
      [B, (h: Record<string, string>) => (adminB = h)],
    ] as const) {
      const m = await createMemberSession(engine, db, { configWindow: true });
      await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role)
                VALUES (${t.id}::uuid, ${m.userId}, 'member')`.execute(db);
      await (await getEnforcer()).addPolicy(m.userId, t.id, 'admin', '*');
      await invalidateUserPermCache(m.userId);
      userIds.push(m.userId);
      set({ cookie: m.cookie, 'x-tenant-slug': t.slug });
    }
    await DDLManager.createCollection(db, {
      name: COLL,
      fields: [{ name: 'code', type: 'text', required: false, unique: false, indexed: false }],
    } as never);
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    await sql`DELETE FROM zv_validation_rules WHERE collection = ${COLL}`.execute(db);
    await sql`DELETE FROM zvd_validation_rule_groups WHERE collection = ${COLL}`.execute(db);
    await asAuditOwner(
      db,
      sql`DELETE FROM zv_audit_log WHERE resource_type = 'validation_rule' AND metadata->>'collection' = ${COLL}`,
    );
    await sql.raw(`DROP TABLE IF EXISTS "zvd_${COLL}" CASCADE`).execute(db);
    await db.deleteFrom('zvd_collections').where('name', '=', COLL).execute();
    for (const id of userIds) {
      await sql`DELETE FROM zvd_permissions WHERE v0 = ${id}`.execute(db);
      await sql`DELETE FROM zv_tenant_users WHERE user_id = ${id}`.execute(db);
      await sql`DELETE FROM "user" WHERE id = ${id}`.execute(db);
    }
    for (const t of [A, B]) await sql`DELETE FROM zv_tenants WHERE id = ${t.id}::uuid`.execute(db);
  });

  let ruleA = '';
  let instanceRule = '';

  it("a rule of tenant A binds A's writes only; an instance rule binds both", async () => {
    const a = await create(adminA, {
      field_name: 'code',
      rule_type: 'minLength',
      rule_config: { value: 5 },
      error_message: 'A wants 5+',
      // Not in the schema: the engine decides the tenant.
      tenant_id: B.id,
    });
    expect(a.status).toBe(201);
    ruleA = String(a.body.rule!.id);
    expect(a.body.rule!.tenant_id).toBe(A.id);

    const inst = await create(god, {
      field_name: 'code',
      rule_type: 'maxLength',
      rule_config: { value: 10 },
      error_message: 'at most 10',
    });
    expect(inst.status).toBe(201);
    instanceRule = String(inst.body.rule!.id);
    expect(inst.body.rule!.tenant_id).toBeNull();

    // A first, so a cache keyed by collection alone would serve A's rules to B.
    expect((await errorsIn(A.id, 'abc')).join()).toContain('A wants 5+');
    expect(await errorsIn(B.id, 'abc')).toEqual([]);
    expect(await errorsIn(null, 'abc')).toEqual([]);
    expect(await errorsIn(A.id, 'abcdef')).toEqual([]);
    for (const t of [A.id, B.id, null]) {
      expect((await errorsIn(t, 'abcdefghijkl')).join()).toContain('at most 10');
    }

    // The schema file carries instance rules only.
    const files = JSON.stringify(await exportSchema(db));
    expect(files).toContain('at most 10');
    expect(files).not.toContain('A wants 5+');
  });

  it("the data API enforces A's rule on A's writes only", async () => {
    // Rules from the previous case: A's minLength 5, the instance maxLength 10.
    const write = async (headers: Record<string, string>, code: string) => {
      const res = await engine.request(`/api/data/${COLL}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ code }),
      });
      return { status: res.status, text: await res.text() };
    };
    const inA = await write({ ...god, 'x-tenant-slug': A.slug }, 'abc');
    expect(inA.status).toBe(422);
    expect(inA.text).toContain('A wants 5+');
    expect((await write({ ...god, 'x-tenant-slug': B.slug }, 'abc')).status).toBe(201);
    const tooLong = await write({ ...god, 'x-tenant-slug': B.slug }, 'abcdefghijkl');
    expect(tooLong.status).toBe(422);
    expect(tooLong.text).toContain('at most 10');
  });

  it("a tenant admin cannot touch an instance rule or another tenant's rule", async () => {
    // B on A's rule, A on the instance rule: no such rule for them.
    for (const [who, id] of [
      [adminB, ruleA],
      [adminA, instanceRule],
    ] as const) {
      expect((await call('PATCH', `/rules/${id}`, who, { is_active: false })).status).toBe(404);
      expect((await call('DELETE', `/rules/${id}`, who)).status).toBe(404);
      expect((await rule(id))?.is_active).toBe(true);
    }
    // A firm's own rule of the instance rule's key only adds to it: no 098 conflict.
    const same = await create(adminA, {
      field_name: 'code',
      rule_type: 'maxLength',
      rule_config: { value: 10 },
      error_message: 'A: at most 10',
    });
    expect(same.status).toBe(201);
    expect(same.body.rule!.tenant_id).toBe(A.id);
    expect((await call('DELETE', `/rules/${same.body.rule!.id}`, adminA)).status).toBe(200);

    // Their own: toggled and deleted, audited in their tenant.
    expect((await call('PATCH', `/rules/${ruleA}`, adminA, { is_active: false })).status).toBe(200);
    expect((await rule(ruleA))?.is_active).toBe(false);
    expect(await errorsIn(A.id, 'abc')).toEqual([]);
    expect((await call('DELETE', `/rules/${ruleA}`, adminA)).status).toBe(200);
    expect(await rule(ruleA)).toBeUndefined();

    // The instance admin toggles the instance rule: a trail of no tenant.
    expect((await call('PATCH', `/rules/${instanceRule}`, god, { is_active: false })).status).toBe(
      200,
    );
    expect((await call('PATCH', `/rules/${instanceRule}`, god, { is_active: true })).status).toBe(
      200,
    );

    await _settleAuditWrites();
    // Read each scope where its rows are visible: a NOBYPASSRLS owner sees a
    // tenant's audit rows only from inside that tenant.
    const trailIn = (q: Database) =>
      sql<{ resource_id: string; event_type: string; tenant_id: string | null }>`
        SELECT resource_id, event_type, tenant_id FROM zv_audit_log
         WHERE resource_type = 'validation_rule' AND metadata->>'collection' = ${COLL}
           AND resource_id IN (${ruleA}, ${instanceRule})
         ORDER BY created_at, id`
        .execute(q)
        .then((r) => r.rows);
    expect(await withTenantIsolation(A.id, (trx) => trailIn(trx as Database))).toEqual([
      { resource_id: ruleA, event_type: 'validation_rule.created', tenant_id: A.id },
      { resource_id: ruleA, event_type: 'validation_rule.updated', tenant_id: A.id },
      { resource_id: ruleA, event_type: 'validation_rule.deleted', tenant_id: A.id },
    ]);
    expect((await trailIn(db)).filter((r) => r.tenant_id === null)).toEqual([
      { resource_id: instanceRule, event_type: 'validation_rule.created', tenant_id: null },
      { resource_id: instanceRule, event_type: 'validation_rule.updated', tenant_id: null },
      { resource_id: instanceRule, event_type: 'validation_rule.updated', tenant_id: null },
    ]);
  });

  it('a tenant rule in an OR group never relaxes an instance rule', async () => {
    // A's rule accepts anything of 1+ characters: as an OR member it would
    // satisfy the group for A and lift the instance's "at most 10".
    const lax = await create(adminA, {
      field_name: 'code',
      rule_type: 'minLength',
      rule_config: { value: 1 },
      error_message: 'A: 1+',
    });
    expect(lax.status).toBe(201);
    // Planted as the owner: the group writer itself refuses a tenant member.
    await sql`INSERT INTO zvd_validation_rule_groups (name, collection, field_name, logic, rule_ids, created_by)
              VALUES ('either', ${COLL}, 'code', 'OR',
                      ARRAY[${instanceRule}, ${String(lax.body.rule!.id)}]::uuid[], 'test')`.execute(
      db,
    );
    invalidateRulesCache(COLL);
    expect((await errorsIn(A.id, 'abcdefghijkl')).join()).toContain('at most 10');
    expect(await errorsIn(A.id, 'abc')).toEqual([]);
  });

  it('092 DOWN is refused while a tenant rule exists', async () => {
    const { down } = parseMigrationFile(
      await Bun.file(
        new URL('../../db/migrations/sql/092_validation_rules_per_tenant.sql', import.meta.url),
      ).text(),
    );
    let refused = '';
    try {
      // Always rolled back: a DOWN that went through would drop the column here.
      await db.transaction().execute(async (trx) => {
        await sql`INSERT INTO zv_validation_rules (collection, field_name, rule_type, error_message, tenant_id)
                  VALUES (${COLL}, 'code', 'required', 'x', ${A.id}::uuid)`.execute(trx);
        for (const stmt of splitSqlStatements(down ?? '')) await sql.raw(stmt).execute(trx);
        throw new Error('DOWN went through');
      });
    } catch (err) {
      refused = (err as Error).message;
    }
    expect(refused).toContain('tenant validation rule');
    const col = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM information_schema.columns
       WHERE table_name = 'zv_validation_rules' AND column_name = 'tenant_id'`.execute(db);
    expect(col.rows[0]!.n).toBe(1);
  });
});
