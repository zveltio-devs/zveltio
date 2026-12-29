/**
 * ADR 0062 amendment 2026-11-28, no-caller ingress (shape (a), narrowed): a
 * declared `public` route reads the collections its own extension declares as
 * the extension — the actor with no identity of ADR 0040 — through `host.own`,
 * each read audited with ids only, and queues its own jobs through
 * `host.enqueue` (ADR 0018). Nothing else: no write, no other extension's
 * collection, no caller route, no extension without `data:system`.
 *
 * On the worker transport (`process`), behind the engine's own `/ext/*` chain:
 * every refusal is attempted by the worker and answered by the host.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { finalizeExtensionLoad } from '../../lib/extensions/register.js';
import type { ExtensionLoader } from '../../lib/extensions/extension-loader.js';
import { buildExtensionInternals } from '../../lib/extensions/internals.js';
import type { ExtensionContext } from '../../lib/extensions/internals.js';
import { ManifestSchema } from '../../lib/extensions/manifest-schema.js';
import { invalidateActivationCache } from '../../lib/extensions/activation.js';
import { jobQueueName, unregisterJobs } from '../../lib/extensions/jobs.js';
import { DDLManager } from '../../lib/data/index.js';
import { getAuth } from '../../lib/auth.js';
import { _resetWorkerHostForTests, getWorkerHost } from '../../lib/worker-extension-host.js';
import { createRlsPolicy } from '../../lib/tenancy/rls.js';
import { sessionPrefetch } from '../../middleware/session-prefetch.js';
import { tenantMiddleware } from '../../middleware/tenant.js';
import { extensionAuthGate } from '../../middleware/extension-auth-gate.js';
import { clearLocalRateLimitCache } from '../../middleware/rate-limit.js';
import { toJsonb } from '../../lib/jsonb.js';
import {
  asAuditOwner,
  asTenant,
  asEveryTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';
import { signAsOperator } from '../../testing/operator-signed.js';

const d = harnessAvailable() && process.env.FIELD_ENCRYPTION_KEY ? describe : describe.skip;
const STAMP = String(Date.now()).slice(-7);
const EXT = `own${STAMP}`;
const NOSYS = `ownnosys${STAMP}`;
const OTHER = `ownother${STAMP}`;
/** EXT's settings: `tok` is its signing secret. */
const S = `own_s_${STAMP}`;
/** EXT's, under `* created_by eq user_id`. */
const T = `own_t_${STAMP}`;
/** OTHER's, listed in EXT's job `reads`. */
const F = `own_f_${STAMP}`;
/** NOSYS's own. */
const N = `own_n_${STAMP}`;
const TOKEN = 'whsec-7f3a-signing';
const TENANT_B = crypto.randomUUID();
const SLUG_B = `own-${TENANT_B.slice(0, 8)}`;
const JOBS_JS = 'export default { ingest: async () => {} };\n';

type Tried = { status: number; v?: Record<string, unknown> | null; error?: string };

const entry = `
const answer = async (fn) => {
  try { return Response.json({ status: 200, body: await fn() }); }
  catch (e) { return Response.json({ status: e.status ?? 418, body: null, error: String(e.message) }); }
};
const tried = (p) => p.then((v) => ({ status: 200, v }), (e) => ({ status: e.status ?? 418, error: String(e.message) }));
export default {
  name: '${EXT}',
  routes: {
    hook: (request, { host }) => answer(async () => {
      const { label } = await request.json();
      const { records } = await host.own.list('${S}', { limit: 10 });
      const id = await host.enqueue('ingest', { label });
      return { tok: records[0]?.tok ?? null, ids: records.map((r) => r.id), id };
    }),
    hookThrows: async (request, { host }) => {
      await host.enqueue('ingest', { label: 'rolled-back' });
      throw new Error('the handler failed after enqueueing');
    },
    probe: (request, { params, host }) => answer(async () => ({
      read: await tried(host.own.read('${S}', params.id)),
      ruled: await tried(host.own.list('${T}', {})),
      insert: await tried(host.own.insert('${S}', { label: 'x' })),
      update: await tried(host.own.update('${S}', params.id, { label: 'x' })),
      remove: await tried(host.own.delete('${S}', params.id)),
      foreign: await tried(host.own.read('${F}', params.fid)),
      engine: await tried(host.own.list('user', {})),
      missing: await tried(host.own.read('${S}', '00000000-0000-4000-8000-000000000000')),
      blank: await tried(host.own.read('${S}', '')),
      asCaller: await tried(host.collections.read('${S}', params.id)),
      unnamed: await tried(host.enqueue('internal', { label: 'unnamed' })),
    })),
    peek: (request, { params, host }) => answer(async () => ({
      read: await host.own.read('${S}', params.id),
      ids: (await host.own.list('${S}', { limit: 10 })).records.map((r) => r.id),
    })),
    caller: (request, { params, host }) => answer(async () => ({
      read: await tried(host.own.read('${S}', params.id)),
    })),
  },
  async register() {},
};
`;

