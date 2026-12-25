/**
 * U3 (ADR 0056 amendment 4, ADR 0062 d2): what the registry signed is
 * re-verified against the files at every load, and only for the name and
 * version it was signed for. Through the engine's own download and
 * loader, from directories on disk: a registry download
 * kept with its signature loads; the same files changed afterwards, or another
 * extension's signed archive copied under this name, are refused and never
 * loaded (so never spawned).
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  exportTrustedKeyEntry,
  generateKeypair,
  importPrivateKey,
  signBundle,
} from '@zveltio/sdk/publish';
import { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import { getAuth } from '../../lib/auth.js';
import * as extensionDownload from '../../lib/extensions/extension-download.js';
import { extensionLoader } from '../../lib/extensions/extension-loader.js';
import { buildExtensionInternals } from '../../lib/extensions/internals.js';
import { publisherPayload } from '../../lib/security/index.js';
import { engineEvents } from '../../lib/runtime/index.js';
import {
  _resetWorkerHostForTests,
  getWorkerHost,
  getWorkerHostIfInitialized,
} from '../../lib/worker-extension-host.js';
import {
  forgetInstalled,
  getTestApp,
  harnessAvailable,
  markInstalled,
} from '../../testing/app-harness.js';
import { putDeclaredExtension } from '../../testing/declared-extension.js';

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = String(Date.now()).slice(-7);
const SIGNED = `u3signed${STAMP}`;
const TAMPERED = `u3tampered${STAMP}`;
const BORROWED = `u3borrowed${STAMP}`;
const OTHER = `u3other${STAMP}`;
const VERSION = `u3version${STAMP}`;
const ALL = [SIGNED, TAMPERED, BORROWED, OTHER, VERSION];

d('what the registry signed is re-verified at load, for its own name only (U3)', () => {
  let db: Database;
  let base: string;
  let src: string;
  const app = new Hono();
  const saved = {
    REGISTRY_PUBLIC_KEYS_JSON: process.env.REGISTRY_PUBLIC_KEYS_JSON,
    transport: process.env.ZVELTIO_EXT_TRANSPORT,
    ctx: extensionLoader.ctx,
  };

  /**
   * Installs `name` through the engine's download path, from a registry serving
   * `dir`'s files signed, first-party for `version` (the files' own is 1.0.0).
   */
  async function installSigned(name: string, version = '1.0.0'): Promise<void> {
    await putDeclaredExtension(src, name, { dir: join(src, name), sign: false });
    const archive = join(src, `${name}.tar.gz`);
    expect(Bun.spawnSync(['tar', '-czf', archive, '-C', join(src, name), '.']).exitCode).toBe(0);
    const bytes = new Uint8Array(readFileSync(archive));
    const kp = await generateKeypair(`u3-registry-${STAMP}`);
    process.env.REGISTRY_PUBLIC_KEYS_JSON = JSON.stringify([
      await exportTrustedKeyEntry(kp.keyId, kp.publicJwk),
    ]);
    const sig = await signBundle(bytes, kp);
    const tier = 'first-party';
    const payload = publisherPayload(name, version, tier, sig.bundleSha256);
    const signature = Buffer.from(
      await crypto.subtle.sign(
        'Ed25519',
        await importPrivateKey(kp.privateJwk),
        new TextEncoder().encode(payload),
      ),
    ).toString('base64');
    const served = { ...sig, publisher: { tier, name, version, signature } };
    const url = `https://registry.u3.invalid/${name}.tar.gz`;
    const realFetch = globalThis.fetch;
    const spy = spyOn(globalThis, 'fetch').mockImplementation((async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const u = String(input);
      if (u === url) return new Response(bytes);
      if (u === `${url}.sig`) return Response.json(served);
      return realFetch(input, init);
    }) as typeof fetch);
    try {
      await extensionDownload.downloadExtension(
        { name, version: '1.0.0', download_url: url } as never,
        base,
      );
    } finally {
      spy.mockRestore();
    }
  }

  async function load(name: string): Promise<void> {
    await markInstalled(db, name);
    await extensionLoader.loadExtension(name, app, extensionLoader.ctx as never, base);
  }

  beforeAll(async () => {
    const t = await getTestApp();
    db = t.db;
    base = mkdtempSync(join(tmpdir(), 'u3-exts-'));
    src = mkdtempSync(join(tmpdir(), 'u3-src-'));
    process.env.ZVELTIO_EXT_TRANSPORT = 'process';
    _resetWorkerHostForTests();
    getWorkerHost(t.app);
    extensionLoader.ctx = {
      ...(extensionLoader.ctx ?? {}),
      db,
      auth: getAuth(),
      events: engineEvents,
      fieldTypeRegistry: { register() {} },
      internals: buildExtensionInternals(),
    } as never;
  });

  afterEach(() => {
    extensionDownload._resetCatalogCacheForTests();
  });

  afterAll(async () => {
    for (const [k, v] of [
      ['REGISTRY_PUBLIC_KEYS_JSON', saved.REGISTRY_PUBLIC_KEYS_JSON],
      ['ZVELTIO_EXT_TRANSPORT', saved.transport],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    extensionLoader.ctx = saved.ctx;
    for (const name of ALL) await extensionLoader.unload(name).catch(() => {});
    await getWorkerHostIfInitialized()
      ?.stopAll()
      .catch(() => {});
    _resetWorkerHostForTests();
    await forgetInstalled(db, ...ALL);
    rmSync(base, { recursive: true, force: true });
    rmSync(src, { recursive: true, force: true });
  });

  it('loads what the registry signed, re-verified at load', async () => {
    await installSigned(SIGNED);
    await load(SIGNED);
    expect(extensionLoader.getLastLoadError(SIGNED)).toBeUndefined();
    expect(extensionLoader.loaded.has(SIGNED)).toBe(true);
    // The download kept the tier the registry signed: level 0.
    const health = getWorkerHost(app).getHealth();
    expect(health.find((h) => h.name === SIGNED)?.level).toBe(0);
  }, 60_000);

  it('refuses a signed directory whose files changed after the download', async () => {
    await installSigned(TAMPERED);
    writeFileSync(
      join(base, TAMPERED, 'engine', 'index.js'),
      `export default { name: ${JSON.stringify(TAMPERED)}, async register() {} }; // changed\n`,
    );
    await load(TAMPERED);
    expect(extensionLoader.loaded.has(TAMPERED)).toBe(false);
    expect(extensionLoader.getLastLoadError(TAMPERED)).toMatch(/engine\/index\.js/);
  }, 60_000);

  it('refuses files whose tier the registry signed for another version', async () => {
    await installSigned(VERSION, '2.0.0');
    await load(VERSION);
    expect(extensionLoader.loaded.has(VERSION)).toBe(false);
    expect(extensionLoader.getLastLoadError(VERSION)).toMatch(
      /publisher tier was signed for version 2\.0\.0, not "1\.0\.0"/,
    );
  }, 60_000);

  it('refuses another extension’s signed archive copied under a first-party name', async () => {
    await installSigned(OTHER);
    cpSync(join(base, OTHER), join(base, BORROWED), { recursive: true });
    rmSync(join(base, OTHER), { recursive: true, force: true });
    await load(BORROWED);
    expect(extensionLoader.loaded.has(BORROWED)).toBe(false);
    expect(extensionLoader.getLastLoadError(BORROWED)).toMatch(
      /(names .* not|signed for ".*", not)/,
    );
  }, 60_000);
});
