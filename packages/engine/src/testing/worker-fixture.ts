/**
 * Tests only: load an extension fixture the way production loads one (ADR 0062
 * d1), as a worker. The source is written to a directory, signed with the test
 * operator key (`signAsOperator`), registered, and handed to the engine's own
 * `finalizeExtensionLoad`, which starts it over the `process` transport. The
 * module is never imported in the test process.
 */

import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../db/index.js';
import {
  buildExtensionInternals,
  type ExtensionContext,
  type ExtensionLoader,
  finalizeExtensionLoad,
  forgetActions,
  ManifestSchema,
  unregisterJobs,
  verifyRegistrySignedDir,
} from '../lib/extensions/index.js';
import { getAuth } from '../lib/auth.js';
import { toJsonb } from '../lib/jsonb.js';
import { DIR_SIGNATURE_FILE, REGISTRY_SIGNED_DIR } from '../lib/security/index.js';
import { _resetWorkerHostForTests, getWorkerHost } from '../lib/worker-extension-host.js';
import { signAsOperator } from './operator-signed.js';

const SIGN = join(import.meta.dir, '../../../../scripts/sign-as-registry.ts');

export interface WorkerFixtures {
  /** Directory the fixtures are written under. */
  readonly base: string;
  /** The loader every fixture is loaded through: what `reRegisterExtension` takes. */
  readonly loader: ExtensionLoader;
  /**
   * Write `code` as `name`'s `engine/index.js` (and `files`, by relative path),
   * sign it, register it (`tenant_id` NULL, installed, enabled) and load it.
   * `manifest` is the declared model; `engine` and `version` are filled in.
   */
  load(
    name: string,
    code: string,
    manifest?: Record<string, unknown>,
    opts?: {
      /** More files, by "/"-separated path; `engine/jobs.js` is hashed into the manifest's `integrity`. */
      files?: Record<string, string>;
      /** The consent recorded at install (`granted_capabilities`); omitted = none recorded. */
      granted?: string[];
      /** The registry row's `is_enabled` (default true). */
      enabled?: boolean;
      /**
       * Sign as a registry download leaves it (level 0 when `firstParty`, else 2)
       * instead of with the operator key (level 3); this run's key goes on
       * `REGISTRY_PUBLIC_KEYS_JSON`. Level 0 is what may list `"*"` (ADR 0053 d5).
       */
      registry?: { firstParty: boolean };
    },
  ): Promise<void>;
  /**
   * Load a real extension directory as a worker: a copy of it (its
   * `node_modules` and any signature left out), signed and registered as
   * `load` does, under the name its `manifest.json` gives. Its committed
   * `engine/index.js` bundle is what runs. The source directory is not touched.
   */
  loadDir(
    extDir: string,
    opts?: { granted?: string[]; enabled?: boolean; registry?: { firstParty: boolean } },
  ): Promise<string>;
  /** Stop every worker this loaded and put the process back as it was. */
  stop(): Promise<void>;
}

type LoadOpts = { granted?: string[]; enabled?: boolean; registry?: { firstParty: boolean } };

