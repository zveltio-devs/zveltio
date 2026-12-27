/**
 * Pre-publish validators for Zveltio extensions (S4-04).
 *
 * Pure functions — no Node-specific imports, no Zod runtime. Designed so the
 * CLI (`zveltio extension validate`) can call them on file contents read from
 * disk, the engine can call them on uploaded archives, and registry code can
 * call them on publish. Each returns a `ValidationResult` with structured
 * diagnostics instead of throwing, so the CLI can print all problems at once.
 *
 * What's checked:
 *   - manifest.json shape (required fields, semver, sane category)
 *   - name matches the folder path it lives in
 *   - peerDependencies appear on the platform allow-list
 *   - migration SQL files parse + table coverage looks sane
 *   - destructive DDL in migrations has a `-- DOWN` section
 *   - bundle size stays within quota
 *
 * Out of scope (deferred):
 *   - Loading the extension module to inspect its default export. Requires
 *     a Bun runtime + sandbox. CLI's `validate` cannot guarantee correctness
 *     for runtime contracts; that's what `extension types` (S4-01) + `tsc`
 *     gives you locally.
 *   - Building the Studio bundle. Too slow; pair with `zveltio extension build`
 *     which can call validate as a sub-step.
 */

import type { ManifestDependency } from '../extension/index.js';
import { z } from 'zod';
import { parseMigrationSql } from './migration-parse.js';

export {
  bracketed,
  type Catalogues,
  type CountedText,
  countedBy,
  type Glossary,
  type MessageText,
  pluralForms,
  pluralProblems,
  textsOf,
  wordProblems,
} from './messages.js';
export { SHARED_MESSAGE_KEYS } from './shared-message-keys.js';
export {
  SCHEMA_FILE_RULES,
  type SchemaProblem,
  type SchemaValidation,
  validateSchemaFiles,
} from './schema-files.js';

/** Headers the engine keeps from a worker-isolated extension unless a route's `forwardCredentials` names them. */
const CREDENTIAL_HEADERS = ['authorization', 'cookie', 'proxy-authorization', 'x-api-key'];

export interface ValidationError {
  /** Stable machine-readable code (e.g. `MANIFEST_NAME_MISMATCH`). */
  code: string;
  /** Operator-facing message. */
  message: string;
  /** Optional file path the error applies to, relative to the extension root. */
  file?: string;
  /** `warning` items are surfaced but do NOT fail validation (`result.ok`). */
  severity?: 'error' | 'warning';
}

export interface ValidationResult {
  ok: boolean;
  errors: ValidationError[];
  /** Counts surfaced for human-readable summaries. */
  stats: {
    tables: number;
    migrations: number;
    peerDeps: number;
  };
}

// ─── Helpers ───────────────────────────────────────────────────────────────

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;

const KNOWN_CATEGORIES = new Set([
  'auth',
  'content',
  'crm',
  'finance',
  'hr',
  'operations',
  'developer',
  'compliance',
  'communications',
  'analytics',
  'geospatial',
  'ai',
  'integrations',
  'i18n',
  'workflow',
  'storage',
  'ecommerce',
  'projects',
  'sms',
  'forms',
  'billing',
  'intelligence',
  'business',
  'search',
  'data',
  'custom',
]);

// Sub-set of the engine's safety regexes — kept identical so the two paths
// agree. If we drift, an extension that validates clean would still be
// rejected at install time.
const SAFE_PACKAGE_NAME = /^(@[a-z0-9-_]+\/)?[a-z0-9-_.]+$/;
const SAFE_VERSION_RANGE = /^[\d.*^~>=<| -]+$/;

/** ADR 0039: one route, `/` or literal and `:param` segments (the engine's `ROUTE_PATH`). */
const ROUTE_PATH = /^\/$|^(\/([A-Za-z0-9._~-]+|:[A-Za-z_][A-Za-z0-9_]*))+$/;

function err(code: string, message: string, file?: string): ValidationError {
  return file ? { code, message, file } : { code, message };
}

function warn(code: string, message: string, file?: string): ValidationError {
  return { ...err(code, message, file), severity: 'warning' };
}

// ─── manifest.json ─────────────────────────────────────────────────────────

export interface ManifestValidationInput {
  /** Parsed JSON object (or `null` if file couldn't be read). */
  manifest: unknown;
  /** Folder path slug — e.g. `'finance/invoicing'`. Used for name-match. */
  expectedName?: string;
}

