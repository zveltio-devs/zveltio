/**
 * ADR 0053 decision 5 (DR-47): an action may list `"*"` in `reads` / `writes`
 * only in a first-party extension. First-party is the publisher tier the
 * registry signed with the archive, for that name, version and archive (ADR 0056
 * amendment 4, ADR 0062 d2): never the name, and never what a catalogue says of
 * it. Here the catalogue calls every name first-party, so what decides is the
 * signature alone. An operator key (level 3), another signed tier or none
 * (level 2) is refused at load, before anything of it exists; a tier edited or
 * signed for another name or version refuses the load whatever it lists; and
 * the tier is read again at every spawn.
 *
 * All go through the engine's own loader, from a directory on disk.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { revokeExtensionDbRoles } from '../../lib/extensions/ext-db-role.js';
import * as extensionDownload from '../../lib/extensions/extension-download.js';
import { extensionLoader } from '../../lib/extensions/extension-loader.js';
import { _resetWorkerHostForTests, getWorkerHost } from '../../lib/worker-extension-host.js';
import {
  dropTestCollection,
  forgetInstalled,
  forgetRuntimeSettings,
  getTestApp,
  harnessAvailable,
  markInstalled,
  setRuntimeSetting,
} from '../../testing/app-harness.js';
import { putDeclaredExtension } from '../../testing/declared-extension.js';
import { signAsOperator } from '../../testing/operator-signed.js';

const SIGN = join(import.meta.dir, '../../../../../scripts/sign-as-registry.ts');

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = String(Date.now()).slice(-7);
const WORKER = `starwkr${STAMP}`;
const FIRST_PARTY = `starfp${STAMP}`;
const LEVEL2 = `starl2${STAMP}`;
const NO_TIER = `starnone${STAMP}`;
const EDITED = `staredit${STAMP}`;
const MOVED = `starmove${STAMP}`;
const RESPAWN = `starresp${STAMP}`;
const ALL = [WORKER, FIRST_PARTY, LEVEL2, NO_TIER, EDITED, MOVED, RESPAWN];

/** The worker extension's migration: refused before it runs, it never exists. */
const OWN = `zv_${WORKER}_items`;

const entry = (name: string) =>
  `export default { name: '${name}', mountStrategy: 'subapp', ` +
  `actions: { peek: async () => ({}) }, async register() {} };\n`;

