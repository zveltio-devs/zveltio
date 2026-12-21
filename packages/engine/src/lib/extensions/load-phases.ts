/**
 * Per-phase helpers for `ExtensionLoader.loadExtension` (H-04 split).
 *
 * Each phase is a standalone, `this`-free function that does the pure work of
 * one lifecycle stage (manifest resolve+validate, publisher-tier gate, entry
 * resolution) and returns a discriminated result. It NEVER mutates loader state
 * (`lastLoadError`, `manifestMeta`, `modules`, …) and NEVER logs — the caller
 * owns those side effects so the exact log strings, `lastLoadError.set` calls,
 * and early-return semantics stay byte-identical to the pre-split method.
 *
 * On failure the phase reports, verbatim, what the inline code did: which
 * `console.*` channel it used and with which argument(s) (`logLevel` +
 * `logArgs`), and what (if anything) it stashed in `lastLoadError`
 * (`lastLoadError`, or null when the inline path set nothing). The caller
 * replays those uniformly.
 */

import { isProduction } from '../operational-modes.js';
import { existsSync } from 'node:fs';
import { sql as _sql } from 'kysely';
import { join } from 'path';
import type { Database } from '../../db/index.js';
import { type ExtensionCatalogEntry, resolvePublisherTier } from './extension-catalog.js';
import { fetchRegistryCatalog } from './extension-download.js';
import { DEFAULT_QUOTAS, QuotaExceededError } from './extension-errors.js';
import { resolveExtensionsBase } from './extension-paths.js';
import { directorySizeBytes } from './extension-utils.js';
import { checkExtensionDependencies, getEngineVersion, isCompatible } from '../version-checker.js';
import {
  type ExtensionManifest,
  ManifestSchema,
  type ManifestMeta,
  embedPageSchemas,
} from './manifest-schema.js';
import { installExtensionNpmDependencies } from './npm-install.js';
import { extensionTransport } from '../worker-extension-transport.js';
import { DIR_SIGNATURE_FILE } from '../security/index.js';

/**
 * Discriminated result for a load phase.
 *
 * On failure it mirrors, exactly, what the pre-split inline path did:
 *   - `logLevel` — which `console.*` the inline code called (`'warn'` |
 *     `'error'`), or `'none'` when the inline path logged nothing.
 *   - `logArgs`  — the exact argument list passed to `console[logLevel]`
 *     (a tuple so two-argument calls are reproduced faithfully).
 *   - `lastLoadError` — the exact value the inline path stashed in the
 *     loader's `lastLoadError` map, or `null` when it stashed nothing.
 */
export type PhaseFail = {
  ok: false;
  logLevel: 'warn' | 'error' | 'none';
  logArgs: unknown[];
  lastLoadError: string | null;
};

export type PhaseResult<T> = { ok: true; value: T } | PhaseFail;

/** Fields the manifest phase derives + hands back to the caller. */
export interface ManifestResolution {
  /** Parsed + validated manifest, or null when the extension ships none. */
  manifest: ExtensionManifest | null;
  /** Migrations quota ceiling (from manifest.quotas or defaults). */
  migrationsLimit: number;
  /** Extension category (manifest.category or 'custom'). */
  extCategory: string;
  /**
   * When non-null, the caller should `manifestMeta.set(extName, ...)` with
   * this payload. Computed here (including embedPageSchemas) so the phase is
   * self-contained; the actual state write stays in the caller.
   */
  manifestMeta: ManifestMeta | null;
  /**
   * Optional dependencies not loaded, or loaded below the `minVersion` this
   * manifest asks for. Treated as absent — the caller logs `absentWarning` and hands these to
   * `finalizeExtensionLoad`, which marks them so in the extension's ServiceDeps.
   */
  absentOptional: string[];
  absentWarning: string | null;
}

/**
 * Phase 1 — resolve + validate manifest.json, run compatibility / quota /
 * dependency / postgres-extension / peerDeps checks, and compute the
 * manifestMeta payload.
 *
 * Pure: no loader state, no logging. On any failure returns a `PhaseFail`
 * mirroring the exact `console.*` call + `lastLoadError` write the inline path
 * used; the caller replays them.
 */