export function validateManifest(input: ManifestValidationInput): ValidationError[] {
  const out: ValidationError[] = [];
  const m = input.manifest;
  if (m === null || typeof m !== 'object' || Array.isArray(m)) {
    out.push(err('MANIFEST_NOT_OBJECT', 'manifest.json must be a JSON object'));
    return out;
  }
  const obj = m as Record<string, unknown>;

  // Required string fields
  for (const k of ['name', 'displayName', 'category', 'description', 'version']) {
    if (typeof obj[k] !== 'string' || (obj[k] as string).trim() === '') {
      out.push(err('MANIFEST_MISSING_FIELD', `manifest.json missing required string field "${k}"`));
    }
  }

  const name = typeof obj.name === 'string' ? obj.name : '';
  if (input.expectedName && name && name !== input.expectedName) {
    out.push(
      err(
        'MANIFEST_NAME_MISMATCH',
        `manifest "name": "${name}" does not match folder path "${input.expectedName}"`,
      ),
    );
  }

  if (typeof obj.version === 'string' && !SEMVER_RE.test(obj.version)) {
    out.push(err('MANIFEST_BAD_VERSION', `version "${obj.version}" is not valid semver (x.y.z)`));
  }

  if (typeof obj.zveltioMinVersion === 'string' && !SEMVER_RE.test(obj.zveltioMinVersion)) {
    out.push(
      err(
        'MANIFEST_BAD_MIN_VERSION',
        `zveltioMinVersion "${obj.zveltioMinVersion}" is not valid semver`,
      ),
    );
  }
  if (typeof obj.zveltioMaxVersion === 'string' && !SEMVER_RE.test(obj.zveltioMaxVersion)) {
    out.push(
      err(
        'MANIFEST_BAD_MAX_VERSION',
        `zveltioMaxVersion "${obj.zveltioMaxVersion}" is not valid semver`,
      ),
    );
  }

  // Required and optional extension dependencies share one shape; the broker
  // lets an extension call services only of the extensions named in either.
  const depNames = new Map<string, string>();
  for (const field of ['dependencies', 'optionalDependencies'] as const) {
    const list = obj[field];
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      out.push(
        err('MANIFEST_BAD_DEPENDENCY', `"${field}" must be an array of { name, minVersion? }`),
      );
      continue;
    }
    for (const d of list as Array<Partial<Record<keyof ManifestDependency, unknown>>>) {
      const depName = d && typeof d === 'object' ? d.name : undefined;
      const min = d && typeof d === 'object' ? d.minVersion : undefined;
      if (typeof depName !== 'string' || depName.trim() === '') {
        out.push(
          err('MANIFEST_BAD_DEPENDENCY', `"${field}" entry ${JSON.stringify(d)} has no name`),
        );
        continue;
      }
      if (min !== undefined && (typeof min !== 'string' || !SEMVER_RE.test(min))) {
        out.push(
          err(
            'MANIFEST_BAD_DEPENDENCY',
            `"${field}" ${depName}: minVersion ${JSON.stringify(min)} is not semver`,
          ),
        );
      }
      const seen = depNames.get(depName);
      if (seen) {
        out.push(
          err('MANIFEST_BAD_DEPENDENCY', `"${depName}" is listed in "${seen}" and "${field}"`),
        );
      }
      depNames.set(depName, field);
    }
  }

  // The engine's manifest schema refuses the whole extension (422) on a bad entry.
  if (obj.apiKeyRoutes !== undefined) {
    // An array, as the engine's manifest schema requires: a bare string passed
    // here and was then refused at load.
    const routes = Array.isArray(obj.apiKeyRoutes) ? obj.apiKeyRoutes : [];
    if (!Array.isArray(obj.apiKeyRoutes)) {
      out.push(err('MANIFEST_BAD_API_KEY_ROUTE', '"apiKeyRoutes" must be an array'));
    }
    for (const r of routes) {
      if (typeof r !== 'string' || !/^(GET|POST|PUT|PATCH|DELETE) \S+$/.test(r)) {
        out.push(
          err(
            'MANIFEST_BAD_API_KEY_ROUTE',
            `apiKeyRoutes entry ${JSON.stringify(r)} must be "<GET|POST|PUT|PATCH|DELETE> <pattern>"`,
          ),
        );
      }
    }
  }

  // Actions and jobs: the engine's manifest schema refuses the whole extension
  // on any of these (parity: engine tests/unit/manifest-validate-parity.test.ts).
  const NAME = /^[a-z][a-zA-Z0-9]*$/;
  const strings = (v: unknown) =>
    v === undefined || (Array.isArray(v) && v.every((s) => typeof s === 'string'));
  const isObject = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v);
  const entries = (field: 'actions' | 'jobs', code: string): Record<string, unknown>[] => {
    const v = obj[field];
    if (v === undefined) return [];
    if (!Array.isArray(v)) {
      out.push(err(code, `"${field}" must be an array`));
      return [];
    }
    const seen = new Set<string>();
    return v.filter((e, i) => {
      if (!isObject(e) || typeof e.name !== 'string' || !NAME.test(e.name)) {
        out.push(err(code, `${field}[${i}] needs a camelCase "name"`));
        return false;
      }
      if (seen.has(e.name)) out.push(err(code, `"${e.name}" is declared twice in ${field}`));
      seen.add(e.name);
      if (!isObject(e.input))
        out.push(err(code, `"${e.name}": "input" must be a JSON Schema object`));
      else if (!compileInput(e.input))
        out.push(err(code, `"${e.name}": "input" is not a JSON Schema the engine can compile`));
      for (const k of ['reads', 'writes', 'enqueues', 'calls', 'fromPublicRoutes']) {
        if (!strings(e[k])) out.push(err(code, `"${e.name}": "${k}" must be an array of names`));
      }
      return true;
    });
  };
  // Declared routes (ADR 0039), as the engine's manifest schema takes them.
  const declaredRoutes = Array.isArray(obj.routes) ? obj.routes : [];
  if (obj.routes !== undefined && !Array.isArray(obj.routes)) {
    out.push(err('MANIFEST_BAD_ROUTE', '"routes" must be an array'));
  }
  const seenRoutes = new Set<string>();
  declaredRoutes.forEach((r, i) => {
    const ok =
      isObject(r) &&
      Object.keys(r).every((k) =>
        ['method', 'path', 'access', 'handler', 'forwardCredentials'].includes(k),
      ) &&
      ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method as string) &&
      typeof r.path === 'string' &&
      ROUTE_PATH.test(r.path) &&
      !(r.path === '/actions' || r.path.startsWith('/actions/')) &&
      (r.access === 'public' || r.access === 'caller') &&
      typeof r.handler === 'string' &&
      NAME.test(r.handler);
    if (!ok) {
      out.push(
        err(
          'MANIFEST_BAD_ROUTE',
          `routes[${i}] needs method (GET|POST|PUT|PATCH|DELETE), a path of literal and :param segments outside /actions, access (public|caller) and a camelCase handler`,
        ),
      );
    } else if (seenRoutes.has(`${r.method} ${r.path}`)) {
      out.push(err('MANIFEST_BAD_ROUTE', `route ${r.method} ${r.path} is declared twice`));
    }
    if (isObject(r)) seenRoutes.add(`${r.method} ${r.path}`);
    // The host strips these from a worker's request; a public route may ask for some back.
    if (isObject(r) && r.forwardCredentials !== undefined) {
      const names = r.forwardCredentials;
      if (r.access !== 'public') {
        out.push(
          err(
            'MANIFEST_BAD_FORWARD_CREDENTIALS',
            `route ${r.method} ${r.path}: forwardCredentials is for a public route`,
          ),
        );
      }
      if (
        !Array.isArray(names) ||
        names.some((n) => typeof n !== 'string' || !CREDENTIAL_HEADERS.includes(n))
      ) {
        out.push(
          err(
            'MANIFEST_BAD_FORWARD_CREDENTIALS',
            `route ${r.method} ${r.path}: forwardCredentials must list some of ${CREDENTIAL_HEADERS.join(', ')}`,
          ),
        );
      }
    }
  });
  // Sign-in providers (ADR 0039 decision 8), each started by a declared public
  // route: `POST` for `credentials`, `GET` for `redirect`, without parameters.
  if (obj.signInProviders !== undefined && !Array.isArray(obj.signInProviders)) {
    out.push(err('MANIFEST_BAD_SIGN_IN_PROVIDER', '"signInProviders" must be an array'));
  }
  const providerIds = new Set<string>();
  (Array.isArray(obj.signInProviders) ? obj.signInProviders : []).forEach((p, i) => {
    const method = isObject(p) && p.kind === 'credentials' ? 'POST' : 'GET';
    const ok =
      isObject(p) &&
      Object.keys(p).every((k) => ['id', 'label', 'kind', 'route'].includes(k)) &&
      typeof p.id === 'string' &&
      /^[a-z][a-z0-9-]{0,63}$/.test(p.id) &&
      typeof p.label === 'string' &&
      p.label.length > 0 &&
      p.label.length <= 100 &&
      (p.kind === 'credentials' || p.kind === 'redirect') &&
      declaredRoutes.some(
        (r) =>
          isObject(r) &&
          r.method === method &&
          r.path === p.route &&
          r.access === 'public' &&
          !String(p.route).includes(':'),
      );
    if (!ok) {
      out.push(
        err(
          'MANIFEST_BAD_SIGN_IN_PROVIDER',
          `signInProviders[${i}] needs an id, a label, kind (credentials|redirect) and the route of a declared public route without parameters that starts it (POST for credentials, GET for redirect)`,
        ),
      );
    } else if (providerIds.has(p.id as string)) {
      out.push(
        err('MANIFEST_BAD_SIGN_IN_PROVIDER', `sign-in provider "${p.id}" is declared twice`),
      );
    }
    if (isObject(p) && typeof p.id === 'string') providerIds.add(p.id);
  });
  // `publicRoutes` (deprecated) and the declared public routes: what a job may name.
  const publicPaths = [
    ...(Array.isArray(obj.publicRoutes) ? obj.publicRoutes : []),
    ...declaredRoutes.filter((r) => isObject(r) && r.access === 'public').map((r) => r.path),
  ];
  // Declared collections (ADR 0012): names; the CLI checks each one's schema file.
  if (obj.collections !== undefined) {
    const names = Array.isArray(obj.collections) ? obj.collections : [];
    const ok =
      Array.isArray(obj.collections) &&
      names.every((n) => typeof n === 'string' && n.length <= 63 && /^[a-z][a-z0-9_]*$/.test(n));
    if (!ok) {
      out.push(
        err('MANIFEST_BAD_COLLECTIONS', '"collections" must be an array of collection names'),
      );
    } else if (new Set(names).size !== names.length) {
      out.push(err('MANIFEST_BAD_COLLECTIONS', 'a collection is declared twice in "collections"'));
    }
  }
  const jobs = entries('jobs', 'MANIFEST_BAD_JOB');
  // ADR 0047: `"*"` reaches any collection as the caller — an action's, never a job's.
  for (const j of jobs) {
    for (const k of ['reads', 'writes']) {
      if (Array.isArray(j[k]) && (j[k] as unknown[]).includes('*')) {
        out.push(
          err(
            'MANIFEST_BAD_JOB',
            `job "${j.name}" lists "*" in ${k}: only an action reaches any collection, as its caller; a job lists each one`,
          ),
        );
      }
    }
  }
  const resources = Array.isArray(obj.resources) ? obj.resources : [];
  const actions = entries('actions', 'MANIFEST_BAD_ACTION');
  // A collection the actions or jobs read or write may gate an action too (extension
  // model v3); `"*"` names none.
  const collections = [...actions, ...jobs]
    .flatMap((e) =>
      ['reads', 'writes'].flatMap((k) => (Array.isArray(e[k]) ? (e[k] as unknown[]) : [])),
    )
    .filter((c) => c !== '*');
  for (const a of actions) {
    const p = a.permission;
    if (
      !isObject(p) ||
      typeof p.resource !== 'string' ||
      !(resources.includes(p.resource) || collections.includes(p.resource))
    ) {
      out.push(
        err(
          'MANIFEST_BAD_ACTION',
          `action "${a.name}": "permission.resource" must be in resources or a collection the actions or jobs read or write`,
        ),
      );
    } else if (p.action !== undefined && (typeof p.action !== 'string' || !p.action)) {
      out.push(
        err('MANIFEST_BAD_ACTION', `action "${a.name}": "permission.action" must be a name`),
      );
    }
    for (const job of Array.isArray(a.enqueues) ? a.enqueues : []) {
      if (!jobs.some((j) => j.name === job)) {
        out.push(
          err('MANIFEST_BAD_ACTION', `action "${a.name}" enqueues "${job}", which is not in jobs`),
        );
      }
    }
    // ADR 0014: `<extension>.<action>`, of a required dependency.
    // An optional dependency counts: when it is absent the call answers 404, as its route would.
    const deps = [obj.dependencies, obj.optionalDependencies].flatMap((d) =>
      Array.isArray(d) ? (d as { name?: unknown }[]) : [],
    );
    for (const call of Array.isArray(a.calls) ? a.calls : []) {
      const dot = typeof call === 'string' ? call.lastIndexOf('.') : -1;
      if (dot < 1 || !/^[a-z][a-zA-Z0-9]*$/.test((call as string).slice(dot + 1))) {
        out.push(
          err(
            'MANIFEST_BAD_ACTION',
            `action "${a.name}" calls "${call}", which is not "<extension>.<action>"`,
          ),
        );
      } else if (!deps.some((d) => d?.name === (call as string).slice(0, dot))) {
        out.push(
          err(
            'MANIFEST_BAD_ACTION',
            `action "${a.name}" calls "${call}", but "${(call as string).slice(0, dot)}" is not in dependencies or optionalDependencies`,
          ),
        );
      }
    }
  }
  // One binding per slot name serves every job: so is its kind.
  const slotKinds = new Map<string, string>();
  for (const j of jobs) {
    // ADR 0018: a route that enqueues it is one the manifest declares public.
    for (const route of Array.isArray(j.fromPublicRoutes) ? j.fromPublicRoutes : []) {
      if (typeof route === 'string' && route.includes('*')) {
        out.push(
          err(
            'MANIFEST_BAD_JOB',
            `job "${j.name}" names "${route}" in fromPublicRoutes; name one route, without "*"`,
          ),
        );
      } else if (!publicPaths.includes(route)) {
        out.push(
          err(
            'MANIFEST_BAD_JOB',
            `job "${j.name}" names "${route}" in fromPublicRoutes, which is not a publicRoutes entry`,
          ),
        );
      }
    }
    const r = j.retry;
    const limit = isObject(r) ? r.limit : undefined;
    if (
      r !== undefined &&
      (!isObject(r) ||
        (limit !== undefined &&
          !(Number.isInteger(limit) && (limit as number) >= 0 && (limit as number) <= 10)) ||
        (r.backoff !== undefined && typeof r.backoff !== 'boolean'))
    ) {
      out.push(
        err('MANIFEST_BAD_JOB', `job "${j.name}": "retry" is { limit: 0-10, backoff: boolean }`),
      );
    }
    // ADR 0022: the ceilings of a run in the job runner.
    const int = (v: unknown, min: number, max: number) =>
      v === undefined || (Number.isInteger(v) && (v as number) >= min && (v as number) <= max);
    if (!int(j.memoryMb, 32, 512)) {
      out.push(err('MANIFEST_BAD_JOB', `job "${j.name}": "memoryMb" is an integer, 32-512`));
    }
    const egress = j.egress;
    const egressOk =
      egress === undefined ||
      (Array.isArray(egress) && egress.every((e) => typeof e === 'string' && isEgressEntry(e)));
    if (!egressOk) {
      out.push(
        err(
          'MANIFEST_BAD_JOB',
          `job "${j.name}": "egress" lists lower-case host names or host:port, no scheme, path or wildcard`,
        ),
      );
    }
    // ADR 0026: slots an operator binds; the manifest names only the slot. An
    // entry is a name (an HTTP slot) or { name, kind: "http" | "tcp" }.
    const slots = j.egressSlots;
    const slotName = (s: unknown): string | null => {
      if (typeof s === 'string') return s;
      if (s === null || typeof s !== 'object' || Array.isArray(s)) return null;
      const o = s as Record<string, unknown>;
      const keysOk = Object.keys(o).every((k) => k === 'name' || k === 'kind');
      const kindOk = o.kind === undefined || o.kind === 'http' || o.kind === 'tcp';
      return keysOk && kindOk && typeof o.name === 'string' ? o.name : null;
    };
    const names = Array.isArray(slots) ? slots.map(slotName) : [];
    const slotsOk =
      slots === undefined ||
      (Array.isArray(slots) &&
        new Set(names).size === names.length &&
        names.every((n) => n !== null && /^[a-z][a-z0-9_]*$/.test(n)));
    if (!slotsOk) {
      out.push(
        err(
          'MANIFEST_BAD_JOB',
          `job "${j.name}": "egressSlots" lists distinct slots, each a name [a-z][a-z0-9_]* or { name, kind: "http" | "tcp" }`,
        ),
      );
    } else {
      for (const s of (slots ?? []) as unknown[]) {
        const name = slotName(s)!;
        const kind = typeof s === 'string' ? 'http' : ((s as { kind?: string }).kind ?? 'http');
        const seen = slotKinds.get(name);
        if (seen !== undefined && seen !== kind) {
          out.push(
            err(
              'MANIFEST_BAD_JOB',
              `job "${j.name}": slot "${name}" is declared both "${seen}" and "${kind}"`,
            ),
          );
        }
        slotKinds.set(name, kind);
      }
    }
    // ADR 0048 d1: a clock that enqueues the job, five cron fields in UTC, as the engine reads them.
    if (j.schedule !== undefined) {
      if (typeof j.schedule !== 'string' || !cronFires(j.schedule)) {
        out.push(
          err(
            'MANIFEST_BAD_JOB',
            `job "${j.name}": schedule "${String(j.schedule)}" is not a five-field cron expression that fires (minute hour day-of-month month day-of-week; *, n, a-b, a,b and /step; in UTC)`,
          ),
        );
      } else if (!(Array.isArray(obj.permissions) && obj.permissions.includes('data:system'))) {
        out.push(
          err(
            'MANIFEST_BAD_JOB',
            `job "${j.name}": a scheduled job runs with no caller, which needs the data:system capability`,
          ),
        );
      } else if (compileInput(j.input)?.safeParse({}).success === false) {
        out.push(
          err(
            'MANIFEST_BAD_JOB',
            `job "${j.name}": a scheduled job is enqueued with input {}, which its input schema must accept`,
          ),
        );
      }
    }
    // ADR 0093: the clock runs the job for each person who created rows of this collection.
    if (j.scheduleFor !== undefined) {
      const lists = (v: unknown) => Array.isArray(v) && v.includes(j.scheduleFor);
      const why =
        j.schedule === undefined
          ? 'needs a schedule'
          : !lists(obj.collections)
            ? `names "${String(j.scheduleFor)}", which is not one of the extension's collections`
            : !lists(j.reads)
              ? `names "${String(j.scheduleFor)}", which the job does not list in reads`
              : null;
      if (why) out.push(err('MANIFEST_BAD_JOB', `job "${j.name}": scheduleFor ${why}`));
    }
    // ADR 0092: it sends mail through the engine, behind its own capability.
    if (j.mail !== undefined && typeof j.mail !== 'boolean') {
      out.push(err('MANIFEST_BAD_JOB', `job "${j.name}": "mail" is true or false`));
    } else if (
      j.mail &&
      !(Array.isArray(obj.permissions) && obj.permissions.includes('mail:send'))
    ) {
      out.push(
        err(
          'MANIFEST_BAD_JOB',
          `job "${j.name}": a job that sends mail needs the mail:send capability`,
        ),
      );
    }
    const long =
      j.mail === true ||
      (Array.isArray(egress) && egress.length > 0) ||
      (Array.isArray(slots) && slots.length > 0);
    if (!int(j.timeoutSeconds, 1, long ? 900 : 60)) {
      out.push(
        err(
          'MANIFEST_BAD_JOB',
          `job "${j.name}": "timeoutSeconds" is an integer, 1-${long ? 900 : 60} (above 60 needs egress or mail)`,
        ),
      );
    }
  }

  // v2 entry 7: keyed by a path, an approved header reached every method on it.
  if (obj.forwardCredentials !== undefined) {
    out.push(
      err(
        'MANIFEST_BAD_FORWARD_CREDENTIALS',
        '"forwardCredentials" moved onto the declared route: routes[].forwardCredentials',
      ),
    );
  }

  if (typeof obj.category === 'string' && !KNOWN_CATEGORIES.has(obj.category)) {
    // A true warning — categories are open-ended in practice (e.g. the RO
    // compliance set uses "compliance/ro"). Surfaced so authors notice typos
    // like "finanace", but it must NOT fail validation.
    out.push(
      warn(
        'MANIFEST_UNKNOWN_CATEGORY',
        `category "${obj.category}" isn't in the known set — typo? Known: ${[...KNOWN_CATEGORIES].sort().join(', ')}`,
      ),
    );
  }

  return out;
}

