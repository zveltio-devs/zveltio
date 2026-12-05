/**
 * Unit coverage for lib/extensions/extension-marketplace-routes.ts — the
 * marketplace HTTP surface driven with CannedDb + mocked auth/catalog/loader.
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import * as nodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import type { ExtensionCatalogEntry } from '../../lib/extensions/extension-catalog.js';
import { DownMissingError } from '../../lib/extensions/extension-errors.js';
import * as migrationRunner from '../../lib/extensions/migration-runner.js';
import type { ExtensionLoader } from '../../lib/extensions/extension-loader.js';
import { auth, initAuth } from '../../lib/auth.js';
import { initPermissions } from '../../lib/tenancy/index.js';
import { CannedDb } from './fixtures/canned-db.js';

const POLICY_ROWS = [
  { ptype: 'p', v0: 'admin', v1: '*', v2: '*', v3: '*', v4: null, v5: null },
  { ptype: 'g', v0: 'u-god', v1: 'admin', v2: '*', v3: null, v4: null, v5: null },
];
const CATALOG_ENTRY: ExtensionCatalogEntry = {
  name: 'unit-ext',
  displayName: 'Unit Ext',
  description: 'test',
  category: 'other',
  version: '1.0.0',
  author: 'tester',
  tags: [],
  permissions: [],
  download_url: 'https://registry.test/dl/unit-ext',
  is_official: true,
};

const fetchCatalogMock = mock(async () => [CATALOG_ENTRY]);
const downloadMock = mock(async () => {});
const loadDynamicMock = mock(async () => {});
const isActiveMock = mock((_name: string) => false);
const unloadMock = mock(async () => {});
const topoSortMock = mock(async (names: string[]) => names);
const purgeMock = mock(async () => {});
const triggerReloadMock = mock(async () => {});

// The registry client (fetchRegistryCatalog/downloadExtension) is injected into
// registerMarketplaceRoutes via its `deps` param — NO mock.module, which leaks
// across bun test files (one shared module registry) and flaked the catalog +
// download tests depending on file load order.
// Step-up (lib/step-up.ts) reads Better Auth's tables; the harness suites drive
// it for real (god-step-up.test.ts). Here every mutation arrives stepped up.
const marketplaceDeps = {
  fetchRegistryCatalog: fetchCatalogMock,
  downloadExtension: downloadMock,
  requireStepUp: async () => 'passkey',
} as never;

const { registerMarketplaceRoutes } = await import(
  '../../lib/extensions/extension-marketplace-routes.js'
);

function asDb(db: CannedDb): Database {
  return db.kysely as unknown as Database;
}

function seedDb(db: CannedDb): void {
  db.when(/pg_try_advisory_xact_lock/i, [{ ok: true }]);
  db.when(/from "zv_extension_registry"/i, []);
  db.when(/from "zv_settings"/i, []);
  db.when(/from "zv_license_audit"/i, []);
}

function makeLoader(): ExtensionLoader {
  return {
    isActive: isActiveMock,
    loadDynamic: loadDynamicMock,
    unload: unloadMock,
    topoSortExtensions: topoSortMock,
    purgeExtensionData: purgeMock,
    lastLoadError: new Map(),
    extDirs: new Map(),
    loaded: new Map(),
    syncWithRegistry: async () => {},
    forgetExtensionMessages: () => {},
  } as unknown as ExtensionLoader;
}

function writeExtOnDisk(extBase: string, name: string, deps: string[] = []): void {
  const dir = join(extBase, name);
  mkdirSync(join(dir, 'engine'), { recursive: true });
  writeFileSync(join(dir, 'engine', 'index.ts'), 'export default {}');
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({ name, version: '1.0.0', dependencies: deps }),
  );
}

function mountRoutes(db: CannedDb, extBase: string): Hono {
  process.env.EXTENSIONS_DIR = extBase;
  const app = new Hono();
  registerMarketplaceRoutes(makeLoader(), app, asDb(db), triggerReloadMock, marketplaceDeps);
  return app;
}

const adminHeaders = { cookie: 'session=admin' };

describe('registerMarketplaceRoutes (unit)', () => {
  let db: CannedDb;
  let extBase: string;
  let getSessionSpy: ReturnType<typeof spyOn>;

  beforeAll(async () => {
    process.env.BETTER_AUTH_SECRET ??= 'unit-test-secret-minimum-32-characters-xx';
    const seed = new CannedDb();
    seed.when(/FROM zvd_permissions/i, POLICY_ROWS);
    seed.when(/SELECT role FROM "user" WHERE id = /i, (q) => [
      { role: q.parameters[0] === 'u-god' ? 'god' : 'member' },
    ]);
    await initAuth(seed.kysely as unknown as Database);
    await initPermissions(seed.kysely as unknown as Database);
  });

  beforeEach(() => {
    db = new CannedDb();
    seedDb(db);
    extBase = mkdtempSync(join(tmpdir(), 'zv-mkt-'));
    getSessionSpy = spyOn(auth.api, 'getSession').mockResolvedValue({
      user: { id: 'u-god' },
    } as never);
    fetchCatalogMock.mockImplementation(async () => [CATALOG_ENTRY]);
    downloadMock.mockImplementation(async () => {});
    loadDynamicMock.mockImplementation(async () => {});
    isActiveMock.mockImplementation(() => false);
    unloadMock.mockImplementation(async () => {});
    topoSortMock.mockImplementation(async (names: string[]) => names);
    purgeMock.mockImplementation(async () => {});
    loadDynamicMock.mockClear();
    unloadMock.mockClear();
    topoSortMock.mockClear();
    triggerReloadMock.mockClear();
    isActiveMock.mockClear();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/licenses/verify')) {
        return { ok: true, status: 200, json: async () => ({ valid: true }) } as Response;
      }
      return fetch(input, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    delete process.env.EXTENSIONS_DIR;
    getSessionSpy.mockRestore();
  });

  afterAll(() => {
    mock.restore();
  });

  it('GET /api/marketplace returns 403 for a signed-in non-admin', async () => {
    getSessionSpy.mockResolvedValue({ user: { id: 'u-nobody' } } as never);
    const app = mountRoutes(db, extBase);
    const res = await app.request('/api/marketplace', { headers: adminHeaders });
    expect(res.status).toBe(403);
  });

  // Installing, enabling, disabling, uninstalling, configuring or licensing an
  // extension puts new code on the instance or spends money — every one of
  // these handlers guards on `requireGod`, but nothing exercised that guard: the
  // harness suite (marketplace.test.ts) deliberately drives every route AS a
  // god user to measure handler coverage, and every other test in this file
  // authenticates as 'u-god'. Confirmed the gap first: forcing requireGod to
  // return true for any session left this file's other 34 tests all green.
  it('refuses every god-gated mutation route to an authenticated non-god user', async () => {
    getSessionSpy.mockResolvedValue({ user: { id: 'u-nobody' } } as never);
    writeExtOnDisk(extBase, CATALOG_ENTRY.name);
    const app = mountRoutes(db, extBase);
    const opts = { ...adminHeaders, 'Content-Type': 'application/json' };

    const install = await app.request(`/api/marketplace/${CATALOG_ENTRY.name}/install`, {
      method: 'POST',
      headers: opts,
      body: '{}',
    });
    expect(install.status).toBe(403);

    const enable = await app.request(`/api/marketplace/${CATALOG_ENTRY.name}/enable`, {
      method: 'POST',
      headers: opts,
      body: '{}',
    });
    expect(enable.status).toBe(403);

    const disable = await app.request(`/api/marketplace/${CATALOG_ENTRY.name}/disable`, {
      method: 'POST',
      headers: opts,
      body: '{}',
    });
    expect(disable.status).toBe(403);

    const uninstall = await app.request(`/api/marketplace/${CATALOG_ENTRY.name}/uninstall`, {
      method: 'POST',
      headers: opts,
      body: '{}',
    });
    expect(uninstall.status).toBe(403);

    const config = await app.request(`/api/marketplace/${CATALOG_ENTRY.name}/config`, {
      method: 'PUT',
      headers: opts,
      body: '{}',
    });
    expect(config.status).toBe(403);

    const approve = await app.request(
      `/api/marketplace/${CATALOG_ENTRY.name}/approve-capabilities`,
      { method: 'POST', headers: opts, body: '{}' },
    );
    expect(approve.status).toBe(403);

    const licenseSet = await app.request(`/api/marketplace/license/${CATALOG_ENTRY.name}`, {
      method: 'POST',
      headers: opts,
      body: JSON.stringify({ license_key: 'x' }),
    });
    expect(licenseSet.status).toBe(403);

    const licenseDelete = await app.request(`/api/marketplace/license/${CATALOG_ENTRY.name}`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    expect(licenseDelete.status).toBe(403);

    const rotate = await app.request('/api/admin/license/rotate', {
      method: 'POST',
      headers: adminHeaders,
    });
    expect(rotate.status).toBe(403);

    const enableAll = await app.request('/api/marketplace/enable-all', {
      method: 'POST',
      headers: opts,
      body: '{}',
    });
    expect(enableAll.status).toBe(403);
  });

  // ADR 0068: under ZVELTIO_PROFILE=locked extensions are read-only — every
  // mutation, god's (step-up gated) and a firm admin's, answers 403 profile_locked,
  // before any step-up is spent; reads stay open.
  it('answers every extension mutation with 403 profile_locked under the locked profile', async () => {
    writeExtOnDisk(extBase, CATALOG_ENTRY.name);
    const spent: string[] = [];
    const app = new Hono();
    process.env.EXTENSIONS_DIR = extBase;
    registerMarketplaceRoutes(makeLoader(), app, asDb(db), triggerReloadMock, {
      fetchRegistryCatalog: fetchCatalogMock,
      downloadExtension: downloadMock,
      requireStepUp: async (_c: unknown, action: string) => {
        spent.push(action);
        return 'passkey';
      },
    } as never);
    const n = CATALOG_ENTRY.name;
    const json = { ...adminHeaders, 'Content-Type': 'application/json' };
    const calls: [string, string][] = [
      ...[
        'install',
        'update',
        'enable',
        'disable',
        'uninstall',
        'approve-capabilities',
        'approve-forward-credentials',
        'bind-egress-slot',
        'activate',
        'deactivate',
      ].map((a): [string, string] => ['POST', `/api/marketplace/${n}/${a}`]),
      ['POST', '/api/marketplace/enable-all'],
      ['POST', `/api/marketplace/license/${n}`],
      ['DELETE', `/api/marketplace/license/${n}`],
      ['POST', '/api/admin/license/rotate'],
      ['PUT', `/api/marketplace/${n}/config`],
      ['PUT', `/api/marketplace/${n}/runtime`],
    ];
    process.env.ZVELTIO_PROFILE = 'locked';
    try {
      for (const [method, path] of calls) {
        const res = await app.request(path, { method, headers: json, body: '{}' });
        expect({ path, status: res.status }).toEqual({ path, status: 403 });
        const body = (await res.json()) as { code?: string; error?: string };
        expect(body.code).toBe('profile_locked');
        expect(body.error).toContain('ZVELTIO_PROFILE');
      }
      expect(spent).toEqual([]);
      expect(loadDynamicMock).not.toHaveBeenCalled();
      expect(downloadMock).not.toHaveBeenCalled();
      expect((await app.request('/api/marketplace', { headers: adminHeaders })).status).toBe(200);
    } finally {
      delete process.env.ZVELTIO_PROFILE;
    }
    // The same mutation under standard reaches its handler.
    const res = await app.request(`/api/marketplace/${n}/install`, {
      method: 'POST',
      headers: json,
      body: '{}',
    });
    expect(res.status).not.toBe(403);
  });

  it('approve-capabilities refuses a name that escapes the extensions directory', async () => {
    // A manifest outside the extensions base, reachable as `../<dir>`.
    const outside = mkdtempSync(join(tmpdir(), 'zv-mkt-outside-'));
    writeFileSync(join(outside, 'manifest.json'), JSON.stringify({ permissions: ['db:admin'] }));
    const app = mountRoutes(db, extBase);
    const name = encodeURIComponent(`../${outside.split(/[\\/]/).pop()}`);
    const res = await app.request(`/api/marketplace/${name}/approve-capabilities`, {
      method: 'POST',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ capabilities: ['db:admin'] }),
    });
    nodeFs.rmSync(outside, { recursive: true, force: true });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('Invalid extension name');
  });

  describe('GET /api/marketplace/<name>/changelog', () => {
    const MD =
      '# Changelog\n\n## 1.2.0 (2026-10-29)\n\n- new\n\n## 1.1.0\n\n- mid\n\n## 1.0.0\n\n- old\n';
    const mountWith = (changelog: (name: string) => Promise<string | null>) => {
      process.env.EXTENSIONS_DIR = extBase;
      const app = new Hono();
      registerMarketplaceRoutes(makeLoader(), app, asDb(db), triggerReloadMock, {
        fetchRegistryCatalog: async () => [{ ...CATALOG_ENTRY, version: '1.2.0' }],
        downloadExtension: downloadMock,
        fetchRegistryChangelog: changelog,
      } as never);
      return app;
    };
    const get = (app: Hono, name = CATALOG_ENTRY.name) =>
      app.request(`/api/marketplace/${encodeURIComponent(name)}/changelog`, {
        headers: adminHeaders,
      });

    it('returns the entries after the installed version up to the catalog one', async () => {
      writeExtOnDisk(extBase, CATALOG_ENTRY.name); // 1.0.0 on disk
      const asked: string[] = [];
      const res = await get(
        mountWith(async (n) => {
          asked.push(n);
          return MD;
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(asked).toEqual([CATALOG_ENTRY.name]);
      expect(body).toMatchObject({
        installed_version: '1.0.0',
        catalog_version: '1.2.0',
        published: true,
      });
      expect(body.entries).toEqual([
        { version: '1.2.0', title: '(2026-10-29)', body: '- new' },
        { version: '1.1.0', title: '', body: '- mid' },
      ]);
    });

    it('says "none published" apart from "nothing changed", and 502 when unreachable', async () => {
      const none = (await (await get(mountWith(async () => null))).json()) as Record<
        string,
        unknown
      >;
      expect(none).toMatchObject({ installed_version: null, published: false, entries: [] });
      const down = await get(
        mountWith(async () => Promise.reject(new Error('Registry returned 500'))),
      );
      expect(down.status).toBe(502);
    });

    it('is admin-only and 404 for a name outside the catalog', async () => {
      expect(
        (
          await get(
            mountWith(async () => MD),
            'not-listed',
          )
        ).status,
      ).toBe(404);
      getSessionSpy.mockResolvedValue({ user: { id: 'u-nobody' } } as never);
      expect((await get(mountWith(async () => MD))).status).toBe(403);
    });
  });

  it('GET /api/marketplace merges catalog with registry rows', async () => {
    writeExtOnDisk(extBase, CATALOG_ENTRY.name);
    db.when(/from "zv_extension_registry"/i, [
      {
        name: CATALOG_ENTRY.name,
        is_installed: true,
        is_enabled: false,
        tenant_id: null,
        config: { flag: true },
      },
    ]);
    const app = mountRoutes(db, extBase);
    const res = await app.request('/api/marketplace', { headers: adminHeaders });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      extensions: Array<{ name: string; is_installed: boolean; config: Record<string, unknown> }>;
    };
    const row = body.extensions.find((e) => e.name === CATALOG_ENTRY.name);
    expect(row?.is_installed).toBe(true);
    expect(row?.config).toEqual({ flag: true });
  });

  it('GET /api/marketplace shows a worker its crashes disabled as not running, with why (ADR 0056)', async () => {
    writeExtOnDisk(extBase, CATALOG_ENTRY.name);
    db.when(/from "zv_extension_registry"/i, [
      { name: CATALOG_ENTRY.name, is_installed: true, is_enabled: true, tenant_id: null },
    ]);
    isActiveMock.mockImplementation(() => true);
    const { getWorkerHost, _resetWorkerHostForTests } = await import(
      '../../lib/worker-extension-host.js'
    );
    const why = 'disabled after 5 crashes in 10 minutes (last: exit)';
    const health = spyOn(getWorkerHost(new Hono()), 'getHealth').mockReturnValue([
      { name: CATALOG_ENTRY.name, status: 'disabled', disabledReason: why } as never,
    ]);
    try {
      const res = await mountRoutes(db, extBase).request('/api/marketplace', {
        headers: adminHeaders,
      });
      const body = (await res.json()) as {
        extensions: Array<{ name: string; is_running: boolean; last_load_error: string | null }>;
      };
      expect(body.extensions.find((e) => e.name === CATALOG_ENTRY.name)).toMatchObject({
        is_running: false,
        last_load_error: why,
      });
    } finally {
      health.mockRestore();
      _resetWorkerHostForTests();
    }
  });

  it('GET /api/marketplace: loaded from ZVELTIO_EXTENSIONS with no registry row is neither enabled nor running (LV-05)', async () => {
    // Active for no firm (activation.ts): /ext answers 404 and /api/actions is
    // empty, so the list must not call it enabled or running.
    writeExtOnDisk(extBase, CATALOG_ENTRY.name);
    isActiveMock.mockImplementation(() => true);
    const res = await mountRoutes(db, extBase).request('/api/marketplace', {
      headers: adminHeaders,
    });
    const body = (await res.json()) as { extensions: Array<Record<string, unknown>> };
    expect(body.extensions.find((e) => e.name === CATALOG_ENTRY.name)).toMatchObject({
      is_installed: true,
      is_enabled: false,
      is_running: false,
      needs_restart: false,
    });
  });

  it('GET /api/marketplace lists a directory no catalogue names with its signature state; enable refuses one that has none that holds (ADR 0056; a valid one: harness ext-operator-signed)', async () => {
    const put = (name: string, manifest: Record<string, unknown>, signed: boolean) => {
      mkdirSync(join(extBase, name), { recursive: true });
      writeFileSync(join(extBase, name, 'manifest.json'), JSON.stringify(manifest));
      if (signed) writeFileSync(join(extBase, name, 'signature.json'), '{"tier":"private"}');
    };
    put(
      'acme/invoices',
      { name: 'acme/invoices', version: '1.2.0', permissions: ['data:write'] },
      true,
    );
    put('acme/unsigned', { name: 'acme/unsigned', version: '1.0.0' }, false);
    put('acme/renamed', { name: 'acme/other', version: '1.0.0' }, true);
    const app = mountRoutes(db, extBase);
    const res = await app.request('/api/marketplace', { headers: adminHeaders });
    const listed = ((await res.json()) as { extensions: Array<Record<string, unknown>> })
      .extensions;
    const own = (n: string) => listed.find((e) => e.name === n);
    expect(own('acme/renamed')).toBeUndefined();
    expect(own('acme/unsigned')).toMatchObject({
      operator_key_id: null,
      publisher_tier: 'community',
      is_installed: false,
    });
    expect(String(own('acme/unsigned')?.enable_refusal)).toContain('zveltio extension sign');
    expect(own('acme/invoices')).toMatchObject({ operator_key_id: null });
    expect(String(own('acme/invoices')?.enable_refusal)).toContain('signature.json');

    const enable = await app.request('/api/marketplace/acme/unsigned/enable', {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(enable.status).toBe(422);
    expect(((await enable.json()) as { error: string }).error).toContain('zveltio extension sign');
    expect(db.executed(/insert into "zv_extension_registry"/i)).toHaveLength(0);
  });

  it('POST install returns 404 when the extension is absent from the catalog', async () => {
    const app = mountRoutes(db, extBase);
    const res = await app.request(`/api/marketplace/ghost-ext/install`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(404);
  });

  it('POST install returns 422 when download fails and nothing is on disk', async () => {
    downloadMock.mockImplementation(async () => {
      throw new Error('registry offline');
    });
    const app = mountRoutes(db, extBase);
    const res = await app.request(`/api/marketplace/${CATALOG_ENTRY.name}/install`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { success: boolean; files_on_disk: boolean };
    expect(body.success).toBe(false);
    expect(body.files_on_disk).toBe(false);
  });

  it('POST install succeeds when files already exist on disk', async () => {
    writeExtOnDisk(extBase, CATALOG_ENTRY.name);
    const app = mountRoutes(db, extBase);
    const res = await app.request(`/api/marketplace/${CATALOG_ENTRY.name}/install`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; downloaded: boolean };
    expect(body.success).toBe(true);
    expect(body.downloaded).toBe(false);
  });

  it('POST enable hot-loads and triggers reload on success', async () => {
    writeExtOnDisk(extBase, CATALOG_ENTRY.name);
    let active = false;
    isActiveMock.mockImplementation(() => active);
    loadDynamicMock.mockImplementation(async () => {
      active = true;
    });
    const app = mountRoutes(db, extBase);
    const res = await app.request(`/api/marketplace/${CATALOG_ENTRY.name}/enable`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { hot_loaded: boolean; success: boolean };
    expect(body.hot_loaded).toBe(true);
    expect(body.success).toBe(true);
    expect(triggerReloadMock).toHaveBeenCalled();
  });

  it('POST enable returns 422 when loadDynamic throws', async () => {
    writeExtOnDisk(extBase, CATALOG_ENTRY.name);
    loadDynamicMock.mockImplementation(async () => {
      throw new Error('npm missing');
    });
    isActiveMock.mockImplementation(() => false);
    const app = mountRoutes(db, extBase);
    const res = await app.request(`/api/marketplace/${CATALOG_ENTRY.name}/enable`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error_detail?: string };
    expect(body.error_detail).toContain('npm missing');
  });

  it('POST enable reports hot_loaded when the extension is already active', async () => {
    writeExtOnDisk(extBase, CATALOG_ENTRY.name);
    loadDynamicMock.mockClear();
    isActiveMock.mockImplementation(() => true);
    const app = mountRoutes(db, extBase);
    const res = await app.request(`/api/marketplace/${CATALOG_ENTRY.name}/enable`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { hot_loaded: boolean };
    expect(body.hot_loaded).toBe(true);
    expect(loadDynamicMock).not.toHaveBeenCalled();
  });

  it('POST disable unloads an active extension and triggers reload', async () => {
    isActiveMock.mockImplementation(() => true);
    // No firm has it on either: nothing keeps the code loaded.
    db.when(/select\s+true as ok\b/i, []);
    const app = mountRoutes(db, extBase);
    const res = await app.request(`/api/marketplace/${CATALOG_ENTRY.name}/disable`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(unloadMock).toHaveBeenCalled();
    expect(triggerReloadMock).toHaveBeenCalled();
  });

  it("PUT config updates an installed extension's registry config JSON", async () => {
    db.when(/update "zv_extension_registry" set "config"/i, [{ name: CATALOG_ENTRY.name }]);
    const app = mountRoutes(db, extBase);
    const res = await app.request(`/api/marketplace/${CATALOG_ENTRY.name}/config`, {
      method: 'PUT',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: 'secret' }),
    });
    expect(res.status).toBe(200);
    expect(db.executed(/insert into "zv_extension_registry"/i)).toHaveLength(0);
  });

  it('PUT config on an extension with no registry row is 404 and inserts none', async () => {
    const app = mountRoutes(db, extBase);
    const res = await app.request(`/api/marketplace/${CATALOG_ENTRY.name}/config`, {
      method: 'PUT',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: 'secret' }),
    });
    expect(res.status).toBe(404);
    expect(db.executed(/insert into "zv_extension_registry"/i)).toHaveLength(0);
  });

  it('POST uninstall soft marks the extension uninstalled', async () => {
    const app = mountRoutes(db, extBase);
    const res = await app.request(`/api/marketplace/${CATALOG_ENTRY.name}/uninstall`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { purged: boolean };
    expect(body.purged).toBe(false);
  });

  it('POST soft uninstall triggers reload when the extension was active', async () => {
    isActiveMock.mockImplementation(() => true);
    const app = mountRoutes(db, extBase);
    const res = await app.request(`/api/marketplace/${CATALOG_ENTRY.name}/uninstall`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(unloadMock).toHaveBeenCalled();
    expect(triggerReloadMock).toHaveBeenCalledWith(`uninstall:${CATALOG_ENTRY.name}`);
    const body = (await res.json()) as { needs_restart: boolean };
    expect(body.needs_restart).toBe(true);
  });

  it('POST uninstall purge returns 422 on DownMissingError', async () => {
    purgeMock.mockImplementation(async () => {
      throw new DownMissingError(CATALOG_ENTRY.name, ['001.sql']);
    });
    const app = mountRoutes(db, extBase);
    const res = await app.request(
      `/api/marketplace/${CATALOG_ENTRY.name}/uninstall?purgeData=true`,
      {
        method: 'POST',
        headers: { ...adminHeaders, 'Content-Type': 'application/json' },
        body: '{}',
      },
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string; missing_migrations: string[] };
    expect(body.error).toBe('EXT_DOWN_MISSING');
    expect(body.missing_migrations).toEqual(['001.sql']);
  });

  it('POST enable-all loads installed extensions in topo order', async () => {
    writeExtOnDisk(extBase, 'ext-a');
    writeExtOnDisk(extBase, 'ext-b');
    db.when(/from "zv_extension_registry"[\s\S]*is_installed/i, [
      { name: 'ext-a' },
      { name: 'ext-b' },
    ]);
    isActiveMock.mockImplementation(() => false);
    const app = mountRoutes(db, extBase);
    const res = await app.request('/api/marketplace/enable-all', {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: Array<{ name: string; ok: boolean }> };
    expect(body.results.length).toBe(2);
    expect(topoSortMock).toHaveBeenCalled();
    expect(triggerReloadMock).toHaveBeenCalled();
  });

  it('POST license store rejects missing license_key', async () => {
    const app = mountRoutes(db, extBase);
    const res = await app.request(`/api/marketplace/license/${CATALOG_ENTRY.name}`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(400);
  });

  it('POST license store rejects invalid keys from the registry', async () => {
    globalThis.fetch = (async () =>
      ({
        ok: false,
        status: 400,
        json: async () => ({ message: 'bad key' }),
      }) as Response) as unknown as typeof fetch;
    const app = mountRoutes(db, extBase);
    const res = await app.request(`/api/marketplace/license/${CATALOG_ENTRY.name}`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ license_key: 'nope' }),
    });
    expect(res.status).toBe(400);
  });

  it('POST license store says whether the key was actually verified', async () => {
    // Storing an unverified key offline is deliberate — an air-gapped install
    // must be able to enter a key it paid for, and the key is validated by the
    // registry at download time anyway. What was wrong was that the response
    // said `{ ok: true }` identically whether the registry had approved it or
    // had never been asked, under a comment promising verification.
    //
    // My first attempt at this made an unreachable registry a 503. A harness
    // test caught it: refusing breaks the primary deployment model, which is
    // exactly the reason the code was written that way.
    globalThis.fetch = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const app = mountRoutes(db, extBase);
    const res = await app.request(`/api/marketplace/license/${CATALOG_ENTRY.name}`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ license_key: 'unverifiable' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok?: boolean; verified?: boolean };
    expect(body.ok).toBe(true);
    expect(body.verified).toBe(false);
  });

  it('POST license store reports verified when the registry approves', async () => {
    globalThis.fetch = (async () =>
      ({ ok: true, json: async () => ({}) }) as Response) as unknown as typeof fetch;
    const app = mountRoutes(db, extBase);
    const res = await app.request(`/api/marketplace/license/${CATALOG_ENTRY.name}`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ license_key: 'good' }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { verified?: boolean }).verified).toBe(true);
  });

  it('POST license rotate mints a new marketplace token', async () => {
    db.when(/from "zv_settings"[\s\S]*marketplace_auth_token/i, [{ value: 'old-token' }]);
    const app = mountRoutes(db, extBase);
    const res = await app.request('/api/admin/license/rotate', {
      method: 'POST',
      headers: adminHeaders,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; token: string };
    expect(body.ok).toBe(true);
    expect(body.token).toMatch(/^[0-9a-f]{64}$/);
  });

  it('GET license history returns audit rows', async () => {
    db.when(/from "zv_license_audit"/i, [{ action: 'rotate', extension_name: null }]);
    const app = mountRoutes(db, extBase);
    const res = await app.request('/api/admin/license/history', { headers: adminHeaders });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { history: unknown[] };
    expect(body.history.length).toBe(1);
  });

  it('GET /api/marketplace offers an update only for a registry install the catalog outruns', async () => {
    writeExtOnDisk(extBase, CATALOG_ENTRY.name); // manifest 1.0.0
    fetchCatalogMock.mockImplementationOnce(async () => [{ ...CATALOG_ENTRY, version: '1.2.0' }]);
    const listed = async (row: Record<string, unknown>) => {
      db.when(/from "zv_extension_registry"/i, [
        { name: CATALOG_ENTRY.name, is_installed: true, is_enabled: true, tenant_id: null, ...row },
      ]);
      const res = await mountRoutes(db, extBase).request('/api/marketplace', {
        headers: adminHeaders,
      });
      const body = (await res.json()) as {
        extensions: Array<{
          name: string;
          installed_version: string | null;
          catalog_version: string;
          update_available: boolean;
        }>;
      };
      return body.extensions.find((e) => e.name === CATALOG_ENTRY.name);
    };

    expect(await listed({ installed_sha256: 'abc' })).toMatchObject({
      installed_version: '1.0.0',
      catalog_version: '1.2.0',
      update_available: true,
    });
    // Same version in the catalog: nothing to update.
    expect((await listed({ installed_sha256: 'abc' }))?.update_available).toBe(false);
    // Files put there by hand (no download on record): the update route refuses them.
    fetchCatalogMock.mockImplementationOnce(async () => [{ ...CATALOG_ENTRY, version: '1.2.0' }]);
    expect((await listed({ installed_sha256: null }))?.update_available).toBe(false);
  });

  it('catalog lists missing_dependencies from manifest', async () => {
    writeExtOnDisk(extBase, CATALOG_ENTRY.name, ['dep-a']);
    const app = mountRoutes(db, extBase);
    const res = await app.request('/api/marketplace', { headers: adminHeaders });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      extensions: Array<{ name: string; missing_dependencies: string[] }>;
    };
    const row = body.extensions.find((e) => e.name === CATALOG_ENTRY.name);
    expect(row?.missing_dependencies).toContain('dep-a');
  });

  it('POST enable returns 422 when files are missing and download fails', async () => {
    downloadMock.mockImplementation(async () => {
      throw new Error('registry timeout');
    });
    const app = mountRoutes(db, extBase);
    const res = await app.request(`/api/marketplace/${CATALOG_ENTRY.name}/enable`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { success: boolean; error: string };
    expect(body.success).toBe(false);
    expect(body.error).toContain('download failed');
    expect(body.error).toContain('registry timeout');
  });

  it('POST enable returns 404 when the extension is absent from the catalog', async () => {
    fetchCatalogMock.mockImplementation(async () => []);
    const app = mountRoutes(db, extBase);
    const res = await app.request('/api/marketplace/ghost-ext/enable', {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(404);
  });

  it('POST enable downloads missing files before hot-loading', async () => {
    downloadMock.mockImplementation(async () => {
      writeExtOnDisk(extBase, CATALOG_ENTRY.name);
    });
    let active = false;
    isActiveMock.mockImplementation(() => active);
    loadDynamicMock.mockImplementation(async () => {
      active = true;
    });
    const app = mountRoutes(db, extBase);
    const res = await app.request(`/api/marketplace/${CATALOG_ENTRY.name}/enable`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(downloadMock).toHaveBeenCalled();
    const body = (await res.json()) as { hot_loaded: boolean };
    expect(body.hot_loaded).toBe(true);
  });

  // The digest a download returns is the pin every later fetch of this version
  // is held to (the other replicas' included, lifecycle.ts): both routes record it.
  for (const route of ['install', 'enable'] as const) {
    it(`POST ${route} records the downloaded digest and its version`, async () => {
      const sha = 'ab'.repeat(32);
      downloadMock.mockImplementation((async () => {
        writeExtOnDisk(extBase, CATALOG_ENTRY.name);
        return { archiveSha256: sha };
      }) as never);
      let active = false;
      isActiveMock.mockImplementation(() => active);
      loadDynamicMock.mockImplementation(async () => {
        active = true;
      });
      const app = mountRoutes(db, extBase);
      const res = await app.request(`/api/marketplace/${CATALOG_ENTRY.name}/${route}`, {
        method: 'POST',
        headers: { ...adminHeaders, 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(res.status).toBe(200);
      const [insert] = db.executed(/insert into "zv_extension_registry"/i);
      expect(insert?.sql).toMatch(/"installed_sha256".*"installed_version"/);
      expect(insert?.parameters).toContain(sha);
      // Both the insert and the conflict update carry it.
      expect(insert?.parameters.filter((p) => p === sha)).toHaveLength(2);
    });
  }

  it('POST license store persists a verified key', async () => {
    const app = mountRoutes(db, extBase);
    const res = await app.request(`/api/marketplace/license/${CATALOG_ENTRY.name}`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ license_key: 'valid-key-123' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
    expect(db.executed(/insert into "zv_settings"/i).length).toBeGreaterThan(0);
  });

  it('DELETE license removes a stored key', async () => {
    const app = mountRoutes(db, extBase);
    const res = await app.request(`/api/marketplace/license/${CATALOG_ENTRY.name}`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
    expect(db.executed(/delete from "zv_settings"/i).length).toBeGreaterThan(0);
  });

  it('DELETE license still returns ok when delete or audit logging fails', async () => {
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    db.fail(/delete from "zv_settings"/i, new Error('db locked'));
    const app = mountRoutes(db, extBase);
    const res = await app.request(`/api/marketplace/license/${CATALOG_ENTRY.name}`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    expect(res.status).toBe(200);
    expect((await res.json()) as { ok: boolean }).toEqual({ ok: true });
    expect(errSpy.mock.calls.some((c) => String(c[0]).includes('license delete failed'))).toBe(
      true,
    );
    errSpy.mockRestore();
  });

  it('POST purge uninstall refuses to remove directories outside the extensions base', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    isActiveMock.mockImplementation(() => true);
    const app = mountRoutes(db, extBase);
    const res = await app.request('/api/marketplace/..%2F..%2Foutside/uninstall?purgeData=true', {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(triggerReloadMock).toHaveBeenCalledWith('uninstall-purge:../../outside');
    expect(warn.mock.calls.some((c) => String(c[0]).includes('refusing to remove'))).toBe(true);
    warn.mockRestore();
  });

  it('POST uninstall purge removes files and marks purged', async () => {
    writeExtOnDisk(extBase, CATALOG_ENTRY.name);
    const app = mountRoutes(db, extBase);
    const res = await app.request(
      `/api/marketplace/${CATALOG_ENTRY.name}/uninstall?purgeData=true`,
      {
        method: 'POST',
        headers: { ...adminHeaders, 'Content-Type': 'application/json' },
        body: '{}',
      },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { purged: boolean; success: boolean };
    expect(body.purged).toBe(true);
    expect(body.success).toBe(true);
    expect(purgeMock).toHaveBeenCalled();
    expect(db.executed(/delete from "zv_extension_registry"/i).length).toBeGreaterThan(0);
  });

  it('POST uninstall purge still succeeds when rmSync fails', async () => {
    writeExtOnDisk(extBase, CATALOG_ENTRY.name);
    const rmSpy = spyOn(nodeFs, 'rmSync').mockImplementation(() => {
      throw new Error('EBUSY');
    });
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const app = mountRoutes(db, extBase);
    try {
      const res = await app.request(
        `/api/marketplace/${CATALOG_ENTRY.name}/uninstall?purgeData=true`,
        {
          method: 'POST',
          headers: { ...adminHeaders, 'Content-Type': 'application/json' },
          body: '{}',
        },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { purged: boolean; success: boolean };
      expect(body.purged).toBe(true);
      expect(body.success).toBe(true);
      expect(warn.mock.calls.some((c) => String(c[0]).includes('could not remove'))).toBe(true);
      expect(purgeMock).toHaveBeenCalled();
    } finally {
      rmSpy.mockRestore();
      warn.mockRestore();
    }
  });

  it('enable-all skips load when the extension is already active', async () => {
    writeExtOnDisk(extBase, CATALOG_ENTRY.name);
    db.when(/from "zv_extension_registry"[\s\S]*is_installed/i, [{ name: CATALOG_ENTRY.name }]);
    isActiveMock.mockImplementation(() => true);
    loadDynamicMock.mockClear();
    const app = mountRoutes(db, extBase);
    const res = await app.request('/api/marketplace/enable-all', {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: Array<{ name: string; ok: boolean }> };
    expect(body.results).toEqual([{ name: CATALOG_ENTRY.name, ok: true }]);
    expect(loadDynamicMock).not.toHaveBeenCalled();
  });

  it('enable-all records per-extension load failures without aborting', async () => {
    writeExtOnDisk(extBase, 'ext-a');
    writeExtOnDisk(extBase, 'ext-b');
    db.when(/from "zv_extension_registry"[\s\S]*is_installed/i, [
      { name: 'ext-a' },
      { name: 'ext-b' },
    ]);
    isActiveMock.mockImplementation(() => false);
    loadDynamicMock.mockImplementation(async (...args: unknown[]) => {
      const name = args[0] as string;
      if (name === 'ext-b') throw new Error('npm install failed');
    });
    const app = mountRoutes(db, extBase);
    const res = await app.request('/api/marketplace/enable-all', {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      failed: number;
      results: Array<{ name: string; ok: boolean; error?: string }>;
    };
    expect(body.success).toBe(false);
    expect(body.failed).toBe(1);
    const failed = body.results.find((r) => r.name === 'ext-b');
    expect(failed?.ok).toBe(false);
    expect(failed?.error).toContain('npm install failed');
  });

  it('catalog marks has_license when a license row exists', async () => {
    db.when(/from "zv_settings"/i, (q) => {
      if (String(q.parameters.join(' ')).includes('ext_license')) {
        return [{ key: `ext_license:${CATALOG_ENTRY.name}` }];
      }
      return [];
    });
    const app = mountRoutes(db, extBase);
    const res = await app.request('/api/marketplace', { headers: adminHeaders });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      extensions: Array<{ name: string; has_license: boolean }>;
    };
    const row = body.extensions.find((e) => e.name === CATALOG_ENTRY.name);
    expect(row?.has_license).toBe(true);
  });

  it('catalog prefers tenant-scoped registry rows over global rows', async () => {
    writeExtOnDisk(extBase, CATALOG_ENTRY.name);
    db.when(/from "zv_extension_registry"/i, [
      {
        name: CATALOG_ENTRY.name,
        is_installed: true,
        is_enabled: false,
        tenant_id: null,
        config: { scope: 'global' },
      },
      {
        name: CATALOG_ENTRY.name,
        is_installed: true,
        is_enabled: true,
        tenant_id: 'tenant-42',
        config: { scope: 'tenant' },
      },
    ]);
    const app = mountRoutes(db, extBase);
    const res = await app.request('/api/marketplace', {
      headers: { ...adminHeaders, 'x-tenant-id': 'tenant-42' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      extensions: Array<{ name: string; is_enabled: boolean; config: Record<string, unknown> }>;
    };
    const row = body.extensions.find((e) => e.name === CATALOG_ENTRY.name);
    expect(row?.is_enabled).toBe(true);
    expect(row?.config).toEqual({ scope: 'tenant' });
  });

  // ── POST /api/marketplace/:name/update ──────────────────────────────────────
  describe('update', () => {
    const NAME = CATALOG_ENTRY.name;
    const OLD_SHA = 'aa'.repeat(32);
    const NEW_SHA = 'bb'.repeat(32);
    const NEXT = { ...CATALOG_ENTRY, version: '1.1.0' };
    const manifestVersion = () =>
      JSON.parse(nodeFs.readFileSync(join(extBase, NAME, 'manifest.json'), 'utf8')).version;
    const leftovers = () => nodeFs.readdirSync(extBase).filter((e) => e.startsWith('.update-'));
    /** God's row: installed from the registry at 1.0.0, enabled. */
    const installedRow = (over: Record<string, unknown> = {}) =>
      db.when(/from "zv_extension_registry"/i, [
        {
          tenant_id: null,
          is_installed: true,
          is_enabled: true,
          installed_version: '1.0.0',
          installed_sha256: OLD_SHA,
          ...over,
        },
      ]);
    /** The registry serves 1.1.0; the download writes it where it is told to. */
    const serve = (write = true) => {
      fetchCatalogMock.mockImplementation(async () => [NEXT]);
      downloadMock.mockImplementation((async (_e: unknown, destBase: string) => {
        if (write) {
          const dir = join(destBase, NAME);
          mkdirSync(join(dir, 'engine'), { recursive: true });
          writeFileSync(join(dir, 'engine', 'index.ts'), 'export default {}');
          writeFileSync(
            join(dir, 'manifest.json'),
            JSON.stringify({ name: NAME, version: '1.1.0' }),
          );
        }
        return { archiveSha256: NEW_SHA };
      }) as never);
    };
    const post = (app: Hono, action = 'update') =>
      app.request(`/api/marketplace/${NAME}/${action}`, {
        method: 'POST',
        headers: { ...adminHeaders, 'Content-Type': 'application/json' },
        body: '{}',
      });

    beforeEach(() => {
      writeExtOnDisk(extBase, NAME);
      downloadMock.mockClear();
      let active = true;
      isActiveMock.mockImplementation(() => active);
      unloadMock.mockImplementation((async () => {
        active = false;
      }) as never);
      loadDynamicMock.mockImplementation(async () => {
        active = true;
      });
    });

    it('is god-only', async () => {
      getSessionSpy.mockResolvedValue({ user: { id: 'u-nobody' } } as never);
      expect((await post(mountRoutes(db, extBase))).status).toBe(403);
    });

    it('refuses 409 when the extension is not installed', async () => {
      serve();
      expect((await post(mountRoutes(db, extBase))).status).toBe(409);
      expect(downloadMock).not.toHaveBeenCalled();
    });

    it('is a 200 no-op when the catalog serves the version on disk', async () => {
      installedRow();
      const res = await post(mountRoutes(db, extBase));
      expect(res.status).toBe(200);
      expect(((await res.json()) as { updated: boolean }).updated).toBe(false);
      expect(downloadMock).not.toHaveBeenCalled();
    });

    // A failed update whose migrations had no DOWN left this version recorded and down.
    it('on the version on disk, retries the load of one that does not run', async () => {
      installedRow({ last_load_error: 'boom' });
      isActiveMock.mockImplementation(() => false);
      loadDynamicMock.mockClear();
      triggerReloadMock.mockClear();
      const res = await post(mountRoutes(db, extBase));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ updated: false, hot_loaded: true });
      expect(loadDynamicMock).toHaveBeenCalledTimes(1);
      expect(triggerReloadMock).toHaveBeenCalledTimes(1);
      expect(downloadMock).not.toHaveBeenCalled();
    });

    it('on the version on disk, a retried load that fails again answers 422', async () => {
      installedRow({ last_load_error: 'boom' });
      isActiveMock.mockImplementation(() => false);
      loadDynamicMock.mockImplementation(async () => {
        throw new Error('still broken');
      });
      const res = await post(mountRoutes(db, extBase));
      expect(res.status).toBe(422);
      expect(((await res.json()) as { error: string }).error).toContain('still broken');
      expect(db.executed(/update "zv_extension_registry"/i).length).toBeGreaterThan(0);
    });

    it('refuses 409 for files put there by hand (no download on record)', async () => {
      installedRow({ installed_sha256: null, installed_version: null });
      serve();
      downloadMock.mockClear();
      expect((await post(mountRoutes(db, extBase))).status).toBe(409);
      expect(downloadMock).not.toHaveBeenCalled();
      expect(manifestVersion()).toBe('1.0.0');
    });

    it('a download that fails a check leaves the old files and the old code running', async () => {
      installedRow();
      serve();
      downloadMock.mockImplementation((async () => {
        throw new Error('archive SHA-256 mismatch');
      }) as never);
      unloadMock.mockClear();
      const res = await post(mountRoutes(db, extBase));
      expect(res.status).toBe(422);
      expect(manifestVersion()).toBe('1.0.0');
      expect(unloadMock).not.toHaveBeenCalled();
      expect(leftovers()).toEqual([]);
      expect(db.executed(/update "zv_extension_registry"/i)).toHaveLength(0);
    });

    it('a swap that fails keeps the old directory in place and reloads it', async () => {
      installedRow();
      serve(false); // "downloads" nothing: the rename of the new directory fails
      loadDynamicMock.mockClear();
      const res = await post(mountRoutes(db, extBase));
      expect(res.status).toBe(422);
      expect(((await res.json()) as { restored: boolean }).restored).toBe(true);
      expect(manifestVersion()).toBe('1.0.0');
      expect(loadDynamicMock).toHaveBeenCalledTimes(1); // the old version, back
      expect(leftovers()).toEqual([]);
    });

    it('unloads the old code before its files are swapped', async () => {
      installedRow();
      serve();
      const seenAtUnload: string[] = [];
      unloadMock.mockImplementation((async () => {
        seenAtUnload.push(manifestVersion());
      }) as never);
      expect((await post(mountRoutes(db, extBase))).status).toBe(200);
      expect(seenAtUnload).toEqual(['1.0.0']);
    });

    it('asks the registry itself, never the catalog baked into the binary', async () => {
      installedRow();
      fetchCatalogMock.mockImplementation((async (opts?: { requireRemote?: boolean }) => {
        if (opts?.requireRemote) throw new Error('registry unreachable');
        return [NEXT];
      }) as never);
      expect((await post(mountRoutes(db, extBase))).status).toBe(503);
      expect(downloadMock).not.toHaveBeenCalled();
      expect(manifestVersion()).toBe('1.0.0');
    });

    it('refuses 409 to go back to an older version', async () => {
      installedRow();
      serve();
      fetchCatalogMock.mockImplementation(async () => [{ ...CATALOG_ENTRY, version: '0.9.0' }]);
      expect((await post(mountRoutes(db, extBase))).status).toBe(409);
      expect(downloadMock).not.toHaveBeenCalled();
    });

    it('old files that cannot be removed after the update do not undo it', async () => {
      installedRow();
      serve();
      const rmSpy = spyOn(nodeFs, 'rmSync').mockImplementation(() => {
        throw new Error('EBUSY');
      });
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const res = await post(mountRoutes(db, extBase));
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ updated: true, version: '1.1.0' });
        expect(manifestVersion()).toBe('1.1.0');
      } finally {
        rmSpy.mockRestore();
        warn.mockRestore();
      }
    });

    it('a new version that does not load is swapped back out and the old one reloaded', async () => {
      installedRow();
      serve();
      let calls = 0;
      loadDynamicMock.mockImplementation(async () => {
        calls++;
        if (calls === 1) throw new Error('migration 002 failed');
        // The second load is the old version, from the old files.
        expect(manifestVersion()).toBe('1.0.0');
      });
      const res = await post(mountRoutes(db, extBase));
      expect(res.status).toBe(422);
      expect(((await res.json()) as { restored: boolean }).restored).toBe(true);
      expect(calls).toBe(2);
      expect(manifestVersion()).toBe('1.0.0');
      expect(leftovers()).toEqual([]);
      expect(db.executed(/update "zv_extension_registry"/i)).toHaveLength(0);
    });

    /** The new version's load records migration 8, then throws. */
    const failsAfterMigrating = () => {
      let heard: ((ids: number[]) => void) | undefined;
      const spy = spyOn(migrationRunner, 'observeExtensionMigrations').mockImplementation(
        (_name, fn) => {
          heard = fn;
          return () => {};
        },
      );
      let calls = 0;
      loadDynamicMock.mockImplementation(async () => {
        if (++calls > 1) return;
        heard?.([8]);
        throw new Error('register failed');
      });
      return { spy, calls: () => calls };
    };

    it('a failed new version undoes the migrations it ran, then the old one reloads', async () => {
      installedRow();
      serve();
      const run = failsAfterMigrating();
      try {
        const res = await post(mountRoutes(db, extBase));
        expect(res.status).toBe(422);
        expect(purgeMock).toHaveBeenCalledWith(NAME, expect.anything(), [8]);
        expect(run.calls()).toBe(2);
        expect(manifestVersion()).toBe('1.0.0');
      } finally {
        run.spy.mockRestore();
      }
    });

    it('migrations that cannot be undone keep the new version, recorded and not loaded', async () => {
      installedRow();
      serve();
      purgeMock.mockImplementationOnce(async () => {
        throw new Error('no DOWN for ext:unit-ext:002');
      });
      const run = failsAfterMigrating();
      try {
        const res = await post(mountRoutes(db, extBase));
        expect(res.status).toBe(422);
        const body = (await res.json()) as { message: string; restored: boolean };
        expect(body.restored).toBe(false);
        expect(body.message).toContain('stays installed and is not loaded');
        expect(run.calls()).toBe(1); // 1.0.0 never goes back onto 1.1.0's schema
        expect(manifestVersion()).toBe('1.1.0');
        expect(leftovers()).toEqual([]);
        const rec = db.executed(/update "zv_extension_registry"/i);
        expect(rec).toHaveLength(1);
        expect(rec[0]?.parameters).toContain('1.1.0');
        expect(rec[0]?.parameters).toContain('register failed');
      } finally {
        run.spy.mockRestore();
      }
    });

    it('swaps the new version in, reloads it and records its digest', async () => {
      installedRow();
      serve();
      // A nested extension lives inside this one's directory: it is not part of the bundle.
      writeExtOnDisk(extBase, `${NAME}/nested`);
      // These are: a manifest that names something else does not make an extension.
      for (const dir of ['public', 'node_modules/dep', 'node_modules']) {
        mkdirSync(join(extBase, NAME, dir), { recursive: true });
        writeFileSync(join(extBase, NAME, dir, 'manifest.json'), '{"name":"My PWA"}');
      }
      writeFileSync(
        join(extBase, NAME, 'node_modules', 'manifest.json'),
        JSON.stringify({ name: `${NAME}/node_modules` }),
      );
      const res = await post(mountRoutes(db, extBase));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ updated: true, from: '1.0.0', version: '1.1.0' });
      expect(manifestVersion()).toBe('1.1.0');
      expect(nodeFs.existsSync(join(extBase, NAME, 'nested', 'manifest.json'))).toBe(true);
      expect(nodeFs.existsSync(join(extBase, NAME, 'public'))).toBe(false);
      expect(nodeFs.existsSync(join(extBase, NAME, 'node_modules'))).toBe(false);
      expect(leftovers()).toEqual([]);
      expect(unloadMock).toHaveBeenCalled();
      expect(loadDynamicMock).toHaveBeenCalled();
      const [write] = db.executed(/update "zv_extension_registry"/i);
      expect(write?.parameters).toContain(NEW_SHA);
      expect(write?.parameters).toContain('1.1.0');
      expect(triggerReloadMock).toHaveBeenCalled();
    });

    it('install refuses a registry download that the catalog has moved past, pointing at update', async () => {
      installedRow();
      serve();
      downloadMock.mockClear();
      const res = await post(mountRoutes(db, extBase), 'install');
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toContain('/update');
      expect(downloadMock).not.toHaveBeenCalled();
    });
  });
});
