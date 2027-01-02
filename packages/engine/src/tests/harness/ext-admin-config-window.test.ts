// An extension request that mutates and is authorized against the `admin`
// object is configuration: without the session's step-up window it is refused
// exactly as an `/api/*` configuration mutation is (step_up_required).
//
// An action names a collection of its own extension, so no manifest that ships
// a file for each of its collections can gate one on `admin`; the fixture skips
// that step and pins the fence itself.
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { getAuth, passkeyRelyingParty } from '../../lib/auth.js';
import { DDLManager } from '../../lib/data/index.js';
import { revokeExtensionDbRoles } from '../../lib/extensions/ext-db-role.js';
import { closeStepUps } from '../../lib/step-up.js';
import { extensionAuthGate } from '../../middleware/extension-auth-gate.js';
import { sessionPrefetch } from '../../middleware/session-prefetch.js';
import { tenantMiddleware } from '../../middleware/tenant.js';
import {
  asDefaultTenant,
  createGodSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';
import { newSoftPasskey, passkeyStepUp, registerSoftPasskey } from '../../testing/step-up.js';
import { type WorkerFixtures, workerFixtures } from '../../testing/worker-fixture.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = String(Date.now()).slice(-7);
const EXT = `cfgwin${SFX}`;
const COLL = `cfgwin_${SFX}`;
const TABLE = `zvd_${COLL}`;

/** A worker's actions: the engine checks `permission` before either runs. */
const entry = `
const save = (title) => async (_input, host) => {
  await host.collections.insert('${COLL}', { title });
  return { saved: true };
};
export default {
  name: '${EXT}',
  actions: { settings: save('worker-settings'), item: save('worker-item') },
  async register() {},
};
`;

const manifest = {
  permissions: ['data:write'],
  collections: ['admin', COLL],
  actions: [
    {
      name: 'settings',
      permission: { resource: 'admin', action: 'update' },
      input: {},
      writes: [COLL],
    },
    { name: 'item', permission: { resource: COLL, action: 'create' }, input: {}, writes: [COLL] },
  ],
};

d('an extension mutation authorized against admin needs the configuration window', () => {
  let db: Database;
  let engine: Hono;
  let fx: WorkerFixtures | undefined;
  let cookie = '';
  let stepUp: () => Promise<unknown> = async () => undefined;
  const app = new Hono();

  const call = async (path: string) => {
    const r = await app.request(`/ext/${EXT}${path}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: '{}',
    });
    const text = await r.text();
    try {
      return { status: r.status, body: JSON.parse(text) as unknown };
    } catch {
      return { status: r.status, body: text };
    }
  };
  const titles = async () =>
    (
      await asDefaultTenant(
        db,
        sql<{ title: string }>`SELECT title FROM ${sql.table(TABLE)} ORDER BY title`,
      )
    ).rows.map((r) => r.title);

  beforeAll(async () => {
    ({ app: engine, db } = await getTestApp());
    await DDLManager.createCollection(db, {
      name: COLL,
      fields: [{ name: 'title', type: 'text', required: false, unique: false, indexed: false }],
    } as never);
    // A god with a passkey whose window, opened by adding it, has closed again.
    cookie = await createGodSession(engine, db, { factor: false });
    const pk = await newSoftPasskey();
    const { origin } = passkeyRelyingParty();
    const req = (path: string, init?: RequestInit) => engine.request(path, init);
    expect(
      (await registerSoftPasskey(req, cookie, pk, origin, { password: 'Plum-4821-orchard' }))
        .status,
    ).toBe(200);
    const me = (await (await req('/api/me', { headers: { cookie } })).json()) as {
      user: { id: string };
    };
    await closeStepUps(me.user.id);
    stepUp = () => passkeyStepUp(req, cookie, pk, 'config', origin);

    app.use('/ext/*', sessionPrefetch(getAuth(), db));
    app.use('/ext/*', tenantMiddleware);
    app.use('/ext/*', extensionAuthGate(getAuth() as never, db));
    fx = workerFixtures(db, app);
    await fx.load(EXT, entry, manifest, { granted: ['data:write'] });
  }, 180_000);

  afterAll(async () => {
    await fx?.stop();
    await sql`DELETE FROM zv_extension_registry WHERE name = ${EXT}`.execute(db);
    await revokeExtensionDbRoles(db, EXT, true).catch(() => undefined);
    await dropTestCollection(db, COLL);
  });

  it('without the window, an action gated on admin is refused as step_up_required', async () => {
    expect(await call('/actions/settings')).toMatchObject({
      status: 403,
      body: { code: 'step_up_required', errors: { action: 'config' } },
    });
    expect(await titles()).toEqual([]);
  });

  it('an action gated on a collection is not configuration', async () => {
    expect(await call('/actions/item')).toEqual({
      status: 200,
      body: { result: { saved: true } },
    });
    expect(await titles()).toEqual(['worker-item']);
    await asDefaultTenant(db, sql`DELETE FROM ${sql.table(TABLE)}`);
  });

  it('with the window open, the admin mutation passes', async () => {
    await stepUp();
    expect(await call('/actions/settings')).toEqual({
      status: 200,
      body: { result: { saved: true } },
    });
    expect(await titles()).toEqual(['worker-settings']);
  });
});