// ─── peerDependencies allow-list ───────────────────────────────────────────

export interface PeerDepsValidationInput {
  /** From manifest.json: `{ "lodash": "^4.0.0", ... }` (or undefined). */
  peerDependencies: Record<string, string> | undefined;
  /** The platform allow-list (caller supplies it — see peer-deps-allowlist.ts). */
  allowedPackages: ReadonlySet<string>;
}

export function validatePeerDependencies(input: PeerDepsValidationInput): ValidationError[] {
  const out: ValidationError[] = [];
  const deps = input.peerDependencies ?? {};
  for (const [pkg, version] of Object.entries(deps)) {
    if (typeof version !== 'string') {
      out.push(
        err(
          'PEERDEP_BAD_VERSION',
          `peerDependency "${pkg}" version must be a string, got ${typeof version}`,
        ),
      );
      continue;
    }
    if (!SAFE_PACKAGE_NAME.test(pkg)) {
      out.push(
        err(
          'PEERDEP_UNSAFE_NAME',
          `peerDependency "${pkg}" uses an unsupported name format (file:, git:, etc. are forbidden)`,
        ),
      );
      continue;
    }
    if (!SAFE_VERSION_RANGE.test(version)) {
      out.push(
        err(
          'PEERDEP_UNSAFE_VERSION',
          `peerDependency "${pkg}" version range "${version}" is not a plain semver range`,
        ),
      );
      continue;
    }
    if (!input.allowedPackages.has(pkg)) {
      out.push(
        err(
          'PEERDEP_NOT_ALLOWED',
          `peerDependency "${pkg}" is not on the platform allow-list — open a PR to peer-deps-allowlist.ts to request inclusion`,
        ),
      );
    }
  }
  return out;
}

