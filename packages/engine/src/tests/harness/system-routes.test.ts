/**
 * Phase A coverage — admin system routes (routes/admin/system-routes.ts),
 * mounted at /api/admin. Read-only monitoring/introspection endpoints, driven through
 * the real in-process app with a god session. Had no dedicated suite (55% incidental); these are all
 * harness-reachable (DB + in-process), not external services.
 */

import { beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

d('admin system routes (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;
  const h = () => ({ cookie });

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
  });

  it('GET /api/admin/status returns engine + db status', async () => {
    const res = await app.request('/api/admin/status', { headers: h() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(typeof body).toBe('object');
  });

  it('GET /api/admin/field-types lists registered field types', async () => {
    const res = await app.request('/api/admin/field-types', { headers: h() });
    expect(res.status).toBe(200);
  });

  it('GET /api/admin/types returns the generated TS types', async () => {
    const res = await app.request('/api/admin/types', { headers: h() });
    expect(res.status).toBe(200);
  });

  it('GET /api/admin/schema returns the schema snapshot', async () => {
    const res = await app.request('/api/admin/schema', { headers: h() });
    expect(res.status).toBe(200);
  });

  it('GET /api/admin/onboarding/status returns onboarding progress', async () => {
    const res = await app.request('/api/admin/onboarding/status', { headers: h() });
    expect(res.status).toBe(200);
  });

  it('GET /api/admin/stats returns instance stats', async () => {
    const res = await app.request('/api/admin/stats', { headers: h() });
    expect(res.status).toBe(200);
  });

  it('GET /api/admin/logs returns recent logs', async () => {
    const res = await app.request('/api/admin/logs', { headers: h() });
    expect(res.status).toBe(200);
  });

  it('GET /api/admin/slow-queries returns the slow-query list', async () => {
    const res = await app.request('/api/admin/slow-queries', { headers: h() });
    expect(res.status).toBe(200);
  });

  it('GET /api/admin/revisions lists recent revisions', async () => {
    const res = await app.request('/api/admin/revisions', { headers: h() });
    expect(res.status).toBe(200);
  });

  it('GET /api/admin/api-keys lists API keys', async () => {
    const res = await app.request('/api/admin/api-keys', { headers: h() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(typeof body).toBe('object');
  });

  it('both paths make the same key: row security as asked, and never the hash', async () => {
    for (const path of ['/api/admin/api-keys', '/api/api-keys']) {
      const make = (body: object) =>
        app.request(path, {
          method: 'POST',
          headers: { ...h(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'one mint', ...body }),
        });
      const res = await make({ rls_bypass: true });
      expect(res.status).toBe(200);
      const key = (await res.json()) as Record<string, unknown>;
      expect(key.rls_bypass).toBe(true);
      expect(String(key.key)).toStartWith('zvk_');
      expect(key).not.toHaveProperty('key_hash');
      expect((await make({ expires_at: 'not a date' })).status).toBe(400);
    }
  });

  it('GET /api/admin/audit returns the audit log', async () => {
    const res = await app.request('/api/admin/audit', { headers: h() });
    expect(res.status).toBe(200);
  });

  it('GET /api/admin/audit/export streams a CSV export', async () => {
    const res = await app.request('/api/admin/audit/export', { headers: h() });
    expect(res.status).toBe(200);
  });

  it('POST /api/admin/migrate is idempotent (no pending → ok)', async () => {
    const res = await app.request('/api/admin/migrate', { method: 'POST', headers: h() });
    // Already migrated by the harness boot → a clean no-op success.
    expect([200, 201]).toContain(res.status);
  });

  it('POST /api/admin/migrate applies a pending migration (runs on the pool, not the request role)', async () => {
    // 090's UP is a no-op, so un-recording it makes a harmless pending file.
    // On the request transaction the ledger write was refused: zveltio_rls may
    // not write zv_schema_versions (ensureRlsEnforcementRole).
    await sql`DELETE FROM zv_schema_versions WHERE version = 90`.execute(db);
    const res = await app.request('/api/admin/migrate', { method: 'POST', headers: h() });
    const back = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM zv_schema_versions WHERE version = 90
    `.execute(db);
    expect(res.status).toBe(200);
    expect(back.rows[0]?.n).toBe(1);
  });

  it('the audit entry of a migration does not record an address the caller wrote', async () => {
    const trusted = process.env.TRUSTED_PROXY;
    delete process.env.TRUSTED_PROXY;
    const res = await app.request('/api/admin/migrate', {
      method: 'POST',
      headers: { ...h(), 'x-forwarded-for': '9.9.9.9' },
    });
    if (trusted !== undefined) process.env.TRUSTED_PROXY = trusted;
    expect(res.status).toBe(200);
    const row = await sql<{ ip: string | null }>`
      SELECT ip FROM zv_audit_log WHERE resource_type = 'migration' ORDER BY created_at DESC LIMIT 1
    `.execute(db);
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0]?.ip).toBeNull();
  });

  it('GET /metrics takes its token from the header only', async () => {
    const before = process.env.METRICS_TOKEN;
    process.env.METRICS_TOKEN = 'scrape';
    const status = async (path: string, authorization?: string) =>
      (await app.request(path, authorization ? { headers: { authorization } } : {})).status;
    const seen = [
      await status('/metrics', 'Bearer scrape'),
      await status('/metrics', 'Bearer scrap'),
      await status('/metrics?token=scrape'),
    ];
    if (before === undefined) delete process.env.METRICS_TOKEN;
    else process.env.METRICS_TOKEN = before;
    expect(seen).toEqual([200, 401, 401]);
  });

  it.each(['/%zz', '/admin/%zz', '/files/%zz'])(
    'GET %s is a bad request, not a fault',
    async (p) => {
      const res = await app.request(p);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe('bad_request');
    },
  );

  it('requires a session — anonymous /api/admin/status is 401', async () => {
    const res = await app.request('/api/admin/status');
    expect(res.status).toBe(401);
  });
});
