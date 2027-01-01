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
import {
  SCHEMA_FILE_RULES,
  validateExtension,
  validateSchemaFiles,
  type ValidationError,
} from '@zveltio/sdk/validate';
import { OPERATOR_FIELD_PREFIX } from '@zveltio/sdk/extension';
import { jobsEntryMissing } from '../lib/bundle-sources.js';
import { checkViews, hashEngineSources } from './extension-pack.js';

// ANSI helpers
const c = {
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
};

// The packages an extension may bundle beside what the engine ships. One is
// added by a pull request, with the extension that needs it: a package nobody
// looked at is the supply-chain risk. Of pdf packages prefer pdf-lib (pdfkit
// reads its font metrics from its own folder, which a bundle does not have).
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
 * What `planExtensionSchema` and `createCollection` refuse in an extension's file
 * and take in the instance's own: reach, permits and row rules are the operator's.
 */
function operatorOnly(file: Record<string, unknown>, declared: readonly unknown[]): string[] {
  const list = (key: string) =>
    (Array.isArray(file[key]) ? file[key] : []) as Record<string, unknown>[];
  const out: string[] = [];
  for (const key of ['readReach', 'writeReach']) {
    if (file[key]) out.push(`${key} is the instance's setting; an extension cannot declare it`);
  }
  if (file.fieldPermits !== undefined) {
    out.push("fieldPermits is the instance administrator's; an extension declares none");
  }
  for (const r of list('rowRules')) {
    if (r.field !== 'created_by' || r.op !== 'eq' || r.value !== 'user_id') {
      out.push(
        `row rule ${r.role}: ${r.field} ${r.op} ${r.value}: an extension declares only the ` +
          "owner-only rule created_by eq user_id; any other is the operator's",
      );
    }
  }
  for (const r of list('relations')) {
    if (r.type === 'o2m' && !declared.includes(r.target)) {
      out.push(
        `relation ${r.name} would add a column to ${r.target}, which this extension does not declare`,
      );
    }
  }
  return out;
}

/**
 * Each declared collection's file, as `zveltio schema validate` reads one: the
 * engine refuses the same at load. `writtenBy` and `defaultGrants` are an
 * extension's alone, so that check does not get to see them.
 */
export function checkCollectionFiles(dir: string, manifest: unknown): ValidationError[] {
  const listed = (manifest as { collections?: unknown } | null)?.collections;
  const declared: unknown[] = Array.isArray(listed) ? listed : [];
  const refused: ValidationError[] = [];
  const files: Record<string, string> = {
    'zveltio-schema.json': JSON.stringify({ format: SCHEMA_FILE_RULES.format }),
    'roles.json': '{}',
  };
  for (const name of declared) {
    const rel = `collections/${String(name)}.json`;
    const path = join(dir, 'schema', rel);
    if (!existsSync(path)) continue; // file presence reports it
    const text = readFileSync(path, 'utf8');
    try {
      const { defaultGrants: _, ...file } = JSON.parse(text);
      for (const message of operatorOnly(file, declared)) {
        refused.push({ code: 'COLLECTION_FILE', message, file: `schema/${rel}` });
      }
      // On the collection, and on a field of it.
      files[rel] = JSON.stringify(file, (key, value) => (key === 'writtenBy' ? undefined : value));
    } catch {
      files[rel] = text; // the check says why it cannot be read
    }
  }
  const { errors, warnings } = validateSchemaFiles(files);
  const report = (e: { file: string; message: string }): ValidationError => ({
    code: 'COLLECTION_FILE',
    message: e.message,
    file: `schema/${e.file}`,
  });
  return [
    ...refused,
    ...errors.map(report),
    // That an expression is compiled only at load asks nothing of the author. A
    // field key nobody reads is refused at an extension's load, so it is an error.
    ...warnings
      .filter((w) => !w.message.includes('(CEL)'))
      .map((w) =>
        w.message.includes('the engine does not read')
          ? report(w)
          : { ...report(w), severity: 'warning' as const },
      ),
  ];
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

  const migrationsDir = join(dir, 'engine', 'migrations');
  const sqlFiles = existsSync(migrationsDir)
    ? readdirSync(migrationsDir)
        .filter((f) => f.endsWith('.sql'))
        .sort()
        .map((f) => `engine/migrations/${f}`)
    : [];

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
    migrations: sqlFiles,
    filePresence: { paths, required },
    bundleSize: {
      bundleBytes,
      bundleSizeKbMax:
        manifest && typeof manifest === 'object' && !Array.isArray(manifest)
          ? // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
            (manifest as any)?.quotas?.bundleSizeKbMax
          : undefined,
    },
    stats: { collections: Array.isArray(declared) ? declared.length : 0 },
  });

  const noJobs = jobsEntryMissing(dir, manifest);
  if (noJobs) {
    result.errors.push({ code: 'JOBS_ENTRY_MISSING', message: noJobs, file: 'engine/jobs.ts' });
    result.ok = false;
  }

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
        engine?: { bundled?: boolean; entry?: string };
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
  console.log(`  Collections:   ${c.dim(`${result.stats.collections} declared`)}`);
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

  const operatorFieldErrors = [
    ...checkOperatorFieldNames(dir, manifest),
    ...checkCollectionFiles(dir, manifest),
  ];
  if (operatorFieldErrors.length > 0) {
    result.errors.push(...operatorFieldErrors);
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
    console.log(c.dim('  Run `zveltio extension publish` when ready.'));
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