// ─── Migrations ────────────────────────────────────────────────────────────

export interface MigrationsValidationInput {
  /** Pairs of (filename, sql contents). Filename is just for diagnostics. */
  files: Array<{ filename: string; sql: string }>;
  /** When `true`, every migration with destructive DDL must have a -- DOWN section. */
  requireDownForDestructive?: boolean;
}

/**
 * Detect "destructive" DDL statements in an UP section. Heuristic — we want
 * to catch the easy cases (DROP TABLE, DROP COLUMN, ALTER COLUMN ... DROP)
 * without false positives on benign DROP IF EXISTS in DOWN sections (which
 * we don't scan).
 */
function hasDestructiveDdl(upSql: string): boolean {
  // Strip strings and comments-light: this is a heuristic; full SQL parsing
  // is overkill for a pre-publish lint. Only DATA-destructive ops count —
  // DROP TABLE / DROP COLUMN lose rows. `ALTER COLUMN ... DROP NOT NULL` and
  // `DROP DEFAULT` only relax a constraint / remove a default and lose no data,
  // so they do NOT require a -- DOWN (they were false positives on legit
  // forward migrations that make a column nullable).
  const s = upSql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  if (/\bDROP\s+TABLE\b/i.test(s)) return true;
  if (/\bDROP\s+COLUMN\b/i.test(s)) return true;
  return false;
}

/**
 * Columns that record WHO did something, declared as uuid.
 *
 * `"user".id` is a 32-character nanoid, not a uuid. A column named `created_by`
 * or `checked_by` reads like a foreign key to a table whose primary key happens
 * to be one, so eleven of them were declared UUID across this codebase and
 * Postgres answered 22P02 to every write. Creating a document, creating a
 * purchase order, ticking an item off a checklist — none of them ever worked on
 * any installation.
 *
 * Caught here rather than explained in a guide because an extension author has
 * no way to know this. It is a property of the host's user table, it fails only
 * at runtime, and the error names the type rather than the cause.
 */
function userRefUuidColumns(upSql: string): string[] {
  const s = upSql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const found = new Set<string>();

  // `foo_by  UUID` in a CREATE TABLE body, or an ADD COLUMN of the same shape.
  for (const m of s.matchAll(/(\b[a-z_][a-z0-9_]*_by)\s+UUID\b/gi)) {
    found.add(m[1].toLowerCase());
  }
  // `ALTER COLUMN foo_by TYPE UUID` — the same mistake, made later.
  for (const m of s.matchAll(/ALTER\s+COLUMN\s+(\b[a-z_][a-z0-9_]*_by)\s+TYPE\s+UUID\b/gi)) {
    found.add(m[1].toLowerCase());
  }
  return [...found];
}

/** `ALTER COLUMN foo_by TYPE TEXT` — a later migration putting one right. */
function userRefFixedColumns(upSql: string): string[] {
  const s = upSql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  return [
    ...new Set(
      [...s.matchAll(/ALTER\s+COLUMN\s+(\b[a-z_][a-z0-9_]*_by)\s+TYPE\s+TEXT\b/gi)].map((m) =>
        m[1].toLowerCase(),
      ),
    ),
  ];
}

