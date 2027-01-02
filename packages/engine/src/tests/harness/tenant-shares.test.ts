/**
 * ADR 0080 slice a: `/api/tenants/:id/shares` and `shared-with-me`.
 *
 * Tree: nat -> {hr, sales -> sales_eu}, plus an unrelated `other` root.
 * Proved through the real routes: create / upsert / list / delete, the
 * refusals (same unit, other tree, upward, unknown unit or collection,
 * non-admin), the move cleanup, cascade on unit drop, and the audit rows.
 * A share has no read or write effect yet (slices b-d), so none is asserted.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { _settleAuditWrites } from '../../lib/audit.js';
import { DDLManager } from '../../lib/data/index.js';
import { generateApiKey, hashApiKey } from '../../lib/security/index.js';
import { DEFAULT_TENANT_ID, getEnforcer, membershipStanding } from '../../lib/tenancy/index.js';
import {
  asEveryTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = Date.now();
const COLL = `shr_${SFX}`;
const COLL2 = `shr2_${SFX}`;
const slugOf = (tag: string) => `shr-${tag}-${SFX}`;

type Rec = Record<string, unknown>;
type Share = { id: string; owner_tenant_id: string; grantee_tenant_id: string; access: string };

d('unit shares through /api/tenants/:id/shares', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let plain: Awaited<ReturnType<typeof createMemberSession>>;
  let admin: Awaited<ReturnType<typeof createMemberSession>>;
  const ids: Record<string, string> = {};
  const created: string[] = [];

  const call = (who: string, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie: who },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Rec;
  const unit = async (tag: string, parent?: string) => {
    const res = await call(god, 'POST', '/api/tenants', {
      slug: slugOf(tag),
      name: tag,
      admin_user_email: plain.email,
      ...(parent ? { parent_id: parent } : {}),
    });
    expect(res.status).toBe(201);
    ids[tag] = ((await res.json()) as { tenant: { id: string } }).tenant.id;
    created.unshift(ids[tag]);
  };
  const share = (who: string, owner: string, body: Rec) =>
    call(who, 'POST', `/api/tenants/${ids[owner]}/shares`, body);
  const out = async (owner: string) =>
    ((await json(await call(god, 'GET', `/api/tenants/${ids[owner]}/shares`))).shares ??
      []) as Share[];
  const events = async (type: string, owner: string) => {
    await _settleAuditWrites();
    return (
      await asEveryTenant(db, (trx) =>
        sql<{ metadata: Rec }>`
          SELECT metadata FROM zv_audit_log
           WHERE event_type = ${type} AND metadata->>'owner_tenant_id' = ${ids[owner]}
           ORDER BY created_at`.execute(trx),
      )
    ).rows.map((r) => r.metadata);
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    const text = (name: string) =>
      ({ name, type: 'text', required: false, unique: false, indexed: false }) as never;
    await DDLManager.createCollection(db, { name: COLL, fields: [text('title')] } as never);
    await DDLManager.createCollection(db, { name: COLL2, fields: [text('title')] } as never);
    plain = await createMemberSession(app, db);
    admin = await createMemberSession(app, db, { configWindow: true });
    await (await getEnforcer()).addRoleForUser(admin.userId, 'admin', DEFAULT_TENANT_ID);
    await unit('nat');
    await unit('hr', ids.nat);
    await unit('sales', ids.nat);
    await unit('eu', ids.sales);
    await unit('other');
  }, 120_000);

  afterAll(async () => {
    if (!db) return;
    await dropTestCollection(db, COLL).catch(() => {});
    await dropTestCollection(db, COLL2).catch(() => {});
    await (await getEnforcer())
      .deleteRoleForUser(admin.userId, 'admin', DEFAULT_TENANT_ID)
      .catch(() => {});
    for (const id of created) {
      await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ${id}::uuid`.execute(db);
      await sql`DELETE FROM zvd_permissions WHERE (ptype = 'g' AND v2 = ${id})
                                               OR (ptype = 'p' AND v1 = ${id})`.execute(db);
      await sql`DELETE FROM zv_tenants WHERE id = ${id}::uuid`.execute(db).catch(() => {});
    }
  });

  it('creates a share between siblings, lists it on both sides, audits it', async () => {
    const res = await share(god, 'sales', {
      grantee_tenant_id: ids.hr,
      collection: COLL,
      access: 'read',
    });
    expect(res.status).toBe(201);
    const made = ((await json(res)).share ?? {}) as Share;
    expect(made).toMatchObject({
      owner_tenant_id: ids.sales,
      grantee_tenant_id: ids.hr,
      access: 'read',
    });
    expect((await out('sales')).map((s) => s.id)).toEqual([made.id]);
    const mine = await json(await call(god, 'GET', `/api/tenants/${ids.hr}/shared-with-me`));
    expect((mine.shares as Share[]).map((s) => s.id)).toEqual([made.id]);
    // Unit names ride along (additive), so a client need not look them up.
    expect((mine.shares as Share[])[0]).toMatchObject({
      owner_tenant_name: 'sales',
      grantee_tenant_name: 'hr',
    });
    expect((await out('sales'))[0]).toMatchObject({
      owner_tenant_name: 'sales',
      grantee_tenant_name: 'hr',
    });
    // The owner side of hr is empty: a share is one direction.
    expect(await out('hr')).toEqual([]);
    expect(await events('tenant.share_added', 'sales')).toEqual([
      expect.objectContaining({ grantee_tenant_id: ids.hr, collection: COLL, access: 'read' }),
    ]);
  });

  it('answers for the default unit, whose id has no RFC version', async () => {
    for (const path of ['shares', 'shared-with-me']) {
      const res = await call(god, 'GET', `/api/tenants/${DEFAULT_TENANT_ID}/${path}`);
      expect(res.status, path).toBe(200);
    }
    const res = await share(god, 'other', {
      grantee_tenant_id: DEFAULT_TENANT_ID,
      collection: COLL,
      access: 'read',
    });
    expect((await json(res)).code).toBe('tenant.share_cross_tree');
  });

  it('upserts: access and expiry change in one call, audited as a change', async () => {
    const soon = new Date(Date.now() + 3_600_000).toISOString();
    const res = await share(god, 'sales', {
      grantee_tenant_id: ids.hr,
      collection: COLL,
      access: 'read_write',
      expires_at: soon,
    });
    expect(res.status).toBe(200);
    const rows = await out('sales');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ access: 'read_write' });
    expect(new Date((rows[0] as unknown as { expires_at: string }).expires_at).toISOString()).toBe(
      soon,
    );
    expect(await events('tenant.share_changed', 'sales')).toHaveLength(1);
    // another collection is another share; downward (parent to child) is allowed
    expect(
      (await share(god, 'nat', { grantee_tenant_id: ids.eu, collection: COLL2, access: 'read' }))
        .status,
    ).toBe(201);
  });

  it('refuses itself, another tree, upward, unknown unit and collection, a past expiry', async () => {
    const refuse = async (owner: string, body: Rec, code: string, status = 422) => {
      const res = await share(god, owner, body);
      expect([res.status, (await json(res)).code]).toEqual([status, code]);
    };
    const ok = { collection: COLL, access: 'read' };
    await refuse('hr', { ...ok, grantee_tenant_id: ids.hr }, 'tenant.share_self');
    await refuse('hr', { ...ok, grantee_tenant_id: ids.other }, 'tenant.share_cross_tree');
    await refuse('eu', { ...ok, grantee_tenant_id: ids.sales }, 'tenant.share_upward');
    await refuse('eu', { ...ok, grantee_tenant_id: ids.nat }, 'tenant.share_upward');
    await refuse(
      'hr',
      { ...ok, grantee_tenant_id: crypto.randomUUID() },
      'tenant.share_grantee_not_found',
    );
    await refuse(
      'hr',
      { grantee_tenant_id: ids.sales, collection: 'no_such_coll', access: 'read' },
      'tenant.share_collection_not_found',
    );
    const past = await share(god, 'hr', {
      ...ok,
      grantee_tenant_id: ids.sales,
      expires_at: '2000-01-01T00:00:00Z',
    });
    expect(past.status).toBe(400);
    expect(
      (
        await call(god, 'POST', `/api/tenants/${crypto.randomUUID()}/shares`, {
          ...ok,
          grantee_tenant_id: ids.hr,
        })
      ).status,
    ).toBe(404);
    expect(await out('eu')).toEqual([]);
  });

  it('is for an administrator of the unit: a member and an unrelated instance admin are refused', async () => {
    const body = { grantee_tenant_id: ids.sales, collection: COLL, access: 'read' };
    expect((await share(plain.cookie, 'hr', body)).status).toBe(403);
    const res = await share(admin.cookie, 'hr', body);
    expect([res.status, (await json(res)).code]).toEqual([403, 'tenant.share_not_administered']);
    expect((await call(plain.cookie, 'GET', `/api/tenants/${ids.hr}/shares`)).status).toBe(403);
    for (const path of [`/${ids.hr}/shares`, `/${ids.hr}/shared-with-me`]) {
      expect((await call(admin.cookie, 'GET', `/api/tenants${path}`)).status).toBe(403);
    }
    const mine = (await out('sales'))[0];
    const del = await call(admin.cookie, 'DELETE', `/api/tenants/${ids.sales}/shares/${mine.id}`);
    expect(del.status).toBe(403);
    expect(await out('hr')).toEqual([]);
  });

  it('shared-with-me is read by any member of the unit; parent, child, sibling, key and nobody are refused', async () => {
    // sales -> hr (COLL) stands. A child of hr, and one person standing in each unit.
    await unit('hrkid', ids.hr);
    const person = async (tag: string, extra: Rec = {}) => {
      const p = await createMemberSession(app, db);
      const res = await call(god, 'POST', `/api/tenants/${ids[tag]}/members`, {
        user_email: p.email,
        role: 'member',
        ...extra,
      });
      expect(res.status).toBeLessThan(300);
      return p;
    };
    const member = await person('hr');
    const path = `/api/tenants/${ids.hr}/shared-with-me`;

    const res = await call(member.cookie, 'GET', path);
    expect(res.status).toBe(200);
    const shares = (await json(res)).shares as Rec[];
    // Only what was shared to hr, with the units' names; not who made it.
    expect(shares.map((s) => [s.owner_tenant_id, s.grantee_tenant_id, s.collection])).toEqual([
      [ids.sales, ids.hr, COLL],
    ]);
    expect(shares[0]).toMatchObject({
      owner_tenant_name: 'sales',
      grantee_tenant_name: 'hr',
      created_by: null,
    });
    // An administrator of hr keeps the full row.
    const full = (await json(await call(god, 'GET', path))).shares as Rec[];
    expect(full[0]?.created_by).toBeTruthy();
    // Read-only: the administrators' routes stay closed to the member.
    expect((await call(member.cookie, 'GET', `/api/tenants/${ids.hr}/shares`)).status).toBe(403);
    expect(
      (
        await call(member.cookie, 'POST', `/api/tenants/${ids.hr}/shares`, {
          grantee_tenant_id: ids.sales,
          collection: COLL,
          access: 'read',
        })
      ).status,
    ).toBe(403);
    // While hr is suspended nobody is a member of it, as the unit's own requests
    // are refused: this route is asked from another unit.
    await sql`UPDATE zv_tenants SET status = 'suspended' WHERE id = ${ids.hr}::uuid`.execute(db);
    try {
      expect((await call(member.cookie, 'GET', path)).status).toBe(403);
      expect(await membershipStanding(db, member.userId, ids.hr)).toBe('lapsed');
    } finally {
      await sql`UPDATE zv_tenants SET status = 'active' WHERE id = ${ids.hr}::uuid`.execute(db);
    }
    expect((await call(member.cookie, 'GET', path)).status).toBe(200);
    // A member of hr's parent (even reading its subtree), child or sibling is not a member of hr.
    for (const p of [
      await person('nat', { read_scope: 'subtree' }),
      await person('hrkid'),
      await person('sales'),
    ]) {
      const r = await call(p.cookie, 'GET', path);
      expect([r.status, (await json(r)).code]).toEqual([403, 'tenant.membership_required']);
    }
    // A key bound to hr, issued by its member, is no session; nobody is 401.
    const key = generateApiKey();
    await db
      .insertInto('zv_api_keys')
      .values({
        name: `shr-key-${SFX}`,
        key_hash: await hashApiKey(key),
        key_prefix: key.substring(0, 12),
        scopes: sql`'[]'::jsonb`,
        created_by: member.userId,
        is_active: true,
        tenant_id: ids.hr,
      } as never)
      .execute();
    try {
      const k = await app.request(path, { headers: { 'X-API-Key': key } });
      expect(k.status).toBe(401);
    } finally {
      await sql`DELETE FROM zv_api_keys WHERE name = ${`shr-key-${SFX}`}`.execute(db);
    }
    expect((await app.request(path)).status).toBe(401);
    // hrkid would hold hr up in the cascade test below.
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ${ids.hrkid}::uuid`.execute(db);
    await sql`DELETE FROM zv_tenants WHERE id = ${ids.hrkid}::uuid`.execute(db);
  });

  it('a move that makes a share upward or cross-tree deletes it, audited; others stay', async () => {
    // hr -> eu is sideways inside nat: fine now.
    expect(
      (await share(god, 'hr', { grantee_tenant_id: ids.eu, collection: COLL, access: 'read' }))
        .status,
    ).toBe(201);
    // nat -> eu (downward) and sales -> hr exist. Move hr under eu: eu is now an
    // ancestor of hr, so hr -> eu (grantee eu above owner hr) becomes upward.
    const mv = await call(god, 'PATCH', `/api/tenants/${ids.hr}`, { parent_id: ids.eu });
    expect(mv.status).toBe(200);
    expect(await out('hr')).toEqual([]);
    expect(await events('tenant.share_removed', 'hr')).toEqual([
      expect.objectContaining({ reason: 'moved', grantee_tenant_id: ids.eu }),
    ]);
    // sales -> hr: hr is now below sales, not above it: downward, stays
    expect((await out('sales')).map((s) => s.grantee_tenant_id)).toEqual([ids.hr]);
    // nat -> eu: eu is still below nat: stays
    expect((await out('nat')).map((s) => s.grantee_tenant_id)).toEqual([ids.eu]);

    // detaching sales takes eu (and hr) into a tree of their own: nat -> eu crosses trees
    expect(
      (await call(god, 'PATCH', `/api/tenants/${ids.sales}`, { parent_id: null })).status,
    ).toBe(200);
    expect(await out('nat')).toEqual([]);
    expect(await events('tenant.share_removed', 'nat')).toEqual([
      expect.objectContaining({ reason: 'moved', grantee_tenant_id: ids.eu }),
    ]);
    // sales -> hr is inside the detached tree: stays
    expect((await out('sales')).map((s) => s.grantee_tenant_id)).toEqual([ids.hr]);
  });

  it('deletes a share, audited; a second delete is 404; dropping a unit cascades', async () => {
    const [row] = await out('sales');
    const del = await call(god, 'DELETE', `/api/tenants/${ids.sales}/shares/${row.id}`);
    expect(del.status).toBe(200);
    expect((await call(god, 'DELETE', `/api/tenants/${ids.sales}/shares/${row.id}`)).status).toBe(
      404,
    );
    expect(await events('tenant.share_removed', 'sales')).toEqual([
      expect.objectContaining({ reason: 'deleted', collection: COLL }),
    ]);

    expect(
      (await share(god, 'sales', { grantee_tenant_id: ids.hr, collection: COLL, access: 'read' }))
        .status,
    ).toBe(201);
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ${ids.hr}::uuid`.execute(db);
    await sql`DELETE FROM zv_tenants WHERE id = ${ids.hr}::uuid`.execute(db);
    expect(await out('sales')).toEqual([]);
  });
});