export async function resolveManifest(
  extName: string,
  extDir: string,
  db: Database,
  /** Extensions already loaded in this boot → their version — see checkExtensionDependencies. */
  alreadyLoaded?: ReadonlyMap<string, string | undefined>,
): Promise<PhaseResult<ManifestResolution>> {
  let migrationsLimit: number = DEFAULT_QUOTAS.migrationsMax;
  let extCategory = 'custom';
  let manifest: ExtensionManifest | null = null;
  let manifestMeta: ManifestMeta | null = null;
  let absentOptional: string[] = [];
  let absentWarning: string | null = null;

  const manifestPath = join(extDir, 'manifest.json');
  if (existsSync(manifestPath)) {
    try {
      const rawManifest = JSON.parse(await Bun.file(manifestPath).text());
      manifest = ManifestSchema.parse(rawManifest) as ExtensionManifest;
    } catch (err) {
      const msg = `invalid manifest.json — ${(err as Error).message}`;
      return {
        ok: false,
        logLevel: 'warn',
        logArgs: [`⚠️  Extension "${extName}": ${msg}`],
        lastLoadError: msg,
      };
    }
    if (typeof manifest.category === 'string') extCategory = manifest.category;

    // Engine version compatibility
    const compat = isCompatible(
      getEngineVersion(),
      manifest.zveltioMinVersion,
      manifest.zveltioMaxVersion,
    );
    if (!compat.compatible) {
      return {
        ok: false,
        logLevel: 'warn',
        logArgs: [`⚠️  Extension "${extName}" incompatible: ${compat.reason}`],
        lastLoadError: null,
      };
    }

    // Resource quota: bundle size (extension folder excluding node_modules).
    // node_modules sits in the shared workspace root, not inside extDir, so
    // a recursive walk of extDir captures only this extension's own files.
    const quotas = manifest.quotas ?? DEFAULT_QUOTAS;
    migrationsLimit = quotas.migrationsMax;
    const bundleBytes = await directorySizeBytes(extDir);
    const bundleKb = Math.ceil(bundleBytes / 1024);
    if (bundleKb > quotas.bundleSizeKbMax) {
      const err = new QuotaExceededError('bundleSizeKb', bundleKb, quotas.bundleSizeKbMax, extName);
      return {
        ok: false,
        logLevel: 'warn',
        logArgs: [`⚠️  ${err.message}`],
        lastLoadError: err.message,
      };
    }

    // Extension dependencies (other Zveltio extensions)
    if (manifest.dependencies && manifest.dependencies.length > 0) {
      const deps = await checkExtensionDependencies(db, manifest.dependencies, alreadyLoaded);
      if (!deps.satisfied) {
        const msg = `Missing required extensions: ${deps.missing.join(', ')}. Enable them first.`;
        return {
          ok: false,
          logLevel: 'warn',
          logArgs: [`⚠️  Extension "${extName}" ${msg}`],
          lastLoadError: msg,
        };
      }
    }

    // Optional dependencies: one not loaded is absent — no load error, and its
    // services answer "not found" at once, `waitFor` included, rather than
    // after the timeout; it turns callable when it loads (lifecycle.ts
    // `refreshOptionalDependents`). One loaded below its `minVersion` is
    // decided by the same check that refuses a required one, and is absent too —
    // a version this extension says it cannot work with is not one it gets to call.
    absentOptional = manifest.optionalDependencies
      .filter((d) => !alreadyLoaded?.has(d.name))
      .map((d) => d.name);
    const pinnedOptional = manifest.optionalDependencies.filter(
      (d) => d.minVersion && alreadyLoaded?.has(d.name),
    );
    if (pinnedOptional.length > 0) {
      // A failed registry read cannot show an optional dependency meets its
      // minimum: it is absent, and this extension still loads without it.
      const opt = await checkExtensionDependencies(db, pinnedOptional, alreadyLoaded).catch(
        (err: unknown) => {
          const names = pinnedOptional.map((d) => d.name);
          const reason = `version unknown: ${err instanceof Error ? err.message : String(err)}`;
          return { satisfied: false, missing: names.map((n) => `${n} (${reason})`), tooOld: names };
        },
      );
      absentOptional.push(...opt.tooOld);
      if (opt.tooOld.length > 0) {
        absentWarning =
          `⚠️  Extension "${extName}": optional extensions treated as absent: ` +
          opt.missing.join(', ');
      }
    }

    // PostgreSQL extension requirements (e.g. postgis)
    const requiredPgExts: string[] = manifest.requires?.postgres_extensions ?? [];
    if (requiredPgExts.length > 0) {
      try {
        const result = await _sql<{ extname: string }>`
              SELECT extname FROM pg_extension WHERE extname = ANY(${
                // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
                requiredPgExts as any
              })
            `.execute(db);
        const installed = new Set(result.rows.map((r) => r.extname));
        const missing = requiredPgExts.filter((e) => !installed.has(e));
        if (missing.length > 0) {
          const msg =
            `Extension "${extName}" requires PostgreSQL extension(s) not installed: ${missing.join(', ')}. ` +
            `Install them in psql: ${missing.map((e) => `CREATE EXTENSION "${e}";`).join(' ')} then retry.`;
          return {
            ok: false,
            logLevel: 'warn',
            logArgs: [`⚠️  ${msg}`],
            lastLoadError: msg,
          };
        }
      } catch {
        // pg_extension query is non-fatal — continue and let the migration surface the real error.
      }
    }

    // npm peerDependencies — auto-install before loading. Failure is fatal
    // (an extension that needs `imapflow` but couldn't install it will crash
    // when imported). Cache the error for the marketplace HTTP response.
    if (manifest.peerDependencies && Object.keys(manifest.peerDependencies).length > 0) {
      try {
        await installExtensionNpmDependencies(extName, manifest.peerDependencies);
      } catch (err) {
        const msg = (err as Error).message;
        return {
          ok: false,
          logLevel: 'warn',
          logArgs: [`⚠️  ${msg}`],
          lastLoadError: msg,
        };
      }

      // Resource quota: total node_modules size in the shared workspace.
      // This is a coarse guard against accidentally pulling in multi-GB
      // packages. Note: it counts ALL extensions' deps, not just this one's,
      // so the limit needs headroom for the ecosystem total.
      const nodeModulesDir = join(resolveExtensionsBase(), 'node_modules');
      const nmBytes = await directorySizeBytes(nodeModulesDir);
      const nmMb = Math.ceil(nmBytes / (1024 * 1024));
      if (nmMb > quotas.nodeModulesSizeMbMax) {
        const err = new QuotaExceededError(
          'nodeModulesSizeMb',
          nmMb,
          quotas.nodeModulesSizeMbMax,
          extName,
        );
        return {
          ok: false,
          logLevel: 'warn',
          logArgs: [`⚠️  ${err.message}`],
          lastLoadError: err.message,
        };
      }
    }

    // Cache UI-relevant manifest fields for the /api/extensions Studio endpoint
    manifestMeta = {
      displayName: manifest.displayName,
      description: manifest.description,
      category: manifest.category,
      contributes: manifest.contributes as ManifestMeta['contributes'],
      i18nPrefixes: manifest.i18nPrefixes,
      collections: manifest.collections,
      studio: await embedPageSchemas(extDir, manifest.studio),
    };
  }

  return {
    ok: true,
    value: {
      manifest,
      migrationsLimit,
      extCategory,
      manifestMeta,
      absentOptional,
      absentWarning,
    },
  };
}

