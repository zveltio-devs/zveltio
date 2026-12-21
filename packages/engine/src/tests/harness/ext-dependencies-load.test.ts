// What the loader holds an extension's dependencies to: declared owners load
// first, an optional dependency that is not installed (or is below its
// `minVersion`) is no load error, a required one below its `minVersion` refuses
// the dependent, and no extension is named "engine". Workers, loaded the way the
// loader loads one, signed with the operator test key.
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { getAuth } from '../../lib/auth.js';
import { invalidateActivationCache } from '../../lib/extensions/activation.js';
import { topoSortExtensions } from '../../lib/extensions/discovery.js';
import { extensionLoader } from '../../lib/extensions/extension-loader.js';
import { buildExtensionInternals } from '../../lib/extensions/internals.js';
import { engineEvents } from '../../lib/runtime/index.js';
import {
  _resetWorkerHostForTests,
  getWorkerHost,
  getWorkerHostIfInitialized,
} from '../../lib/worker-extension-host.js';
import { getTestApp, harnessAvailable } from '../../testing/app-harness.js';
import { putDeclaredExtension } from '../../testing/declared-extension.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = String(Date.now()).slice(-7);
const OWNER = `ibo${SFX}`;
const STRANGER = `ibs${SFX}`;
const DEPENDENT = `ibd${SFX}`;
const OPTIONAL = `ibp${SFX}`;
const ABSENT = `iba${SFX}`;
// Ask OWNER (loaded at 1.0.0) for 2.0.0 — one as an optional dependency, one required.
const STALE_OPT = `ibv${SFX}`;
const STALE_REQ = `ibr${SFX}`;
const ALL = [OWNER, STRANGER, DEPENDENT, OPTIONAL, STALE_OPT, STALE_REQ];

/** A worker extension on disk, naming the extensions it depends on. */
async function writeExt(
  base: string,
  name: string,
  deps: string[] = [],
  optional: string[] = [],
  minVersion?: string,
): Promise<void> {
  await putDeclaredExtension(base, name, {
    manifest: {
      dependencies: deps.map((n) => ({ name: n, minVersion })),
      optionalDependencies: optional.map((n) => ({ name: n, minVersion })),
    },
  });
}

d('extension dependencies: load order, optional ones, minVersion, reserved names', () => {
  let db: Database;
  let base = '';
  const app = new Hono();
  const saved = { transport: process.env.ZVELTIO_EXT_TRANSPORT, ctx: extensionLoader.ctx };
  const ctx = () => extensionLoader.ctx as never;

  beforeAll(async () => {
    const t = await getTestApp();
    db = t.db;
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
    // Enabled, so a load is wanted.
    for (const name of ALL) {
      await sql`
        INSERT INTO zv_extension_registry (name, display_name, tenant_id, is_installed, is_enabled)
        VALUES (${name}, ${name}, NULL, true, true)`.execute(db);
      invalidateActivationCache(name);
    }
    base = mkdtempSync(join(tmpdir(), 'ext-deps-'));
    await writeExt(base, OWNER);
    await writeExt(base, STRANGER);
    await writeExt(base, DEPENDENT, [OWNER]);
    await writeExt(base, OPTIONAL, [], [OWNER, ABSENT]);
    await writeExt(base, STALE_OPT, [], [OWNER], '2.0.0');
    await writeExt(base, STALE_REQ, [OWNER], [], '2.0.0');
    // Dependents first in the input: the sort must put OWNER ahead of both.
    const order = await topoSortExtensions(
      [OPTIONAL, DEPENDENT, STRANGER, OWNER, STALE_OPT, STALE_REQ],
      base,
    );
    expect(order.indexOf(OWNER)).toBeLessThan(order.indexOf(OPTIONAL));
    expect(order.indexOf(OWNER)).toBeLessThan(order.indexOf(DEPENDENT));
    for (const name of order) await extensionLoader.loadExtension(name, app, ctx(), base);
  }, 60_000);

  afterAll(async () => {
    for (const name of [...ALL, ABSENT]) {
      await extensionLoader.unload(name).catch(() => undefined);
      extensionLoader.loaded.delete(name);
      await sql`DELETE FROM zv_extension_registry WHERE name = ${name}`.execute(db);
    }
    await getWorkerHostIfInitialized()
      ?.stopAll()
      .catch(() => undefined);
    _resetWorkerHostForTests();
    if (saved.transport === undefined) delete process.env.ZVELTIO_EXT_TRANSPORT;
    else process.env.ZVELTIO_EXT_TRANSPORT = saved.transport;
    extensionLoader.ctx = saved.ctx;
    if (base) rmSync(base, { recursive: true, force: true });
  });

  it('an extension cannot be named "engine", the owner tag of the unrestricted scope', async () => {
    await putDeclaredExtension(base, 'engine');
    await extensionLoader.loadExtension('engine', app, ctx(), base);
    try {
      expect(extensionLoader.loaded.has('engine')).toBe(false);
      expect(extensionLoader.getLastLoadError('engine')).toContain('reserved');
    } finally {
      extensionLoader.loaded.delete('engine');
    }
  });

  it('an extension with no dependencies, and one naming an installed owner, load', () => {
    for (const name of [OWNER, STRANGER, DEPENDENT]) {
      expect(extensionLoader.getLastLoadError(name)).toBeUndefined();
      expect(extensionLoader.loaded.has(name)).toBe(true);
    }
  });

  it('an absent optional dependency is no load error', () => {
    expect(extensionLoader.getLastLoadError(OPTIONAL)).toBeUndefined();
    expect(extensionLoader.loaded.has(OPTIONAL)).toBe(true);
  });

  // `minVersion` was never checked for a dependency loaded in this boot: both of
  // these loaded against OWNER 1.0.0.
  it('a required dependency loaded below its minVersion refuses the dependent', () => {
    expect(extensionLoader.loaded.has(STALE_REQ)).toBe(false);
    expect(extensionLoader.getLastLoadError(STALE_REQ)).toBe(
      `Missing required extensions: ${OWNER} >= 2.0.0 (installed: 1.0.0). Enable them first.`,
    );
  });

  it('an optional dependency loaded below its minVersion is no load error', () => {
    expect(extensionLoader.getLastLoadError(STALE_OPT)).toBeUndefined();
    expect(extensionLoader.loaded.has(STALE_OPT)).toBe(true);
  });
});
