/**
 * A worker route writes a collection record through `host.collections`, AS the
 * caller the `/ext/*` gate admitted — and there is no way to make it anyone else.
 *
 * The host answers each call with the data API's own handlers for the route's
 * request (`routeHost`, ADR 0025): alters, entity access, `created_by`,
 * revisions. The identity comes from the gate, never from anything the worker
 * sends. A host call outliving its request is refused
 * (`worker-declared-model-only.test.ts`); a caller without `read` is refused a
 * read (`ext-route-host-collections.test.ts`).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { invalidateActivationCache } from '../../lib/extensions/activation.js';
import { DDLManager } from '../../lib/data/index.js';
import { entityAccessRegistry } from '../../lib/tenancy/entity-access.js';
import { getAuth } from '../../lib/auth.js';
import { sessionPrefetch } from '../../middleware/session-prefetch.js';
import { tenantMiddleware } from '../../middleware/tenant.js';
import { extensionAuthGate } from '../../middleware/extension-auth-gate.js';
import {
  asDefaultTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';
import { type WorkerFixtures, workerFixtures } from '../../testing/worker-fixture.js';

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = String(Date.now()).slice(-7);
const C = `wac_${STAMP}`;
const C2 = `wac_n_${STAMP}`;
const WRITER = `wac-writer-${STAMP}`;
const NOCAP = `wac-nocap-${STAMP}`;

/** Each route answers the host's result, or its refusal as `{ status, error }`. */
const entry = (name: string, coll: string) => `
const answer = async (fn) => {
  try { return Response.json({ status: 200, body: await fn() }); }
  catch (e) { return Response.json({ status: e.status ?? 418, error: String(e.message) }); }
};
export default {
  name: '${name}',
  routes: {
    // Whatever the worker puts in the record, the author is the gate's caller.
    write: async (request, { host }) => {
      const { label, forge } = await request.json();
      return answer(() => host.collections.insert('${coll}',
        forge ? { label, created_by: forge } : { label }));
    },
    update: async (request, { host }) => {
      const { id, label } = await request.json();
      return answer(() => host.collections.update('${coll}', id, { label }));
    },
  },
  async register() {},
};
`;

