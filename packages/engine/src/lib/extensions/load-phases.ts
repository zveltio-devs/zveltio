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
import { existsSync, readFileSync } from 'node:fs';
import { sql as _sql } from 'kysely';
import { join } from 'path';
import type { Database } from '../../db/index.js';
import {
  type ExtensionCatalogEntry,
  resolvePublisherTier,
  tierAllowsInline,
} from './extension-catalog.js';
import { CORE_NPM_PACKAGES, maybeSymlinkNodeModules } from './extension-deps.js';
import { fetchRegistryCatalog } from './extension-download.js';
import { DEFAULT_QUOTAS, QuotaExceededError } from './extension-errors.js';
import { importOutsideDir, manifestFile, resolveExtensionsBase } from './extension-paths.js';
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

/**
 * ADR 0062 d1: the extensions still allowed to run inline — the porting list,
 * each reaching past the declared model (`register()`, `ctx.db`,
 * `ctx.internals`), `auth/saml` among them (F3). Every other extension runs as
 * a worker, whatever its manifest says. The list only
 * shrinks: an extension leaves it when it is ported (ADR 0062 "Order of work"
 * step 4), and inline loading is deleted with the last one (step 6). A listed
 * name confers nothing by itself: inline still needs the registry's signature
 * and a first-party catalogue tier (`enforcePublisherTier`).
 */
export const INLINE_EXTENSIONS: ReadonlySet<string> = new Set([
  'analytics/dashboard',
  'auth/ldap',
  'auth/saml',
  'billing',
  'compliance/gdpr',
  'content/document-templates',
  'content/documents',
  'developer/api-docs',
  'developer/byod',
  'operations/traceability',
]);

let inlineForTests = false;
/** Tests only: names treated as on `INLINE_EXTENSIONS` (see `_setInlineNamesForTests`). */
let inlineNamesForTests: ReadonlySet<string> = new Set();
const ok: PhaseResult<{ firstParty: boolean }> = { ok: true, value: { firstParty: false } };

/**
 * Tests only: let an extension run inline without the registry's signature,
 * as the removed ZVELTIO_ALLOW_INLINE_THIRD_PARTY did, and let a fixture's
 * manifest keep choosing where it runs (`engine.isolation` unset = inline), as
 * it did before ADR 0062 d1. A worker is held to production under it: signed,
 * or refused (RFC v3 phase D slice 4, S4; worker fixtures sign with
 * `testing/operator-signed.ts`). Returns the previous value to restore. Not an
 * operator switch — nothing outside the test suite calls it.
 */
export function _setInlineForTests(on: boolean): boolean {
  const was = inlineForTests;
  inlineForTests = on;
  return was;
}

/**
 * Tests only: run `names` as if they were on `INLINE_EXTENSIONS`, so the inline
 * gate's tests (signature, imports, catalogue tier) keep a fixture per case
 * while the real list shrinks to nothing (ADR 0062 d4). Returns the previous
 * names to restore. Not an operator switch — nothing outside the test suite
 * calls it.
 */
export function _setInlineNamesForTests(names: Iterable<string>): string[] {
  const was = [...inlineNamesForTests];
  inlineNamesForTests = new Set(names);
  return was;
}

/**
 * Where an extension runs: the engine's choice, never the manifest's (ADR 0062
 * d1, RFC v3 l.53–55). An operator key (level 3) always runs on the runner (ADR
 * 0056 d1); otherwise only `INLINE_EXTENSIONS` run inline.
 */