/**
 * Unique keys over a natural column that leave out `tenant_id`.
 *
 * Sixty of these predated multi-tenancy here. The effect is that the SECOND
 * company on a shared instance is refused a value the first one took — its own
 * invoice number, its own product code, its own fiscal year — and because
 * row-level security hides the conflicting row, it is shown a database error
 * about something it cannot see and cannot resolve.
 *
 * Only flags keys made of plain names. Deliberately silent about:
 *   - `id` alone, since a uuid is unique everywhere already;
 *   - anything with `token`, `hash` or `secret` in it, which MUST collide across
 *     the whole instance — that is the point of them;
 *   - keys made of `*_id` columns, because a uuid parent already belongs to one
 *     company, so the child cannot straddle two.
 */
/** Top-level items of every `CREATE TABLE ... ( … )` body in `sql`. */
function createTableColumnDefs(sql: string): string[] {
  const out: string[] = [];
  const re = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[^(]*\(/gi;
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: standard regex loop
  while ((m = re.exec(sql)) !== null) {
    let depth = 1;
    let item = '';
    let i = m.index + m[0].length;
    for (; i < sql.length && depth > 0; i++) {
      const ch = sql[i];
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) break;
      }
      if (depth === 1 && ch === ',') {
        out.push(item);
        item = '';
        continue;
      }
      item += ch;
    }
    out.push(item);
    re.lastIndex = i;
  }
  return out;
}

/** Column names carrying an inline `UNIQUE` constraint. */
function columnLevelUniqueColumns(sql: string): string[] {
  const out: string[] = [];
  for (const def of createTableColumnDefs(sql)) {
    const t = def.trim();
    // Strip string literals first: `CHECK (rule_type IN ('unique', …))` is a
    // column whose ALLOWED VALUES include the word, not a unique constraint.
    const bare = t.replace(/'(?:[^']|'')*'/g, "''");
    if (!/\bUNIQUE\b(?!\s*\()/i.test(bare)) continue;
    const name = /^([a-z_][a-z0-9_]*)\s+\S/i.exec(t)?.[1];
    if (!name) continue;
    if (/^(?:primary|unique|constraint|foreign|check|exclude|like)$/i.test(name)) continue;
    out.push(name);
  }
  return out;
}

/**
 * The SQL that runs: comments become a space and every string literal `''`, in
 * one left-to-right pass. Chained regexes get the order wrong (`'--'` opens a
 * "comment", a quote inside a block comment a "string") and miss `E'\''`, so a quoted `DROP COLUMN tenant_id` read as a real one.
 * Quoted identifiers stay; a `$$…$$` body is scanned on its own (`DO $$ … $$` runs).
 */
// PostgreSQL's dolq_start / dolq_cont: ASCII letters, `_`, digits after the
// first, and any non-ASCII character.
const DOLLAR_TAG = /^\$(?:[A-Za-z_\u0080-\u{10FFFF}][A-Za-z0-9_\u0080-\u{10FFFF}]*)?\$/u;

