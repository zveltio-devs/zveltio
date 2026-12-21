/**
 * An extension's schema is applied on god's decision only (owner, 2026-10-23).
 *
 * Applying a declared collection is instance-level DDL. Since #1281 an
 * extension's code loads while ANY registry row has it on, and loading applies
 * its pending schema: so a firm admin's activate of an extension god installed
 * but never enabled applied it, and so did boot, another replica's sync
 * and the outage resync on that firm row's behalf. Same for a newer version god
 * installed but has not enabled.
 *
 * Now a load that only a firm's row asks for refuses while schema is
 * pending (recorded in `last_load_error`), and a firm's activate answers 409
 * and leaves no row behind. God's enable applies it as before; after it a firm's
 * activate loads the extension with nothing left to apply. An activate whose load
 * fails for another reason answers 422 with the reason on record, as an enable does.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { getAuth } from '../../lib/auth.js';
import { _resetCatalogCacheForTests } from '../../lib/extensions/extension-download.js';
import { extensionLoader } from '../../lib/extensions/extension-loader.js';
import { buildExtensionInternals } from '../../lib/extensions/internals.js';
import { purgeExtensionData } from '../../lib/extensions/migration-runner.js';
import {
  _resetWorkerHostForTests,
  getWorkerHost,
  getWorkerHostIfInitialized,
} from '../../lib/worker-extension-host.js';
import { putDeclaredExtension } from '../../testing/declared-extension.js';
import { dispatchToWs, EXTENSION_LIFECYCLE_EVENT, engineEvents } from '../../lib/runtime/index.js';
import { DEFAULT_TENANT_ID } from '../../lib/tenancy/index.js';
import { createSteppedUpGod, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const NAME = 'hello-ext';
const COLL = 'pendprobe_items';
/** An entry whose register() throws, for the failing load. */
const FAILING = `export default { name: ${JSON.stringify(NAME)}, category: 'fixture',
  async register() { throw new Error('probe register failed'); } };`;