export function runsAsWorker(
  extName: string,
  manifest: ExtensionManifest | null,
  operatorKeyId: string | null | undefined,
): boolean {
  if (operatorKeyId != null) return true;
  if (INLINE_EXTENSIONS.has(extName) || inlineNamesForTests.has(extName)) return false;
  // The key is gone from the schema (v2 entry 14); fixtures still carry it.
  if (inlineForTests)
    return (manifest?.engine as { isolation?: unknown } | undefined)?.isolation === 'worker';
  return true;
}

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
export function enforceRunnerInProduction(extName: string, worker: boolean): PhaseResult<void> {
  if (!worker) return { ok: true, value: undefined };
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
 * loaded (`catalogFailed` too when `ZVELTIO_REQUIRE_CATALOG=1` made that fatal).
 */
async function catalogueTier(extName: string): Promise<{
  tier: ReturnType<typeof resolvePublisherTier> | null;
  entry: boolean;
  catalogFailed: boolean;
}> {
  // `requireRemote` makes fetchRegistryCatalog throw instead of silently
  // degrading to the local catalog — without it the fail-closed branch is
  // unreachable, since the fetch swallows every error of its own.
  const requireCatalog = process.env.ZVELTIO_REQUIRE_CATALOG === '1';
  let catalog: ExtensionCatalogEntry[];
  try {
    catalog = await fetchRegistryCatalog({ requireRemote: requireCatalog });
  } catch {
    return { tier: null, entry: false, catalogFailed: requireCatalog };
  }
  // An extension present in a loaded catalog uses its declared tier; one that's
  // ABSENT is unknown/unaudited and is treated as community (the strictest
  // tier). The local hardcoded catalog (the first-party extensions + smoke
  // fixtures) is merged in by fetchRegistryCatalog(), so genuine first-party
  // extensions are always found.
  const catEntry = catalog.find((e) => e.name === extName);
  return {
    tier: catEntry ? resolvePublisherTier(catEntry) : 'community',
    entry: catEntry !== undefined,
    catalogFailed: false,
  };
}

/**
 * Phase 2 — marketplace-policy.md §2 publisher-tier gate, and where it runs
 * (`runsAsWorker`, ADR 0062 d1). An inline extension must carry the registry's
 * signature and a first-party catalogue tier. A worker must be signed and
 * bundled. Either is refused `"*"` in an action's `reads` / `writes` unless its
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
  // No operator override lets a third party run inline: the switch that did,
  // ZVELTIO_ALLOW_INLINE_THIRD_PARTY, is gone (owner decision, 2026-10-10) —
  // the runner is how untrusted code runs. One operator knob remains:
  //   ZVELTIO_REQUIRE_CATALOG=1 — fail-closed: if catalog fetch fails (network,
  //     registry down) refuse inline rather than fall through to local-only
  //     assumptions.
  if (runsAsWorker(extName, manifest, operatorKeyId)) {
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
    if (operatorKeyId === null && (await catalogueTier(extName)).tier === 'first-party') {
      return { ok: true, value: { firstParty: true } };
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
  if (inlineForTests) return ok;

  // U3 (ADR 0056 amendment 4, ADR 0058): only the registry's signature, kept
  // with the files and re-verified at this load, lets code run inline — never
  // the name. An unsigned directory (put there by hand, a source checkout) is
  // not first-party, whatever the catalogue says of its name, in every
  // `NODE_ENV`: no local-dev exception (amendment 2026-11-21 point 2). A source
  // checkout is signed with a key on REGISTRY_PUBLIC_KEYS_JSON
  // (`scripts/sign-as-registry.ts`).
  if (!registrySigned) {
    return fail(
      `Extension "${extName}" is not signed by the registry (no registry signature kept with its ` +
        `files holds at load), so it is not first-party whatever its name, and only first-party ` +
        `code runs in the engine. Install it from the registry. Your own extension: sign it with a ` +
        `key on OPERATOR_PUBLIC_KEYS_JSON, and it runs on the extension runner at level 3 — ` +
        `docs/extensions/signatures.md#your-own-extensions-level-3. ` +
        `A first-party source checkout: \`bun scripts/sign-as-registry.ts\` — ` +
        `docs/extensions/signatures.md#a-first-party-source-checkout.`,
    );
  }

  const { tier, entry, catalogFailed } = await catalogueTier(extName);
  if (catalogFailed) {
    return fail(
      `Extension "${extName}" cannot be enabled: catalog fetch ` +
        `failed and ZVELTIO_REQUIRE_CATALOG=1 forbids falling back ` +
        `to local-only first-party assumptions. Retry when the ` +
        `registry is reachable, or unset the env var.`,
    );
  }
  if (tier === null) {
    // No catalog (fetch failed, fail-closed switch unset): inline is let through
    // on local assumptions, but nothing here proved the tier first-party.
    return refuseAnyCollection(extName, manifest, 'has no verified publisher tier') ?? ok;
  }
  if (!tierAllowsInline(tier)) {
    return fail(
      entry
        ? `Extension "${extName}" is a ${tier} submission, so it may not run in the engine ` +
            `process (marketplace-policy.md §2), and "${extName}" is on the engine's inline list ` +
            `(ADR 0062), which is for first-party extensions only. Publish it under another name: ` +
            `it then runs on the extension runner.`
        : `Extension "${extName}" is not in the marketplace catalog, so it is ${tier} code, not ` +
            `first-party, and "${extName}" is on the engine's inline list (ADR 0062), which is for ` +
            `first-party extensions only, never the engine process for anything else.`,
    );
  }
  return { ok: true, value: { firstParty: true } };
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

/**
 * Phase 3 — resolve the on-disk module path to import.
 *
 * For bundled (manifest v2) extensions: verify the entry exists, the integrity
 * hash (if declared) matches, and that peer deps are inlined. For legacy/dev
 * extensions: refuse .ts in production, ensure the core-deps symlink + presence.
 *
 * Returns the resolved path to import. Failures mirror the inline
 * `console.error(❌ …)` lines (including the two-argument core-dep variant).
 *
 * `enginePath` is the loader's precomputed `join(extDir, 'engine/index.js')`.
 */
export async function resolveEntryPath(
  extName: string,
  extDir: string,
  enginePath: string,
  manifest: ExtensionManifest | null,
): Promise<PhaseResult<string>> {
  // Manifest v2: when `engine.bundled: true` the extension ships
  // a pre-built engine/index.js with hono/zod/kysely/@hono/zod-validator
  // inlined. The Bun compiled binary CAN'T resolve those bare
  // specifiers from disk-installed node_modules at runtime, so
  // bundling is the ONLY path that works on production binaries.
  // When bundled, we skip the CORE_NPM_PACKAGES presence check
  // and import the .js artifact directly.
  const isBundled = manifest?.engine?.bundled === true;
  const extBase = resolveExtensionsBase();

  if (isBundled) {
    // isBundled === true implies manifest?.engine?.bundled === true, so
    // manifest (and manifest.engine) are non-null in this branch.
    const m = manifest!;
    let bundledEntry: string;
    try {
      bundledEntry = manifestFile(extDir, '', m.engine!.entry);
    } catch (e) {
      const msg = `Extension "${extName}" engine.entry refused: ${(e as Error).message}`;
      return { ok: false, logLevel: 'error', logArgs: [`❌ ${msg}`], lastLoadError: msg };
    }
    if (!existsSync(bundledEntry)) {
      const msg =
        `Extension "${extName}" manifest declares engine.bundled=true ` +
        `but engine.entry "${m.engine!.entry}" is not on disk at ${bundledEntry}. ` +
        `Run \`zveltio extension pack\` before publishing.`;
      return { ok: false, logLevel: 'error', logArgs: [`❌ ${msg}`], lastLoadError: msg };
    }
    // Optional: verify integrity hash if the manifest declares one.
    if (m.integrity?.engineSha256) {
      const { createHash } = await import('node:crypto');
      const actual = createHash('sha256').update(readFileSync(bundledEntry)).digest('hex');
      if (actual !== m.integrity.engineSha256) {
        const msg =
          `Extension "${extName}" integrity check failed: ` +
          `manifest declares engineSha256=${m.integrity.engineSha256} ` +
          `but the on-disk bundle hashes to ${actual}. ` +
          `Re-pack and re-publish, or the bundle was tampered with.`;
        return { ok: false, logLevel: 'error', logArgs: [`❌ ${msg}`], lastLoadError: msg };
      }
    }
    // Bundled extensions that declare peer deps must inline them
    // (`engine.bundlePeers: true` at pack time). The compiled
    // Bun binary cannot resolve bare specifiers from dynamic
    // imports of disk files — neither via CWD node_modules nor
    // adjacent-to-the-bundle node_modules walks (verified live
    // alpha.112: imapflow import threw despite the peer being
    // installed in EXTENSIONS_DIR/node_modules AND a CWD
    // symlink AND a sibling engine/node_modules). For native
    // bindings that cannot be bundled, the extension author
    // must ship them via a separate engine plugin instead.
    if (
      m.peerDependencies &&
      Object.keys(m.peerDependencies).length > 0 &&
      m.engine?.bundlePeers !== true
    ) {
      const peers = Object.keys(m.peerDependencies).join(', ');
      const msg =
        `Extension "${extName}" declares peerDependencies (${peers}) but ` +
        `engine.bundlePeers is not true. Bun's compiled binary cannot ` +
        `resolve bare specifiers from a dynamically-imported disk file, ` +
        `so peers must be inlined at pack time. Re-pack with ` +
        `\`engine.bundlePeers: true\` in manifest.json, or remove the ` +
        `peerDependencies entry if the import was inadvertent.`;
      return { ok: false, logLevel: 'error', logArgs: [`❌ ${msg}`], lastLoadError: msg };
    }
    // Imported in this process: nothing it imports may come from outside the
    // signed directory (DR-TASKS l.57).
    const outside = importOutsideDir(extDir, bundledEntry);
    if (outside !== null) {
      const msg = `Extension "${extName}" refused: ${outside}.`;
      return { ok: false, logLevel: 'error', logArgs: [`❌ ${msg}`], lastLoadError: msg };
    }
    return { ok: true, value: bundledEntry };
  }

  // Legacy / dev path: .ts source + on-disk core deps.
  // Refuse legacy .ts in production, with no switch: an unbundled extension
  // resolves its core deps (hono, kysely, …) from the shared
  // <EXTENSIONS_DIR>/node_modules, which no signature covers, and the compiled
  // binary cannot resolve them at all. ZVELTIO_EXTENSION_DEV_RELOAD=1 used to
  // lift this in production too — a bypass, never a mode (ADR 0058 d4).
  // Development loads legacy .ts with or without it.
  if (isProduction()) {
    const msg =
      `Extension "${extName}" is not bundled (manifest.engine.bundled !== true). ` +
      `Production refuses legacy .ts extensions: their core deps would come from ` +
      `the unsigned <EXTENSIONS_DIR>/node_modules, and the compiled binary cannot ` +
      `resolve them. Run \`zveltio extension pack --dir <ext>\` and re-deploy the extension.`;
    return { ok: false, logLevel: 'error', logArgs: [`❌ ${msg}`], lastLoadError: msg };
  }
  const resolvedPath = existsSync(enginePath) ? enginePath : join(extDir, 'engine/index.ts');
  maybeSymlinkNodeModules(extBase);
  for (const pkg of CORE_NPM_PACKAGES) {
    const pkgFolder = pkg.startsWith('@') ? pkg : pkg.split('/')[0];
    if (!existsSync(join(extBase, 'node_modules', pkgFolder))) {
      const msg =
        `Core package '${pkg}' not found in ${join(extBase, 'node_modules')}. ` +
        `Boot-time install of core deps failed or the directory is missing. ` +
        `Fix: ensure EXTENSIONS_DIR is set correctly and writable, then restart the engine. ` +
        `(Or migrate this extension to manifest v2 with engine.bundled=true via \`zveltio extension pack\`.)`;
      return {
        ok: false,
        logLevel: 'error',
        logArgs: [`❌ Extension "${extName}":`, msg],
        lastLoadError: msg,
      };
    }
  }
  return { ok: true, value: resolvedPath };
}
