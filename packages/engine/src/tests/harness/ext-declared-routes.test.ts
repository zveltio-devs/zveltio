/**
 * ADR 0039 slice 1: a route is declared in the manifest and answered by a plain
 * function, `(request, { params, host }) => Response`.
 *
 * Through the engine's own `/ext/*` chain (session, tenant, gate) and the real
 * load path (`finalizeExtensionLoad`), for an extension
 * isolated in a worker over the runner protocol (`process` transport): a
 * `public` route answers without a session, a `caller` route is authenticated as
 * every extension route, a path not declared does not exist, and `publicRoutes`
 * still opens a route as a deprecated alias. The gate decides a request's access
 * by the declared route it resolves to, method and path: a public pattern opens
 * no other method of its path, no `caller` route it overlaps, and no action.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { invalidateActivationCache } from '../../lib/extensions/activation.js';
import { jobQueueName } from '../../lib/extensions/jobs.js';
import { getAuth } from '../../lib/auth.js';
import { sessionPrefetch } from '../../middleware/session-prefetch.js';
import { tenantMiddleware } from '../../middleware/tenant.js';
import { extensionAuthGate } from '../../middleware/extension-auth-gate.js';
import { DEFAULT_TENANT_ID } from '../../lib/tenancy/index.js';
import {
  asAuditOwner,
  asEveryTenant,
  createGodSession,
  createMemberSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';
import { type WorkerFixtures, workerFixtures } from '../../testing/worker-fixture.js';

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = String(Date.now()).slice(-7);
const EXT = `drt-ext-${STAMP}`;
const BAD = `drtb${STAMP}`;
/** A name of two segments: the worker proxy must strip both. */
const NWEXT = `drtn${STAMP}/sub`;
const RES = `drt_res_${STAMP}`;

type Rec = Record<string, unknown>;

const routes = [
  { method: 'POST', path: '/hook/:id', access: 'public', handler: 'hook' },
  // Same shape as the public one, another method: authenticated.
  { method: 'GET', path: '/hook/x', access: 'caller', handler: 'mine' },
  { method: 'GET', path: '/me', access: 'caller', handler: 'mine' },
];

/** Routes, an action and a job: the engine keeps `/:a/:b`'s shape off `/actions/<name>`. */
const workerEntry = `
export default {
  name: '${EXT}',
  mountStrategy: 'subapp',
  routes: {
    hook: async (request, { params, host }) => Response.json({
      id: params.id, url: request.url, method: request.method,
      body: await request.text(), host: Object.keys(host).sort(),
      job: host.enqueue ? await host.enqueue('ingest', { id: params.id }) : null,
    }),
    mine: () => Response.json({ mine: true }),
    any: (_r, { params }) => Response.json({ any: params }),
  },
  actions: { noop: async () => 'ran' },
  // Declared model only (RFC v3 phase D slice 4): its register() registers nothing.
  async register() {},
};
`;
const JOBS_JS = 'export default { ingest: async () => {} };\n';
/** A public route, and a caller route of a shape that `/sub/login` would fill. */
const nestedEntry = `
export default {
  name: '${NWEXT}',
  mountStrategy: 'subapp',
  routes: {
    login: () => Response.json({ login: true }),
    secret: (request, { params }) => Response.json({ secret: params }),
  },
  async register() {},
};
`;
/** Names a handler its module does not export. */
const badEntry = `export default { name: '${BAD}', routes: {}, async register() {} };`;

