/**
 * `zveltio extension validate` — run pre-publish checks against an extension
 * on disk. Pure offline tool: reads files, runs validators from
 * `@zveltio/sdk/validate`, prints a structured report.
 *
 * Exit code 0 = clean. Non-zero = at least one validation error.
 *
 * Run from inside the extension's root (or pass --dir):
 *   $ zveltio extension validate
 */

import { createHash } from 'crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { isAbsolute, join, relative, resolve } from 'path';
import { validateExtension, type ValidationError } from '@zveltio/sdk/validate';
import { parseSchema } from '@zveltio/sdk/codegen';
import { OPERATOR_FIELD_PREFIX } from '@zveltio/sdk/extension';
import { checkViews, hashEngineSources } from './extension-pack.js';

// ANSI helpers
const c = {
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
};

// Same allow-list as the engine's installer. Kept inline so the CLI doesn't
// reach across into engine internals at runtime. Exported so a test can
// assert it stays in sync with the engine's canonical list — see
// `publisher-tier`-adjacent `peer-deps-allowlist.drift.test.ts`.
export const PEER_DEPS_ALLOWLIST: ReadonlySet<string> = new Set([
  'imapflow',
  'mailparser',
  'nodemailer',
  '@aws-sdk/client-s3',
  '@aws-sdk/s3-request-presigner',
  'nanoid',
  'qrcode',
  'pdf-lib',
  '@pdf-lib/fontkit',
  'pdfkit',
  'graphql',
]);

export interface ExtensionValidateOptions {
  /** Override the extension root. Defaults to `process.cwd()`. */
  dir?: string;
  /** Throw on validation failure instead of `process.exit(1)` (for embedding). */
  silentExit?: boolean;
}

function recursiveSize(dir: string): number {
  let total = 0;
  if (!existsSync(dir)) return 0;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    // Skip node_modules + .zveltio (generated) + dist
    if (name === 'node_modules' || name === '.zveltio' || name === 'dist') continue;
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) total += recursiveSize(full);
    else if (st.isFile()) total += st.size;
  }
  return total;
}

/**
 * Collect the text of an extension's engine route source so route paths can be
 * extracted. Prefers the bundled `engine/index.js` (every route inlined); falls
 * back to the `.ts` sources under `engine/` (excluding migrations).
 */
function readEngineSources(dir: string): string[] {
  const bundled = join(dir, 'engine', 'index.js');
  if (existsSync(bundled)) {
    try {
      return [readFileSync(bundled, 'utf8')];
    } catch {
      /* fall through */
    }
  }
  const out: string[] = [];
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const name of readdirSync(d)) {
      if (name === 'migrations' || name === 'node_modules') continue;
      const full = join(d, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(full);
      else if (/\.(ts|js)$/.test(name)) {
        try {
          out.push(readFileSync(full, 'utf8'));
        } catch {
          /* ignore */
        }
      }
    }
  };
  walk(join(dir, 'engine'));
  return out;
}

/**
 * The name the folder path gives, read the way the manifest name is written:
 * `group/name` names the last two folders, a bare `name` the last one.
 *
 * It used to look for a `zveltio-extensions/` segment and take everything after
 * it, else the last folder alone. So `analytics/quality` failed
 * MANIFEST_NAME_MISMATCH in a scaffold outside that repository, or in a
 * worktree with another name (`wt-ext-q/analytics/quality` gave "quality").
 * What the repository folder is called is not the extension's business; a real
 * mismatch (`analytics/quality` in `analytics/qa`) still fails.
 */
function inferExpectedName(dir: string, manifestName?: unknown): string {
  const depth =
    typeof manifestName === 'string' && manifestName ? manifestName.split('/').length : 1;
  return resolve(dir).replace(/\\/g, '/').split('/').filter(Boolean).slice(-depth).join('/');
}