d('a worker route writes records as the request caller, and only as them', () => {
  let engine: Hono;
  let db: Database;
  let app: Hono;
  let godId = '';
  let godCookie = '';
  let member: { cookie: string; userId: string };
  let fx: WorkerFixtures;
  const keys: string[] = [];

  type Answer = { status: number; body?: { id: string }; error?: string };
  const post = async (
    ext: string,
    path: string,
    body: unknown,
    headers: Record<string, string>,
  ) => {
    const res = await app.request(`/ext/${ext}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    return { http: res.status, answer: (await res.json().catch(() => null)) as Answer | null };
  };
  const authorOf = async (label: string) =>
    (
      await asDefaultTenant(
        db,
        sql<{ id: string; created_by: string | null }>`
        SELECT id, created_by FROM ${sql.table(`zvd_${C}`)} WHERE label = ${label}`,
      )
    ).rows[0];
  const revisionAuthor = async (id: string) =>
    (
      await asDefaultTenant(
        db,
        sql<{ user_id: string | null }>`
        SELECT user_id FROM zv_revisions WHERE collection = ${C} AND record_id = ${id}`,
      )
    ).rows.map((r) => r.user_id);

  beforeAll(async () => {
    ({ app: engine, db } = await getTestApp());
    godCookie = await createGodSession(engine, db);
    godId = (await sql<{ id: string }>`SELECT id FROM "user" WHERE role = 'god'`.execute(db))
      .rows[0]!.id;
    const label = [{ name: 'label', type: 'text', required: false, unique: false, indexed: false }];
    for (const [coll, ext] of [
      [C, WRITER],
      [C2, NOCAP],
    ] as const) {
      await DDLManager.createCollection(db, { name: coll, fields: label } as never, {
        extension: ext,
        defaultGrants: false,
      });
    }
    member = await createMemberSession(engine, db, {
      grants: [
        { collection: C, actions: ['read', 'create', 'update'] },
        { collection: C2, actions: ['read', 'create'] },
      ],
    });

    app = new Hono();
    app.use('/ext/*', sessionPrefetch(getAuth(), db));
    app.use('/ext/*', tenantMiddleware);
    app.use('/ext/*', extensionAuthGate(getAuth() as never, db));
    fx = workerFixtures(db, app);
    const routes = [
      { method: 'POST', path: '/write', access: 'caller', handler: 'write' },
      { method: 'POST', path: '/update', access: 'caller', handler: 'update' },
    ];
    await fx.load(WRITER, entry(WRITER, C), {
      permissions: ['data:write'],
      collections: [C],
      apiKeyRoutes: ['POST /write'],
      routes,
    });
    await fx.load(NOCAP, entry(NOCAP, C2), { permissions: [], collections: [C2], routes });
    invalidateActivationCache();
  }, 120_000);

  afterAll(async () => {
    invalidateActivationCache();
    await fx?.stop();
    if (!db) return;
    for (const id of keys) await sql`DELETE FROM zv_api_keys WHERE id = ${id}`.execute(db);
    await sql`DELETE FROM zv_extension_registry WHERE name IN (${WRITER}, ${NOCAP})`.execute(db);
    await asDefaultTenant(db, sql`DELETE FROM zv_revisions WHERE collection IN (${C}, ${C2})`);
    for (const c of [C, C2]) await dropTestCollection(db, c).catch(() => {});
    if (member) await sql`DELETE FROM "user" WHERE id = ${member.userId}`.execute(db);
  });

  it('writes as the session caller, with a revision as that caller', async () => {
    const { answer } = await post(
      WRITER,
      '/write',
      { label: 'by-member' },
      { cookie: member.cookie },
    );
    expect(answer?.status, answer?.error).toBe(200);
    const row = await authorOf('by-member');
    expect(row?.created_by).toBe(member.userId);
    expect(await revisionAuthor(row!.id)).toEqual([member.userId]);
  }, 30_000);

  it('cannot be made to write as someone else', async () => {
    const { answer } = await post(
      WRITER,
      '/write',
      { label: 'forged', forge: godId },
      { cookie: member.cookie },
    );
    expect(answer?.status, answer?.error).toBe(200);
    const row = await authorOf('forged');
    expect(row?.created_by).toBe(member.userId);
    expect(await revisionAuthor(row!.id)).toEqual([member.userId]);
  });

  it('an API key writes with its scopes, attributed to whoever issued it', async () => {
    const mint = async (scopes: unknown) => {
      const res = await engine.request('/api/admin/api-keys', {
        method: 'POST',
        headers: { cookie: godCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ name: `wac-${STAMP}-${keys.length}`, scopes }),
      });
      const body = (await res.json()) as { id: string; key: string };
      keys.push(body.id);
      return body.key;
    };
    const route = { collection: `$ext:${WRITER}`, actions: ['create'] };
    const full = await mint([route, { collection: C, actions: ['create'] }]);
    const routeOnly = await mint([route]);

    const ok = await post(WRITER, '/write', { label: 'by-key' }, { 'x-api-key': full });
    expect(ok.answer?.status, ok.answer?.error).toBe(200);
    const row = await authorOf('by-key');
    expect(row?.created_by).toBe(godId);
    expect(await revisionAuthor(row!.id)).toEqual([godId]);

    // Admitted to the route, but the key does not reach the collection.
    const refused = await post(
      WRITER,
      '/write',
      { label: 'key-no-scope' },
      { 'x-api-key': routeOnly },
    );
    expect(refused.http).toBe(200);
    expect(refused.answer?.status).toBe(403);
    expect(await authorOf('key-no-scope')).toBeUndefined();
  });

  it('hands an entity rule the caller’s role, as a REST write does', async () => {
    const seen: Array<string | undefined> = [];
    // The write's own checks only: a webhook or data trigger on the collection
    // reads the written record as its role (ADR 0004), and asks `view`.
    entityAccessRegistry.registerAs(
      WRITER,
      `zvd_${C}`,
      (_r: unknown, u: { role?: string }, op: string) => {
        if (op !== 'view') seen.push(u.role);
        return u.role === 'member' ? 'allow' : 'deny';
      },
    );
    try {
      const created = await post(WRITER, '/write', { label: 'role-u' }, { cookie: member.cookie });
      expect(created.answer?.status, created.answer?.error).toBe(200);
      const row = await authorOf('role-u');
      const res = await post(
        WRITER,
        '/update',
        { id: row!.id, label: 'role-u2' },
        { cookie: member.cookie },
      );
      expect(res.answer?.status, res.answer?.error).toBe(200);
      expect(seen).toEqual(['member']);
    } finally {
      entityAccessRegistry.unregisterAll(WRITER);
    }
  });

  it('is refused to an extension whose manifest does not declare data:write', async () => {
    const { answer } = await post(NOCAP, '/write', { label: 'nocap' }, { cookie: member.cookie });
    expect(answer?.status).not.toBe(200);
    expect(answer?.error).toContain('data:write');
    const rows = await asDefaultTenant(
      db,
      sql`SELECT 1 FROM ${sql.table(`zvd_${C2}`)} WHERE label = 'nocap'`,
    );
    expect(rows.rows).toEqual([]);
  });
});