d('"*" in an action is first-party only (ADR 0053 d5)', () => {
  let db: Database;
  let base: string;
  const app = new Hono();

  /** No `engine.isolation`: the manifest does not choose where it runs (ADR 0062 d1). */
  async function write(name: string, reads: string[], migration: boolean): Promise<void> {
    await putDeclaredExtension(base, name, {
      collections: [name],
      entry: entry(name),
      sign: false,
      manifest: {
        actions: [{ name: 'peek', permission: { resource: name }, input: {}, reads }],
      },
    });
    if (migration) {
      const dir = join(base, name);
      mkdirSync(join(dir, 'engine', 'migrations'), { recursive: true });
      writeFileSync(
        join(dir, 'engine', 'migrations', '001_items.sql'),
        `CREATE TABLE IF NOT EXISTS zv_${name}_items (id serial PRIMARY KEY);\n` +
          `-- DOWN\nDROP TABLE IF EXISTS zv_${name}_items;\n`,
      );
    }
  }
  /**
   * Signed as a registry download leaves it, stating `tier`, with this run's key
   * on REGISTRY_PUBLIC_KEYS_JSON beside the earlier ones. Several names share a key.
   */
  function signAsRegistry(tier: string, ...names: string[]): void {
    const signed = Bun.spawnSync(['bun', SIGN, base, ...names, '--tier', tier]);
    expect(signed.exitCode).toBe(0);
    const added = signed.stdout
      .toString()
      .trim()
      .replace(/^REGISTRY_PUBLIC_KEYS_JSON=/, '');
    process.env.REGISTRY_PUBLIC_KEYS_JSON = JSON.stringify([
      ...JSON.parse(process.env.REGISTRY_PUBLIC_KEYS_JSON || '[]'),
      ...JSON.parse(added),
    ]);
  }
  const sigFile = (name: string) => join(base, name, '.zveltio-registry', 'archive.sig');
  const readSig = (name: string) => JSON.parse(readFileSync(sigFile(name), 'utf8'));
  const writeSig = (name: string, sig: unknown) =>
    writeFileSync(sigFile(name), JSON.stringify(sig));
  /** Load `name` with the catalogue calling it first-party. Answers the load error. */
  async function load(name: string): Promise<string | undefined> {
    const spy = spyOn(extensionDownload, 'fetchRegistryCatalog').mockResolvedValue([
      { name, publisher_tier: 'first-party', is_official: true } as never,
    ]);
    extensionLoader.lastLoadError.delete(name);
    try {
      await extensionLoader.loadExtension(name, app, ctx(), base);
    } finally {
      spy.mockRestore();
    }
    return extensionLoader.getLastLoadError(name);
  }
  const keys = process.env.REGISTRY_PUBLIC_KEYS_JSON;
  const exists = async (table: string) =>
    (await sql<{ t: string | null }>`SELECT to_regclass(${table})::text AS t`.execute(db)).rows[0]!
      .t !== null;
  const ctx = () => extensionLoader.ctx ?? ({ db, fieldTypeRegistry: { register() {} } } as never);

  beforeAll(async () => {
    db = (await getTestApp()).db;
    base = mkdtempSync(join(tmpdir(), 'star-fp-'));
    _resetWorkerHostForTests();
    getWorkerHost(app);
  });

  afterEach(() => {
    extensionDownload._resetCatalogCacheForTests();
  });

  afterAll(async () => {
    await getWorkerHost(app).stopAll();
    _resetWorkerHostForTests();
    if (keys === undefined) delete process.env.REGISTRY_PUBLIC_KEYS_JSON;
    else process.env.REGISTRY_PUBLIC_KEYS_JSON = keys;
    await forgetRuntimeSettings(db, RESPAWN);
    for (const name of ALL) {
      await extensionLoader.unload(name).catch(() => {});
      await sql`DROP TABLE IF EXISTS ${sql.table(`zv_${name}_items`)}`.execute(db);
      await sql`DELETE FROM zv_migrations WHERE name LIKE ${`ext:${name}:%`}`.execute(db);
      await revokeExtensionDbRoles(db, name, true).catch(() => {});
      await forgetInstalled(db, name);
      await dropTestCollection(db, name).catch(() => {});
    }
    rmSync(base, { recursive: true, force: true });
  });

  it('refuses an operator-signed extension listing "*" (level 3)', async () => {
    await write(WORKER, ['*'], true);
    // An operator key: level 3, never first-party (ADR 0056 d1).
    await signAsOperator(join(base, WORKER), WORKER);
    await markInstalled(db, WORKER);
    const error = await load(WORKER);
    expect(extensionLoader.loaded.has(WORKER)).toBe(false);
    // At the tier gate, before its migrations: nothing of it was created.
    expect(await exists(OWN)).toBe(false);
    expect(error).toMatch(/operator key .*\(level 3\).*action "peek" lists "\*".*first-party/);
  }, 60_000);

  it('refuses "*" from an extension the registry signed as another tier, whatever the catalogue says', async () => {
    await write(LEVEL2, ['*'], false);
    signAsRegistry('community', LEVEL2);
    await markInstalled(db, LEVEL2);
    const error = await load(LEVEL2);
    expect(extensionLoader.loaded.has(LEVEL2)).toBe(false);
    expect(error).toMatch(/publisher tier "community" \(level 2\).*action "peek" lists "\*"/);
  }, 60_000);

  it('refuses "*" when the signature states no tier, and says how to get one that does', async () => {
    await write(NO_TIER, ['*'], false);
    signAsRegistry('first-party', NO_TIER);
    // As every archive.sig a registry from before the signed tier served.
    const { publisher: _, ...old } = readSig(NO_TIER);
    writeSig(NO_TIER, old);
    await markInstalled(db, NO_TIER);
    const error = await load(NO_TIER);
    expect(extensionLoader.loaded.has(NO_TIER)).toBe(false);
    expect(error).toMatch(/states no publisher tier.*zveltio extensions update/);
  }, 60_000);

  it('refuses a tier edited in the kept signature', async () => {
    await write(EDITED, ['*'], false);
    signAsRegistry('community', EDITED);
    const sig = readSig(EDITED);
    writeSig(EDITED, { ...sig, publisher: { ...sig.publisher, tier: 'first-party' } });
    await markInstalled(db, EDITED);
    const error = await load(EDITED);
    expect(extensionLoader.loaded.has(EDITED)).toBe(false);
    expect(error).toMatch(/publisher tier "first-party" is not what the registry signed/);
  }, 60_000);

  it('refuses a first-party tier signed for another name or another version', async () => {
    const version = (v: string) => {
      const file = join(base, MOVED, 'manifest.json');
      const manifest = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(file, JSON.stringify({ ...manifest, version: v }));
    };
    await write(MOVED, ['*'], false);
    await write(EDITED, ['*'], false);
    // One key signs both: only what each was signed for tells them apart.
    signAsRegistry('first-party', EDITED, MOVED);
    await markInstalled(db, MOVED);
    const own = readSig(MOVED);
    writeSig(MOVED, { ...own, publisher: readSig(EDITED).publisher });
    expect(await load(MOVED)).toMatch(/is not what the registry signed for this archive/);
    writeSig(MOVED, { ...own, publisher: { ...own.publisher, version: '9.0.0' } });
    expect(await load(MOVED)).toMatch(/is not what the registry signed for this archive/);
    // Another version's archive: 1.0.0's tier does not go with 2.0.0's files.
    version('2.0.0');
    signAsRegistry('community', MOVED);
    writeSig(MOVED, { ...readSig(MOVED), publisher: own.publisher });
    expect(await load(MOVED)).toMatch(/is not what the registry signed for this archive/);
    expect(extensionLoader.loaded.has(MOVED)).toBe(false);
  }, 60_000);

  it('loads a first-party extension listing "*" as a worker: level 0, from the signature (ADR 0062 d2)', async () => {
    await write(FIRST_PARTY, ['*'], false);
    signAsRegistry('first-party', FIRST_PARTY);
    await markInstalled(db, FIRST_PARTY);
    // The catalogue does not know it, and is not asked.
    const spy = spyOn(extensionDownload, 'fetchRegistryCatalog').mockResolvedValue([]);
    try {
      await extensionLoader.loadExtension(FIRST_PARTY, app, ctx(), base);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(extensionLoader.getLastLoadError(FIRST_PARTY)).toBeUndefined();
    expect(extensionLoader.loaded.has(FIRST_PARTY)).toBe(true);
    // On the runner, not in the engine: its process runs, and knows its tier.
    const host = getWorkerHost(app);
    expect(host.isRunning(FIRST_PARTY)).toBe(true);
    const health = host.getHealth().find((h) => h.name === FIRST_PARTY);
    expect(health?.level).toBe(0);
    expect(health?.keyId).toBe(readSig(FIRST_PARTY).keyId);
  }, 60_000);

  it('reads the tier again at a respawn: a signature that no longer states it starts nothing', async () => {
    await write(RESPAWN, ['*'], false);
    signAsRegistry('first-party', RESPAWN);
    await markInstalled(db, RESPAWN);
    await setRuntimeSetting(db, { alwaysOn: true }, RESPAWN);
    expect(await load(RESPAWN)).toBeUndefined();
    // The same files and key, a valid signature: only the tier is gone.
    const { publisher: _, ...old } = readSig(RESPAWN);
    writeSig(RESPAWN, old);
    const errors = spyOn(console, 'error');
    try {
      const host = getWorkerHost(app) as unknown as {
        workers: Map<
          string,
          { workerGeneration: number; worker: { onerror: ((e: ErrorEvent) => void) | null } }
        >;
      };
      const generation = () => host.workers.get(RESPAWN)?.workerGeneration;
      const before = generation();
      host.workers.get(RESPAWN)?.worker.onerror?.({ message: 'test crash' } as ErrorEvent);
      const refused = () =>
        errors.mock.calls.some((c) =>
          /respawn failed: .*was loaded first-party and its registry signature now states no publisher tier/.test(
            String(c[0]),
          ),
        );
      for (let i = 0; i < 100 && !refused() && generation() === before; i++) await Bun.sleep(50);
      expect(refused()).toBe(true);
      expect(generation()).toBe(before);
    } finally {
      errors.mockRestore();
      await getWorkerHost(app).stop(RESPAWN);
    }
  }, 60_000);
});