const ok: PhaseResult<{ firstParty: boolean }> = { ok: true, value: { firstParty: false } };

/**
 * In production a worker runs on the extension runner or not at all (RFC
 * extension-runner, step 9).
 *
 * `extensionTransport()` picks the runner in production unless
 * ZVELTIO_EXT_TRANSPORT says `process`, which spawns the extension as the
 * engine's own child: same uid, so it reads the engine's files and environment.
 * That is refused here, by name — never a quiet fallback to no boundary. An
 * unreachable runner fails the load later, in the worker host (`runnerUnreachable`).
 */
export function enforceRunnerInProduction(extName: string): PhaseResult<void> {
  if (!isProduction()) return { ok: true, value: undefined };
  if (extensionTransport() === 'runner') return { ok: true, value: undefined };
  const msg =
    `Extension "${extName}" runs in worker isolation, which in production runs only on the ` +
    `extension runner. ZVELTIO_EXT_TRANSPORT=process would run it as a child of the engine, ` +
    `under the engine's uid, with access to its files and environment; unset it.`;
  return { ok: false, logLevel: 'error', logArgs: [`❌ ${msg}`], lastLoadError: msg };
}

const fail = (msg: string): PhaseFail => ({
  ok: false,
  logLevel: 'error',
  logArgs: [`❌ ${msg}`],
  lastLoadError: msg,
});

/**
 * Its publisher tier in the registry catalogue, by the name its registry
 * signature binds (`verifyRegistrySignedDir` refuses an archive naming another
 * extension). `'community'` when a catalogue loaded without it; null when none
 * loaded. Under `ZVELTIO_REQUIRE_CATALOG=1` an unreachable registry throws
 * instead (no fallback to the local catalogue), and the caller refuses the load.
 */
