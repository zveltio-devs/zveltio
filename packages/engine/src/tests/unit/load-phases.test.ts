/**
 * Extension load phases (lib/extensions/load-phases.ts) — the pure validation
 * pipeline the loader replays. Covers the deterministic fs paths (manifest
 * parse/validate/compat, publisher-tier fast-paths, entry-path resolution);
 * the DB-dependency + catalog-fetch branches are covered by the marketplace +
 * third-party-isolation suites.
 */

import { afterAll, beforeAll, describe, it, expect, spyOn } from 'bun:test';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enforcePublisherTier, resolveManifest } from '../../lib/extensions/load-phases.js';
import * as extensionDownload from '../../lib/extensions/extension-download.js';
import type { Database } from '../../db/index.js';
import { CannedDb } from './fixtures/canned-db.js';
type Any = any;

const db = {} as Database; // never queried on the minimal-manifest paths

/** Make a throwaway extension dir with the given files (path → contents). */
function tmpExt(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'zv-ext-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

describe('resolveManifest', () => {
  it('no manifest.json → ok with defaults (manifest null, custom)', async () => {
    const r = await resolveManifest('ext', tmpExt({}), db);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.manifest).toBeNull();
      expect(r.value.extCategory).toBe('custom');
    }
  });

  it('malformed manifest.json → PhaseFail (warn)', async () => {
    const r = await resolveManifest('ext', tmpExt({ 'manifest.json': '{not json' }), db);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.logLevel).toBe('warn');
      expect(r.lastLoadError).toContain('invalid manifest.json');
    }
  });

  it('schema-invalid manifest (empty name) → PhaseFail', async () => {
    const r = await resolveManifest(
      'ext',
      tmpExt({ 'manifest.json': '{"name":"","version":"1.0.0"}' }),
      db,
    );
    expect(r.ok).toBe(false);
  });

  it('valid minimal manifest → ok, category reflected', async () => {
    const dir = tmpExt({
      'manifest.json': JSON.stringify({
        name: 'probe',
        version: '1.0.0',
        category: 'analytics',
      }),
    });
    const r = await resolveManifest('probe', dir, db);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.manifest?.name).toBe('probe');
      expect(r.value.extCategory).toBe('analytics');
    }
  });

  it('runtime "wasm" → PhaseFail (the WASM host is gone)', async () => {
    const dir = tmpExt({
      'manifest.json': JSON.stringify({ name: 'probe', version: '1.0.0', runtime: 'wasm' }),
    });
    const r = await resolveManifest('probe', dir, db);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.lastLoadError).toMatch(/invalid manifest\.json.*runtime/s);
  });

  it('engine-incompatible manifest → PhaseFail', async () => {
    const dir = tmpExt({
      'manifest.json': JSON.stringify({
        name: 'probe',
        version: '1.0.0',
        zveltioMinVersion: '999.0.0',
      }),
    });
    const r = await resolveManifest('probe', dir, db);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.logArgs.join(' ')).toContain('incompatible');
  });

  it('bundle size quota exceeded → PhaseFail', async () => {
    const dir = tmpExt({
      'manifest.json': JSON.stringify({
        name: 'probe',
        version: '1.0.0',
        quotas: { bundleSizeKbMax: 1, migrationsMax: 100, nodeModulesSizeMbMax: 200 },
      }),
      'big.bin': 'x'.repeat(4096),
    });
    const r = await resolveManifest('probe', dir, db);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.lastLoadError).toContain('bundleSizeKb');
  });

  it('missing extension dependency → PhaseFail', async () => {
    const canned = new CannedDb();
    const dir = tmpExt({
      'manifest.json': JSON.stringify({
        name: 'probe',
        version: '1.0.0',
        dependencies: [{ name: 'needs-other-ext' }],
      }),
    });
    const r = await resolveManifest('probe', dir, canned.kysely as unknown as Database);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.lastLoadError).toContain('Missing required extensions');
  });

  it('missing postgres extension → PhaseFail', async () => {
    const canned = new CannedDb();
    canned.when(/pg_extension/, []);
    const dir = tmpExt({
      'manifest.json': JSON.stringify({
        name: 'probe',
        version: '1.0.0',
        requires: { postgres_extensions: ['postgis'] },
      }),
    });
    const r = await resolveManifest('probe', dir, canned.kysely as unknown as Database);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.lastLoadError).toContain('postgis');
  });

  it('continues when pg_extension lookup throws (non-fatal)', async () => {
    const canned = new CannedDb();
    canned.fail(/pg_extension/, new Error('permission denied'));
    const dir = tmpExt({
      'manifest.json': JSON.stringify({
        name: 'probe',
        version: '1.0.0',
        requires: { postgres_extensions: ['postgis'] },
      }),
    });
    const r = await resolveManifest('probe', dir, canned.kysely as unknown as Database);
    expect(r.ok).toBe(true);
  });

  it('passes when declared extension dependencies are satisfied', async () => {
    const canned = new CannedDb();
    canned.when(/zv_extension_registry/i, [{ version: '2.0.0', is_enabled: true }]);
    const dir = tmpExt({
      'manifest.json': JSON.stringify({
        name: 'probe',
        version: '1.0.0',
        dependencies: [{ name: 'dep-ext' }],
      }),
    });
    const r = await resolveManifest('dep-ext', dir, canned.kysely as unknown as Database);
    expect(r.ok).toBe(true);
  });

  it('embeds studio page schemas into manifestMeta', async () => {
    const schema = { type: 'object', properties: { title: { type: 'string' } } };
    const dir = tmpExt({
      'manifest.json': JSON.stringify({
        name: 'studio-ext',
        version: '1.0.0',
        displayName: 'Studio Ext',
        studio: { pages: [{ path: '/main', label: 'Main', schema: 'page.json' }] },
      }),
      'studio/page.json': JSON.stringify(schema),
    });
    const r = await resolveManifest('studio-ext', dir, db);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.manifestMeta?.displayName).toBe('Studio Ext');
      expect(r.value.manifestMeta?.studio?.pages?.[0]?.render).toBe('schema');
      expect(r.value.manifestMeta?.studio?.pages?.[0]?.schema).toEqual(schema);
    }
  });
});

describe('enforcePublisherTier — fast paths', () => {
  it('worker isolation, registry-signed → ok (no catalog fetch)', async () => {
    const r = await enforcePublisherTier(
      'ext',
      { engine: { isolation: 'worker', bundled: true } } as Any,
      null,
      true,
    );
    expect(r.ok).toBe(true);
  });

  it('an own unbundled extension is told how to run on the runner (LV-05, ADR 0062 d1)', async () => {
    const spy = spyOn(extensionDownload, 'fetchRegistryCatalog').mockResolvedValue([]);
    try {
      // Whatever its manifest declares, off the inline list it runs as a worker.
      for (const engine of [{ isolation: 'worker', bundled: false }, undefined]) {
        const r = await enforcePublisherTier(
          'acme/own',
          { name: 'acme/own', version: '1.0.0', ...(engine ? { engine } : {}) } as never,
          null,
          true,
        );
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.lastLoadError).toContain('engine.bundled');
        expect(r.lastLoadError).toContain('zveltio extension pack');
      }
    } finally {
      spy.mockRestore();
    }
  });
});
