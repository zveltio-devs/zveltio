/**
 * `host.collections.catalog()`: an action whose manifest lists `"*"` in
 * `reads` (ADR 0047) gets `GET /api/data`'s body as its caller — the
 * collections they may read, each with the fields they may see — from that
 * route's own handler, inline and in a worker alike. Without `"*"`, without
 * the `collections:any:read` consent, on a route's host or a job's, it throws.
 *
 * Both extensions are loaded by the engine's own `finalizeExtensionLoad`
 * behind the engine's own `/ext/*` chain; the worker on the `process`
 * transport, so its call crosses the runner protocol.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { ExtensionContext as SdkContext, ZveltioExtension } from '@zveltio/sdk/extension';
import type { Database } from '../../db/index.js';
import { finalizeExtensionLoad } from '../../lib/extensions/register.js';
import type { ExtensionLoader } from '../../lib/extensions/extension-loader.js';
import { buildExtensionInternals } from '../../lib/extensions/internals.js';
import type { ExtensionContext } from '../../lib/extensions/internals.js';
import { ManifestSchema } from '../../lib/extensions/manifest-schema.js';
import { invalidateActivationCache } from '../../lib/extensions/activation.js';
import { forgetActions, hostCollections } from '../../lib/extensions/actions.js';
import { hostCall } from '../../lib/extensions/jobs.js';
import { HOST_CALLS } from '../../lib/extensions/job-runner.js';
import { _setInlineForTests } from '../../lib/extensions/load-phases.js';
import { DDLManager } from '../../lib/data/index.js';
import { getAuth } from '../../lib/auth.js';
import { invalidateColumnPermCache } from '../../lib/tenancy/column-permissions.js';
import { _resetWorkerHostForTests, getWorkerHost } from '../../lib/worker-extension-host.js';
import { sessionPrefetch } from '../../middleware/session-prefetch.js';
import { tenantMiddleware } from '../../middleware/tenant.js';
import { extensionAuthGate } from '../../middleware/extension-auth-gate.js';
import { toJsonb } from '../../lib/jsonb.js';
import {
  asAuditOwner,
  createMemberSession,
  dropTestCollection,
  forgetRuleObjects,
  getTestApp,
  harnessAvailable,
  ruleObjects,
} from '../../testing/app-harness.js';
import { signAsOperator } from '../../testing/operator-signed.js';

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = String(Date.now()).slice(-7);
/** The caller reads it, but not its `salary`. */
const SEEN = `catv_${STAMP}`;
/** The caller holds nothing on it. */
const HIDDEN = `cath_${STAMP}`;
const RES = `cat_res_${STAMP}`;
const INLINE = `cati${STAMP}`;
const WORKER = `catw${STAMP}`;
/** INLINE's actions, with consent recorded for `data:write` only. */
const UNAPPROVED = `catu${STAMP}`;

type Outcome = {
  ok?: { collections: { name: string; fields: { name: string }[] }[] };
  error?: string;
};
const outcome = async (fn: () => Promise<unknown>): Promise<Outcome> => {
  try {
    return { ok: (await fn()) as Outcome['ok'] };
  } catch (err) {
    return { error: (err as Error).message };
  }
};

const declare = (name: string, reads: string[]) => ({
  name,
  permission: { resource: RES },
  input: { type: 'object' },
  reads,
});
const manifest = {
  permissions: ['data:write'],
  resources: [RES],
  actions: [declare('catalog', ['*']), declare('catalogListed', [SEEN])],
};

function inline(name: string): ZveltioExtension {
  let ctx: SdkContext | undefined;
  return {
    name,
    category: 'custom',
    mountStrategy: 'subapp',
    actions: {
      catalog: async (_input, host) => outcome(() => host.collections.catalog!()),
      catalogListed: async (_input, host) => outcome(() => host.collections.catalog!()),
    },
    async register(r, c) {
      ctx = c as SdkContext;
      (r as Hono).get('/route/catalog', async (q: Context) =>
        q.json(await outcome(() => ctx!.host!(q).collections.catalog!())),
      );
    },
  };
}

const workerEntry = `
const outcome = async (fn) => {
  try { return { ok: await fn() }; } catch (err) { return { error: err.message }; }
};
export default {
  name: '${WORKER}',
  actions: {
    catalog: async (_input, host) => outcome(() => host.collections.catalog()),
    catalogListed: async (_input, host) => outcome(() => host.collections.catalog()),
  },
  async register() {},
};
`;