export function workerFixtures(db: Database, app: Hono): WorkerFixtures {
  const saved = process.env.ZVELTIO_EXT_TRANSPORT;
  const savedKeys = process.env.REGISTRY_PUBLIC_KEYS_JSON;
  process.env.ZVELTIO_EXT_TRANSPORT = 'process';
  _resetWorkerHostForTests();
  getWorkerHost(app);
  const base = mkdtempSync(join(tmpdir(), 'zvfx-'));
  const names: string[] = [];
  const ctx = {
    db,
    auth: getAuth(),
    internals: buildExtensionInternals(),
  } as unknown as ExtensionContext;
  const loader = {
    loaded: new Map(),
    modules: new Map(),
    lastLoadError: new Map(),
    extDirs: new Map(),
    forgetExtensionMessages: () => {},
    ctx,
  } as unknown as ExtensionLoader;

  async function register(
    name: string,
    parsed: ReturnType<typeof ManifestSchema.parse>,
    { granted, enabled = true, registry }: LoadOpts,
  ): Promise<void> {
    let keyId: string | undefined;
    let registryKeyId: string | undefined;
    let firstParty = false;
    if (registry) {
      writeFileSync(join(base, name, 'manifest.json'), JSON.stringify(parsed));
      const signed = Bun.spawnSync([
        'bun',
        SIGN,
        base,
        name,
        '--tier',
        registry.firstParty ? 'first-party' : 'community',
      ]);
      if (signed.exitCode !== 0) throw new Error(`sign-as-registry: ${signed.stderr.toString()}`);
      // One key per signing run: keep the earlier fixtures' keys, or they stop verifying.
      const key = JSON.parse(
        signed.stdout
          .toString()
          .trim()
          .replace(/^REGISTRY_PUBLIC_KEYS_JSON=/, ''),
      ) as unknown[];
      process.env.REGISTRY_PUBLIC_KEYS_JSON = JSON.stringify([
        ...(JSON.parse(process.env.REGISTRY_PUBLIC_KEYS_JSON || '[]') as unknown[]),
        ...key,
      ]);
      const verified = await verifyRegistrySignedDir(name, join(base, name));
      if (!verified)
        throw new Error(`worker fixture "${name}": its registry signature did not verify`);
      registryKeyId = verified.keyId;
      firstParty = verified.tier === 'first-party';
    } else {
      keyId = await signAsOperator(join(base, name), name);
    }
    await sql`DELETE FROM zv_extension_registry WHERE name = ${name}`.execute(db);
    await sql`
      INSERT INTO zv_extension_registry
        (name, display_name, tenant_id, is_installed, is_enabled, manifest, granted_capabilities)
      VALUES (${name}, ${name}, NULL, true, ${enabled}, ${toJsonb(parsed)},
              ${granted === undefined ? null : toJsonb(granted)})
    `.execute(db);
    const stub = { name, category: 'custom', mountStrategy: 'global', async register() {} };
    loader.modules.set(name, stub as never);
    names.push(name);
    await finalizeExtensionLoad(
      loader,
      stub as never,
      name,
      join(base, name),
      app,
      ctx,
      parsed as never,
      [],
      keyId,
      registryKeyId,
      firstParty,
    );
  }

  return {
    base,
    loader,
    async load(name, code, manifest = {}, { files = {}, granted, enabled = true, registry } = {}) {
      const all: Record<string, string> = { ...files, 'engine/index.js': code };
      for (const [rel, content] of Object.entries(all)) {
        mkdirSync(dirname(join(base, name, rel)), { recursive: true });
        writeFileSync(join(base, name, rel), content);
      }
      const jobs = files['engine/jobs.js'];
      const parsed = ManifestSchema.parse({
        name,
        version: '1.0.0',
        ...(jobs !== undefined
          ? { integrity: { jobsSha256: createHash('sha256').update(jobs).digest('hex') } }
          : {}),
        ...manifest,
        engine: { entry: 'engine/index.js', bundled: true, isolation: 'worker' },
      });
      await register(name, parsed, { granted, enabled, registry });
    },
    async loadDir(extDir, opts = {}) {
      const manifest = JSON.parse(readFileSync(join(extDir, 'manifest.json'), 'utf8'));
      const name: string = manifest.name;
      cpSync(extDir, join(base, name), {
        recursive: true,
        // What a fresh signature replaces, and what never ships in an extension.
        filter: (src) =>
          !['node_modules', '.git', DIR_SIGNATURE_FILE, REGISTRY_SIGNED_DIR].includes(
            basename(src),
          ),
      });
      await register(name, ManifestSchema.parse(manifest), opts);
      return name;
    },
    async stop() {
      for (const n of names) {
        forgetActions(n);
        await getWorkerHost(app)
          .stop(n)
          .catch(() => undefined);
        await unregisterJobs(n).catch(() => undefined);
      }
      _resetWorkerHostForTests();
      rmSync(base, { recursive: true, force: true });
      if (savedKeys === undefined) delete process.env.REGISTRY_PUBLIC_KEYS_JSON;
      else process.env.REGISTRY_PUBLIC_KEYS_JSON = savedKeys;
      if (saved === undefined) delete process.env.ZVELTIO_EXT_TRANSPORT;
      else process.env.ZVELTIO_EXT_TRANSPORT = saved;
    },
  };
}