const nosysEntry = `
export default {
  name: '${NOSYS}',
  routes: {
    read: async (request, { params, host }) => {
      try { return Response.json({ status: 200, body: await host.own.read('${N}', params.id) }); }
      catch (e) { return Response.json({ status: e.status ?? 418, error: String(e.message) }); }
    },
  },
  async register() {},
};
`;

const labelInput = {
  type: 'object',
  properties: { label: { type: 'string' } },
  required: ['label'],
};

d('a public declared route reads its own collections as the extension (ADR 0062)', () => {
  let engine: Hono;
  let db: Database;
  let app: Hono;
  let god = '';
  let member = '';
  let row = '';
  let frow = '';
  let nrow = '';
  let base = '';
  const saved = { transport: process.env.ZVELTIO_EXT_TRANSPORT };

  async function load(name: string, code: string, manifest: Record<string, unknown>) {
    const parsed = ManifestSchema.parse({
      name,
      version: '1.0.0',
      ...manifest,
      engine: { entry: 'engine/index.js', bundled: true, isolation: 'worker' },
    });
    mkdirSync(join(base, name, 'engine'), { recursive: true });
    writeFileSync(join(base, name, 'engine', 'index.js'), code);
    writeFileSync(join(base, name, 'engine', 'jobs.js'), JOBS_JS);
    const keyId = await signAsOperator(join(base, name), name);
    await sql`DELETE FROM zv_extension_registry WHERE name = ${name}`.execute(db);
    await sql`
      INSERT INTO zv_extension_registry (name, display_name, tenant_id, is_installed, is_enabled, manifest)
      VALUES (${name}, ${name}, NULL, true, true, ${toJsonb(parsed)})
    `.execute(db);
    const ctx = {
      db,
      auth: getAuth(),
      internals: buildExtensionInternals(),
    } as unknown as ExtensionContext;
    const loader = {
      loaded: new Map(),
      modules: new Map(),
      lastLoadError: new Map(),
      extDirs: new Map(),
      forgetExtensionMessages: () => {},
      ctx,
    } as unknown as ExtensionLoader;
    await finalizeExtensionLoad(
      loader,
      { name, category: 'custom', mountStrategy: 'global', async register() {} },
      name,
      join(base, name),
      app,
      ctx,
      parsed as never,
      [],
      keyId,
    );
  }

  const call = async (ext: string, path: string, init: RequestInit = {}) => {
    const res = await app.request(`/ext/${ext}${path}`, init);
    return {
      http: res.status,
      json: (await res.json().catch(() => null)) as {
        status?: number;
        error?: string;
        body?: unknown;
      },
    };
  };
  const create = async (coll: string, body: Record<string, unknown>) => {
    const res = await engine.request(`/api/data/${coll}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: JSON.stringify(body),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return String(((await res.json()) as { id: string }).id);
  };
  const queued = async (label: string) =>
    Number(
      (
        await sql<{ n: string }>`
          SELECT count(*) AS n FROM pgboss.job
          WHERE name = ${jobQueueName(EXT, 'ingest')} AND data->'input'->>'label' = ${label}
        `.execute(db)
      ).rows[0]?.n,
    );
  const reads = () =>
    asEveryTenant(
      db,
      async (trx) =>
        (
          await sql<{
            user_id: string | null;
            resource_id: string;
            metadata: Record<string, unknown>;
          }>`
            SELECT user_id, resource_id, metadata FROM zv_audit_log
            WHERE event_type = 'extension.route.read' AND metadata->>'extension' = ${EXT}
            ORDER BY created_at
          `.execute(trx)
        ).rows,
    );
  async function until<R>(probe: () => Promise<R>, done: (v: R) => boolean): Promise<R> {
    for (let i = 0; i < 100; i++) {
      const v = await probe();
      if (done(v)) return v;
      await Bun.sleep(100);
    }
    return probe();
  }

  beforeAll(async () => {
    ({ app: engine, db } = await getTestApp());
    god = await createGodSession(engine, db);
    const text = (name: string, type = 'text') => ({
      name,
      type,
      required: false,
      unique: false,
      indexed: false,
    });
    for (const [name, owner, fields] of [
      [S, EXT, [text('label'), text('tok', 'secret')]],
      [T, EXT, [text('label')]],
      [F, OTHER, [text('label')]],
      [N, NOSYS, [text('label')]],
    ] as const) {
      await DDLManager.createCollection(db, { name, fields } as never, {
        extension: owner,
        defaultGrants: false,
      });
    }
    member = (
      await createMemberSession(engine, db, { grants: [{ collection: S, actions: ['read'] }] })
    ).cookie;
    row = await create(S, { label: 'settings', tok: TOKEN });
    await create(T, { label: 'the god’s own' });
    frow = await create(F, { label: 'another extension’s' });
    nrow = await create(N, { label: 'nosys' });
    await sql`INSERT INTO zv_tenants (id, slug, name, status)
              VALUES (${TENANT_B}::uuid, ${SLUG_B}, ${SLUG_B}, 'active')`.execute(db);
    await createRlsPolicy({
      collection: T,
      role: '*',
      filter_field: 'created_by',
      filter_op: 'eq',
      filter_value_source: 'user_id',
    });

    app = new Hono();
    app.use('/ext/*', sessionPrefetch(getAuth(), db));
    app.use('/ext/*', tenantMiddleware);
    app.use('/ext/*', extensionAuthGate(getAuth() as never, db));
    _resetWorkerHostForTests();
    getWorkerHost(app);
    base = mkdtempSync(join(tmpdir(), 'ownr-'));
    process.env.ZVELTIO_EXT_TRANSPORT = 'process';

    const integrity = { jobsSha256: createHash('sha256').update(JOBS_JS).digest('hex') };
    await load(EXT, entry, {
      integrity,
      permissions: ['data:system'],
      collections: [S, T],
      jobs: [
        {
          name: 'ingest',
          input: labelInput,
          reads: [F],
          writes: [S],
          fromPublicRoutes: ['/hook', '/hook/throws'],
          retry: { limit: 0 },
        },
        { name: 'internal', input: labelInput, writes: [S], retry: { limit: 0 } },
      ],
      routes: [
        { method: 'POST', path: '/hook', access: 'public', handler: 'hook' },
        { method: 'POST', path: '/hook/throws', access: 'public', handler: 'hookThrows' },
        { method: 'GET', path: '/probe/:id/:fid', access: 'public', handler: 'probe' },
        { method: 'GET', path: '/peek/:id', access: 'public', handler: 'peek' },
        { method: 'GET', path: '/caller/:id', access: 'caller', handler: 'caller' },
      ],
    });
    await load(NOSYS, nosysEntry, {
      integrity,
      collections: [N],
      routes: [{ method: 'GET', path: '/read/:id', access: 'public', handler: 'read' }],
    });
    invalidateActivationCache();
  }, 60_000);

  afterAll(async () => {
    invalidateActivationCache();
    if (saved.transport === undefined) delete process.env.ZVELTIO_EXT_TRANSPORT;
    else process.env.ZVELTIO_EXT_TRANSPORT = saved.transport;
    for (const n of [EXT, NOSYS]) {
      await getWorkerHost(app)
        .stop(n)
        .catch(() => undefined);
      await unregisterJobs(n).catch(() => undefined);
    }
    _resetWorkerHostForTests();
    if (base) rmSync(base, { recursive: true, force: true });
    if (!db) return;
    await sql`DELETE FROM zv_extension_registry WHERE name IN (${EXT}, ${NOSYS})`.execute(db);
    await sql`DELETE FROM zvd_rls_policies WHERE collection = ${T}`.execute(db);
    await asAuditOwner(db, (trx) =>
      sql`DELETE FROM zv_audit_log WHERE metadata->>'extension' IN (${EXT}, ${`ext:${EXT}`})`.execute(
        trx,
      ),
    );
    await sql`DELETE FROM pgboss.job WHERE name LIKE ${`ext.${EXT}%`}`.execute(db).catch(() => {});
    await asEveryTenant(db, (trx) =>
      sql`DELETE FROM zv_revisions WHERE collection IN (${S}, ${T}, ${F}, ${N})`.execute(trx),
    );
    for (const c of [S, T, F, N]) await dropTestCollection(db, c).catch(() => {});
    await sql`DELETE FROM zv_tenants WHERE id = ${TENANT_B}::uuid`.execute(db).catch(() => {});
    clearLocalRateLimitCache('anon-read');
  });

  it('reads its signing secret as the extension and enqueues its job; each read audited, ids only', async () => {
    const r = await call(EXT, '/hook', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'hook-ok' }),
    });
    expect(r.http, JSON.stringify(r.json)).toBe(200);
    const body = (r.json as { body: { tok: string; ids: string[]; id: string } }).body;
    expect(body.tok).toBe(TOKEN);
    expect(body.ids).toEqual([row]);
    expect(typeof body.id).toBe('string');
    expect(await queued('hook-ok')).toBe(1);
    const audited = await until(reads, (rows) => rows.some((a) => a.metadata.route === '/hook'));
    const mine = audited.find((a) => a.metadata.route === '/hook')!;
    expect(mine.user_id).toBeNull();
    expect(mine.resource_id).toBe(S);
    expect(mine.metadata).toMatchObject({ collection: S, outcome: 'success', ids: [row] });
    // Ids only: no value read crosses into the trail.
    expect(JSON.stringify(mine.metadata)).not.toContain(TOKEN);
  }, 30_000);

  it('an input its job does not take is refused with a status, for the sender', async () => {
    const r = await call(EXT, '/hook', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: 7 }),
    });
    expect((r.json as { status: number }).status).toBe(400);
  }, 30_000);

  it('an enqueue rolls back with the request; the read stays audited', async () => {
    const before = (await reads()).length;
    const r = await call(EXT, '/hook/throws', { method: 'POST' });
    expect(r.http).toBe(500);
    expect(await queued('rolled-back')).toBe(0);
    expect((await reads()).length).toBe(before);
  }, 30_000);

  it('refuses every write, a foreign collection, an engine table and an unnamed job', async () => {
    const r = await call(EXT, `/probe/${row}/${frow}`);
    expect(r.http, JSON.stringify(r.json)).toBe(200);
    const p = (r.json as { body: Record<string, Tried> }).body;
    expect(p.read!.status).toBe(200);
    expect(p.read!.v?.tok).toBe(TOKEN);
    // The actor with no identity: a per-actor rule admits no row (ADR 0040).
    expect(p.ruled!.status).toBe(200);
    expect(p.ruled!.v?.records).toEqual([]);
    for (const w of [p.insert!, p.update!, p.remove!]) {
      expect(w.status).toBe(403);
      expect(w.error).toContain('writes nothing');
    }
    expect(p.foreign!.status).toBe(403);
    expect(p.foreign!.error).toContain(`not a collection "${EXT}" declares`);
    expect(p.engine!.status).toBe(403);
    // host.collections is unchanged: the public role, refused without a grant (ADR 0020).
    expect(p.asCaller!.status).toBe(403);
    expect(p.unnamed!.error).toContain('fromPublicRoutes');
    // Nothing was written by the refused calls.
    const left = await asEveryTenant(
      db,
      async (trx) =>
        (await sql<{ label: string }>`SELECT label FROM ${sql.table(`zvd_${S}`)}`.execute(trx))
          .rows,
    );
    expect(left.map((x) => x.label)).toEqual(['settings']);
    expect(p.missing!.status).toBe(200);
    expect(p.missing!.v).toBeNull();
    // An empty id names no record: not the list, not a 500.
    expect(p.blank).toMatchObject({ status: 200, v: null });
    // Every read and every refused collection is audited, under the declared
    // pattern, never the URL the caller sent (its ids, a token, stay out).
    const audited = await until(
      reads,
      (rows) => rows.filter((a) => a.metadata.route === '/probe/:id/:fid').length >= 6,
    );
    const probe = audited
      .filter((a) => a.metadata.route === '/probe/:id/:fid')
      .map((a) => [a.resource_id, a.metadata.outcome, a.metadata.ids]);
    expect(probe.sort()).toEqual(
      [
        [S, 'success', [row]],
        [T, 'success', []],
        [F, 'refused', []],
        ['user', 'refused', []],
        [S, 'not_found', []],
        [S, 'not_found', []],
      ].sort(),
    );
    expect(audited.some((a) => String(a.metadata.route).includes(frow))).toBe(false);
  }, 30_000);

  it('reads only the request tenant’s rows of its collection', async () => {
    // A row of the same collection in tenant B, asked for by id from the default tenant.
    const inB = await asTenant(db, TENANT_B, async (trx) =>
      String(
        (
          await sql<{ id: string }>`INSERT INTO ${sql.table(`zvd_${S}`)} (label)
            VALUES ('tenant-b') RETURNING id`.execute(trx)
        ).rows[0]!.id,
      ),
    );
    const a = await call(EXT, `/peek/${inB}`);
    expect(a.http, JSON.stringify(a.json)).toBe(200);
    expect(a.json.body).toEqual({ read: null, ids: [row] });
    const b = await call(EXT, `/peek/${row}`, { headers: { 'X-Tenant-Slug': SLUG_B } });
    expect(b.http, JSON.stringify(b.json)).toBe(200);
    expect(b.json.body).toEqual({ read: null, ids: [inB] });
  }, 30_000);

  it('a caller route has no host.own, even for a member who reads the collection', async () => {
    const r = await call(EXT, `/caller/${row}`, { headers: { cookie: member } });
    expect(r.http, JSON.stringify(r.json)).toBe(200);
    const read = (r.json as { body: { read: Tried } }).body.read;
    expect(read.status).toBe(418);
    expect(read.error).toContain('access "public"');
  }, 30_000);

  it('an extension without data:system reads nothing as itself', async () => {
    const r = await call(NOSYS, `/read/${nrow}`);
    expect(r.http, JSON.stringify(r.json)).toBe(200);
    expect(r.json.status).not.toBe(200);
    expect(String(r.json.error)).toContain('data:system');
  }, 30_000);
});
