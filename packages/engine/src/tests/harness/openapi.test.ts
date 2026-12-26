/**
 * Phase C — /api/openapi.json spec generation (routes/openapi.ts).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { toJsonb } from '../../lib/jsonb.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';
import { buildSpec } from '../../routes/openapi.js';

interface Schema {
  type?: string | string[];
  format?: string;
  enum?: string[];
  minimum?: number;
  items?: Schema;
  properties?: Record<string, Schema>;
}
interface Operation {
  requestBody: { content: { 'application/json': { schema: Schema } } };
  responses: Record<string, unknown>;
}

/** A value the schema describes, with every member it names. */
function sample(s: Schema): unknown {
  const type = Array.isArray(s.type) ? s.type[0] : s.type;
  if (s.enum) return s.enum[0];
  if (type === 'object') {
    return Object.fromEntries(Object.entries(s.properties ?? {}).map(([k, v]) => [k, sample(v)]));
  }
  if (type === 'array') return s.items ? [sample(s.items)] : [];
  if (type === 'integer') return s.minimum ?? 1;
  if (type === 'boolean') return true;
  if (s.format === 'date-time') return new Date(Date.now() + 86_400_000).toISOString();
  if (s.format === 'uri') return 'https://93.184.216.34/openapi';
  return 'openapi_sample';
}

const d = harnessAvailable() ? describe : describe.skip;

d('OpenAPI spec route (in-process)', () => {
  let app: Hono;
  let cookie: string;
  let db: Database;
  let appName: { value: unknown } | undefined;

  beforeAll(async () => {
    const ctx = await getTestApp();
    app = ctx.app;
    db = ctx.db;
    // The documented bodies name a collection, and it must exist.
    await sql`INSERT INTO zvd_collections (name, display_name) VALUES ('openapi_sample', 'x')
              ON CONFLICT DO NOTHING`.execute(db);
    appName = await db
      .selectFrom('zv_settings')
      .select('value')
      .where('key', '=', 'app_name')
      .executeTakeFirst();
    cookie = await createGodSession(app, ctx.db);
  });

  // What the documented bodies wrote: an active webhook would hear every later file's writes.
  afterAll(async () => {
    if (db) await sql`DELETE FROM zvd_collections WHERE name = 'openapi_sample'`.execute(db);
    if (!db) return;
    await sql`DELETE FROM zvd_webhooks WHERE name = 'openapi_sample'`.execute(db);
    await sql`DELETE FROM zv_api_keys WHERE name = 'openapi_sample'`.execute(db);
    await sql`DELETE FROM zvd_push_tokens WHERE token = 'openapi_sample'`.execute(db);
    await sql`DELETE FROM zvd_column_permissions WHERE collection_name = 'openapi_sample'`.execute(
      db,
    );
    await (appName
      ? sql`UPDATE zv_settings SET value = ${toJsonb(appName.value)} WHERE key = 'app_name'`
      : sql`DELETE FROM zv_settings WHERE key = 'app_name'`
    ).execute(db);
  });

  it('GET /api/openapi.json returns the OpenAPI document', async () => {
    const res = await app.request('/api/openapi.json', { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { openapi?: string; paths?: Record<string, unknown> };
    expect(body.openapi).toBe('3.1.0');
    expect(typeof body.paths).toBe('object');
    expect(body.paths?.['/health']).toBeDefined();
  });

  it('includes core data routes in the spec', async () => {
    const res = await app.request('/api/openapi.json', { headers: { cookie } });
    const body = (await res.json()) as { paths?: Record<string, unknown> };
    const paths = Object.keys(body.paths ?? {});
    expect(paths.some((p) => p.includes('/data'))).toBe(true);
  });

  // routes/openapi.ts: in production the spec is admin-only unless the
  // operator sets OPENAPI_PUBLIC=true (a registered mode, so the boot warns).
  async function inProduction(env: Record<string, string | undefined>, fn: () => Promise<void>) {
    const saved = { NODE_ENV: process.env.NODE_ENV, OPENAPI_PUBLIC: process.env.OPENAPI_PUBLIC };
    Object.assign(process.env, { NODE_ENV: 'production', OPENAPI_PUBLIC: undefined, ...env });
    if (process.env.OPENAPI_PUBLIC === undefined) delete process.env.OPENAPI_PUBLIC;
    try {
      await fn();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  it('in production refuses an anonymous caller', async () => {
    await inProduction({}, async () => {
      const res = await app.request('/api/openapi.json');
      expect(res.status).toBe(401);
    });
  });

  it('in production serves anyone only with OPENAPI_PUBLIC=true', async () => {
    await inProduction({ OPENAPI_PUBLIC: 'TRUE' }, async () => {
      expect((await app.request('/api/openapi.json')).status).toBe(401);
    });
    await inProduction({ OPENAPI_PUBLIC: 'true' }, async () => {
      expect((await app.request('/api/openapi.json')).status).toBe(200);
    });
  });

  it('names only addresses the engine mounts', () => {
    const shape = (path: string) => path.replace(/:[^/]+|\{[^}/]+\}/g, '{}').replace(/\/$/, '');
    const mounted = new Set(app.routes.map((r) => `${r.method} ${shape(r.path)}`));
    const missing: string[] = [];
    for (const [path, item] of Object.entries(buildSpec().paths)) {
      // better-auth serves these behind one wildcard route.
      if (path.startsWith('/auth/')) continue;
      for (const method of Object.keys(item)) {
        if (method.startsWith('x-')) continue;
        const address = `${method.toUpperCase()} ${shape(`/api${path}`)}`;
        if (!mounted.has(address)) missing.push(address);
      }
    }
    expect(missing).toEqual([]);
  });

  it('DELETE of a collection that does not exist is 404', async () => {
    const res = await app.request('/api/collections/openapi_none', {
      method: 'DELETE',
      headers: { cookie },
    });
    expect(res.status).toBe(404);
  });

  // The body is built from the schema itself, every member included, so a member
  // the route refuses or a status it does not answer fails here.
  it.each([
    ['post', '/webhooks', '/webhooks'],
    ['post', '/api-keys', '/api-keys'],
    ['post', '/notifications/push-tokens', '/notifications/push-tokens'],
    ['post', '/realtime/broadcast/{channel}', '/realtime/broadcast/openapi'],
    ['post', '/admin/column-permissions', '/admin/column-permissions'],
    ['put', '/settings/{key}', '/settings/app_name'],
  ])(
    '%s %s takes the documented body and answers the documented status',
    async (method, path, at) => {
      const operation = (buildSpec().paths as unknown as Record<string, Record<string, Operation>>)[
        path
      ]![method]!;
      const res = await app.request(`/api${at}`, {
        method: method.toUpperCase(),
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify(sample(operation.requestBody.content['application/json'].schema)),
      });
      expect({ status: res.status, body: res.ok ? '' : await res.text() }).toEqual({
        status: Number(Object.keys(operation.responses).find((s) => s.startsWith('2'))),
        body: '',
      });
    },
  );
});