d('host.collections.catalog: GET /api/data as the caller, for an action listing "*"', () => {
  let engine: Hono;
  let db: Database;
  let app: Hono;
  let base = '';
  let reader = { cookie: '', userId: '' };
  let wasInline = false;
  const saved = { transport: process.env.ZVELTIO_EXT_TRANSPORT };

  function loader(ctx: ExtensionContext): ExtensionLoader {
    return {
      loaded: new Map(),
      modules: new Map(),
      lastLoadError: new Map(),
      extDirs: new Map(),
      forgetExtensionMessages: () => {},
      ctx,
    } as unknown as ExtensionLoader;
  }
  /** `granted`: the consent recorded at install; null = none recorded (grandfathered). */
  async function register(parsed: unknown, name: string, granted: string[] | null) {
    await sql`DELETE FROM zv_extension_registry WHERE name = ${name}`.execute(db);
    await sql`
      INSERT INTO zv_extension_registry
        (name, display_name, tenant_id, is_installed, is_enabled, manifest, granted_capabilities)
      VALUES (${name}, ${name}, NULL, true, true, ${toJsonb(parsed)},
              ${granted === null ? null : toJsonb(granted)})
    `.execute(db);
    return {
      db,
      auth: getAuth(),
      fieldTypeRegistry: { register() {} },
      internals: buildExtensionInternals(),
    } as unknown as ExtensionContext;
  }
  async function loadInline(name: string, granted: string[] | null) {
    const parsed = ManifestSchema.parse({ name, version: '1.0.0', ...manifest });
    const ctx = await register(parsed, name, granted);
    const ext = inline(name);
    await finalizeExtensionLoad(
      loader(ctx),
      ext,
      name,
      `/tmp/${name}`,
      app,
      ctx,
      parsed as never,
      new Set(),
    );
  }
  async function loadWorker() {
    const parsed = ManifestSchema.parse({
      name: WORKER,
      version: '1.0.0',
      ...manifest,
      engine: { entry: 'engine/index.js', bundled: true, isolation: 'worker' },
    });
    mkdirSync(join(base, WORKER, 'engine'), { recursive: true });
    writeFileSync(join(base, WORKER, 'engine', 'index.js'), workerEntry);
    const keyId = await signAsOperator(join(base, WORKER), WORKER);
    const ctx = await register(parsed, WORKER, null);
    await finalizeExtensionLoad(
      loader(ctx),
      { name: WORKER, category: 'custom', mountStrategy: 'global', async register() {} },
      WORKER,
      join(base, WORKER),
      app,
      ctx,
      parsed as never,
      new Set(),
      [],
      keyId,
    );
  }
  const run = async (ext: string, action: string) => {
    const res = await app.request(`/ext/${ext}/actions/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: reader.cookie },
      body: '{}',
    });
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as { result: Outcome }).result;
  };

  beforeAll(async () => {
    ({ app: engine, db } = await getTestApp());
    wasInline = _setInlineForTests(true);
    await ruleObjects(db, RES);
    for (const name of [SEEN, HIDDEN]) {
      await DDLManager.createCollection(db, {
        name,
        fields: ['title', 'salary'].map((f) => ({
          name: f,
          type: 'text',
          required: false,
          unique: false,
          indexed: false,
        })),
      } as never);
    }
    reader = await createMemberSession(engine, db, {
      grants: [
        { collection: SEEN, actions: ['read'] },
        { collection: RES, actions: ['execute'] },
      ],
    });
    await db
      .insertInto('zvd_column_permissions')
      .values({
        collection_name: SEEN,
        column_name: 'salary',
        role: 'member',
        can_read: false,
        can_write: false,
      })
      .execute();
    await invalidateColumnPermCache(SEEN);

    app = new Hono();
    app.use('/ext/*', sessionPrefetch(getAuth(), db));
    app.use('/ext/*', tenantMiddleware);
    app.use('/ext/*', extensionAuthGate(getAuth() as never, db));
    _resetWorkerHostForTests();
    getWorkerHost(app);
    base = mkdtempSync(join(tmpdir(), 'catalog-'));
    process.env.ZVELTIO_EXT_TRANSPORT = 'process';
    await loadInline(INLINE, null);
    await loadInline(UNAPPROVED, ['data:write']);
    await loadWorker();
    invalidateActivationCache();
  }, 60_000);

  afterAll(async () => {
    _setInlineForTests(false);
    _setInlineForTests(wasInline);
    invalidateActivationCache();
    if (saved.transport === undefined) delete process.env.ZVELTIO_EXT_TRANSPORT;
    else process.env.ZVELTIO_EXT_TRANSPORT = saved.transport;
    for (const n of [INLINE, UNAPPROVED, WORKER]) forgetActions(n);
    await getWorkerHost(app)
      .stop(WORKER)
      .catch(() => undefined);
    _resetWorkerHostForTests();
    if (base) rmSync(base, { recursive: true, force: true });
    if (!db) return;
    await sql`DELETE FROM zv_extension_registry WHERE name IN (${INLINE}, ${UNAPPROVED}, ${WORKER})`.execute(
      db,
    );
    await asAuditOwner(db, sql`DELETE FROM zv_audit_log WHERE resource_id LIKE ${`cat%${STAMP}%`}`);
    await db.deleteFrom('zvd_column_permissions').where('collection_name', '=', SEEN).execute();
    await invalidateColumnPermCache(SEEN);
    await dropTestCollection(db, SEEN).catch(() => {});
    await dropTestCollection(db, HIDDEN).catch(() => {});
    await forgetRuleObjects(db, RES);
  });

  it('answers GET /api/data as the caller: no hidden collection, no hidden field', async () => {
    const r = await run(INLINE, 'catalog');
    expect(r.error).toBeUndefined();
    const names = r.ok!.collections.map((c) => c.name);
    expect(names).toContain(SEEN);
    expect(names).not.toContain(HIDDEN);
    const seen = r.ok!.collections.find((c) => c.name === SEEN)!;
    expect(seen.fields.map((f) => f.name)).toContain('title');
    expect(seen.fields.map((f) => f.name)).not.toContain('salary');
    // The route's own answer for the same person: the handler, not a copy of it.
    const direct = await engine.request('/api/data', { headers: { cookie: reader.cookie } });
    expect(direct.status).toBe(200);
    expect(r.ok).toEqual(await direct.json());
  });

  it('answers the same in a worker, over the runner protocol', async () => {
    const [inlined, worker] = [await run(INLINE, 'catalog'), await run(WORKER, 'catalog')];
    expect(worker.error).toBeUndefined();
    expect(worker.ok).toEqual(inlined.ok);
  });

  it('throws in an action that does not list "*" in reads, inline and in a worker', async () => {
    for (const ext of [INLINE, WORKER]) {
      const r = await run(ext, 'catalogListed');
      expect(r.ok).toBeUndefined();
      expect(r.error).toContain('only an action whose manifest lists "*" in reads');
    }
  });

  it('throws until an administrator consented to collections:any:read', async () => {
    const r = await run(UNAPPROVED, 'catalog');
    expect(r.ok).toBeUndefined();
    expect(r.error).toContain('collections:any:read');
  });

  it('throws on a route\'s host, even of an extension whose action lists "*"', async () => {
    const res = await app.request(`/ext/${INLINE}/route/catalog`, {
      headers: { cookie: reader.cookie },
    });
    expect(res.status).toBe(200);
    const r = (await res.json()) as Outcome;
    expect(r.ok).toBeUndefined();
    expect(r.error).toContain('only an action whose manifest lists "*" in reads');
  });
});

describe("host.collections.catalog on a job's host", () => {
  // As `jobs.ts` builds a job's host: no `anyCollection`, whatever the io holds.
  const io = {
    catalog: async () => ({ status: 200, body: { collections: [] } }),
  } as unknown as Parameters<typeof hostCollections>[2];
  const job = hostCollections(
    'job "j"',
    { reads: new Set(['*']), writes: new Set() },
    io,
    async () => {},
  );

  it('throws, inline and as the Deno runner calls it', async () => {
    expect(HOST_CALLS).toContain('collections.catalog');
    await expect(job.catalog!()).rejects.toThrow('only an action whose manifest lists "*"');
    await expect(hostCall(job, 'collections.catalog', [])).rejects.toThrow(
      'only an action whose manifest lists "*"',
    );
  });
});
