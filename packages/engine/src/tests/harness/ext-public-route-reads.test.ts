/**
 * ADR 0020: a worker's public route reads as the tenant's `public` role.
 *
 * A declared public route has no gate principal: its `host.collections` reads
 * as the anonymous visitor of ADR 0017 — the `public` role's Casbin grants, row
 * rules and column permissions, deny by default — even when the visitor is
 * signed in. It never writes. A caller route still reads as its principal. Each
 * request is charged once against the anonymous read rate limit, however many
 * reads it makes. A host call outliving its request is refused
 * (`worker-declared-model-only.test.ts`); a public route has no `asSystem`
 * (`ext-route-host-collections.test.ts`).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { invalidateActivationCache } from '../../lib/extensions/activation.js';
import { DDLManager } from '../../lib/data/index.js';
import { getAuth } from '../../lib/auth.js';
import { sessionPrefetch } from '../../middleware/session-prefetch.js';
import { tenantMiddleware } from '../../middleware/tenant.js';
import { extensionAuthGate } from '../../middleware/extension-auth-gate.js';
import {
  getEnforcer,
  invalidateAllPermissionCaches,
  invalidateRlsCache,
} from '../../lib/tenancy/index.js';
import { clearLocalRateLimitCache } from '../../middleware/rate-limit.js';
import {
  asTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';
import { type WorkerFixtures, workerFixtures } from '../../testing/worker-fixture.js';

const d = harnessAvailable() ? describe : describe.skip;
const TENANT_A = '00000000-0000-0000-0000-000000000001';
const STAMP = String(Date.now()).slice(-7);
const COLL = `prr_${STAMP}`;
const EXT = `prr-ext-${STAMP}`;
const B = { id: crypto.randomUUID(), slug: `prr-b-${STAMP}` };

type Rec = Record<string, unknown>;

/** Each read answers `{ status, body }` with the data API's status; `many` its own. */
const ENTRY = `
const answer = async (fn) => {
  try {
    const body = await fn();
    return Response.json(body === null ? { status: 404 } : { status: 200, body });
  } catch (e) { return Response.json({ status: e.status ?? 418, error: String(e.message) }); }
};
export default {
  name: '${EXT}',
  routes: {
    list: (request, { host }) => answer(() => host.collections.list('${COLL}')),
    one: (request, { params, host }) => answer(() => host.collections.read('${COLL}', params.id)),
    write: (request, { host }) => answer(() => host.collections.insert('${COLL}', { title: 'from-public-route' })),
    both: async (request, { host }) => {
      const [a, b] = await Promise.all([host.collections.list('${COLL}'), host.collections.list('${COLL}')]);
      return Response.json({ a, b });
    },
    many: async (request, { host }) => {
      try { for (let n = 0; n < 3; n++) await host.collections.list('${COLL}'); }
      catch (e) { return Response.json({ error: String(e.message) }, { status: e.status ?? 500 }); }
      return Response.json({});
    },
    // Lets a host refusal through: the worker answers it, not the handler.
    uncaught: async (request, { host }) => {
      for (let n = 0; n < 3; n++) await host.collections.list('${COLL}');
      return Response.json({});
    },
  },
  async register() {},
};
`;