async function catalogueTier(
  extName: string,
): Promise<ReturnType<typeof resolvePublisherTier> | null> {
  const requireCatalog = process.env.ZVELTIO_REQUIRE_CATALOG === '1';
  let catalog: ExtensionCatalogEntry[];
  try {
    catalog = await fetchRegistryCatalog({ requireRemote: requireCatalog });
  } catch (err) {
    if (requireCatalog) throw err;
    return null;
  }
  // ABSENT from a loaded catalog is unknown/unaudited: community, the strictest
  // tier. The local hardcoded catalog (first-party extensions + smoke fixtures)
  // is merged in by fetchRegistryCatalog(), so genuine first-party ones are found.
  const catEntry = catalog.find((e) => e.name === extName);
  return catEntry ? resolvePublisherTier(catEntry) : 'community';
}

/**
 * Phase 2 — marketplace-policy.md §2 publisher-tier gate. Every extension runs
 * as a worker (ADR 0062 d1); it must be signed and bundled, and is refused
 * `"*"` in an action's `reads` / `writes` unless its
 * tier is verified first-party (ADR 0053 d5): on the runner that is level 0,
 * a registry signature whose catalogue tier is first-party (ADR 0062 d2) —
 * never an operator key, never the name alone.
 *
 * Its value says whether the verified tier is first-party (level 0). Failures
 * mirror the inline `console.error(❌ …)` lines.
 */
export async function enforcePublisherTier(
  extName: string,
  manifest: ExtensionManifest | null,
  /** The operator key its directory signature verified against (ADR 0056 d1), if any. */
  operatorKeyId: string | null = null,
  /** Its files are the archive the registry signed, verified at this load (`verifyRegistrySignedDir`). */
  registrySigned = false,
): Promise<PhaseResult<{ firstParty: boolean }>> {
  // ADR 0056 amendment 2026-11-18: an unsigned directory never runs, on the
  // runner either. A raw registry row or an unsigned archive reached here.
  // Under the test override too: no mode in which a worker differs from
  // production (RFC v3 phase D slice 4, S4).
  if (!registrySigned && operatorKeyId === null) {
    return fail(
      `Extension "${extName}" is not signed: neither a registry signature kept with its files ` +
        `nor an operator's ${DIR_SIGNATURE_FILE} holds at load, and an unsigned extension never ` +
        `runs. Install it from the registry, or sign it with your own key (\`zveltio extension ` +
        `sign --dir <its directory> --key-id <id>\`) and put that key on OPERATOR_PUBLIC_KEYS_JSON ` +
        `— docs/extensions/signatures.md#your-own-extensions-level-3.`,
    );
  }
  // The worker imports its bundle, never a loose module tree.
  if (manifest?.engine?.bundled !== true) {
    return fail(
      `Extension "${extName}" runs as a worker, on the extension runner (ADR 0062), which ` +
        `imports only a bundled engine entry, and its manifest does not have engine.bundled ` +
        `true. Run \`zveltio extension pack\`, which bundles it, then sign it again.`,
    );
  }
  // ADR 0062 d2: level 0 on the runner — the registry's signature, and the
  // catalogue's first-party tier for the name that signature binds.
  if (operatorKeyId === null) {
    let tier: Awaited<ReturnType<typeof catalogueTier>>;
    try {
      tier = await catalogueTier(extName);
    } catch (err) {
      return fail(
        `Extension "${extName}": ZVELTIO_REQUIRE_CATALOG=1 and the extension registry's ` +
          `catalogue is unreachable (${(err as Error).message}), so its publisher tier ` +
          `cannot be proven; it stays unloaded until the registry answers.`,
      );
    }
    if (tier === 'first-party') return { ok: true, value: { firstParty: true } };
  }
  return (
    refuseAnyCollection(
      extName,
      manifest,
      operatorKeyId !== null
        ? `is signed by operator key "${operatorKeyId}" (level 3)`
        : 'runs on the extension runner with no verified first-party tier',
    ) ?? ok
  );
}

/**
 * ADR 0053 d5: the refusal for an extension not proven first-party whose
 * actions list `"*"` in `reads` / `writes`; null when none does.
 */
function refuseAnyCollection(
  extName: string,
  manifest: ExtensionManifest | null,
  why: string,
): PhaseFail | null {
  const star = (manifest?.actions ?? []).filter(
    (a) => a.reads.includes('*') || a.writes.includes('*'),
  );
  if (star.length === 0) return null;
  const msg =
    `Extension "${extName}" ${why}, so it is not a verified first-party extension, and ` +
    `action "${star[0]!.name}" lists "*" in reads/writes. Only a first-party extension may ` +
    `reach any collection (ADR 0053 decision 5); list each collection the action reads or writes.`;
  return { ok: false, logLevel: 'error', logArgs: [`❌ ${msg}`], lastLoadError: msg };
}
