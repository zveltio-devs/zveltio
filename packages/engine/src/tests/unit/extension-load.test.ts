/**
 * Unit coverage for lib/extensions/load.ts — loadExtensionFromDir orchestration
 * (Studio-only short-circuit, missing engine bundle, manifest/tier failures).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { loadExtensionFromDir } from '../../lib/extensions/load.js';
import type { ExtensionContext } from '../../lib/extensions/internals.js';
import { CannedDb } from './fixtures/canned-db.js';

/** Minimal valid WASM exporting register() — present so the refusal is not about a missing artifact. */
const WASM_EXPORTS_REGISTER = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 7, 12, 1, 8, 114, 101, 103, 105, 115,
  116, 101, 114, 0, 0, 10, 4, 1, 2, 0, 11,
]);

function fakeLoader(): any {
  const db = new CannedDb();
  return {
    loaded: new Map(),
    manifestMeta: new Map(),
    modules: new Map(),
    lastLoadError: new Map(),
    extDirs: new Map(),
    forgetExtensionMessages: () => {},
    ctx: {
      db: db.kysely,
      fieldTypeRegistry: { register: () => {} },
    } as unknown as ExtensionContext,
  };
}

function tmpExt(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'zv-load-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

const app = new Hono();

afterEach(() => {
  delete process.env.EXTENSIONS_DIR;
});

describe('loadExtensionFromDir', () => {
  it('short-circuits Studio/client-only extensions (contributes.engine: false)', async () => {
    const base = tmpExt({
      'studio-only/manifest.json': JSON.stringify({
        name: 'studio-only',
        version: '1.0.0',
        displayName: 'Studio Only',
        contributes: { engine: false },
      }),
    });
    const loader = fakeLoader();
    await loadExtensionFromDir(loader, 'studio-only', app, loader.ctx, base);
    expect(loader.loaded.get('studio-only')?.registeredRoutes).toBe(false);
    expect(loader.manifestMeta.get('studio-only')?.displayName).toBe('Studio Only');
    expect(loader.lastLoadError.size).toBe(0);
  });

  it('warns and returns when no engine bundle exists', async () => {
    const base = tmpExt({
      'no-engine/manifest.json': JSON.stringify({ name: 'no-engine', version: '1.0.0' }),
    });
    const loader = fakeLoader();
    await loadExtensionFromDir(loader, 'no-engine', app, loader.ctx, base);
    expect(loader.loaded.has('no-engine')).toBe(false);
    expect(loader.modules.has('no-engine')).toBe(false);
  });

  it('records lastLoadError when manifest is engine-incompatible', async () => {
    const base = tmpExt({
      'bad-compat/manifest.json': JSON.stringify({
        name: 'bad-compat',
        version: '1.0.0',
        zveltioMinVersion: '999.0.0',
      }),
      'bad-compat/engine/index.js': 'export default { async register(){} };',
    });
    const loader = fakeLoader();
    await loadExtensionFromDir(loader, 'bad-compat', app, loader.ctx, base);
    expect(loader.loaded.has('bad-compat')).toBe(false);
    expect(loader.lastLoadError.get('bad-compat')).toContain('999.0.0');
  });

  it('refuses an engine-incompatible extension without engine code too', async () => {
    const base = tmpExt({
      'ui-compat/manifest.json': JSON.stringify({
        name: 'ui-compat',
        version: '1.0.0',
        zveltioMinVersion: '999.0.0',
        contributes: { engine: false },
      }),
    });
    const loader = fakeLoader();
    await loadExtensionFromDir(loader, 'ui-compat', app, loader.ctx, base);
    expect(loader.loaded.has('ui-compat')).toBe(false);
    expect(loader.lastLoadError.get('ui-compat')).toContain('999.0.0');
  });

  it('refuses a wasm runtime manifest, even worker-isolated and bundled (DR-13)', async () => {
    // `isolation: "worker"` + `bundled: true` is what lets the publisher-tier
    // gate pass a community extension, because the runner is meant to be the
    // boundary. A `runtime: "wasm"` manifest with that block passed the gate and
    // then took the WASM branch, instantiating the module in the engine
    // process: an uncatalogued (community) extension loaded in-process. The
    // host is gone; the manifest is refused before any gate is asked.
    const base = tmpExt({
      'wasm-x/manifest.json': JSON.stringify({
        name: 'wasm-x',
        version: '1.0.0',
        runtime: 'wasm',
        engine: { isolation: 'worker', bundled: true, entry: 'engine/index.js' },
      }),
      'wasm-x/engine/index.js': 'export default { name: "wasm-x", async register() {} };',
    });
    writeFileSync(join(base, 'wasm-x/engine/extension.wasm'), WASM_EXPORTS_REGISTER);
    const loader = fakeLoader();
    await loadExtensionFromDir(loader, 'wasm-x', app, loader.ctx, base);
    expect(loader.loaded.has('wasm-x')).toBe(false);
    expect(loader.modules.has('wasm-x')).toBe(false);
    expect(loader.lastLoadError.get('wasm-x')).toMatch(/invalid manifest\.json.*runtime/s);
  });

  it('refuses a removed key or permission by name, and loads the next extension (ADR 0108)', async () => {
    const ui = { version: '1.0.0', contributes: { engine: false, studio: true } };
    const base = tmpExt({
      'old-api/manifest.json': JSON.stringify({
        name: 'old-api',
        version: '1.0.0',
        publicRoutes: ['/hook'],
        permissions: ['data:write', 'net:api.stripe.com'],
        engine: { bundled: true, entry: 'engine/index.js' },
      }),
      'old-api/engine/index.js': 'export default {};',
      // No engine code: refused on the same terms.
      'old-ui/manifest.json': JSON.stringify({ ...ui, name: 'old-ui', capabilityContract: 16 }),
      'new-ui/manifest.json': JSON.stringify({ ...ui, name: 'new-ui' }),
    });
    const loader = fakeLoader();
    for (const name of ['old-api', 'old-ui', 'new-ui']) {
      await loadExtensionFromDir(loader, name, app, loader.ctx, base);
    }
    expect([...loader.loaded.keys()]).toEqual(['new-ui']);
    const said = loader.lastLoadError.get('old-api');
    expect(said).toStartWith('Extension "old-api": invalid manifest.json — ');
    expect(said).toContain('"publicRoutes" was removed: take it out');
    expect(said).toContain('permission "net:api.stripe.com" was removed: ');
    expect(loader.lastLoadError.get('old-ui')).toBe(
      'Extension "old-ui": invalid manifest.json — capabilityContract: "capabilityContract" was ' +
        'removed: take it out; "zveltioMinVersion" says which engine the extension needs',
    );
  });

  it('warns when the module has no register() function', async () => {
    const base = tmpExt({
      'no-register/manifest.json': JSON.stringify({
        name: 'no-register',
        version: '1.0.0',
        engine: { bundled: true, entry: 'engine/index.js' },
      }),
      'no-register/engine/index.js': 'export default { name: "no-register" };',
    });
    const loader = fakeLoader();
    await loadExtensionFromDir(loader, 'no-register', app, loader.ctx, base);
    expect(loader.loaded.has('no-register')).toBe(false);
  });

  it('records lastLoadError when publisher tier gate fails', async () => {
    // An unsigned directory, whatever NODE_ENV: no local-dev exception (ADR 0056
    // amendment 2026-11-21).
    const base = tmpExt({
      'community-ext/manifest.json': JSON.stringify({
        name: 'community-ext',
        version: '1.0.0',
        engine: { bundled: true, entry: 'engine/index.js' },
      }),
      'community-ext/engine/index.js': 'export default { async register(){} };',
    });
    const loader = fakeLoader();
    await loadExtensionFromDir(loader, 'community-ext', app, loader.ctx, base);
    // Off the inline list it runs as a worker (ADR 0062 d1), and unsigned never runs.
    expect(loader.lastLoadError.get('community-ext')).toMatch(/is not signed/);
  });
});
