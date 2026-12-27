/**
 * Phase C — /api/admin config routes (routes/admin/config-routes.ts).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import {
  asEveryTenant,
  createGodSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const COLLECTION = `hcolperm_${Date.now()}`;

d('admin config routes (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;
  let colPermId: string;

  beforeAll(async () => {
    const ctx = await getTestApp();
    app = ctx.app;
    db = ctx.db;
    cookie = await createGodSession(app, db);
    await sql`INSERT INTO zvd_collections (name, display_name) VALUES (${COLLECTION}, ${COLLECTION})`.execute(
      db,
    );
  });

  afterAll(async () => {
    if (db) await sql`DELETE FROM zvd_collections WHERE name = ${COLLECTION}`.execute(db);
    if (db && colPermId) {
      await db
        .deleteFrom('zvd_column_permissions')
        .where('id', '=', colPermId)
        .execute()
        .catch(() => {});
    }
  });

  it('GET /api/admin/rate-limits lists configured tiers', async () => {
    const res = await app.request('/api/admin/rate-limits', { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rate_limits?: unknown[] };
    expect(Array.isArray(body.rate_limits)).toBe(true);
    expect((body.rate_limits ?? []).length).toBeGreaterThan(0);
  });

  it('POST /api/admin/rate-limits/reset restores default tiers', async () => {
    const res = await app.request('/api/admin/rate-limits/reset', {
      method: 'POST',
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean };
    expect(body.success).toBe(true);
  });

  it('reset actually puts a changed tier back to its compiled default', async () => {
    // Shape alone passed with a reset that wrote nothing.
    await sql`
      INSERT INTO zv_rate_limit_configs (key_prefix, window_ms, max_requests)
      VALUES ('api', 1000, 7)
      ON CONFLICT (key_prefix) DO UPDATE SET window_ms = 1000, max_requests = 7
    `.execute(db);
    const res = await app.request('/api/admin/rate-limits/reset', {
      method: 'POST',
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    const row = await sql<{ window_ms: number; max_requests: number }>`
      SELECT window_ms, max_requests FROM zv_rate_limit_configs WHERE key_prefix = 'api'
    `.execute(db);
    expect(row.rows[0]).toEqual({ window_ms: 60_000, max_requests: 200 });
  });

  it('POST /api/admin/column-permissions creates a column rule', async () => {
    const res = await app.request('/api/admin/column-permissions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        collection_name: COLLECTION,
        column_name: 'title',
        role: 'admin',
        can_read: true,
        can_write: false,
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { column_permission: { id: string } };
    colPermId = body.column_permission.id;
    expect(colPermId).toBeDefined();
  });

  it('GET /api/admin/column-permissions lists column-level rules', async () => {
    const res = await app.request('/api/admin/column-permissions', { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { column_permissions: { id: string }[] };
    expect(body.column_permissions.map((r) => r.id)).toContain(colPermId);
  });

  it('PUT /api/admin/column-permissions/:id updates the rule', async () => {
    const res = await app.request(`/api/admin/column-permissions/${colPermId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ can_write: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { column_permission: { can_write: boolean } };
    expect(body.column_permission.can_write).toBe(true);
  });

  it('PUT leaves what it does not name as it was', async () => {
    const put = async (body: object) => {
      const res = await app.request(`/api/admin/column-permissions/${colPermId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify(body),
      });
      const { column_permission: r } = (await res.json()) as {
        column_permission: { role: string; can_read: boolean; can_write: boolean };
      };
      return [r.role, r.can_read, r.can_write];
    };
    expect(await put({ can_read: false, can_write: false })).toEqual(['admin', false, false]);
    expect(await put({ role: 'member' })).toEqual(['member', false, false]);
    expect(await put({ can_read: true })).toEqual(['member', true, false]);
  });

  it('DELETE /api/admin/column-permissions/:id removes the rule', async () => {
    const res = await app.request(`/api/admin/column-permissions/${colPermId}`, {
      method: 'DELETE',
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    const left = await sql`SELECT 1 FROM zvd_column_permissions WHERE id = ${colPermId}`.execute(
      db,
    );
    expect(left.rows).toHaveLength(0);
    colPermId = '';
  });

  it('DELETE of a rule that is not there answers 404 and audits no revoke', async () => {
    // It answered 200 and wrote a permission.revoked row for nothing.
    const missing = crypto.randomUUID();
    const res = await app.request(`/api/admin/column-permissions/${missing}`, {
      method: 'DELETE',
      headers: { cookie },
    });
    expect(res.status).toBe(404);
    const audit = await asEveryTenant(
      db,
      sql`SELECT 1 FROM zv_audit_log WHERE resource_id = ${missing}`,
    );
    expect(audit.rows).toHaveLength(0);
  });

  it('PUT that moves a rule onto one already held answers 409', async () => {
    // The unique (collection, column, role) violation surfaced as a 500.
    const mk = async (column_name: string) => {
      const res = await app.request('/api/admin/column-permissions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ collection_name: COLLECTION, column_name, role: 'member' }),
      });
      return ((await res.json()) as { column_permission: { id: string } }).column_permission.id;
    };
    try {
      await mk('a');
      const b = await mk('b');
      const res = await app.request(`/api/admin/column-permissions/${b}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ column_name: 'a' }),
      });
      expect(res.status).toBe(409);
    } finally {
      await sql`DELETE FROM zvd_column_permissions WHERE collection_name = ${COLLECTION}`.execute(
        db,
      );
    }
  });

  it('GET /api/admin/logs returns recent request log rows', async () => {
    const res = await app.request('/api/admin/logs?limit=5', { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { logs?: unknown[]; total?: number };
    expect(Array.isArray(body.logs)).toBe(true);
    expect(typeof body.total).toBe('number');
  });
});
