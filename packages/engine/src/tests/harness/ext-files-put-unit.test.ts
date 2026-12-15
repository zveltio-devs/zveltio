/**
 * ADR 0075 decision 9: an extension's `host.files.put` takes `tenantId`, with the
 * rule `POST /api/storage/upload`'s `tenant_id` has (`fileUnitOf`). Absent or the
 * own unit: stored there, as always. A unit of the caller's write set
 * (`write_scope: "subtree"`): stored in that unit, so that unit's rows may own
 * it. Any other unit, whoever asks: 403 `unit_not_writable`, nothing stored. The
 * worker's `tenantId` crosses as it sent it: anything but a string is refused.
 *
 * ROOT holds HQ and S (HQ's sibling); HQ holds A. W reads and writes HQ's
 * subtree; SELF is a plain HQ member. Through an inline action, a worker action,
 * an inline route (`ctx.host(c).files`) and a worker's declared route, behind the
 * engine's `/ext/*` chain.
 */

import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Context, Hono } from 'hono';
import { sql } from 'kysely';
import type {
  ActionHost,
  ExtensionContext as SdkContext,
  ZveltioExtension,
} from '@zveltio/sdk/extension';
import type { Database } from '../../db/index.js';
import { finalizeExtensionLoad } from '../../lib/extensions/register.js';
import type { ExtensionLoader } from '../../lib/extensions/extension-loader.js';
import { buildExtensionInternals } from '../../lib/extensions/internals.js';
import type { ExtensionContext } from '../../lib/extensions/internals.js';
import { ManifestSchema } from '../../lib/extensions/manifest-schema.js';
import { invalidateActivationCache } from '../../lib/extensions/activation.js';
import { forgetActions } from '../../lib/extensions/actions.js';
import { _setInlineForTests } from '../../lib/extensions/load-phases.js';
import { DDLManager } from '../../lib/data/index.js';
import { getStorage, localRoot } from '../../lib/storage/index.js';
import { getAuth } from '../../lib/auth.js';
import { _resetWorkerHostForTests, getWorkerHost } from '../../lib/worker-extension-host.js';
import { sessionPrefetch } from '../../middleware/session-prefetch.js';
import { tenantMiddleware } from '../../middleware/tenant.js';
import { extensionAuthGate } from '../../middleware/extension-auth-gate.js';
import { toJsonb } from '../../lib/jsonb.js';
import {
  asEveryTenant,
  asTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  forgetRuleObjects,
  getTestApp,
  harnessAvailable,
  ruleObjects,
} from '../../testing/app-harness.js';
import { signAsOperator } from '../../testing/operator-signed.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = `${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 1e3)}`;
const MEM = `fpu_${SFX}`;
const RES = `fpu_res_${SFX}`;
const INLINE = `fpui${SFX}`;
const WORKER = `fpuw${SFX}`;
const unit = (k: string) => ({ id: crypto.randomUUID(), slug: `fpu-${k}-${SFX}` });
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
type Member = { cookie: string; userId: string };
type Answer = { ok?: { id: string }; status?: number; code?: string; message?: string };

// The worker's action and route: what `put` resolved to, or the refusal it threw.
const workerEntry = `
const refusal = (e) => ({ status: e.status, code: e.code, message: e.message });
export default {
  name: '${WORKER}',
  routes: {
    put: async (request, { host }) => {
      const q = new URL(request.url).searchParams;
      const options = {};
      if (q.has('tenant')) options.tenantId = q.get('tenant');
      if (q.has('folder')) options.folderId = q.get('folder');
      try {
        return Response.json({ ok: await host.files.put(q.get('name') ?? 'route.txt', new Uint8Array([6]), options) });
      } catch (e) {
        return Response.json(refusal(e));
      }
    },
  },
  actions: {
    put: async (input, host) => {
      try {
        return { ok: await host.files.put(new Uint8Array([1, 2, 3]), input.options) };
      } catch (e) {
        return { status: e.status, code: e.code, message: e.message };
      }
    },
  },
  async register() {},
};
`;