d('a declared route answered by a plain function (ADR 0039)', () => {
  let engine: Hono;
  let db: Database;
  let app: Hono;
  let god = '';
  let member = '';
  let fx: WorkerFixtures;
  const load = (name: string, entry: string, manifest: Rec, files?: Record<string, string>) =>
    fx.load(name, entry, manifest, files ? { files } : undefined);
  const call = (ext: string, path: string, method = 'GET', cookie?: string, body?: string) =>
    app.request(`/ext/${ext}${path}`, {
      method,
      headers: { 'content-type': 'text/plain', ...(cookie ? { cookie } : {}) },
      ...(body === undefined ? {} : { body }),
    });

  beforeAll(async () => {
    ({ app: engine, db } = await getTestApp());
    god = await createGodSession(engine, db);
    member = (await createMemberSession(engine, db, {})).cookie;
    app = new Hono();
    app.use('/ext/*', sessionPrefetch(getAuth(), db));
    app.use('/ext/*', tenantMiddleware);
    app.use('/ext/*', extensionAuthGate(getAuth() as never, db));
    fx = workerFixtures(db, app);
    await load(
      EXT,
      workerEntry,
      {
        permissions: ['data:system'],
        collections: [RES],
        routes: [
          ...routes,
          // Two segments, so `/actions/noop` has its shape: the action stays the engine's.
          { method: 'POST', path: '/:a/:b', access: 'public', handler: 'any' },
        ],
        actions: [{ name: 'noop', permission: { resource: RES }, input: { type: 'object' } }],
        jobs: [
          {
            name: 'ingest',
            input: { type: 'object', properties: { id: { type: 'string' } } },
            fromPublicRoutes: ['/hook/:id'],
            retry: { limit: 0 },
          },
        ],
      },
      { 'engine/jobs.js': JOBS_JS },
    );
    await load(NWEXT, nestedEntry, {
      routes: [
        { method: 'GET', path: '/login', access: 'public', handler: 'login' },
        { method: 'GET', path: '/:a/:b', access: 'caller', handler: 'secret' },
      ],
    });
    invalidateActivationCache();
  }, 60_000);

  afterAll(async () => {
    invalidateActivationCache();
    await fx?.stop();
    if (!db) return;
    // The refused loads leave registry rows too (`${BAD}i`, `u`, `g`); a row with no
    // manifest makes every later default grant refuse, so they all go.
    await sql`DELETE FROM zv_extension_registry
               WHERE name IN (${EXT}, ${NWEXT}) OR name LIKE ${`${BAD}%`}`.execute(db);
    await sql`DELETE FROM pgboss.job WHERE name = ${jobQueueName(EXT, 'ingest')}`
      .execute(db)
      .catch(() => {});
    await asAuditOwner(db, (trx) =>
      sql`DELETE FROM zv_audit_log WHERE resource_id LIKE ${`${EXT}:%`}`.execute(trx),
    );
  });

  for (const [label, ext] of [['worker', EXT]] as const) {
    it(`${label}: a public route answers without a session, with its params and the caller's URL`, async () => {
      const res = await call(ext, '/hook/42', 'POST', undefined, 'payload');
      expect(res.status, await res.clone().text()).toBe(200);
      const body = (await res.json()) as Rec;
      expect(body).toMatchObject({ id: '42', method: 'POST', body: 'payload' });
      expect(String(body.url)).toEndWith(`/ext/${ext}/hook/42`);
      // ADR 0039 decision 4: what a route has today, and no more.
      expect(body.host).toEqual(['collections', 'enqueue', 'files', 'identity', 'own']);
    }, 30_000);

    it(`${label}: a caller route is authenticated as every extension route`, async () => {
      expect((await call(ext, '/me')).status).toBe(401);
      const res = await call(ext, '/me', 'GET', member);
      expect([res.status, await res.json()]).toEqual([200, { mine: true }]);
    }, 30_000);

    it(`${label}: a public pattern opens neither another method nor a caller route of its shape`, async () => {
      // `GET /hook/x` is declared `caller`; `/hook/:id` is public for POST only.
      expect((await call(ext, '/hook/x')).status).toBe(401);
      expect((await call(ext, '/hook/x', 'GET', member)).status).toBe(200);
      // GET of the public path is declared by no route.
      expect((await call(ext, '/hook/42')).status).toBe(401);
    }, 30_000);

    it(`${label}: a path that is not declared does not exist`, async () => {
      expect((await call(ext, '/nothing', 'GET', member)).status).toBe(404);
      expect((await call(ext, '/hook/42', 'GET', member)).status).toBe(404);
      expect((await call(ext, '/hook/42/more', 'POST', member)).status).toBe(404);
      // Anonymous: refused before routing, as every undeclared extension path.
      expect((await call(ext, '/nothing')).status).toBe(401);
    }, 30_000);
  }

  it('worker: a name of two segments is served the route the gate decided on', async () => {
    // The proxy stripped a fixed `/ext/<one segment>`, so the worker was handed
    // `/sub/login`: the anonymous caller of the public `/login` was answered by
    // the `caller` route `/:a/:b`, and every route of the name 404ed.
    const pub = await call(NWEXT, '/login');
    expect([pub.status, await pub.json()]).toEqual([200, { login: true }]);
    expect((await call(NWEXT, '/q/w')).status).toBe(401);
    const own = await call(NWEXT, '/q/w', 'GET', member);
    expect([own.status, await own.json()]).toEqual([200, { secret: { a: 'q', b: 'w' } }]);
  }, 30_000);

  it('worker: host.enqueue queues a job that names the declared public route', async () => {
    const res = await call(EXT, '/hook/77', 'POST', undefined, 'x');
    const { job } = (await res.json()) as { job: string };
    expect(job).toBeString();
    const rows = await asEveryTenant(
      db,
      async (trx) =>
        (
          await sql<{ route: string }>`
          SELECT metadata->>'route' AS route FROM zv_audit_log
           WHERE event_type = 'extension.job.enqueued' AND metadata->>'jobId' = ${job}`.execute(trx)
        ).rows,
    );
    // The declared pattern, not the path sent: a token in the URL stays out of the trail.
    expect(rows).toEqual([{ route: '/hook/:id' }]);
  }, 30_000);

  it('a public pattern of the shape of /actions/<name> leaves the action to the engine', async () => {
    // Served by the declared route anywhere else.
    const other = await call(EXT, '/x/y', 'POST');
    expect([other.status, await other.json()]).toEqual([200, { any: { a: 'x', b: 'y' } }]);
    // The action route is mounted first and needs the gate's principal.
    const res = await app.request(`/ext/${EXT}/actions/noop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: god },
      body: '{}',
    });
    expect([res.status, await res.json()]).toEqual([200, { result: 'ran' }]);
    expect((await call(EXT, '/actions/noop', 'POST', undefined, '{}')).status).toBe(401);
  }, 30_000);

  it('refuses to load a route whose handler the module does not export', async () => {
    await expect(
      load(BAD, badEntry, {
        routes: [{ method: 'GET', path: '/a', access: 'caller', handler: 'ghost' }],
      }),
    ).rejects.toThrow('names handler "ghost"');
  }, 30_000);

  it('a firm that turned a worker-isolated extension off gets 404', async () => {
    // The worker proxy registered its routes before its activation middleware,
    // and a route answers without calling `next`: a signed-in caller of a firm
    // that switched a worker-isolated extension off was answered 200.
    expect((await call(EXT, '/me', 'GET', member)).status).toBe(200);
    await sql`
      INSERT INTO zv_extension_registry (name, display_name, tenant_id, is_installed, is_enabled)
      VALUES (${EXT}, ${EXT}, ${DEFAULT_TENANT_ID}, true, false)
    `.execute(db);
    invalidateActivationCache();
    try {
      for (const ext of [EXT]) {
        const res = await call(ext, '/me', 'GET', member);
        expect([ext, res.status, await res.json()]).toEqual([ext, 404, { error: 'Not found' }]);
      }
    } finally {
      await sql`DELETE FROM zv_extension_registry
                 WHERE name = ${EXT} AND tenant_id IS NOT NULL`.execute(db);
      invalidateActivationCache();
    }
  }, 30_000);
});