d("an extension's migrations run on god's decision only", () => {
  let db: Database;
  let engine: Hono;
  let god = '';
  let base = '';
  const saved = { extDir: process.env.EXTENSIONS_DIR, ctx: extensionLoader.ctx };

  const tableExists = async () =>
    (await sql<{ t: string | null }>`SELECT to_regclass(${`zvd_${COLL}`})::text AS t`.execute(db))
      .rows[0]?.t != null;
  const ownedRows = async () =>
    (
      await sql<{ n: number }>`SELECT count(*)::int AS n FROM zvd_collections
                                WHERE owner_extension = ${NAME}`.execute(db)
    ).rows[0]?.n;
  const firmRow = async () =>
    (
      await sql<{ is_enabled: boolean }>`SELECT is_enabled FROM zv_extension_registry
                                          WHERE name = ${NAME} AND tenant_id = ${DEFAULT_TENANT_ID}`.execute(
        db,
      )
    ).rows[0];
  const lastLoadError = async () =>
    (
      await sql<{ e: string | null }>`SELECT last_load_error AS e FROM zv_extension_registry
                                       WHERE name = ${NAME} AND tenant_id IS NULL`.execute(db)
    ).rows[0]?.e;

  /** God installed it and never enabled it: nothing ran, nothing is loaded. */
  const installedOnly = async () => {
    await extensionLoader.unload(NAME).catch(() => undefined);
    await purgeExtensionData(NAME, db).catch(() => undefined);
    await putDeclaredExtension(base, NAME, { collections: [COLL] });
    await sql`DELETE FROM zv_extension_registry WHERE name = ${NAME}`.execute(db);
    await sql`INSERT INTO zv_extension_registry (name, display_name, is_installed, is_enabled)
              VALUES (${NAME}, ${NAME}, true, false)`.execute(db);
  };
  const firmOn = () =>
    sql`INSERT INTO zv_extension_registry (name, display_name, tenant_id, is_installed, is_enabled)
        VALUES (${NAME}, ${NAME}, ${DEFAULT_TENANT_ID}, true, true)`.execute(db);
  const post = (action: string) =>
    engine.request(`/api/marketplace/${NAME}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: '{}',
    });

  // The fixture is a worker, signed with the operator test key.
  let savedTransport: string | undefined;
  beforeAll(async () => {
    const t = await getTestApp();
    db = t.db;
    savedTransport = process.env.ZVELTIO_EXT_TRANSPORT;
    process.env.ZVELTIO_EXT_TRANSPORT = 'process';
    _resetWorkerHostForTests();
    getWorkerHost(t.app);
    ({ app: engine, cookie: god } = await createSteppedUpGod(t.app, db));
    base = mkdtempSync(join(tmpdir(), 'zv-pendmig-'));
    process.env.EXTENSIONS_DIR = base;
    _resetCatalogCacheForTests();
    extensionLoader.ctx = {
      ...(extensionLoader.ctx ?? {}),
      db,
      auth: getAuth(),
      events: engineEvents,
      fieldTypeRegistry: { register() {} },
      internals: buildExtensionInternals(),
    } as never;
    extensionLoader.setReloadCallback(async () => {});
  }, 60_000);

  afterAll(async () => {
    await extensionLoader.unload(NAME).catch(() => undefined);
    await getWorkerHostIfInitialized()
      ?.stopAll()
      .catch(() => undefined);
    _resetWorkerHostForTests();
    if (savedTransport === undefined) delete process.env.ZVELTIO_EXT_TRANSPORT;
    else process.env.ZVELTIO_EXT_TRANSPORT = savedTransport;
    extensionLoader.ctx = saved.ctx;
    if (saved.extDir === undefined) delete process.env.EXTENSIONS_DIR;
    else process.env.EXTENSIONS_DIR = saved.extDir;
    if (db) {
      await purgeExtensionData(NAME, db).catch(() => undefined);
      await sql`DELETE FROM zv_extension_registry WHERE name = ${NAME}`.execute(db);
    }
    if (base) rmSync(base, { recursive: true, force: true });
  });

  it("a firm's activate is refused while schema is pending", async () => {
    await installedOnly();
    const r = await post('activate');
    expect(r.status).toBe(409);
    // `{ error }` reaches the client as an RFC 9457 problem's `detail`.
    expect(((await r.json()) as { detail: string }).detail).toMatch(/not applied yet/);
    expect(await tableExists()).toBe(false);
    expect(await ownedRows()).toBe(0);
    expect(await firmRow()).toBeUndefined();
    expect(extensionLoader.isActive(NAME)).toBe(false);
  }, 30_000);

  it("a firm's row does not get it loaded by the sync or the outage resync", async () => {
    await installedOnly();
    await firmOn();
    await dispatchToWs({
      originId: 'replica-a',
      event: EXTENSION_LIFECYCLE_EVENT,
      collection: NAME,
      timestamp: new Date().toISOString(),
    });
    await extensionLoader.syncAllWithRegistry();
    expect(extensionLoader.isActive(NAME)).toBe(false);
    expect(await tableExists()).toBe(false);
    expect(await ownedRows()).toBe(0);
    expect(await lastLoadError()).toMatch(/not applied yet/);
  }, 30_000);

  it("a firm's row does not get it loaded at boot", async () => {
    await installedOnly();
    await firmOn();
    await extensionLoader.loadFromDB(db, new Hono(), []);
    expect(extensionLoader.isActive(NAME)).toBe(false);
    expect(await tableExists()).toBe(false);
    expect(await ownedRows()).toBe(0);
    expect(await lastLoadError()).toMatch(/not applied yet/);
  }, 30_000);

  it("god's enable applies it; a firm's activate then loads with nothing to apply", async () => {
    await installedOnly();
    expect((await post('enable')).status).toBe(200);
    expect(await tableExists()).toBe(true);
    expect(await ownedRows()).toBe(1);
    expect((await post('disable')).status).toBe(200);
    expect(extensionLoader.isActive(NAME)).toBe(false);
    const r = await post('activate');
    expect(r.status).toBe(200);
    expect(extensionLoader.isActive(NAME)).toBe(true);
    expect((await firmRow())?.is_enabled).toBe(true);
    expect(await ownedRows()).toBe(1);
  }, 30_000);

  it("a firm's activate whose load fails answers 422 and records why", async () => {
    await installedOnly();
    expect((await post('enable')).status).toBe(200);
    expect((await post('disable')).status).toBe(200);
    // Its entry now throws; re-signed, the schema unchanged.
    await putDeclaredExtension(base, NAME, { collections: [COLL], entry: FAILING });
    const r = await post('activate');
    expect(r.status).toBe(422);
    expect(((await r.json()) as { detail: string }).detail).toMatch(/probe register failed/);
    expect(extensionLoader.isActive(NAME)).toBe(false);
    // Kept on, as an enable that fails to load: the next boot or sync retries.
    expect((await firmRow())?.is_enabled).toBe(true);
    expect(await lastLoadError()).toMatch(/probe register failed/);
  }, 30_000);
});
