/**
 * An approval of capabilities takes effect at once, wider or narrower, on this
 * replica and on the others, with no restart.
 *
 * The gate (`holdsCapability`, which `host.collections` writes ask), the
 * caller-bound internals and the jobs take the effective set at load.
 * `approve-capabilities` rewrote the consent and answered "Reload or re-enable
 * the extension", but `enable` on a running extension loads nothing: an
 * approved `data:write` stayed denied until the engine restarted, and an
 * approval that NARROWED the set left the extension running with what it had
 * just lost. Every other replica kept the old set as well: the route announced
 * nothing, and `syncWithRegistry` only reloaded for another version.
 *
 * Now a loaded extension whose effective set differs from what its consent on
 * record gives is reloaded by `syncWithRegistry` (lifecycle.ts), which the
 * route runs here and the `extension.lifecycle` announcement runs elsewhere.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { getAuth } from '../../lib/auth.js';
import { holdsCapability } from '../../lib/extensions/capabilities.js';
import { revokeExtensionDbRoles } from '../../lib/extensions/ext-db-role.js';
import { _resetCatalogCacheForTests } from '../../lib/extensions/extension-download.js';
import { extensionLoader } from '../../lib/extensions/extension-loader.js';
import { buildExtensionInternals } from '../../lib/extensions/internals.js';
import {
  dispatchToWs,
  EXTENSION_LIFECYCLE_EVENT,
  engineEvents,
  realtimeBus,
} from '../../lib/runtime/index.js';
import { createSteppedUpGod, getTestApp, harnessAvailable } from '../../testing/app-harness.js';
import { _resetWorkerHostForTests, getWorkerHost } from '../../lib/worker-extension-host.js';
import { signAsOperator } from '../../testing/operator-signed.js';

const d = harnessAvailable() ? describe : describe.skip;
const NAME = 'hello-ext';
const FIXTURE = join(import.meta.dir, '../fixtures/hello-ext');

/** The fixture, declaring two capabilities, with an entry that registers nothing. */
async function writeFixture(dir: string): Promise<void> {
  const manifest = JSON.parse(readFileSync(join(FIXTURE, 'manifest.json'), 'utf8'));
  delete manifest.integrity;
  manifest.permissions = ['data:write', 'files'];
  await Bun.write(join(dir, 'manifest.json'), JSON.stringify(manifest));
  await Bun.write(
    join(dir, 'engine/index.js'),
    `export default { name: ${JSON.stringify(NAME)}, category: 'fixture', async register() {} };`,
  );
}