d('a worker public route reads as the public role (ADR 0020)', () => {
  let engine: Hono;
  let db: Database;
  let app: Hono;
  let god = '';
  /** A member granted nothing on the collection. */
  let member = '';
  let published = '';
  let draft = '';
  let ruleId = '';
  let fx: WorkerFixtures;

  const get = async (path: string, cookie?: string) => {
    const res = await app.request(`/ext/${EXT}${path}`, { headers: cookie ? { cookie } : {} });
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as { status: number; body?: Rec; error?: string };
  };
  const titles = (a: { body?: Rec }) =>
    ((a.body?.records ?? []) as Rec[]).map((r) => r.title).sort();
  const grant = async (on: boolean, action = 'read') => {
    const e = await getEnforcer();
    if (on) await e.addPolicy('public', TENANT_A, COLL, action);
    else await e.removePolicy('public', TENANT_A, COLL, action);
    await invalidateAllPermissionCaches();
  };
  /** Put back the row migration 107 seeds: later files check each tier has one. */
  const restoreAnonReadRow = async () => {
    await sql`INSERT INTO zv_rate_limit_configs (key_prefix, window_ms, max_requests, description)
              VALUES ('anon-read', 60000, 100, 'Anonymous data API reads, per IP')
              ON CONFLICT (key_prefix) DO UPDATE SET window_ms = 60000, max_requests = 100`.execute(
      db,
    );
    clearLocalRateLimitCache('anon-read');
  };

  beforeAll(async () => {
    ({ app: engine, db } = await getTestApp());
    god = await createGodSession(engine, db);
    member = (await createMemberSession(engine, db, {})).cookie;
    const text = (name: string) =>
      ({ name, type: 'text', required: false, unique: false, indexed: false }) as never;
    await DDLManager.createCollection(
      db,
      { name: COLL, fields: [text('title'), text('status'), text('secret')] } as never,
      { extension: EXT, defaultGrants: false },
    );
    const create = async (body: Rec) => {
      const res = await engine.request(`/api/data/${COLL}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: god },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { id: string }).id;
    };
    published = await create({ title: 'pub', status: 'published', secret: 's1' });
    draft = await create({ title: 'draft', status: 'draft', secret: 's2' });
    // Another tenant's published row: no visitor of tenant A reads it, god or not.
    await sql`INSERT INTO zv_tenants (id, slug, name, status)
              VALUES (${B.id}::uuid, ${B.slug}, 'prrb', 'active')`.execute(db);
    await asTenant(db, B.id, (trx) =>
      sql`INSERT INTO ${sql.table(`zvd_${COLL}`)} (title, status, tenant_id)
          VALUES ('other-firm', 'published', ${B.id}::uuid)`.execute(trx),
    );

    app = new Hono();
    app.use('/ext/*', sessionPrefetch(getAuth(), db));
    app.use('/ext/*', tenantMiddleware);
    app.use('/ext/*', extensionAuthGate(getAuth() as never, db));
    fx = workerFixtures(db, app);
    await fx.load(EXT, ENTRY, {
      permissions: ['data:write'],
      collections: [COLL],
      routes: [
        { method: 'GET', path: '/pub/list', access: 'public', handler: 'list' },
        { method: 'GET', path: '/pub/one/:id', access: 'public', handler: 'one' },
        { method: 'POST', path: '/pub/write', access: 'public', handler: 'write' },
        { method: 'GET', path: '/pub/both', access: 'public', handler: 'both' },
        { method: 'GET', path: '/pub/many', access: 'public', handler: 'many' },
        { method: 'GET', path: '/pub/uncaught', access: 'public', handler: 'uncaught' },
        { method: 'GET', path: '/priv/list', access: 'caller', handler: 'list' },
      ],
    });
    invalidateActivationCache();
  }, 120_000);

  afterAll(async () => {
    invalidateActivationCache();
    await fx?.stop();
    if (!db) return;
    await grant(false).catch(() => {});
    await grant(false, 'create').catch(() => {});
    if (ruleId) {
      await sql`DELETE FROM zvd_rls_policies WHERE id = ${ruleId}::uuid`
        .execute(db)
        .catch(() => {});
      await invalidateRlsCache(COLL).catch(() => {});
    }
    await sql`DELETE FROM zvd_column_permissions WHERE collection_name = ${COLL}`
      .execute(db)
      .catch(() => {});
    await sql`DELETE FROM zv_extension_registry WHERE name = ${EXT}`.execute(db);
    await asTenant(db, B.id, (trx) =>
      sql`DELETE FROM ${sql.table(`zvd_${COLL}`)} WHERE tenant_id = ${B.id}::uuid`.execute(trx),
    ).catch(() => {});
    await dropTestCollection(db, COLL).catch(() => {});
    await sql`DELETE FROM zv_tenants WHERE id = ${B.id}::uuid`.execute(db).catch(() => {});
    await restoreAnonReadRow().catch(() => {});
  });

  it('with no grant, public reads nothing: 403 on both members, no rows', async () => {
    for (const path of ['/pub/list', `/pub/one/${published}`]) {
      const a = await get(path);
      expect(a.status).toBe(403);
      expect(JSON.stringify(a)).not.toContain('s1');
    }
  }, 30_000);

  it('granted read: rows, under the public row rule and column permission', async () => {
    await grant(true);
    const rule = await engine.request('/api/admin/rls', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: JSON.stringify({
        collection: COLL,
        role: 'public',
        filter_field: 'status',
        filter_op: 'eq',
        filter_value_source: 'static:published',
      }),
    });
    expect(rule.status).toBe(201);
    ruleId = ((await rule.json()) as { policy: { id: string } }).policy.id;
    const col = await engine.request('/api/admin/column-permissions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: JSON.stringify({
        collection_name: COLL,
        column_name: 'secret',
        role: 'public',
        can_read: false,
        can_write: false,
      }),
    });
    expect([200, 201]).toContain(col.status);

    const list = await get('/pub/list');
    expect(list.status).toBe(200);
    expect(titles(list)).toEqual(['pub']);
    expect(((list.body!.records as Rec[])[0] as Rec).secret).toBeUndefined();
    const one = await get(`/pub/one/${published}`);
    expect(one.status).toBe(200);
    expect(one.body!.secret).toBeUndefined();
    expect((await get(`/pub/one/${draft}`)).status).toBe(404);
  });

  it('a signed-in visitor of a public route reads as public, not as themselves', async () => {
    // God, or a member the database refuses the collection: the read is the public role's.
    for (const cookie of [god, member]) {
      const a = await get('/pub/list', cookie);
      expect(a.status).toBe(200);
      expect(titles(a)).toEqual(['pub']);
      expect(((a.body!.records as Rec[])[0] as Rec).secret).toBeUndefined();
      expect((await get(`/pub/one/${published}`, cookie)).status).toBe(200);
      expect((await get(`/pub/one/${draft}`, cookie)).status).toBe(404);
    }
    // The member's own caller route is refused, as the member is.
    expect((await get('/priv/list', member)).status).toBe(403);
  });

  it('a caller route still reads as its principal', async () => {
    const a = await get('/priv/list', god);
    expect(a.status).toBe(200);
    // God's read bypass is instance-wide, so every firm's rows.
    expect(titles(a)).toEqual(['draft', 'other-firm', 'pub']);
    // Anonymous, the caller route is the gate's 401.
    expect((await app.request(`/ext/${EXT}/priv/list`)).status).toBe(401);
  });

  it('a public route cannot write, even with public granted create', async () => {
    await grant(true, 'create');
    try {
      const res = await app.request(`/ext/${EXT}/pub/write`, { method: 'POST' });
      const a = (await res.json()) as { status: number; error?: string };
      expect(a.status).not.toBe(200);
      expect(a.error).toContain('createRecord');
    } finally {
      await grant(false, 'create');
    }
    const all = await get('/priv/list', god);
    expect(titles(all)).toEqual(['draft', 'other-firm', 'pub']);
  });

  it('two reads at once both read as public, a signed-in visitor or not', async () => {
    for (const cookie of [god, undefined]) {
      const res = await app.request(`/ext/${EXT}/pub/both`, {
        headers: cookie ? { cookie } : {},
      });
      expect(res.status, await res.clone().text()).toBe(200);
      const body = (await res.json()) as { a: Rec; b: Rec };
      for (const side of [body.a, body.b]) {
        expect((side.records as Rec[]).map((r) => r.title)).toEqual(['pub']);
      }
    }
    // The visitor's own caller route reads as them again after.
    expect(titles(await get('/priv/list', god))).toEqual(['draft', 'other-firm', 'pub']);
  });

  it('charges the anonymous read rate limit once per request, and refuses past it', async () => {
    await sql`INSERT INTO zv_rate_limit_configs (key_prefix, window_ms, max_requests)
              VALUES ('anon-read', 60000, 2)
              ON CONFLICT (key_prefix) DO UPDATE SET window_ms = 60000, max_requests = 2`.execute(
      db,
    );
    clearLocalRateLimitCache('anon-read');
    // The limiter stands down under NODE_ENV=test; the address is the bucket.
    const env = { NODE_ENV: process.env.NODE_ENV, TRUSTED_PROXY: process.env.TRUSTED_PROXY };
    process.env.NODE_ENV = 'production';
    process.env.TRUSTED_PROXY = 'true';
    const ip = `198.51.100.${(Number(STAMP) % 250) + 1}`;
    try {
      const many = () => app.request(`/ext/${EXT}/pub/many`, { headers: { 'x-real-ip': ip } });
      // Three reads each, one unit each: the budget of two admits two requests.
      expect((await many()).status).toBe(200);
      expect((await many()).status).toBe(200);
      // Refused: the limiter throws before the read, and its 429 crosses to the
      // worker and back as the engine's problem, with the limiter's Retry-After.
      const refused = await app.request(`/ext/${EXT}/pub/uncaught`, {
        headers: { 'x-real-ip': ip },
      });
      expect(refused.status).toBe(429);
      expect(refused.headers.get('content-type')).toContain('application/problem+json');
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(((await refused.json()) as { code: string }).code).toBe('rate_limited');
    } finally {
      process.env.NODE_ENV = env.NODE_ENV;
      if (env.TRUSTED_PROXY === undefined) delete process.env.TRUSTED_PROXY;
      else process.env.TRUSTED_PROXY = env.TRUSTED_PROXY;
      await restoreAnonReadRow();
    }
  });
});
