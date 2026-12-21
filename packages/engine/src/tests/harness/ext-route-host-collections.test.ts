/**
 * ADR 0025: a route reaches its collections through `host.collections`, as the
 * caller (ADR 0017/0020): the signed-in user, or the tenant's `public` role on a
 * public route. A worker has no `asSystem`: its host carries no internals, so a
 * public route's read stays the public role's. The owner reveal of ADR 0024 is
 * the same whoever the principal is.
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
  asEveryTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';
import { type WorkerFixtures, workerFixtures } from '../../testing/worker-fixture.js';

const d = harnessAvailable() && process.env.FIELD_ENCRYPTION_KEY ? describe : describe.skip;
const STAMP = String(Date.now()).slice(-7);
/** Owned by another extension: the worker names it undeclared. */
const S = `rhc_s_${STAMP}`;
/** Owned by the worker-isolated WEXT. */
const W = `rhc_w_${STAMP}`;
const WEXT = `rhcw${STAMP}`;
const TOKEN = 'ldap-bind-password-7f3a';

type Rec = Record<string, unknown>;
type Answer = { status: number; body: Rec | null; error?: string };

const field = (name: string, type: string) => ({
  name,
  type,
  required: false,
  unique: false,
  indexed: false,
});

/**
 * A worker-isolated extension reading `W` through the bridge: declared routes,
 * since every worker is declared model only (RFC v3 phase D slice 4).
 */
const workerEntry = `
const answer = async (read) => {
  try { return Response.json({ status: 200, body: await read() }); }
  catch (e) { return Response.json({ status: e.status ?? 418, body: null, error: String(e.message) }); }
};
const readW = (request, { params, host }) => answer(() => host.collections.read('${W}', params.id));
export default {
  name: '${WEXT}',
  routes: {
    readW,
    // No asSystem out of process: a worker route's host has no internals, so the read stays the caller's.
    sys: (request, { params, host }) => answer(async () => ({
      members: Object.keys(host).sort(),
      read: await host.collections.read('${W}', params.id).then(() => 200, (e) => e.status ?? 418),
    })),
    undeclared: (request, { params, host }) => answer(() => host.collections.read('${S}', params.id)),
  },
  async register() {},
};
`;

const workerRoutes = [
  { method: 'GET', path: '/pub/read/:id', access: 'public', handler: 'readW' },
  { method: 'GET', path: '/priv/read/:id', access: 'caller', handler: 'readW' },
  { method: 'GET', path: '/pub/sys/:id', access: 'public', handler: 'sys' },
  { method: 'GET', path: '/priv/undeclared/:id', access: 'caller', handler: 'undeclared' },
];

d('a route reaches its collections through host.collections (ADR 0025)', () => {
  let engine: Hono;
  let db: Database;
  let app: Hono;
  let granted = '';
  let ungranted = '';
  let row = '';
  let wrow = '';
  let fx: WorkerFixtures;

  /** The route's JSON answer for `cookie`, or for an anonymous visitor. */
  const get = async (ext: string, path: string, cookie?: string): Promise<Answer> => {
    const res = await app.request(`/ext/${ext}${path}`, { headers: cookie ? { cookie } : {} });
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as Answer;
  };
  const create = async (god: string, coll: string, body: Rec) => {
    const res = await engine.request(`/api/data/${coll}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: JSON.stringify(body),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return String(((await res.json()) as { id: string }).id);
  };

  beforeAll(async () => {
    ({ app: engine, db } = await getTestApp());
    const god = await createGodSession(engine, db);
    const secretColl = [field('label', 'text'), field('tok', 'secret')];
    await DDLManager.createCollection(db, { name: S, fields: secretColl } as never, {
      extension: `rhc-owner-${STAMP}`,
      defaultGrants: false,
    });
    await DDLManager.createCollection(db, { name: W, fields: secretColl } as never, {
      extension: WEXT,
      defaultGrants: false,
    });
    granted = (
      await createMemberSession(engine, db, {
        grants: [
          { collection: S, actions: ['read'] },
          { collection: W, actions: ['read'] },
        ],
      })
    ).cookie;
    ungranted = (await createMemberSession(engine, db, {})).cookie;
    row = await create(god, S, { label: 'settings', tok: TOKEN });
    wrow = await create(god, W, { label: 'worker-settings', tok: TOKEN });

    app = new Hono();
    app.use('/ext/*', sessionPrefetch(getAuth(), db));
    app.use('/ext/*', tenantMiddleware);
    app.use('/ext/*', extensionAuthGate(getAuth() as never, db));
    fx = workerFixtures(db, app);
    await fx.load(WEXT, workerEntry, { collections: [W], routes: workerRoutes });
    invalidateActivationCache();
  }, 120_000);

  afterAll(async () => {
    invalidateActivationCache();
    await fx?.stop();
    if (!db) return;
    await sql`DELETE FROM zv_extension_registry WHERE name = ${WEXT}`.execute(db);
    await asEveryTenant(db, (trx) =>
      sql`DELETE FROM zv_revisions WHERE collection IN (${S}, ${W})`.execute(trx),
    );
    for (const c of [S, W]) await dropTestCollection(db, c).catch(() => {});
  });

  it('a worker-isolated route has no asSystem: the read stays the caller’s', async () => {
    const a = await get(WEXT, `/pub/sys/${wrow}`);
    // `identity`, `own`, `enqueue` and `files`; no internals, so no asSystem.
    expect(a.body?.members).toEqual(['collections', 'enqueue', 'files', 'identity', 'own']);
    expect(a.body?.read).toBe(403);
  }, 30_000);

  it('a worker-isolated route reaches it too, as the caller', async () => {
    expect((await get(WEXT, `/priv/read/${wrow}`, ungranted)).status).toBe(403);
    expect((await get(WEXT, `/pub/read/${wrow}`)).status).toBe(403);
    const a = await get(WEXT, `/priv/read/${wrow}`, granted);
    expect([a.status, a.body?.label, a.body?.tok]).toEqual([200, 'worker-settings', TOKEN]);
    expect((await get(WEXT, `/priv/undeclared/${row}`, granted)).error).toContain(
      'does not list in reads',
    );
  }, 30_000);
});