d('approve-capabilities applies the set to the running extension', () => {
  let db: Database;
  let engine: Hono;
  let god = '';
  let base = '';
  let reloads = 0;
  let savedTransport: string | undefined;
  const saved = { extDir: process.env.EXTENSIONS_DIR, ctx: extensionLoader.ctx };

  const held = () => ['data:write', 'files'].filter((c) => holdsCapability(NAME, c));
  const approve = (capabilities: string[]) =>
    engine.request(`/api/marketplace/${NAME}/approve-capabilities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: JSON.stringify({ capabilities }),
    });
  /** God's row, enabled, with `granted` on record. */
  const setRow = async (granted: string[] | null) => {
    await sql`DELETE FROM zv_extension_registry WHERE name = ${NAME}`.execute(db);
    if (granted === null) return;
    await sql`INSERT INTO zv_extension_registry (name, display_name, is_installed, is_enabled, granted_capabilities)
              VALUES (${NAME}, ${NAME}, true, true, ${JSON.stringify(granted)}::jsonb)`.execute(db);
  };

  beforeAll(async () => {
    const t = await getTestApp();
    db = t.db;
    savedTransport = process.env.ZVELTIO_EXT_TRANSPORT;
    process.env.ZVELTIO_EXT_TRANSPORT = 'process';
    _resetWorkerHostForTests();
    getWorkerHost(t.app);
    ({ app: engine, cookie: god } = await createSteppedUpGod(t.app, db));
    base = mkdtempSync(join(tmpdir(), 'zv-consent-reload-'));
    process.env.EXTENSIONS_DIR = base;
    _resetCatalogCacheForTests();
    await writeFixture(join(base, NAME));
    await signAsOperator(join(base, NAME), NAME);
    extensionLoader.ctx = {
      ...(extensionLoader.ctx ?? {}),
      db,
      auth: getAuth(),
      events: engineEvents,
      fieldTypeRegistry: { register() {} },
      internals: buildExtensionInternals(),
    } as never;
    extensionLoader.setReloadCallback(async () => {
      reloads++;
    });
    // Drains any sync an earlier file left owed.
    await extensionLoader.syncWithRegistry(NAME);
  }, 60_000);

  afterAll(async () => {
    await extensionLoader.unload(NAME).catch(() => undefined);
    await getWorkerHost(engine)
      .stopAll()
      .catch(() => undefined);
    _resetWorkerHostForTests();
    if (savedTransport === undefined) delete process.env.ZVELTIO_EXT_TRANSPORT;
    else process.env.ZVELTIO_EXT_TRANSPORT = savedTransport;
    extensionLoader.setReloadCallback(async () => {});
    extensionLoader.ctx = saved.ctx;
    if (saved.extDir === undefined) delete process.env.EXTENSIONS_DIR;
    else process.env.EXTENSIONS_DIR = saved.extDir;
    if (db) await setRow(null).catch(() => undefined);
    if (db) await revokeExtensionDbRoles(db, NAME, true).catch(() => undefined);
    if (base) rmSync(base, { recursive: true, force: true });
  });

  it('widens and narrows the running set, and announces it', async () => {
    await extensionLoader.unload(NAME).catch(() => undefined);
    await setRow(['data:write']);
    await extensionLoader.syncWithRegistry(NAME);
    expect(extensionLoader.isActive(NAME)).toBe(true);
    expect(held()).toEqual(['data:write']);

    const bus = realtimeBus();
    const publish = bus.publish;
    const sent: string[] = [];
    bus.publish = async (p) => {
      if (p.event === EXTENSION_LIFECYCLE_EVENT) sent.push(`${p.collection}`);
    };
    try {
      const wide = await approve(['data:write', 'files']);
      expect(wide.status).toBe(200);
      const body = (await wide.json()) as { active: boolean; message: string };
      expect(body.active).toBe(true);
      expect(body.message).not.toContain('Reload');
      expect(held()).toEqual(['data:write', 'files']);

      // The revocation: what it just lost is denied now, not after a restart.
      expect((await approve([])).status).toBe(200);
      expect(extensionLoader.isActive(NAME)).toBe(true);
      expect(held()).toEqual([]);
    } finally {
      bus.publish = publish;
    }
    expect(sent).toEqual([NAME, NAME]);
  }, 60_000);

  it('the same set again reloads nothing', async () => {
    reloads = 0;
    expect((await approve([])).status).toBe(200);
    expect(reloads).toBe(0);
    expect(extensionLoader.isActive(NAME)).toBe(true);
  }, 30_000);

  it('another replica follows an approval announced elsewhere', async () => {
    expect(held()).toEqual([]);
    // What another replica's approve-capabilities wrote, then announced.
    await sql`UPDATE zv_extension_registry SET granted_capabilities = '["files"]'::jsonb
              WHERE name = ${NAME} AND tenant_id IS NULL`.execute(db);
    await dispatchToWs({
      originId: 'replica-a',
      event: EXTENSION_LIFECYCLE_EVENT,
      collection: NAME,
      timestamp: new Date().toISOString(),
    });
    expect(extensionLoader.isActive(NAME)).toBe(true);
    expect(held()).toEqual(['files']);
  }, 30_000);

  it('refuses an extension with no record to approve on', async () => {
    await setRow(null);
    const r = await approve([]);
    expect(r.status).toBe(404);
  }, 30_000);
});
