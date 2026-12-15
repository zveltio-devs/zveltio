/**
 * Tests only: load an extension fixture the way production loads one (ADR 0062
 * d1), as a worker. The source is written to a directory, signed with the test
 * operator key (`signAsOperator`), registered, and handed to the engine's own
 * `finalizeExtensionLoad`, which starts it over the `process` transport. The
 * module is never imported in the test process.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../db/index.js';
import { forgetActions } from '../lib/extensions/actions.js';
import type { ExtensionLoader } from '../lib/extensions/extension-loader.js';
import type { ExtensionContext } from '../lib/extensions/internals.js';
import { buildExtensionInternals } from '../lib/extensions/internals.js';
import { unregisterJobs } from '../lib/extensions/jobs.js';
import { ManifestSchema } from '../lib/extensions/manifest-schema.js';
import { finalizeExtensionLoad } from '../lib/extensions/register.js';
import { getAuth } from '../lib/auth.js';
import { toJsonb } from '../lib/jsonb.js';
import { _resetWorkerHostForTests, getWorkerHost } from '../lib/worker-extension-host.js';
import { signAsOperator } from './operator-signed.js';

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
    },
  ): Promise<void>;
  /** Stop every worker this loaded and put the process back as it was. */
  stop(): Promise<void>;
}

export function workerFixtures(db: Database, app: Hono): WorkerFixtures {
  const saved = process.env.ZVELTIO_EXT_TRANSPORT;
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

  return {
    base,
    loader,
    async load(name, code, manifest = {}, { files = {}, granted, enabled = true } = {}) {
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
      const keyId = await signAsOperator(join(base, name), name);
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
        new Set(),
        [],
        keyId,
      );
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
      if (saved === undefined) delete process.env.ZVELTIO_EXT_TRANSPORT;
      else process.env.ZVELTIO_EXT_TRANSPORT = saved;
    },
  };
}
