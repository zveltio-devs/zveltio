/**
 * A condition on a related record that belongs to another unit (ADR 0085 slice
 * b): the target's own reach decides. Tree ROOT -> {A, B}; one order of A points
 * at a record of B in three collections: one read by the unit alone, one that B
 * shares with A, one whose reach is the tree.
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
const OWN = `rfu_own_${SFX}`;
const SHARED = `rfu_shr_${SFX}`;
const TREE = `rfu_tree_${SFX}`;
const ORD = `rfu_ord_${SFX}`;
const unit = (k: string) => ({
  id: crypto.randomUUID(),
  slug: `rfu-${k}-${SFX.replace('_', '-')}`,
});
const ROOT = unit('root');
const A = unit('a');
const B = unit('b');

d('conditions on a related record of another unit (ADR 0085 b)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let member = '';

  const admin = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { cookie: god, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const found = async (filter: object) => {
    const f = encodeURIComponent(JSON.stringify(filter));
    const res = await app.request(`/api/data/${ORD}?filter=${f}`, {
      headers: { cookie: member, 'x-tenant-slug': A.slug },
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { pagination: { total: number } }).pagination.total;
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    for (const t of [ROOT, A, B]) {
      await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
                VALUES (${t.id}::uuid, ${t.slug}, ${t.slug}, 'active',
                        ${t === ROOT ? null : ROOT.id}::uuid)`.execute(db);
    }
    const name = { name: 'name', type: 'text' };
    const rel = (field: string, related_collection: string) => ({
      name: field,
      type: 'm2o',
      options: { related_collection },
    });
    for (const c of [OWN, SHARED, TREE]) {
      await DDLManager.createCollection(db, {
        name: c,
        fields: [name],
        ...(c === TREE ? { readReach: 'tree' } : {}),
      } as never);
    }
    await DDLManager.createCollection(db, {
      name: ORD,
      fields: [name, rel('own', OWN), rel('shared', SHARED), rel('tree', TREE)],
    } as never);

    const m = await createMemberSession(app, db, {
      grants: [OWN, SHARED, TREE, ORD].map((collection) => ({ collection, actions: ['read'] })),
    });
    member = m.cookie;
    await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope)
              VALUES (${A.id}::uuid, ${m.userId}, 'member', 'self')`.execute(db);

    const ids: string[] = [];
    for (const c of [OWN, SHARED, TREE]) {
      const id = crypto.randomUUID();
      ids.push(id);
      await asTenant(db, B.id, (trx) =>
        sql`INSERT INTO ${sql.id(`zvd_${c}`)} (id, name, tenant_id)
            VALUES (${id}::uuid, 'far', ${B.id}::uuid)`.execute(trx),
      );
    }
    await asTenant(db, A.id, (trx) =>
      sql`INSERT INTO ${sql.id(`zvd_${ORD}`)} (name, own, shared, tree, tenant_id)
          VALUES ('o', ${ids[0]}::uuid, ${ids[1]}::uuid, ${ids[2]}::uuid, ${A.id}::uuid)`.execute(
        trx,
      ),
    );
  }, 120_000);

  afterAll(async () => {
    if (!db) return;
    for (const c of [ORD, OWN, SHARED, TREE]) await dropTestCollection(db, c).catch(() => {});
    const ids = [ROOT.id, A.id, B.id];
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ANY(${ids}::uuid[])`.execute(db);
    await sql`DELETE FROM zv_tenants WHERE id = ANY(${ids}::uuid[])`.execute(db);
  });

  it('answers by the reach of the target, and a share opens and closes it', async () => {
    expect(await found({ name: 'o' })).toBe(1);
    expect(await found({ 'own.name': 'far' })).toBe(0);
    expect(await found({ 'own.name': { neq: 'x' } })).toBe(0);
    expect(await found({ 'tree.name': 'far' })).toBe(1);
    expect(await found({ 'shared.name': 'far' })).toBe(0);

    const made = await admin('POST', `/api/tenants/${B.id}/shares`, {
      grantee_tenant_id: A.id,
      collection: SHARED,
      access: 'read',
    });
    expect(made.status).toBeLessThan(300);
    const { share } = (await made.json()) as { share: { id: string } };
    expect(await found({ 'shared.name': 'far' })).toBe(1);
    expect(await found({ 'own.name': 'far' })).toBe(0);

    const gone = await admin('DELETE', `/api/tenants/${B.id}/shares/${share.id}`);
    expect(gone.status).toBeLessThan(300);
    expect(await found({ 'shared.name': 'far' })).toBe(0);
  });
});