function sqlCode(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const dollar = c === '$' && !/[\w$]/.test(sql[i - 1] ?? '') && DOLLAR_TAG.exec(sql.slice(i));
    if (dollar) {
      // A `$$…$$` body may run (`DO $$ … $$`), so it is scanned on its own: a
      // quote or `--` inside it must not swallow the SQL around it.
      const tag = dollar[0];
      const end = sql.indexOf(tag, i + tag.length);
      const stop = end < 0 ? sql.length : end;
      out += ` ${sqlCode(sql.slice(i + tag.length, stop))} `;
      i = end < 0 ? sql.length : end + tag.length;
    } else if (sql.startsWith('--', i)) {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? sql.length : end;
      out += ' ';
    } else if (sql.startsWith('/*', i)) {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql.startsWith('/*', i)) {
          depth++;
          i += 2;
        } else if (sql.startsWith('*/', i)) {
          depth--;
          i += 2;
        } else i++;
      }
      out += ' ';
    } else if (
      c === "'" ||
      ((c === 'E' || c === 'e') && sql[i + 1] === "'" && !/\w/.test(sql[i - 1] ?? ''))
    ) {
      const escapes = c !== "'";
      i += escapes ? 2 : 1;
      while (i < sql.length) {
        if (escapes && sql[i] === '\\') i += 2;
        else if (sql[i] === "'" && sql[i + 1] === "'") i += 2;
        else if (sql[i] === "'") break;
        else i++;
      }
      i++;
      out += "''";
    } else if (c === '"') {
      const end = sql.indexOf('"', i + 1);
      const stop = end < 0 ? sql.length : end + 1;
      out += sql.slice(i, stop);
      i = stop;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** A key's columns, and its table where the statement names it (`CREATE UNIQUE INDEX … ON t`). */
type KeyColumns = string[] & { table?: string };

function keyColumnSets(upSql: string): KeyColumns[] {
  const s = sqlCode(upSql);
  const sets: KeyColumns[] = [];
  const add = (cols: string, table?: string) => {
    const key: KeyColumns = cols
      .split(',')
      .map((c) => c.trim().replace(/["`]/g, '').toLowerCase())
      .filter(Boolean);
    if (table) key.table = bareTable(table);
    sets.push(key);
  };
  for (const m of s.matchAll(/\bUNIQUE\s*\(([^)]+)\)/gi)) add(m[1]);
  for (const m of s.matchAll(/\bPRIMARY\s+KEY\s*\(([^)]+)\)/gi)) add(m[1]);
  for (const m of s.matchAll(
    /CREATE\s+UNIQUE\s+INDEX[^(]*?\bON\s+(?:ONLY\s+)?([\w."]+)[^(]*\(([^)]+)\)/gi,
  ))
    add(m[2], m[1]);
  // Column-level `sku TEXT NOT NULL UNIQUE` — the same constraint, written
  // inline. Fifty-eight of these are in the shipped extensions and every one was
  // invisible here, because the three patterns above all require a parenthesised
  // column list. A `UNIQUE` with no `(` after it is a column constraint, and the
  // column is the name the definition opens with.
  for (const col of columnLevelUniqueColumns(s)) add(col);
  for (const m of s.matchAll(
    /\bADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z_][a-z0-9_]*)[^,;\n]*?\bUNIQUE\b(?!\s*\()/gi,
  ))
    add(m[1]);
  return sets;
}

const bareTable = (t: string) => t.replace(/"/g, '').split('.').pop()!.toLowerCase();

/**
 * `tenant_id` added to or dropped from a table, in statement order. A table
 * whose last word is a drop has left tenancy on purpose (`developer/validation`
 * 004): a key on it is instance-wide and needs no tenant column.
 */
function tenantColumnChanges(upSql: string): Array<[table: string, dropped: boolean]> {
  // A drop that is commented out or quoted (`COMMENT ON TABLE … IS '… DROP
  // COLUMN tenant_id'`) takes nothing out of tenancy.
  const s = sqlCode(upSql);
  const out: Array<[string, boolean]> = [];
  for (const m of s.matchAll(
    /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([\w."]+)\s[^;]*?\b(ADD|DROP)\s+COLUMN\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?"?tenant_id"?\b/gi,
  ))
    out.push([bareTable(m[1]), m[2].toUpperCase() === 'DROP']);
  return out;
}

/** Narrow: a key over plain names with no `tenant_id`. Returns the joined columns. */
function narrowKey(parts: string[]): string | null {
  if (parts.length === 0) return null;
  if (parts.includes('tenant_id')) return null;
  if (parts.length === 1 && parts[0] === 'id') return null;
  if (parts.some((p) => /token|hash|secret/.test(p))) return null;
  // ANY `*_id` in the key is enough. It references a row that already belongs to
  // one company, so the key cannot straddle two — `(fiscal_year_id, account_id,
  // month)` and `(product_id, warehouse_id, batch_number)` are correctly scoped
  // without naming the tenant. Requiring EVERY part to be an id was too strict
  // and flagged sixteen keys that a hand review had already accepted.
  if (parts.some((p) => /_id$/.test(p))) return null;
  // Sorted, so a later migration that re-adds the key with its columns in a
  // different order still counts as the fix for this one.
  return [...parts].sort().join(', ');
}

/** Wide: the same key WITH `tenant_id`, which is a later migration fixing it. */
function widenedKey(parts: string[]): string | null {
  if (!parts.includes('tenant_id')) return null;
  const rest = parts.filter((p) => p !== 'tenant_id').sort();
  return rest.length > 0 ? rest.join(', ') : null;
}

export function validateMigrations(input: MigrationsValidationInput): ValidationError[] {
  const out: ValidationError[] = [];

  // Accumulated across every file, because a migration set is a sequence and the
  // only thing that matters is where it ends up.
  const narrowKeys: Array<{ cols: string; table?: string; filename: string }> = [];
  const untenanted = new Set<string>();
  const widened = new Set<string>();
  const uuidRefs: Array<{ column: string; filename: string }> = [];
  const fixedRefs = new Set<string>();

  for (const file of input.files) {
    if (file.sql.trim() === '') {
      out.push(err('MIGRATION_EMPTY', 'migration file is empty', file.filename));
      continue;
    }
    let parsed: ReturnType<typeof parseMigrationSql>;
    try {
      parsed = parseMigrationSql(file.sql);
    } catch (e) {
      out.push(
        err('MIGRATION_PARSE', `could not parse migration: ${(e as Error).message}`, file.filename),
      );
      continue;
    }
    if (parsed.up.trim() === '') {
      out.push(
        err(
          'MIGRATION_NO_UP',
          'migration has no UP section (everything before -- DOWN)',
          file.filename,
        ),
      );
      continue;
    }
    if (input.requireDownForDestructive && hasDestructiveDdl(parsed.up) && !parsed.down) {
      out.push(
        err(
          'MIGRATION_DESTRUCTIVE_NO_DOWN',
          'migration contains destructive DDL (DROP TABLE/COLUMN or ALTER ... DROP) but has no "-- DOWN" section. Add one so uninstall --purgeData can roll back.',
          file.filename,
        ),
      );
    }

    // Schema shape is judged on the END STATE, below, not file by file: an
    // extension that declared a column wrong in 001 and put it right in 006 is
    // correct, and complaining about 001 would only teach people to edit
    // history.
    for (const key of keyColumnSets(parsed.up)) {
      const cols = narrowKey(key);
      if (cols !== null) narrowKeys.push({ cols, table: key.table, filename: file.filename });
    }
    for (const [table, dropped] of tenantColumnChanges(parsed.up)) {
      if (dropped) untenanted.add(table);
      else untenanted.delete(table);
    }
    for (const parts of keyColumnSets(parsed.up)) {
      const wide = widenedKey(parts);
      if (wide) widened.add(wide);
    }
    uuidRefs.push(
      ...userRefUuidColumns(parsed.up).map((column) => ({ column, filename: file.filename })),
    );
    for (const column of userRefFixedColumns(parsed.up)) fixedRefs.add(column);
  }

  for (const { column, filename } of uuidRefs) {
    if (fixedRefs.has(column)) continue;
    out.push(
      err(
        'SCHEMA_USER_REF_UUID',
        `"${column}" is declared UUID and its name says it records a user. ` +
          '`"user".id` is a 32-character nanoid, so Postgres rejects every write with ' +
          '22P02 "invalid input syntax for type uuid" — the route then fails for ' +
          'everybody, always, with an error naming the type rather than the cause. ' +
          'Declare it TEXT.',
        filename,
      ),
    );
  }

  for (const { cols, table, filename } of narrowKeys) {
    if (widened.has(cols) || (table && untenanted.has(table))) continue;
    out.push(
      err(
        'SCHEMA_UNIQUE_WITHOUT_TENANT',
        `UNIQUE (${cols}) leaves out tenant_id. Several companies share one ` +
          'instance, so the second one to use a value is refused it — its own invoice ' +
          'number, its own product code, its own fiscal year — and row-level security ' +
          'hides the conflicting row, so it is shown a database error about something ' +
          `it cannot see and cannot resolve. Use UNIQUE (tenant_id, ${cols}) unless ` +
          'the value must be unique across the whole instance, as a token or a hash is.',
        filename,
      ),
    );
  }
  return out;
}

// ─── File presence ─────────────────────────────────────────────────────────

export interface FilePresenceInput {
  /** Mapping of relative path → existence boolean. Caller does the disk hit. */
  paths: Record<string, boolean>;
  /** Paths that MUST exist. */
  required: string[];
}

export function validateFilePresence(input: FilePresenceInput): ValidationError[] {
  const out: ValidationError[] = [];
  for (const p of input.required) {
    if (!input.paths[p]) {
      out.push(err('FILE_MISSING', `required file is missing`, p));
    }
  }
  return out;
}

// ─── Bundle size quotas ────────────────────────────────────────────────────

export interface BundleSizeInput {
  /** Size of the extension folder (excluding node_modules), in bytes. */
  bundleBytes: number;
  /** Override the default cap (50 MB). */
  bundleSizeKbMax?: number;
}

const DEFAULT_BUNDLE_KB_MAX = 50_000;

export function validateBundleSize(input: BundleSizeInput): ValidationError[] {
  const cap = input.bundleSizeKbMax ?? DEFAULT_BUNDLE_KB_MAX;
  const observedKb = Math.ceil(input.bundleBytes / 1024);
  if (observedKb > cap) {
    return [
      err(
        'BUNDLE_TOO_LARGE',
        `extension bundle is ${observedKb} KB; quota is ${cap} KB. Reduce the bundle or raise the quota in manifest.quotas.bundleSizeKbMax.`,
      ),
    ];
  }
  return [];
}

// ─── SDUI declarative pages: endpoint contract ─────────────────────────────
//
// Catches the class of bug that shipped silently in beta.11: a declarative
// schema whose `dataSource`/`endpoint` points at a route the extension does NOT
// serve (wrong path → empty table / 404), or at a foreign endpoint outside the
// extension's own `/ext/<name>/` namespace (security). The response-key check
// (`dataPath`) needs the live response, so nothing here does it.

/** Read-only core endpoints a schema is legitimately allowed to call (relation
 * pickers etc.). Keep this list tiny and read-only. */
export const SDUI_SHARED_READ_ALLOWLIST: ReadonlySet<string> = new Set([
  '/api/collections',
  '/api/views',
]);

/** `/api/data/<collection>` or `/api/data/<collection>/<id>`; the id a token, a
 * param or a plain key, never a dot segment. Group 1 is the collection. */
const SDUI_DATA_ENDPOINT =
  /^\/api\/data\/([a-z][a-z0-9_]*)(?:\/(?:\{[^{}/]+\}|:[A-Za-z_]\w*|[A-Za-z0-9_-]+))?$/;

/** Collapse `{token}` and `:param` path segments so a schema endpoint
 * (`/periods/{id}/generate`) matches an engine route (`/periods/:id/generate`). */
function normalizeRoute(p: string): string {
  return (
    p
      .split('?')[0]
      .replace(/\{[^}]+\}/g, '*')
      .replace(/:[^/]+/g, '*')
      .replace(/\/+$/, '') || '/'
  );
}

/**
 * Schema keys whose value is user-visible text.
 *
 * The host renders these through `t()`, which looks the string up in the
 * message bundle and falls back to the literal. That fallback is why a typo is
 * invisible at runtime: the user simply sees `auth.saml.ui.begin_certificate`
 * rendered as a placeholder. Catching it here is the only place it is cheap.
 */
export const SDUI_I18N_SLOTS: readonly string[] = [
  'title',
  'subtitle',
  'label',
  'placeholder',
  'note',
  'confirm',
  'description',
  'emptyText',
  'emptyTitle',
  'hint',
];

/** Tokens that read the same in every locale we ship. */
const I18N_UNIVERSAL = new Set([
  'API',
  'JSON',
  'NDJSON',
  'CSV',
  'SQL',
  'URL',
  'UUID',
  'ID',
  'HTTP',
  'HTTPS',
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'Zveltio',
  'OK',
  'UTC',
  'AI',
  'SDK',
  'CLI',
  'RLS',
  'DB',
  'PDF',
  'XML',
  'YAML',
]);

/**
 * Third-party product names an integration has to name literally.
 *
 * A validator cannot tell `Notion` from `Furniture` — both are one capitalised
 * word — so the judgement has to be written down. Translating a vendor's name
 * would be wrong in every locale, and warning about it teaches authors to
 * ignore the warning. Extend deliberately, one product at a time.
 */
const I18N_PRODUCT_NAMES = new Set([
  'HubSpot',
  'Notion',
  'Airtable',
  'Okta',
  'Entra ID',
  'Slack',
  'Stripe',
  'Salesforce',
  'ANAF',
]);

/** A string built only from product names and separators, e.g. "Entra ID / Okta". */
function isProductNameList(s: string): boolean {
  const parts = s
    .split(/[/,·|]/)
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length > 0 && parts.every((p) => I18N_PRODUCT_NAMES.has(p));
}

/** Dotted lowercase identifier — the shape every message key in this project has. */
function looksLikeMessageKey(s: string): boolean {
  return /^[a-z][a-z0-9]*(\.[a-z0-9_]+)+$/i.test(s);
}

/**
 * Prose a user would read, as opposed to a token, an identifier or a code
 * sample. Deliberately the same judgement the Studio's own i18n gate makes —
 * flagging `CSV` or `status=active` would train authors to ignore the warning.
 */
function looksTranslatable(s: string): boolean {
  const t = s.trim();
  if (t.length < 3) return false;
  if (I18N_UNIVERSAL.has(t)) return false;
  if (isProductNameList(t)) return false;
  if (!/[a-z]{2}/.test(t)) return false;
  if (/^[a-z0-9_.\-/]+$/.test(t)) return false; // identifier or path
  if (/^[a-z0-9_]+=/.test(t)) return false; // filter/code sample, e.g. status=active
  if (t.startsWith('http')) return false;
  return /^[A-Z]/.test(t) || t.split(/\s+/).length > 1;
}

/** Recursively collect every user-visible string with the slot it came from. */
function collectI18nStrings(node: unknown, acc: Array<{ slot: string; value: string }>): void {
  if (Array.isArray(node)) {
    for (const x of node) collectI18nStrings(x, acc);
    return;
  }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (SDUI_I18N_SLOTS.includes(k) && typeof v === 'string' && v)
        acc.push({ slot: k, value: v });
      else collectI18nStrings(v, acc);
    }
  }
}

/** Recursively collect every `dataSource` / `endpoint` / `saveEndpoint` string. */
function collectEndpoints(node: unknown, acc: string[]): void {
  if (Array.isArray(node)) {
    for (const x of node) collectEndpoints(x, acc);
    return;
  }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (
        (k === 'dataSource' ||
          k === 'endpoint' ||
          k === 'saveEndpoint' ||
          k === 'catalogDataSource' ||
          k === 'loadEndpoint') &&
        typeof v === 'string'
      )
        acc.push(v);
      else collectEndpoints(v, acc);
    }
  }
}

export interface SduiValidationInput {
  /** Parsed schema JSON (a PageSchema or SettingsSchema). */
  schema: unknown;
  /** Owning extension name, e.g. `finance/invoicing`. */
  extName: string;
  /** Route paths the extension's engine actually serves, relative to its mount
   * (e.g. `['/invoices', '/invoices/:id/pay']`). The CLI extracts these from
   * `engine/**` source; pass `undefined` to skip the path-existence check
   * (foreign-namespace check still runs). */
  providedRoutes?: string[];
  /** Extension names this one declares as dependencies (manifest.dependencies).
   * A schema may read a dependency's `/ext/<dep>/` routes (relation pickers),
   * which is otherwise treated as foreign. */
  dependencies?: string[];
  /** The collections this extension and its dependencies declare (manifest
   * `collections`, ADR 0012): a schema may name `/api/data/<collection>` and
   * `/api/data/<collection>/<id>` for these, and for no other collection. */
  collections?: string[];
  /** Message keys this schema may resolve against: the extension's own
   * `studio/messages/en.json` keys, unioned with `SHARED_MESSAGE_KEYS`.
   * Omit to skip the i18n checks (endpoint checks still run). */
  messageKeys?: Iterable<string>;
  /** For diagnostics. */
  file?: string;
}

export function validateSduiSchema(input: SduiValidationInput): ValidationError[] {
  const out: ValidationError[] = [];
  const { schema, extName, file } = input;
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    out.push(err('SDUI_NOT_OBJECT', 'schema must be a JSON object', file));
    return out;
  }
  const s = schema as Record<string, unknown>;

  // Light structural guard (the host's validateSchema is the full one).
  if (typeof s.title !== 'string' || !s.title)
    out.push(err('SDUI_NO_TITLE', 'schema missing "title"', file));
  if (s.kind === 'settings') {
    if (typeof s.dataSource !== 'string' || typeof s.saveEndpoint !== 'string')
      out.push(err('SDUI_SETTINGS_SHAPE', 'settings schema needs dataSource + saveEndpoint', file));
  } else if (!Array.isArray(s.resources) || s.resources.length === 0) {
    out.push(err('SDUI_NO_RESOURCES', 'page schema needs a non-empty "resources" array', file));
  }

  const mount = `/ext/${extName}`;
  const depMounts = (input.dependencies ?? []).map((d) => `/ext/${d}`);
  const provided = input.providedRoutes
    ? new Set(input.providedRoutes.map(normalizeRoute))
    : undefined;
  const inMount = (bare: string, m: string) => bare === m || bare.startsWith(`${m}/`);

  const endpoints: string[] = [];
  collectEndpoints(schema, endpoints);
  for (const raw of endpoints) {
    const bare = raw.split('?')[0];
    // A browser resolves `.` and `..` before it sends the request, so
    // `/ext/dep/../../api/admin/users` is a call to `/api/admin/users`.
    if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(raw.split(/[?#]/)[0])) {
      out.push(
        err(
          'SDUI_ENDPOINT_DOT_SEGMENT',
          `endpoint "${raw}" has a "." or ".." path segment, which a browser resolves to another path. Name the route itself.`,
          file,
        ),
      );
      continue;
    }
    if (SDUI_SHARED_READ_ALLOWLIST.has(bare)) continue;
    // A dependency's namespace is allowed (relation pickers etc.).
    if (depMounts.some((m) => inMount(bare, m))) continue;
    // Its own and its dependencies' collections, through the data API, which authorizes the caller.
    const data = SDUI_DATA_ENDPOINT.exec(bare);
    if (data && (input.collections ?? []).includes(data[1])) continue;
    if (!inMount(bare, mount)) {
      out.push(
        err(
          'SDUI_ENDPOINT_FOREIGN',
          `endpoint "${raw}" is outside this extension's namespace "${mount}/" (or a declared dependency, the data API of a collection it or a dependency declares, or the shared-read allowlist). Schemas may only call their own routes.`,
          file,
        ),
      );
      continue;
    }
    if (provided) {
      const rel = normalizeRoute(bare.slice(mount.length) || '/');
      if (!isProvidedRoute(provided, rel)) {
        out.push(
          err(
            'SDUI_ENDPOINT_UNKNOWN',
            `endpoint "${raw}" resolves to "${rel}", which the engine does not serve. Provided routes: ${[...provided].sort().join(', ') || '(none found)'}.`,
            file,
          ),
        );
      }
    }
  }

  // ── i18n ─────────────────────────────────────────────────────────────────
  // A schema is data, so every user-visible string sits in a named slot and can
  // be checked exactly — no source parsing, no heuristics about what is prose.
  // That is the property hand-written pages do not have.
  if (input.messageKeys) {
    const known = new Set(input.messageKeys);
    const strings: Array<{ slot: string; value: string }> = [];
    collectI18nStrings(schema, strings);
    for (const { slot, value } of strings) {
      if (known.has(value)) continue;
      if (looksLikeMessageKey(value)) {
        out.push(
          err(
            'SDUI_I18N_KEY_MISSING',
            `${slot} "${value}" is not a known message key. The host renders an unknown key as literal text, so this reaches the user as-is. Add it to studio/messages/{locale}.json, or use a shared common.* key.`,
            file,
          ),
        );
      } else if (looksTranslatable(value)) {
        out.push(
          warn(
            'SDUI_I18N_HARDCODED',
            `${slot} "${value}" is hardcoded text, not a message key — it stays English in all nine locales. Move it to studio/messages/{locale}.json.`,
            file,
          ),
        );
      }
    }
  }
  return out;
}

/** Join a Hono mount prefix with a child path (`/query` + `/history` → `/query/history`). */
function joinRoutePath(prefix: string, child: string): string {
  if (!child || child === '/') return prefix || '/';
  const p = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  return child.startsWith('/') ? `${p}${child}` : `${p}/${child}`;
}

/** True when `rel` is listed, or falls under a `.route('/prefix')` mount recorded as `/prefix/*`. */
function isProvidedRoute(provided: Set<string>, rel: string): boolean {
  if (provided.has(rel)) return true;
  for (const p of provided) {
    if (!p.endsWith('/*')) continue;
    const base = p.slice(0, -2);
    // Never treat a root `/*` as "matches everything" — only explicit mounts.
    if (!base || base === '/') continue;
    if (rel === base || rel.startsWith(`${base}/`)) return true;
  }
  return false;
}

/** Extract route paths an extension serves from its engine source text.
 *
 * Heuristic over `.get/post/put/patch/delete('…')` and `.route('/prefix', …)`
 * mounts. Nested Hono sub-apps (e.g. `app.route('/query', aiQueryRoutes)`) used
 * to be invisible here, so schemas pointing at the real `/query/history` path
 * failed `SDUI_ENDPOINT_UNKNOWN` while a wrong bare `/history` falsely passed.
 *
 * Mounts register `/prefix` and `/prefix/*`; matching allows any path under that
 * prefix (see `isProvidedRoute`). Parsing each factory body is intentionally
 * avoided — route handlers often contain regexes/`${…}` that defeat brace
 * matching. */
export function extractEngineRoutes(engineSourceTexts: string[]): string[] {
  const routes = new Set<string>();
  const methodRe = /\.(?:get|post|put|patch|delete)\(\s*['"`]([^'"`]+)['"`]/g;
  const mountRe = /\.route\(\s*['"`]([^'"`]+)['"`]/g;
  for (const text of engineSourceTexts) {
    let m: RegExpExecArray | null;
    // biome-ignore lint/suspicious/noAssignInExpressions: standard regex loop
    while ((m = methodRe.exec(text)) !== null) {
      if (m[1].startsWith('/')) routes.add(m[1]);
    }
    // biome-ignore lint/suspicious/noAssignInExpressions: standard regex loop
    while ((m = mountRe.exec(text)) !== null) {
      const prefix = m[1];
      if (!prefix.startsWith('/')) continue;
      routes.add(prefix);
      // Root mounts (`app.route('/', sub)`) do not get a blanket `/*`.
      if (prefix !== '/') routes.add(joinRoutePath(prefix, '/*'));
    }
  }
  return [...routes];
}

// ─── Composite ─────────────────────────────────────────────────────────────

export interface ValidateExtensionInput {
  manifest: ManifestValidationInput;
  peerDeps: PeerDepsValidationInput;
  migrations: MigrationsValidationInput;
  filePresence: FilePresenceInput;
  bundleSize?: BundleSizeInput;
  /** Numbers used to fill the result's `stats` for human summaries. */
  stats: { tables: number; migrations: number };
}

export function validateExtension(input: ValidateExtensionInput): ValidationResult {
  const errors: ValidationError[] = [
    ...validateManifest(input.manifest),
    ...validatePeerDependencies(input.peerDeps),
    ...validateMigrations(input.migrations),
    ...validateFilePresence(input.filePresence),
    ...(input.bundleSize ? validateBundleSize(input.bundleSize) : []),
  ];
  return {
    // Warnings are surfaced in `errors` but do not fail validation.
    ok: errors.every((e) => e.severity === 'warning'),
    errors,
    stats: {
      tables: input.stats.tables,
      migrations: input.stats.migrations,
      peerDeps: Object.keys(input.peerDeps.peerDependencies ?? {}).length,
    },
  };
}

/** The engine's `inputSchemaIssue`: the compiled schema, or null when Zod cannot compile it. */
function compileInput(input: unknown): z.ZodType | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  try {
    return z.fromJSONSchema(input as Parameters<typeof z.fromJSONSchema>[0]);
  } catch {
    return null;
  }
}

/**
 * The engine's `parseEgress`: a host or host:port, written the way the URL
 * parser writes it back, or it could never match a request.
 */
function isEgressEntry(e: string): boolean {
  if (
    !/^(\[[0-9a-f:.]+\]|[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*)(:\d{1,5})?$/.test(
      e,
    )
  )
    return false;
  try {
    return new URL(`http://${e}`).hostname === e.replace(/:\d{1,5}$/, '');
  } catch {
    return false;
  }
}

/** One cron field as the set it matches (the engine's `parseField`), or null. */
function cronField(raw: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  for (const part of raw.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    const step = m[4] === undefined ? 1 : Number(m[4]);
    const lo = m[2] === undefined ? min : Number(m[2]);
    // A bare number with a step runs to the end of the range.
    const hi = m[3] !== undefined ? Number(m[3]) : m[2] === undefined || m[4] ? max : lo;
    if (step < 1 || lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/**
 * Five cron fields that fire within four years, as the engine's `nextCronRun`
 * reads them: day-of-month and day-of-week OR when both are restricted (do not
 * start with `*`), AND otherwise; 7 is Sunday.
 */
function cronFires(expr: string): boolean {
  const p = expr.trim().split(/\s+/);
  if (p.length !== 5) return false;
  const [minute, hour, dom, month, dow] = (
    [
      [0, 59],
      [0, 23],
      [1, 31],
      [1, 12],
      [0, 7],
    ] as const
  ).map(([lo, hi], i) => cronField(p[i]!, lo, hi));
  if (!minute || !hour || !dom || !month || !dow) return false;
  if (dow.delete(7)) dow.add(0);
  const either = !p[2]!.startsWith('*') && !p[4]!.startsWith('*');
  const day = new Date();
  for (let i = 0; i < 366 * 4; i++, day.setUTCDate(day.getUTCDate() + 1)) {
    if (!month.has(day.getUTCMonth() + 1)) continue;
    const d = dom.has(day.getUTCDate());
    const w = dow.has(day.getUTCDay());
    if (either ? d || w : d && w) return true;
  }
  return false;
}
