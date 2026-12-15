/**
 * ADR 0075 decision 9 through an extension's route: `host.collections.update`
 * and `.delete` reach the data API's own handlers (`patchRecord` /
 * `deleteRecord`) as the caller, on the request's transaction, so a
 * `write_scope: "subtree"` person writes a child unit's row there exactly as
 * through `/api/data` (`tenant-write-scope.test.ts`) — from a worker-isolated
 * route, whose `host` call the engine answers in the request's async context.
 *
 * ROOT holds HQ and S; HQ holds A. W is an HQ member writing HQ's subtree; SELF
 * an HQ member writing `self`; UA, US members of A and S.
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

const d = harnessAvailable() ? describe : describe.skip;
const SFX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const CW = `t75whw_${SFX}`;
const WEXT = `t75whw${SFX.replace('_', '')}`;
const unit = (k: string) => ({
  id: crypto.randomUUID(),
  slug: `t75wh-${k}-${SFX.replace('_', '-')}`,
});
const ROOT = unit('root');
const HQ = unit('hq');
const A = unit('a');
const S = unit('s');
const TENANTS = [ROOT, HQ, A, S];
const PARENT = new Map([
  [HQ, ROOT],
  [S, ROOT],
  [A, HQ],
]);
type Unit = { id: string; slug: string };
type Member = { cookie: string; userId: string };
type Answer = {
  status: number;
  body: Record<string, unknown> | null;
  error?: string;
};

const field = {
  name: 'name',
  type: 'text',
  required: false,
  unique: false,
  indexed: false,
};

const workerEntry = `
const answer = async (run) => {
  try { return Response.json({ status: 200, body: await run() }); }
  catch (e) { return Response.json({ status: e.status ?? 418, body: null, error: String(e.message) }); }
};
export default {
  name: '${WEXT}',
  routes: {
    update: (request, { params, host }) =>
      answer(() => host.collections.update('${CW}', params.id, { name: 'edited' })),
    remove: (request, { params, host }) =>
      answer(() => host.collections.delete('${CW}', params.id).then(() => ({ deleted: true }))),
  },
  async register() {},
};
`;

d('write scope through host.collections (ADR 0075 d9)', () => {
  let engine: Hono;
  let db: Database;
  let app: Hono;
  let fx: WorkerFixtures;
  let W: Member;
  let SELF: Member;
  let UA: Member;
  let US: Member;

  const call = async (who: Member, t: Unit, path: string): Promise<Answer> => {
    const res = await app.request(path, {
      method: 'POST',
      headers: { cookie: who.cookie, 'x-tenant-slug': t.slug },
    });
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as Answer;
  };
  const create = async (who: Member, t: Unit, coll: string, name: string) => {
    const res = await engine.request(`/api/data/${coll}`, {
      method: 'POST',
      headers: {
        cookie: who.cookie,
        'x-tenant-slug': t.slug,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const stored = (coll: string, id: string) =>
    asEveryTenant(db, (trx) =>
      sql<{ name: string; t: string }>`
        SELECT name, tenant_id::text AS t FROM ${sql.table(`zvd_${coll}`)} WHERE id = ${id}`.execute(
        trx,
      ),
    ).then((r): { name: string; t: string } | null => r.rows[0] ?? null);

  beforeAll(async () => {
    ({ app: engine, db } = await getTestApp());
    await createGodSession(engine, db);
    for (const t of TENANTS) {
      await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
                VALUES (${t.id}::uuid, ${t.slug}, ${t.slug}, 'active',
                        ${PARENT.get(t)?.id ?? null}::uuid)`.execute(db);
    }
    await DDLManager.createCollection(db, { name: CW, fields: [field] } as never, {
      extension: WEXT,
      defaultGrants: false,
    });
    const grants = [CW].map((collection) => ({
      collection,
      actions: ['read', 'create', 'update', 'delete'],
    }));
    const enrol = async (t: Unit, scope: string) => {
      const m = await createMemberSession(engine, db, { grants });
      await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope, write_scope)
                VALUES (${t.id}::uuid, ${m.userId}, 'member', ${scope}, ${scope})`.execute(db);
      return m;
    };
    W = await enrol(HQ, 'subtree');
    SELF = await enrol(HQ, 'self');
    UA = await enrol(A, 'self');
    US = await enrol(S, 'self');

    app = new Hono();
    app.use('/ext/*', sessionPrefetch(getAuth(), db));
    app.use('/ext/*', tenantMiddleware);
    app.use('/ext/*', extensionAuthGate(getAuth() as never, db));
    fx = workerFixtures(db, app);
    await fx.load(WEXT, workerEntry, {
      collections: [CW],
      permissions: ['data:write'],
      routes: [
        { method: 'POST', path: '/update/:id', access: 'caller', handler: 'update' },
        { method: 'POST', path: '/remove/:id', access: 'caller', handler: 'remove' },
      ],
    });
    invalidateActivationCache();
  }, 120_000);

  afterAll(async () => {
    invalidateActivationCache();
    await fx?.stop();
    if (!db) return;
    await sql`DELETE FROM zv_extension_registry WHERE name IN (${WEXT})`.execute(db);
    await asEveryTenant(db, (trx) =>
      sql`DELETE FROM zv_revisions WHERE collection IN (${CW})`.execute(trx),
    );
    for (const coll of [CW]) await dropTestCollection(db, coll).catch(() => {});
    const ids = TENANTS.map((t) => t.id);
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ANY(${ids}::uuid[])`
      .execute(db)
      .catch(() => {});
    await sql`DELETE FROM zv_tenants WHERE id = ANY(${[...ids].reverse()}::uuid[])`
      .execute(db)
      .catch(() => {});
  });

  for (const [kind, ext, coll] of [['worker', () => WEXT, () => CW]] as const) {
    it(`${kind}: a subtree writer updates and deletes a child's row in the child's unit`, async () => {
      const id = await create(UA, A, coll(), `${kind}-a`);
      const up = await call(W, HQ, `/ext/${ext()}/update/${id}`);
      expect(up.status, up.error).toBe(200);
      expect(await stored(coll(), id)).toEqual({ name: 'edited', t: A.id });
      const del = await call(W, HQ, `/ext/${ext()}/remove/${id}`);
      expect(del.status, del.error).toBe(200);
      expect(await stored(coll(), id)).toBeNull();
    });

    it(`${kind}: a self writer, and a unit outside the subtree, stay refused`, async () => {
      const a = await create(UA, A, coll(), `${kind}-a-kept`);
      const s = await create(US, S, coll(), `${kind}-s-kept`);
      for (const [who, id] of [
        [SELF, a],
        [W, s],
      ] as const) {
        expect((await call(who, HQ, `/ext/${ext()}/update/${id}`)).status).toBe(404);
        expect((await call(who, HQ, `/ext/${ext()}/remove/${id}`)).status).toBe(404);
      }
      expect(await stored(coll(), a)).toEqual({
        name: `${kind}-a-kept`,
        t: A.id,
      });
      expect(await stored(coll(), s)).toEqual({
        name: `${kind}-s-kept`,
        t: S.id,
      });
    });
  }
});