d('host.files.put names the unit it stores in (ADR 0075 d9)', () => {
  let engine: Hono;
  let db: Database;
  let app: Hono;
  let base = '';
  let W: Member;
  let SELF: Member;
  const saved = { transport: process.env.ZVELTIO_EXT_TRANSPORT };

  const loader = (ctx: ExtensionContext) =>
    ({
      loaded: new Map(),
      modules: new Map(),
      lastLoadError: new Map(),
      extDirs: new Map(),
      forgetExtensionMessages: () => {},
      ctx,
    }) as unknown as ExtensionLoader;
  const register = async (name: string, manifest: Record<string, unknown>) => {
    const parsed = ManifestSchema.parse({ name, version: '1.0.0', ...manifest });
    await sql`DELETE FROM zv_extension_registry WHERE name = ${name}`.execute(db);
    await sql`
      INSERT INTO zv_extension_registry (name, display_name, tenant_id, is_installed, is_enabled, manifest)
      VALUES (${name}, ${name}, NULL, true, true, ${toJsonb(parsed)})`.execute(db);
    const ctx = {
      db,
      auth: getAuth(),
      internals: buildExtensionInternals(),
    } as unknown as ExtensionContext;
    return { parsed, ctx };
  };
  const action = { name: 'put', permission: { resource: RES }, input: { type: 'object' } };

  const answer = async (fn: () => Promise<unknown>): Promise<Answer> => {
    try {
      return { ok: (await fn()) as { id: string } };
    } catch (e) {
      const err = e as { status?: number; code?: string; message?: string };
      return { status: err.status, code: err.code, message: err.message };
    }
  };
  const inline: ZveltioExtension = {
    name: INLINE,
    category: 'custom',
    mountStrategy: 'subapp',
    actions: {
      put: (input, host: ActionHost) =>
        answer(() =>
          host.files!.put(new Uint8Array([4, 5]), (input as { options?: never }).options),
        ),
    },
    async register(r, sdk) {
      const ctx = sdk as SdkContext;
      (r as Hono).post('/put', async (c: Context) => {
        const tenantId = c.req.query('tenant');
        const folderId = c.req.query('folder');
        return c.json(
          await answer(() =>
            ctx.host!(c).files!.put(c.req.query('name') ?? 'route.txt', new Uint8Array([6]), {
              ...(tenantId === undefined ? {} : { tenantId }),
              ...(folderId === undefined ? {} : { folderId }),
            }),
          ),
        );
      });
    },
  };

  /** The action `put` of `ext`, as `u` signed in to HQ, storing a file named `name`. */
  const put = async (ext: string, u: Member, name: string, options?: unknown): Promise<Answer> => {
    const res = await app.request(`/ext/${ext}/actions/put`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: u.cookie, 'x-tenant-slug': HQ.slug },
      body: JSON.stringify({
        ...(options === undefined ? {} : { options }),
        $files: { write: { name, maxBytes: 8 } },
      }),
    });
    return ((await res.json()) as { result: Answer }).result;
  };
  const viaRoute = async (
    ext: string,
    u: Member,
    name: string,
    tenant?: string,
    folder?: string,
  ): Promise<Answer> => {
    const q = new URLSearchParams({
      name,
      ...(tenant === undefined ? {} : { tenant }),
      ...(folder === undefined ? {} : { folder }),
    });
    const res = await app.request(`/ext/${ext}/put?${q}`, {
      method: 'POST',
      headers: { cookie: u.cookie, 'x-tenant-slug': HQ.slug },
    });
    return (await res.json()) as Answer;
  };
  const fileRow = (id: string) =>
    asEveryTenant(db, (trx) =>
      trx
        .selectFrom('zv_media_files')
        .select(['tenant_id', 'created_by'])
        .where('id', '=', id)
        .executeTakeFirst(),
    );
  const rowsNamed = (name: string) =>
    asEveryTenant(db, (trx) =>
      trx.selectFrom('zv_media_files').select('id').where('original_name', '=', name).execute(),
    );
  const objects = async () =>
    (await readdir(localRoot(), { recursive: true }).catch(() => [] as string[])).length;

  beforeAll(async () => {
    ({ app: engine, db } = await getTestApp());
    await createGodSession(engine, db);
    await ruleObjects(db, RES);
    for (const t of TENANTS) {
      await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
                VALUES (${t.id}::uuid, ${t.slug}, ${t.slug}, 'active',
                        ${PARENT.get(t)?.id ?? null}::uuid)`.execute(db);
    }
    await DDLManager.createCollection(db, {
      name: MEM,
      fields: [
        { name: 'name', type: 'text', required: false, unique: false, indexed: false },
        { name: 'doc', type: 'file', ownsFile: true },
      ],
    } as never);
    const grants = [
      { collection: MEM, actions: ['read', 'create', 'update', 'delete'] },
      { collection: RES, actions: ['execute'] },
    ];
    const enrol = async (read: string, write: string) => {
      const m = await createMemberSession(engine, db, { grants });
      await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope, write_scope)
                VALUES (${HQ.id}::uuid, ${m.userId}, 'member', ${read}, ${write})`.execute(db);
      return m;
    };
    W = await enrol('subtree', 'subtree');
    SELF = await enrol('self', 'self');

    app = new Hono();
    app.use('/ext/*', sessionPrefetch(getAuth(), db));
    app.use('/ext/*', tenantMiddleware);
    app.use('/ext/*', extensionAuthGate(getAuth() as never, db));
    _setInlineForTests(true);
    _resetWorkerHostForTests();
    getWorkerHost(app);
    base = mkdtempSync(join(tmpdir(), 'fpu-'));
    process.env.ZVELTIO_EXT_TRANSPORT = 'process';

    const manifest = { permissions: ['files'], resources: [RES], actions: [action] };
    {
      const { parsed, ctx } = await register(INLINE, manifest);
      await finalizeExtensionLoad(
        loader(ctx),
        inline,
        INLINE,
        `/tmp/${INLINE}`,
        app,
        ctx,
        parsed as never,
        new Set(),
      );
    }
    {
      mkdirSync(join(base, WORKER, 'engine'), { recursive: true });
      writeFileSync(join(base, WORKER, 'engine', 'index.js'), workerEntry);
      const keyId = await signAsOperator(join(base, WORKER), WORKER);
      const { parsed, ctx } = await register(WORKER, {
        ...manifest,
        routes: [{ method: 'POST', path: '/put', access: 'caller', handler: 'put' }],
        engine: { entry: 'engine/index.js', bundled: true, isolation: 'worker' },
      });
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
    invalidateActivationCache();
  }, 120_000);

  afterAll(async () => {
    _setInlineForTests(false);
    invalidateActivationCache();
    if (saved.transport === undefined) delete process.env.ZVELTIO_EXT_TRANSPORT;
    else process.env.ZVELTIO_EXT_TRANSPORT = saved.transport;
    for (const n of [INLINE, WORKER]) {
      forgetActions(n);
      await getWorkerHost(app)
        .stop(n)
        .catch(() => undefined);
    }
    _resetWorkerHostForTests();
    if (base) rmSync(base, { recursive: true, force: true });
    if (!db) return;
    await forgetRuleObjects(db, RES);
    await dropTestCollection(db, MEM).catch(() => {});
    const users = [W?.userId, SELF?.userId].filter(Boolean) as string[];
    const files = await asEveryTenant(db, (trx) =>
      trx
        .selectFrom('zv_media_files')
        .select('storage_path')
        .where('created_by', 'in', users)
        .execute(),
    );
    for (const f of files) {
      await getStorage()
        .delete(f.storage_path)
        .catch(() => undefined);
    }
    await asEveryTenant(db, (trx) =>
      trx.deleteFrom('zv_media_files').where('created_by', 'in', users).execute(),
    );
    await asEveryTenant(db, (trx) =>
      trx.deleteFrom('zv_media_folders').where('name', '=', `fpu-${SFX}`).execute(),
    ).catch(() => {});
    await sql`DELETE FROM zv_extension_registry WHERE name IN (${INLINE}, ${WORKER})`.execute(db);
    await sql`DELETE FROM zvd_permissions WHERE v2 = ${RES}`.execute(db);
    const ids = TENANTS.map((t) => t.id);
    await sql`DELETE FROM zv_storage_quotas WHERE user_id = ANY(${users})`
      .execute(db)
      .catch(() => {});
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ANY(${ids}::uuid[])`
      .execute(db)
      .catch(() => {});
    await sql`DELETE FROM zv_tenants WHERE id = ANY(${[...ids].reverse()}::uuid[])`
      .execute(db)
      .catch(() => {});
  });

  for (const [how, ext] of [
    ['an inline action', INLINE],
    ['a worker action', WORKER],
  ] as const) {
    it(`${how}: a unit of the write set stores the file there, and a row of it owns the file`, async () => {
      const got = await put(ext, W, `into-a-${ext}.bin`, { tenantId: A.id.toUpperCase() });
      expect(got.status).toBeUndefined();
      const id = got.ok!.id;
      expect(await fileRow(id)).toEqual({ tenant_id: A.id, created_by: W.userId });

      const res = await engine.request(`/api/data/${MEM}`, {
        method: 'POST',
        headers: { cookie: W.cookie, 'x-tenant-slug': HQ.slug, 'content-type': 'application/json' },
        body: JSON.stringify({ name: `owns-${ext}`, tenant_id: A.id, doc: { id, name: 'x' } }),
      });
      expect(res.status).toBe(201);
      const row = ((await res.json()) as { id: string }).id;
      const unitOf = await asEveryTenant(db, (trx) =>
        sql<{ t: string }>`SELECT tenant_id::text AS t FROM ${sql.table(`zvd_${MEM}`)}
                           WHERE id = ${row}`.execute(trx),
      );
      expect(unitOf.rows[0]?.t).toBe(A.id);
      // Owned: released in A with the row.
      const del = await engine.request(`/api/data/${MEM}/${row}`, {
        method: 'DELETE',
        headers: { cookie: W.cookie, 'x-tenant-slug': HQ.slug },
      });
      expect(del.status).toBe(200);
      expect(await fileRow(id)).toBeUndefined();
    });

    it(`${how}: any other unit is refused unit_not_writable, whoever asks; nothing stored`, async () => {
      const before = await objects();
      for (const [u, target, tag] of [
        [W, S.id, 'sibling'],
        [W, ROOT.id, 'root'],
        [W, 'not-a-unit', 'garbage'],
        [SELF, A.id, 'self'],
      ] as const) {
        const name = `refused-${tag}-${ext}.bin`;
        const got = await put(ext, u, name, { tenantId: target });
        expect(got).toMatchObject({ status: 403, code: 'unit_not_writable' });
        expect(await rowsNamed(name)).toEqual([]);
      }
      // Anything but a string, as a worker may send it: refused, nothing stored.
      for (const [i, bad] of [42, { id: A.id }, [A.id], null].entries()) {
        const name = `malformed-${i}-${ext}.bin`;
        const got = await put(ext, W, name, { tenantId: bad });
        expect(got.ok).toBeUndefined();
        expect(got.message).toContain('tenantId must be a string');
        expect(await rowsNamed(name)).toEqual([]);
      }
      expect(await objects()).toBe(before);
    });

    it(`${how}: absent or the own unit stores in the own unit, as always`, async () => {
      for (const [u, options] of [
        [W, undefined],
        [SELF, undefined],
        [SELF, { tenantId: HQ.id }],
        [W, { contentType: 'text/plain' }],
      ] as const) {
        const got = await put(ext, u, `own-${ext}.bin`, options);
        expect(await fileRow(got.ok!.id)).toEqual({ tenant_id: HQ.id, created_by: u.userId });
      }
    });
  }

  for (const [how, ext] of [
    ['an inline route', INLINE],
    ['a worker route', WORKER],
  ] as const) {
    it(`${how}: host.files.put takes the same tenantId`, async () => {
      const into = await viaRoute(ext, W, `route-a-${ext}.txt`, A.id);
      expect(await fileRow(into.ok!.id)).toEqual({ tenant_id: A.id, created_by: W.userId });
      expect(await viaRoute(ext, W, `route-s-${ext}.txt`, S.id)).toMatchObject({
        status: 403,
        code: 'unit_not_writable',
      });
      expect(await viaRoute(ext, SELF, `route-self-${ext}.txt`, A.id)).toMatchObject({
        status: 403,
      });
      expect(await rowsNamed(`route-s-${ext}.txt`)).toEqual([]);
      expect(await rowsNamed(`route-self-${ext}.txt`)).toEqual([]);
      const own = await viaRoute(ext, SELF, `route-own-${ext}.txt`);
      expect(await fileRow(own.ok!.id)).toEqual({ tenant_id: HQ.id, created_by: SELF.userId });
    });

    it(`${how}: a folder is looked up in the target unit, as upload looks it up`, async () => {
      const folderIn = async (t: { id: string }) =>
        (
          await asTenant(db, t.id, (trx) =>
            sql<{ id: string }>`INSERT INTO zv_media_folders (name, tenant_id)
                VALUES (${`fpu-${SFX}`}, ${t.id}::uuid) RETURNING id::text AS id`.execute(trx),
          )
        ).rows[0]!.id;
      const [inA, inHQ] = [await folderIn(A), await folderIn(HQ)];
      const folderOf = (id: string) =>
        asEveryTenant(db, (trx) =>
          trx
            .selectFrom('zv_media_files')
            .select(['tenant_id', 'folder_id'])
            .where('id', '=', id)
            .executeTakeFirst(),
        );
      const upload = async (name: string, folder: string, target?: string) => {
        const body = new FormData();
        body.append('file', new File([new Uint8Array(2).fill(65)], name, { type: 'text/plain' }));
        body.append('folder_id', folder);
        if (target !== undefined) body.append('tenant_id', target);
        return engine.request('/api/storage/upload', {
          method: 'POST',
          headers: { cookie: W.cookie, 'x-tenant-slug': HQ.slug },
          body,
        });
      };
      const uploadedId = async (res: Response) => {
        expect(res.status).toBe(201);
        const j = (await res.json()) as { id?: string; file?: { id: string } };
        return (j.file?.id ?? j.id)!;
      };

      // A folder of A, target A: stored in A, in that folder.
      const up = await uploadedId(await upload(`fold-up-a-${ext}.txt`, inA, A.id));
      expect(await folderOf(up)).toEqual({ tenant_id: A.id, folder_id: inA });
      const routed = await viaRoute(ext, W, `fold-rt-a-${ext}.txt`, A.id, inA);
      expect(await folderOf(routed.ok!.id)).toEqual({ tenant_id: A.id, folder_id: inA });

      // A folder of HQ, target A: not a folder of A, 404; nothing stored.
      const before = await objects();
      const refused = await upload(`fold-up-hq-${ext}.txt`, inHQ, A.id);
      expect(refused.status).toBe(404);
      expect(await viaRoute(ext, W, `fold-rt-hq-${ext}.txt`, A.id, inHQ)).toMatchObject({
        status: 404,
        code: 'file_refused',
      });
      expect(await rowsNamed(`fold-up-hq-${ext}.txt`)).toEqual([]);
      expect(await rowsNamed(`fold-rt-hq-${ext}.txt`)).toEqual([]);
      expect(await objects()).toBe(before);

      // No target, a folder of HQ: unchanged.
      const own = await uploadedId(await upload(`fold-up-own-${ext}.txt`, inHQ));
      expect(await folderOf(own)).toEqual({ tenant_id: HQ.id, folder_id: inHQ });
      const ownRt = await viaRoute(ext, W, `fold-rt-own-${ext}.txt`, undefined, inHQ);
      expect(await folderOf(ownRt.ok!.id)).toEqual({ tenant_id: HQ.id, folder_id: inHQ });
    });
  }
  it('a signed URL that fails after the bytes are stored leaves no object behind', async () => {
    const before = await objects();
    const spy = spyOn(getStorage(), 'signedUrl').mockRejectedValueOnce(new Error('sign failed'));
    try {
      const body = new FormData();
      body.append(
        'file',
        new File([new Uint8Array(3).fill(66)], 'unsigned.txt', { type: 'text/plain' }),
      );
      body.append('tenant_id', A.id);
      const res = await engine.request('/api/storage/upload', {
        method: 'POST',
        headers: { cookie: W.cookie, 'x-tenant-slug': HQ.slug },
        body,
      });
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    expect(await objects()).toBe(before);
    expect(await rowsNamed('unsigned.txt')).toEqual([]);
  });
  it('a store that fails to delete the bytes keeps the row: 500, nothing lost', async () => {
    const body = new FormData();
    body.append('file', new File([new Uint8Array(3).fill(67)], 'kept.txt', { type: 'text/plain' }));
    const up = await engine.request('/api/storage/upload', {
      method: 'POST',
      headers: { cookie: W.cookie, 'x-tenant-slug': HQ.slug },
      body,
    });
    expect(up.status).toBe(201);
    const id = ((await up.json()) as { file: { id: string } }).file.id;
    const before = await objects();
    const spy = spyOn(getStorage(), 'delete').mockRejectedValueOnce(new Error('store down'));
    try {
      const res = await engine.request(`/api/storage/${id}`, {
        method: 'DELETE',
        headers: { cookie: W.cookie, 'x-tenant-slug': HQ.slug },
      });
      expect(res.status).toBe(500);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    expect(await rowsNamed('kept.txt')).toHaveLength(1);
    expect(await objects()).toBe(before);
  });
});
