/**
 * Phase C — /api/admin/rls (routes/rls.ts + lib/tenancy/rls.ts).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { _settleAuditWrites } from '../../lib/audit.js';
import { DDLManager } from '../../lib/data/index.js';
import {
  asDefaultTenant,
  asEveryTenant,
  createGodSession,
  createMemberSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const COLLECTION = `hrls_${Date.now()}`;

d('admin RLS routes (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;
  let policyId: string;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: COLLECTION,
      fields: [{ name: 'title', type: 'text', required: true, unique: false, indexed: false }],
    } as never);
  });

  afterAll(async () => {
    if (!db) return;
    if (policyId) {
      await sql`DELETE FROM zvd_rls_policies WHERE id = ${policyId}::uuid`
        .execute(db)
        .catch(() => {});
    }
    await sql
      .raw(`DROP TABLE IF EXISTS "zvd_${COLLECTION}" CASCADE`)
      .execute(db)
      .catch(() => {});
    await db
      .deleteFrom('zvd_collections')
      .where('name', '=', COLLECTION)
      .execute()
      .catch(() => {});
  });

  it('GET /api/admin/rls lists policies', async () => {
    const res = await app.request('/api/admin/rls', { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { policies: unknown[] };
    expect(Array.isArray(body.policies)).toBe(true);
  });

  it('a malformed policy id is 404, not a 500 from the uuid cast', async () => {
    for (const method of ['PATCH', 'DELETE']) {
      const res = await app.request('/api/admin/rls/not-a-uuid', {
        method,
        headers: { cookie, 'Content-Type': 'application/json' },
        body: method === 'PATCH' ? '{}' : undefined,
      });
      expect(res.status).toBe(404);
    }
  });

  it('PATCH leaves what it does not name as it was', async () => {
    const send = async (method: string, path: string, body: object) => {
      const res = await app.request(`/api/admin/rls${path}`, {
        method,
        headers: { cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const { policy } = (await res.json()) as {
        policy: { id: string; filter_op: string; is_enabled: boolean; description: string };
      };
      return policy;
    };
    const made = await send('POST', '', {
      collection: COLLECTION,
      role: 'member',
      filter_field: 'title',
      filter_op: 'neq',
      filter_value_source: 'static:secret',
    });
    try {
      expect(made).toMatchObject({ filter_op: 'neq', is_enabled: true });
      const off = await send('PATCH', `/${made.id}`, { is_enabled: false });
      expect(off).toMatchObject({ filter_op: 'neq', is_enabled: false });
      const described = await send('PATCH', `/${made.id}`, { description: 'note' });
      expect(described).toMatchObject({
        filter_op: 'neq',
        is_enabled: false,
        description: 'note',
      });
    } finally {
      await app.request(`/api/admin/rls/${made.id}`, { method: 'DELETE', headers: { cookie } });
    }
  });

  it('POST /api/admin/rls creates a row-level policy', async () => {
    const res = await app.request('/api/admin/rls', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        collection: COLLECTION,
        role: 'member',
        filter_field: 'created_by',
        filter_op: 'eq',
        // `user_id`, not `user.id`. The dotted spelling is not a source the
        // resolvers know: it was stored, listed as enabled, and hid nothing.
        filter_value_source: 'user_id',
        description: 'harness rls',
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { policy: { id: string } };
    policyId = body.policy.id;
    expect(policyId).toBeDefined();
  });

  it('PATCH /api/admin/rls/:id updates the policy', async () => {
    const res = await app.request(`/api/admin/rls/${policyId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ description: 'updated harness rls' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { policy: { description: string } };
    expect(body.policy.description).toBe('updated harness rls');
  });

  it('PATCH refuses a rule POST would refuse, instead of storing it in two steps', async () => {
    // `created_by` is text, so the only thing wrong here is the empty list —
    // which POST refuses and PATCH used to store.
    const res = await app.request(`/api/admin/rls/${policyId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ filter_op: 'not_in', filter_value_source: 'static:,' }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('unenforceable_rls_rule');
    const row = await sql<{ filter_op: string }>`
      SELECT filter_op FROM zvd_rls_policies WHERE id = ${policyId}::uuid
    `.execute(db);
    expect(row.rows[0]?.filter_op).toBe('eq');
  });

  it('POST refuses an empty static list on a `*` rule, which has no table to check', async () => {
    const res = await app.request('/api/admin/rls', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        collection: '*',
        role: 'member',
        filter_field: 'created_by',
        filter_op: 'in',
        filter_value_source: 'static: , ',
      }),
    });
    // A `*` rule stored by mistake applies to every collection in this database
    // and would fail every later suite, so it goes before the assertion can.
    if (res.status === 201) {
      const { policy } = (await res.clone().json()) as { policy: { id: string } };
      await sql`DELETE FROM zvd_rls_policies WHERE id = ${policy.id}::uuid`.execute(db);
    }
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('unenforceable_rls_rule');
  });

  it("a rule written for every collection ('*') filters this one too", async () => {
    // The policy loader asks for the collection's rules OR the '*' ones; every
    // other test here names the collection, so dropping the '*' half passed.
    // The `member` rule above would hide the row by itself — this member holds
    // `member` in the user column, which REST now applies like realtime does —
    // so it stands down for the length of this test.
    const member = await createMemberSession(app, db, {
      role: 'member',
      grants: [{ collection: COLLECTION, actions: ['read', 'list'] }],
    });
    const setMemberRule = async (on: boolean) => {
      const res = await app.request(`/api/admin/rls/${policyId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ is_enabled: on }),
      });
      expect(res.status).toBe(200);
    };
    await setMemberRule(false);
    await asDefaultTenant(
      db,
      sql.raw(`INSERT INTO "zvd_${COLLECTION}" (title, created_by) VALUES ('not-mine', NULL)`),
    );
    const titles = async () => {
      const res = await app.request(`/api/data/${COLLECTION}`, {
        headers: { cookie: member.cookie },
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { records: Array<{ title: string }> }).records.map(
        (r) => r.title,
      );
    };
    expect(await titles()).toContain('not-mine');

    const res = await app.request('/api/admin/rls', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        collection: '*',
        role: '*',
        filter_field: 'created_by',
        filter_op: 'eq',
        filter_value_source: 'user_id',
      }),
    });
    expect(res.status).toBe(201);
    const wildcardId = ((await res.json()) as { policy: { id: string } }).policy.id;
    try {
      expect(await titles()).not.toContain('not-mine');
    } finally {
      await app.request(`/api/admin/rls/${wildcardId}`, { method: 'DELETE', headers: { cookie } });
      await setMemberRule(true);
    }
  });

  it('DELETE /api/admin/rls/:id removes the policy', async () => {
    const res = await app.request(`/api/admin/rls/${policyId}`, {
      method: 'DELETE',
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    const id = policyId;
    policyId = '';

    // Who may read which rows is a permission; each change leaves a row.
    await _settleAuditWrites();
    const rows = await asEveryTenant(
      db,
      sql<{ event_type: string }>`
      SELECT event_type FROM zv_audit_log
      WHERE resource_type = 'rls_rule' AND resource_id = ${id}
      ORDER BY created_at
    `,
    );
    // Distinct: the tests above PATCH this policy more than once.
    expect([...new Set(rows.rows.map((r) => r.event_type))]).toEqual([
      'rls_rule.created',
      'rls_rule.updated',
      'rls_rule.deleted',
    ]);
  });
});