/**
 * Does the bundle on disk match what the manifest claims, and the source it was
 * built from?
 *
 * `validate` checked only that `integrity.engineSha256` was PRESENT. A bundle
 * whose bytes had moved since pack — edited by hand, or simply never repacked
 * after a source change — passed, and `publish --no-pack` then archived and
 * signed exactly those bytes. The failure is invisible until the extension runs
 * in production with code nobody reviewed, which is the 2026-08-02 class again:
 * three security fixes merged into a source file, never repacked, never ran.
 *
 * Both hashes are recomputed the same way `pack` wrote them, so this needs no
 * bundler and cannot fail for bundler-version reasons.
 *
 * A manifest with no `sourceSha256` was packed by an older CLI: warn, don't
 * fail — there is nothing to compare against, and the author's fix is a repack.
 */
/**
 * A declared collection's file may not name a field with the operator prefix
 * (ADR 0012 amendment 2): those names are the operator's, so the two sets never
 * collide. The engine refuses the same file at load; this says so before publish.
 */
export function checkOperatorFieldNames(dir: string, manifest: unknown): ValidationError[] {
  const declared = (manifest as { collections?: unknown } | null)?.collections;
  const out: ValidationError[] = [];
  for (const name of Array.isArray(declared) ? declared : []) {
    const rel = `schema/collections/${String(name)}.json`;
    let file: { fields?: { name?: unknown }[]; relations?: Record<string, unknown>[] };
    try {
      file = JSON.parse(readFileSync(join(dir, rel), 'utf8'));
    } catch {
      continue; // missing: file presence reports it; malformed: the engine does
    }
    const names = [
      ...(Array.isArray(file?.fields) ? file.fields : []).map((f) => f?.name),
      ...(Array.isArray(file?.relations) ? file.relations : []).flatMap((r) => [
        r?.field,
        r?.targetField,
      ]),
    ];
    for (const n of names) {
      if (typeof n === 'string' && n.startsWith(OPERATOR_FIELD_PREFIX)) {
        out.push({
          code: 'COLLECTION_OPERATOR_FIELD',
          message: `"${n}" starts with "${OPERATOR_FIELD_PREFIX}", which names an operator's field; an extension may not declare one`,
          file: rel,
        });
      }
    }
  }
  return out;
}

/**
 * The capabilities an extension declares to TypeScript (`defineExtension([...],
 * …)`, roadmap R8) must be the ones its manifest declares to the engine.
 *
 * The list types `ctx`; `permissions` in manifest.json is what the engine
 * enforces and an administrator approves. A capability in the list but not the
 * manifest compiles and is then refused at runtime — the surprise the types
 * exist to remove; one in the manifest but not the list is power asked of the
 * administrator that the code says it does not use. Both are errors. No
 * `defineExtension` call: nothing to compare.
 *
 * `sources` are the extension's engine TypeScript files; the legacy labels
 * (`database`, `settings`, `network`) are not capabilities and are ignored.
 */
