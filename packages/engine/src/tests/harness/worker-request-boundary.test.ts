// What crosses from a request into a worker-isolated extension, on the process
// transport (the runner protocol), behind the real `/ext/*` chain.
//
//   - The caller's credentials do not: the host proxy handed the worker every
//     header, so an untrusted extension read the caller's cookie, bearer token or
//     API key and could replay them as the caller. A public route gets back only
//     the ones its route entry names in `forwardCredentials` and an operator
//     approved, on that method only (v2 entry 7); signature headers
//     (`stripe-signature`, `x-hub-signature-256`) always pass.
//   - No SQL crosses from the worker (RFC extension-model-v3 decision 2), and
//     a worker is declared model only (phase D slice 4): its `/hook` and `/fwd`
//     are declared routes. (The reach cases, which held a worker's `ctx.db` to
//     the caller's membership, grants and column rules while the SQL bridge
//     existed, went with it.)
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { getAuth } from '../../lib/auth.js';
import { revokeExtensionDbRoles } from '../../lib/extensions/ext-db-role.js';
import { extensionLoader } from '../../lib/extensions/extension-loader.js';
import { buildExtensionInternals } from '../../lib/extensions/internals.js';
import { engineEvents } from '../../lib/runtime/index.js';
import { _resetWorkerHostForTests, getWorkerHost } from '../../lib/worker-extension-host.js';
import { extensionAuthGate } from '../../middleware/extension-auth-gate.js';
import { sessionPrefetch } from '../../middleware/session-prefetch.js';
import { tenantMiddleware } from '../../middleware/tenant.js';
import { createMemberSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';
import { signAsOperator } from '../../testing/operator-signed.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = String(Date.now()).slice(-7);
const EXT = `wkbndp${SFX}`;
const HEADERS = [
  'cookie',
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'stripe-signature',
  'x-hub-signature-256',
];

/** Declared routes answering with the headers they were handed. */
const workerEntry = (name: string) => `
const seen = (request) => Response.json(Object.fromEntries(${JSON.stringify(HEADERS)}.map((h) => [h, request.headers.get(h)])));
export default { name: '${name}', routes: { hook: seen, fwd: seen, fwdDelete: seen }, async register() {} };
`;

async function writeExt(base: string, name: string) {
  const dir = join(base, name);
  mkdirSync(join(dir, 'engine'), { recursive: true });
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({
      name,
      version: '1.0.0',
      routes: [
        { method: 'POST', path: '/hook', access: 'public', handler: 'hook' },
        {
          method: 'POST',
          path: '/fwd',
          access: 'public',
          handler: 'fwd',
          forwardCredentials: ['authorization'],
        },
        // The same path under another method: not approved, not forwarded.
        { method: 'DELETE', path: '/fwd', access: 'public', handler: 'fwdDelete' },
      ],
      engine: { entry: 'engine/index.js', bundled: true, isolation: 'worker' },
    }),
  );
  writeFileSync(join(dir, 'engine', 'index.js'), workerEntry(name));
  // Signed, as in production.
  await signAsOperator(dir, name);
}

