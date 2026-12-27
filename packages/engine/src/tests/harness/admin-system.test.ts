/**
 * Phase C — /api/admin system routes (routes/admin/system-routes.ts).
 */

import { beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import { sql } from 'kysely';
import { DDLManager } from '../../lib/data/index.js';
import {
  asDefaultTenant,
  createGodSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

d('admin system routes (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;

  beforeAll(async () => {
    const ctx = await getTestApp();
    app = ctx.app;
    db = ctx.db;
    cookie = await createGodSession(app, ctx.db);
  });

  it('GET /api/admin/status returns database and cache health', async () => {
    const res = await app.request('/api/admin/status', { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; database: { status: string } };
    expect(body.status).toBe('ok');
    expect(body.database.status).toBe('connected');
  });

  it('GET /api/admin/field-types returns the registry', async () => {
    const res = await app.request('/api/admin/field-types', { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toBeDefined();
  });

  it('GET /api/admin/schema returns migration status', async () => {
    const res = await app.request('/api/admin/schema', { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { migrations?: unknown[]; max_schema_version?: number };
    expect(Array.isArray(body.migrations)).toBe(true);
    expect(typeof body.max_schema_version).toBe('number');
  });

  it('GET /api/admin/onboarding/status returns setup progress', async () => {
    const res = await app.request('/api/admin/onboarding/status', { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { completed: boolean; steps: Record<string, boolean> };
    expect(typeof body.completed).toBe('boolean');
    expect(typeof body.steps).toBe('object');
  });

  it('GET /api/admin/revisions returns audit trail rows', async () => {
    const res = await app.request('/api/admin/revisions?limit=5', { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { revisions?: unknown[] };
    expect(Array.isArray(body.revisions)).toBe(true);
  });

  it('GET /api/admin/slow-queries returns recent slow query log', async () => {
    const res = await app.request('/api/admin/slow-queries?limit=5', { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { slow_queries?: unknown[] };
    expect(Array.isArray(body.slow_queries)).toBe(true);
  });

  it('GET /api/admin/stats returns engine counters', async () => {
    const res = await app.request('/api/admin/stats', { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body).toBe('object');
  });

  it('GET /api/admin/stats counts the records of each collection', async () => {
    // The Studio used to add up one `?limit=1` request per collection, and a
    // failed one counted as 0; the engine now answers the count itself.
    const name = `hstats_${Date.now()}`;
    await DDLManager.createCollection(db, {
      name,
      fields: [{ name: 'title', type: 'text', required: false, unique: false, indexed: false }],
    } as never);
    try {
      const table = DDLManager.getTableName(name);
      await asDefaultTenant(db, sql`INSERT INTO ${sql.table(table)} (title) VALUES ('a'), ('b')`);
      const res = await app.request('/api/admin/stats', { headers: { cookie } });
      const { records } = (await res.json()) as {
        records: { total: number; by_collection: Record<string, number> } | null;
      };
      expect(records?.by_collection[name]).toBe(2);
      expect(records!.total).toBeGreaterThanOrEqual(2);
    } finally {
      await dropTestCollection(db, name);
    }
  }, 60_000);

  it("GET /api/admin/stats counts today's API calls from the request log", async () => {
    // The count used to come from the tenant quota's usage ledger, which only a
    // Valkey-backed quota ever wrote. The request log is written on every install.
    const before = await app.request('/api/admin/stats', { headers: { cookie } });
    const { api_calls_today: n0 } = (await before.json()) as { api_calls_today: number };
    await db
      .insertInto('zv_request_logs')
      .values({ method: 'GET', path: '/api/probe', status: 200, duration_ms: 1 })
      .execute();
    const res = await app.request('/api/admin/stats', { headers: { cookie } });
    const { api_calls_today: n1 } = (await res.json()) as { api_calls_today: number };
    expect(n1).toBeGreaterThan(n0);
  });

  it('GET /api/admin/audit returns recent audit rows', async () => {
    const res = await app.request('/api/admin/audit?limit=5', { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { audit?: unknown[] };
    expect(Array.isArray(body.audit)).toBe(true);
  });

  it('GET /api/admin/audit?reads=0 leaves out what an owner only looked at', async () => {
    const list = async (q: string) => {
      const res = await app.request(`/api/admin/audit?event_type=god_action&limit=100${q}`, {
        headers: { cookie },
      });
      const body = (await res.json()) as { audit: Array<{ resource_type: string }> };
      return body.audit.map((r) => r.resource_type);
    };
    for (const type of ['GET', 'POST']) {
      await sql`INSERT INTO zv_audit_log (event_type, resource_type, resource_id)
                VALUES ('god_action', ${type}, '/api/x')`.execute(db);
    }
    expect(await list('')).toContain('GET');
    const changes = await list('&reads=0');
    expect(changes).toContain('POST');
    expect(changes).not.toContain('GET');
  });

  it('GET /api/admin/logs names the account, and keeps the line of a deleted one', async () => {
    const id = crypto.randomUUID();
    const [me] = (
      await sql<{ id: string; email: string }>`SELECT id, email FROM "user" LIMIT 1`.execute(db)
    ).rows;
    for (const user of [me!.id, `gone-${id}`]) {
      await sql`INSERT INTO zv_request_logs (method, path, status, duration_ms, user_id)
                VALUES ('GET', ${`/api/named/${id}`}, 200, 1, ${user})`.execute(db);
    }
    const res = await app.request(`/api/admin/logs?path=/api/named/${id}`, { headers: { cookie } });
    const { logs } = (await res.json()) as { logs: Array<{ user_email: string | null }> };
    expect(logs.map((l) => l.user_email).toSorted()).toEqual([me!.email, null]);
  });

  // A malformed `page` or `limit` used to reach SQL as NaN or a negative
  // OFFSET/LIMIT, which Postgres refuses: a 500 for a typo in a query string.
  for (const path of [
    '/api/admin/audit',
    '/api/admin/logs',
    '/api/admin/api-keys',
    '/api/admin/revisions',
    '/api/api-keys',
    '/api/users',
    '/api/storage',
    '/api/notifications',
    '/api/revisions',
  ]) {
    it(`GET ${path} answers a malformed page or limit with the default page`, async () => {
      for (const q of [
        'page=0',
        'page=-3',
        'page=abc',
        'page=99999999999999999999',
        'limit=-1',
        'limit=abc',
        'limit=0',
      ]) {
        const res = await app.request(`${path}?${q}`, { headers: { cookie } });
        expect(`${q} ${res.status}`).toBe(`${q} 200`);
      }
    });
  }

  it('rejects unauthenticated admin status', async () => {
    const res = await app.request('/api/admin/status');
    expect([401, 403]).toContain(res.status);
  });
});