export function checkDeclaredCapabilities(sources: string[], manifest: unknown): ValidationError[] {
  const call = sources
    .map((src) => /defineExtension\s*(?:<[^>]*>)?\(\s*\[([^\]]*)\]/.exec(src))
    .find((m) => m !== null);
  if (!call) return [];
  const typed = new Set([...(call[1] ?? '').matchAll(/['"`]([^'"`]+)['"`]/g)].map((m) => m[1]!));
  const raw =
    manifest && typeof manifest === 'object'
      ? (manifest as { permissions?: unknown }).permissions
      : undefined;
  const legacy = new Set(['database', 'settings', 'network']);
  const declared = new Set(
    (Array.isArray(raw) ? raw : []).filter(
      (p): p is string => typeof p === 'string' && !legacy.has(p),
    ),
  );
  const out: ValidationError[] = [];
  const onlyTyped = [...typed].filter((c) => !declared.has(c)).sort();
  const onlyManifest = [...declared].filter((c) => !typed.has(c)).sort();
  if (onlyTyped.length > 0) {
    out.push({
      code: 'CAPABILITY_NOT_IN_MANIFEST',
      message:
        `defineExtension declares ${onlyTyped.join(', ')}, which manifest.json "permissions" ` +
        'does not: the code type-checks and the engine refuses it at runtime. Add it to the manifest.',
      file: 'manifest.json',
    });
  }
  if (onlyManifest.length > 0) {
    out.push({
      code: 'CAPABILITY_NOT_IN_DEFINE',
      message:
        `manifest.json "permissions" asks for ${onlyManifest.join(', ')}, which defineExtension ` +
        'does not declare: the administrator is asked for power the code says it does not use. ' +
        'Remove it from the manifest, or add it to defineExtension.',
      file: 'manifest.json',
    });
  }
  return out;
}

/** The extension's own engine TypeScript (not the bundle), for checks that read declarations. */
export function readEngineTypeScript(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const name of readdirSync(d)) {
      if (name === 'node_modules') continue;
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('.d.ts'))
        out.push(readFileSync(p, 'utf8'));
    }
  };
  walk(join(dir, 'engine'));
  return out;
}

export function checkBundleIntegrity(dir: string, manifest: unknown): ValidationError[] {
  const bundle = join(dir, 'engine', 'index.js');
  const integrity = (manifest as { integrity?: { engineSha256?: string; sourceSha256?: string } })
    ?.integrity;
  if (!integrity) return [];
  // Engine source plus a recorded bundle hash is a packed extension. With the
  // bundle gone the loader falls back to engine/index.ts, which a compiled engine
  // cannot resolve its dependencies from — and this was the one integrity failure
  // that returned no error at all.
  if (!existsSync(bundle)) {
    return integrity.engineSha256 && existsSync(join(dir, 'engine', 'index.ts'))
      ? [
          {
            code: 'BUNDLE_MISSING',
            message:
              'manifest records integrity.engineSha256 but engine/index.js does not exist. ' +
              'Run `zveltio extension pack`.',
            file: 'engine/index.js',
          },
        ]
      : [];
  }
  const out: ValidationError[] = [];

  if (integrity.engineSha256) {
    const actual = createHash('sha256').update(readFileSync(bundle)).digest('hex');
    if (actual !== integrity.engineSha256) {
      out.push({
        code: 'BUNDLE_HASH_MISMATCH',
        message:
          `engine/index.js (sha256 ${actual.slice(0, 12)}…) does not match ` +
          `integrity.engineSha256 (${integrity.engineSha256.slice(0, 12)}…). ` +
          'Re-pack — the engine refuses a bundle whose hash disagrees with its manifest.',
        file: 'engine/index.js',
      });
    }
  }

  if (!existsSync(join(dir, 'engine', 'index.ts'))) return out;
  if (!integrity.sourceSha256) {
    out.push({
      code: 'BUNDLE_SOURCE_UNRECORDED',
      severity: 'warning',
      message:
        'manifest has no integrity.sourceSha256, so nothing can tell whether the bundle ' +
        'was built from the committed source. Re-pack to record it.',
      file: 'manifest.json',
    });
    return out;
  }
  if (hashEngineSources(dir) !== integrity.sourceSha256) {
    out.push({
      code: 'BUNDLE_OLDER_THAN_SOURCE',
      message:
        'engine/index.js was NOT built from its current sources (engine/ and the files it imports), so the changes in ' +
        'them do not run anywhere. Run `zveltio extension pack`.',
      file: 'engine/index.js',
    });
  }
  return out;
}

export async function extensionValidateCommand(opts: ExtensionValidateOptions = {}): Promise<void> {
  const dir = opts.dir ?? process.cwd();
  console.log(`\n${c.bold('Extension validate')}\n`);
  console.log(`  Extension dir: ${c.dim(dir)}`);

  // Read manifest.json
  const manifestPath = join(dir, 'manifest.json');
  let manifest: unknown = null;
  if (existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (e) {
      console.error(c.red(`  manifest.json is not valid JSON: ${(e as Error).message}`));
      manifest = null;
    }
  }

  // Studio/client-only extensions (`contributes.engine: false`) ship no
  // engine — so engine/index.* is NOT a required file, and the §2 isolation
  // gate + v2-bundle checks don't apply. Computed early so file-presence
  // doesn't flag a missing engine.
  const isStudioOnly =
    manifest != null &&
    typeof manifest === 'object' &&
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    (manifest as any)?.contributes?.engine === false &&
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    !(manifest as any)?.engine;

  // Read migrations (if folder exists)
  const migrationsDir = join(dir, 'engine', 'migrations');
  let sqlFiles: Array<{ filename: string; sql: string }> = [];
  let parsedTableCount = 0;
  if (existsSync(migrationsDir)) {
    sqlFiles = readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .map((filename) => ({
        filename,
        sql: readFileSync(join(migrationsDir, filename), 'utf8'),
      }));
    try {
      parsedTableCount = parseSchema(sqlFiles.map((f) => f.sql)).tables.length;
    } catch {
      parsedTableCount = 0;
    }
  }

  // File presence
  const paths: Record<string, boolean> = {};
  for (const rel of ['manifest.json', 'engine/index.ts', 'engine/index.js']) {
    paths[rel] = existsSync(join(dir, rel));
  }
  // engine/index.* — accept either .ts or .js. Studio/client-only
  // extensions have no engine, so don't require it.
  const required: string[] = ['manifest.json'];
  if (!isStudioOnly && !(paths['engine/index.ts'] || paths['engine/index.js'])) {
    required.push('engine/index.ts'); // surface as missing
  }
  // Each declared collection ships its schema file (ADR 0012); the engine validates its content.
  const declared = (manifest as { collections?: unknown } | null)?.collections;
  for (const name of Array.isArray(declared) ? declared : []) {
    const rel = `schema/collections/${String(name)}.json`;
    paths[rel] = existsSync(join(dir, rel));
    required.push(rel);
  }

  const bundleBytes = recursiveSize(dir);

  const result = validateExtension({
    manifest: {
      manifest,
      expectedName: inferExpectedName(dir, (manifest as { name?: unknown } | null)?.name),
    },
    peerDeps: {
      peerDependencies:
        manifest && typeof manifest === 'object' && !Array.isArray(manifest)
          ? // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
            (manifest as any).peerDependencies
          : undefined,
      allowedPackages: PEER_DEPS_ALLOWLIST,
    },
    migrations: {
      files: sqlFiles,
      requireDownForDestructive: true,
    },
    filePresence: { paths, required },
    bundleSize: {
      bundleBytes,
      bundleSizeKbMax:
        manifest && typeof manifest === 'object' && !Array.isArray(manifest)
          ? // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
            (manifest as any)?.quotas?.bundleSizeKbMax
          : undefined,
    },
    stats: { tables: parsedTableCount, migrations: sqlFiles.length },
  });

  // ── Views ─────────────────────────────────────────────────────────────────
  // Every manifest page's view, against the specification and the names the
  // extension declares (ADR 0042): the check `pack` and the engine's gate run.
  {
    const pages = (manifest as { studio?: { pages?: unknown } } | null)?.studio?.pages;
    const schemaPages = (Array.isArray(pages) ? pages : []).filter(
      (p: { schema?: unknown } | null) => typeof p?.schema === 'string',
    ) as { schema: string }[];
    if (schemaPages.length > 0) {
      const viewErrors: ValidationError[] = schemaPages
        .filter((p) => outsideExtDir(p.schema))
        .map((p) => ({
          code: 'VIEW_OUTSIDE',
          message:
            'schema path is absolute or has a ".." segment; the engine refuses a file outside the extension\'s directory',
          file: p.schema,
        }));
      // A path outside the directory is not read.
      if (viewErrors.length === 0) viewErrors.push(...checkViews(dir, manifest));
      result.errors.push(...viewErrors);
      if (viewErrors.length > 0) result.ok = false;
      const summary =
        viewErrors.length > 0
          ? c.red(`${viewErrors.length} error(s)`)
          : c.green(`${schemaPages.length} OK`);
      console.log(`  Views:         ${summary}`);
    }
  }

  // v2 enforcement: warn if manifest is v1 (no engine.bundled block).
  // Hard error if v2 metadata is partial (engine block present but
  // missing required fields or integrity.engineSha256 absent).
  const m = manifest as
    | {
        engine?: { bundled?: boolean; entry?: string; isolation?: unknown };
        integrity?: { engineSha256?: string };
        contributes?: { engine?: boolean };
      }
    | null
    | undefined;
  // Studio/client-only (computed early as `isStudioOnly`): declares
  // `contributes.engine: false` and ships no engine block — valid, not a
  // legacy v1 manifest. The engine skips the engine load for these at enable.
  const studioOnly = isStudioOnly;
  const v2Status = (() => {
    if (!m) return 'unknown' as const;
    if (studioOnly) return 'studio-only' as const;
    if (!m.engine) return 'v1-legacy' as const;
    if (m.engine.bundled !== true) return 'engine-not-bundled' as const;
    if (!m.engine.entry) return 'missing-engine-entry' as const;
    if (outsideExtDir(m.engine.entry)) return 'engine-entry-outside' as const;
    if (!m.integrity?.engineSha256) return 'missing-engine-sha' as const;
    return 'v2-ok' as const;
  })();

  // Print summary
  console.log(`  Manifest:      ${manifest ? c.green('OK') : c.red('missing or invalid')}`);
  console.log(
    `  Migrations:    ${c.dim(`${result.stats.migrations} file(s), ${result.stats.tables} table(s) parsed`)}`,
  );
  console.log(`  Peer deps:     ${c.dim(`${result.stats.peerDeps} declared`)}`);
  console.log(`  Bundle size:   ${c.dim(`${Math.ceil(bundleBytes / 1024)} KB`)}`);
  const v2Label =
    v2Status === 'v2-ok'
      ? c.green('v2 (bundled)')
      : v2Status === 'studio-only'
        ? c.green('studio/client-only (no engine)')
        : v2Status === 'v1-legacy'
          ? c.yellow('v1 (no engine block — run `zveltio extension pack`)')
          : v2Status === 'engine-not-bundled'
            ? c.red('engine.bundled !== true — re-pack required')
            : v2Status === 'missing-engine-entry'
              ? c.red('engine.entry missing')
              : v2Status === 'engine-entry-outside'
                ? c.red('engine.entry outside the extension directory (absolute or "..")')
                : v2Status === 'missing-engine-sha'
                  ? c.red('integrity.engineSha256 missing — re-pack required')
                  : c.dim('unknown');
  console.log(`  Manifest v2:   ${v2Label}`);

  // v2 entry 14: the engine decides where an extension runs (ADR 0062), so a
  // manifest that declares `engine.isolation` is refused, not interpreted.
  if (m?.engine && 'isolation' in m.engine) {
    const msg =
      'engine.isolation is not part of the manifest: remove the field. The engine decides ' +
      'where an extension runs (ADR 0062), never the extension.';
    console.error(c.red(`Validation failed: ${msg}`));
    if (opts.silentExit) throw new Error(`Validation failed: ${msg}`);
    process.exit(1);
  }

  // beta.1: hard-fail v1 manifests AND partial v2. All 54 first-party
  // extensions are v2; any v1 today is either dev-time work-in-progress
  // (should run `zveltio extension pack`) or a third-party submission
  // that won't load on the binary anyway.
  if (v2Status === 'v1-legacy') {
    console.error(c.red('Validation failed: manifest is v1 (no engine.bundled block).'));
    console.error(
      c.dim(
        '  v1 manifests are unsupported since 1.0.0-beta.1. Run `zveltio extension pack` to ' +
          'generate the v2 engine + integrity blocks. See docs/extensions/developer-guide.md §4.',
      ),
    );
    if (opts.silentExit) throw new Error('Validation failed: v1 manifest unsupported');
    process.exit(1);
  }
  if (
    v2Status === 'engine-not-bundled' ||
    v2Status === 'missing-engine-entry' ||
    v2Status === 'engine-entry-outside' ||
    v2Status === 'missing-engine-sha'
  ) {
    console.error(c.red('Validation failed: manifest declares v2 engine block but is incomplete.'));
    console.error(
      c.dim('  Run `zveltio extension pack --dir <ext>` to regenerate engine + integrity blocks.'),
    );
    if (opts.silentExit) throw new Error('Validation failed: incomplete v2 manifest');
    process.exit(1);
  }

  // Integrity: the bundle must match its declared hash and the source it was
  // built from. Runs after the v2 gate above, which has already established
  // that an engine block exists.
  const integrityErrors = checkBundleIntegrity(dir, manifest);
  if (integrityErrors.length > 0) {
    result.errors.push(...integrityErrors);
    if (integrityErrors.some((e) => e.severity !== 'warning')) result.ok = false;
  }

  const operatorFieldErrors = checkOperatorFieldNames(dir, manifest);
  if (operatorFieldErrors.length > 0) {
    result.errors.push(...operatorFieldErrors);
    result.ok = false;
  }

  // The capabilities `defineExtension` types `ctx` with are the manifest's (R8).
  const capabilityErrors = checkDeclaredCapabilities(readEngineTypeScript(dir), manifest);
  if (capabilityErrors.length > 0) {
    result.errors.push(...capabilityErrors);
    result.ok = false;
  }

  const warnings = result.errors.filter((e) => e.severity === 'warning');
  const hardErrors = result.errors.filter((e) => e.severity !== 'warning');

  // Warnings never block — print them but they don't affect the verdict.
  if (warnings.length > 0) {
    console.log(c.yellow(`${warnings.length} warning(s):`));
    for (const e of warnings) printError(e, 'warning');
    console.log('');
  }

  if (result.ok) {
    console.log(c.green('Validation passed.'));
    console.log(
      c.dim(
        '  Run `zveltio extension types` to refresh generated types, then `zveltio extension publish` when ready.',
      ),
    );
    console.log('');
    return;
  }

  // Print hard errors grouped by code
  console.log(c.red(`Validation failed with ${hardErrors.length} error(s):`));
  console.log('');
  for (const e of hardErrors) {
    printError(e, 'error');
  }
  console.log('');
  // Every failure exits, or under `silentExit` throws: a caller embedding this
  // (publish) must not be able to read a failed validation as a pass.
  if (opts.silentExit) throw new Error(`Validation failed with ${hardErrors.length} error(s)`);
  process.exit(1);
}

function printError(e: ValidationError, severity: 'error' | 'warning' = 'error'): void {
  const loc = e.file ? c.dim(` (${e.file})`) : '';
  const code = severity === 'warning' ? c.yellow(e.code) : c.red(e.code);
  console.log(`  ${code}  ${e.message}${loc}`);
}

/**
 * A manifest path the engine refuses (`manifestFile`, DR-TASKS l.58): absolute,
 * or with a `..` segment, it could name a file outside the extension's
 * directory, which is all a signature covers. Said here so the author learns at
 * validate time, not at load.
 */
function outsideExtDir(rel: unknown): boolean {
  return (
    typeof rel !== 'string' ||
    rel === '' ||
    rel.includes('\0') ||
    isAbsolute(rel) ||
    rel.split(/[\\/]/).includes('..')
  );
}

export const _internalForTests = { inferExpectedName, recursiveSize, outsideExtDir };