d('a worker extension is handed no caller credentials', () => {
  let db: Database;
  let base = '';
  const app = new Hono();
  const out = {} as Record<string, unknown>;
  let loadError: string | undefined;
  const saved = {
    transport: process.env.ZVELTIO_EXT_TRANSPORT,
    ctx: extensionLoader.ctx,
  };

  const call = async (path: string, headers: Record<string, string>, method = 'GET') => {
    const r = await app.request(`/ext/${EXT}${path}`, { method, headers });
    const text = await r.text();
    try {
      return { status: r.status, body: JSON.parse(text) as unknown };
    } catch {
      return { status: r.status, body: text };
    }
  };

  beforeAll(async () => {
    const { app: engine, db: tdb } = await getTestApp();
    db = tdb;
    const member = await createMemberSession(engine, db, {});

    app.use('/ext/*', sessionPrefetch(getAuth(), db));
    app.use('/ext/*', tenantMiddleware);
    app.use('/ext/*', extensionAuthGate(getAuth() as never, db));
    _resetWorkerHostForTests();
    getWorkerHost(app);
    const ctx = {
      ...(extensionLoader.ctx ?? {}),
      db,
      auth: getAuth(),
      events: engineEvents,
      fieldTypeRegistry: { register() {} },
      internals: buildExtensionInternals(),
    } as never;
    extensionLoader.ctx = ctx;

    base = mkdtempSync(join(tmpdir(), 'wkr-bnd-'));
    await sql`DELETE FROM zv_extension_registry WHERE name = ${EXT}`.execute(db);
    await sql`INSERT INTO zv_extension_registry
                (name, display_name, tenant_id, is_installed, is_enabled)
              VALUES (${EXT}, ${EXT}, NULL, true, true)`.execute(db);
    // Approved, so `POST /fwd` gets its credential back (migration 071); the
    // unapproved case is worker-forward-approval.test.ts.
    await sql`INSERT INTO zv_extension_forward_approvals (name, approved)
              VALUES (${EXT}, '{"POST /fwd":["authorization"]}'::jsonb)
              ON CONFLICT (name) DO UPDATE SET approved = EXCLUDED.approved`.execute(db);
    await writeExt(base, EXT);
    process.env.ZVELTIO_EXT_TRANSPORT = 'process';
    await extensionLoader.loadExtension(EXT, app, ctx, base);
    loadError = extensionLoader.getLastLoadError(EXT);

    const creds = {
      cookie: member.cookie,
      authorization: 'Bearer caller-token',
      'proxy-authorization': 'Basic cHJveHk6cHc=',
      'x-api-key': 'caller-api-key',
      'stripe-signature': 't=1,v1=abc',
      'x-hub-signature-256': 'sha256=0123',
    };
    out.hook = await call('/hook', creds, 'POST');
    out.fwd = await call('/fwd', creds, 'POST');
    out.fwdDelete = await call('/fwd', creds, 'DELETE');
  }, 180_000);

  afterAll(async () => {
    await getWorkerHost(app).stopAll();
    if (saved.transport === undefined) delete process.env.ZVELTIO_EXT_TRANSPORT;
    else process.env.ZVELTIO_EXT_TRANSPORT = saved.transport;
    extensionLoader.ctx = saved.ctx;
    _resetWorkerHostForTests();
    await sql`DELETE FROM zv_extension_registry WHERE name = ${EXT}`.execute(db);
    await sql`DELETE FROM zv_extension_forward_approvals WHERE name = ${EXT}`.execute(db);
    await revokeExtensionDbRoles(db, EXT, true).catch(() => undefined);
    if (base) rmSync(base, { recursive: true, force: true });
  });

  it('loads', () => {
    expect(loadError).toBeUndefined();
  });

  it('the caller credentials do not reach the worker; signatures do', () => {
    expect(out.hook).toEqual({
      status: 200,
      body: {
        cookie: null,
        authorization: null,
        'proxy-authorization': null,
        'x-api-key': null,
        'stripe-signature': 't=1,v1=abc',
        'x-hub-signature-256': 'sha256=0123',
      },
    });
  });

  it('a public route gets back exactly the credential its manifest names', () => {
    expect(out.fwd).toEqual({
      status: 200,
      body: {
        cookie: null,
        authorization: 'Bearer caller-token',
        'proxy-authorization': null,
        'x-api-key': null,
        'stripe-signature': 't=1,v1=abc',
        'x-hub-signature-256': 'sha256=0123',
      },
    });
  });

  // v2 entry 7: a path-keyed approval handed DELETE /fwd the POST's header.
  it('the same path under another method gets no credential', () => {
    expect(out.fwdDelete).toMatchObject({
      status: 200,
      body: { authorization: null, cookie: null, 'stripe-signature': 't=1,v1=abc' },
    });
  });
});
