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
 *   - no SQL migrations: an extension declares its collections
 *   - bundle size stays within quota
 *
 * Out of scope (deferred):
 *   - Loading the extension module to inspect its default export. Requires
 *     a Bun runtime + sandbox. CLI's `validate` cannot guarantee correctness
 *     for runtime contracts; that's what `tsc` gives
 *     you locally.
 *   - Building the Studio bundle. Too slow; pair with `zveltio extension build`
 *     which can call validate as a sub-step.
 */

import { z } from 'zod';
import { keyProblem, permissionProblem } from '../manifest/index.js';
import { MANIFEST_KEYS } from './manifest-keys.js';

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
export { PERMISSIONS, permissionProblem, REMOVED_KEYS } from '../manifest/index.js';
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
    collections: number;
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
    for (const d of list as Array<Partial<Record<'name' | 'minVersion', unknown>>>) {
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
  // The declared public routes: what a job may name.
  const publicPaths = declaredRoutes
    .filter((r) => isObject(r) && r.access === 'public')
    .map((r) => r.path);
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
  const actions = entries('actions', 'MANIFEST_BAD_ACTION');
  const collections = Array.isArray(obj.collections) ? obj.collections : [];
  for (const a of actions) {
    const p = a.permission;
    if (!isObject(p) || typeof p.resource !== 'string' || !collections.includes(p.resource)) {
      out.push(
        err(
          'MANIFEST_BAD_ACTION',
          `action "${a.name}": "permission.resource" must be one of the extension's "collections"`,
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
            `job "${j.name}" names "${route}" in fromPublicRoutes, which is not a declared public route`,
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
      const kindOk = o.kind === undefined || o.kind === 'http' || o.kind === 'tcp';
      return kindOk && typeof o.name === 'string' ? o.name : null;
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
    // ADR 0107: the jobs it may queue, never in a circle.
    for (const job of Array.isArray(j.enqueues) ? j.enqueues : []) {
      if (!jobs.some((x) => x.name === job)) {
        out.push(
          err('MANIFEST_BAD_JOB', `job "${j.name}" enqueues "${job}", which is not in jobs`),
        );
      }
    }
    if (enqueuesItself(jobs, String(j.name))) {
      out.push(
        err('MANIFEST_BAD_JOB', `job "${j.name}" enqueues itself, directly or through another job`),
      );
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

  // The pages, as the engine's manifest schema takes them (ADR 0006, ADR 0042).
  const studio = obj.studio;
  const pages = isObject(studio) ? studio.pages : undefined;
  if (
    (studio !== undefined && !isObject(studio)) ||
    (pages !== undefined && !Array.isArray(pages)) ||
    (isObject(studio) && !['string', 'undefined'].includes(typeof studio.navGroup))
  ) {
    out.push(err('MANIFEST_BAD_PAGE', '"studio" is { navGroup?: string, pages?: array }'));
  }
  (Array.isArray(pages) ? pages : []).forEach((p, i) => {
    const text = (v: unknown) => v === undefined || typeof v === 'string';
    if (
      !isObject(p) ||
      typeof p.path !== 'string' ||
      typeof p.label !== 'string' ||
      !text(p.icon) ||
      !text(p.schema)
    ) {
      out.push(
        err(
          'MANIFEST_BAD_PAGE',
          `studio.pages[${i}] needs a path and a label; icon and schema are strings`,
        ),
      );
      return;
    }
    if (
      p.home !== undefined &&
      p.home !== false &&
      !(p.home === true && p.schema && !p.path.includes(':'))
    ) {
      out.push(
        err(
          'MANIFEST_BAD_PAGE',
          `studio.pages[${i}]: "home" is true on a page with a "schema" and no ":name" in its path`,
        ),
      );
    }
    const inside =
      p.surface === 'app'
        ? p.path === `/app/${name}` || p.path.startsWith(`/app/${name}/`)
        : p.surface === undefined || (p.surface === 'console' && p.path.startsWith('/admin/'));
    if (!inside) {
      out.push(
        err(
          'MANIFEST_BAD_PAGE',
          `studio.pages[${i}]: "surface" is "console", with a path under /admin/, or "app", with one under /app/${name}`,
        ),
      );
    }
  });

  // ADR 0108: a key that was removed, or that never was one, is refused, not ignored.
  const checkKeys = (value: unknown, path: (string | number)[]) => {
    if (Array.isArray(value)) {
      value.forEach((v, i) => {
        checkKeys(v, [...path, i]);
      });
      return;
    }
    const known = MANIFEST_KEYS[path.filter((s) => typeof s === 'string').join('.')];
    if (!known || !isObject(value)) return;
    for (const [key, inner] of Object.entries(value)) {
      if (known.includes(key)) {
        checkKeys(inner, [...path, key]);
        continue;
      }
      const message = keyProblem(path, key);
      out.push(
        err(
          message.startsWith('unknown') ? 'MANIFEST_UNKNOWN_KEY' : 'MANIFEST_REMOVED_KEY',
          message,
        ),
      );
    }
  };
  checkKeys(obj, []);
  if (obj.permissions !== undefined && !Array.isArray(obj.permissions)) {
    out.push(err('MANIFEST_BAD_PERMISSION', '"permissions" must be an array of names'));
  }
  for (const p of Array.isArray(obj.permissions) ? obj.permissions : []) {
    const problem =
      typeof p === 'string' ? permissionProblem(p) : '"permissions" must be an array of names';
    if (problem) out.push(err('MANIFEST_BAD_PERMISSION', problem));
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

/**
 * An extension has no SQL (ADR 0062 d4): the engine refuses to load one with a
 * file under `engine/migrations/`.
 */
export function validateMigrations(files: string[]): ValidationError[] {
  return files.map((file) =>
    err(
      'SQL_MIGRATION',
      'an extension runs no SQL: the engine refuses to load it. Declare the collections in ' +
        'schema/collections/ and list them in the manifest.',
      file,
    ),
  );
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

// ─── Composite ─────────────────────────────────────────────────────────────

export interface ValidateExtensionInput {
  manifest: ManifestValidationInput;
  peerDeps: PeerDepsValidationInput;
  /** The `.sql` files under `engine/migrations/`, by name. */
  migrations: string[];
  filePresence: FilePresenceInput;
  bundleSize?: BundleSizeInput;
  /** Numbers used to fill the result's `stats` for human summaries. */
  stats: { collections: number };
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
      collections: input.stats.collections,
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

/** Whether the job `name` can queue itself through the jobs' `enqueues` (ADR 0107), as the engine's manifest schema reads it. */
function enqueuesItself(
  jobs: readonly { name?: unknown; enqueues?: unknown }[],
  name: string,
): boolean {
  const next = (of: unknown): unknown[] => {
    const listed = jobs.find((j) => j.name === of)?.enqueues;
    return Array.isArray(listed) ? listed : [];
  };
  const seen = new Set<unknown>();
  const todo = [...next(name)];
  for (let job = todo.pop(); job !== undefined; job = todo.pop()) {
    if (job === name) return true;
    if (!seen.has(job)) {
      seen.add(job);
      todo.push(...next(job));
    }
  }
  return false;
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
