/**
 * Configuration that must not reach production.
 *
 * Every escape hatch in this engine was added for a good local reason — a
 * developer needs to call an extension route without a session, an operator
 * needs to bring an instance up while an auth provider is down. The failure
 * mode is not the hatch; it is the hatch that was opened during an incident at
 * 3am and never closed, in a process nobody restarts and a log nobody reads.
 *
 * So the checks live here, together, as data: one pure function that takes the
 * environment and returns what is wrong with it. A guard that can only be
 * exercised by starting a production engine against a broken configuration is a
 * guard nothing tests, which is how this codebase has produced regressions
 * before.
 */

import { sql } from 'kysely';
import { activePoolMax, type Database } from '../db/index.js';
import {
  ENGINE_PROFILES,
  type EngineProfile,
  engineProfile,
  isProduction,
  MODES,
  type Mode,
  modeOn,
} from './operational-modes.js';
import { keyList } from './security/index.js';

export interface ProductionGuardViolation {
  /** The variable at fault, so the operator can act without reading source. */
  variable: string;
  /** What is unsafe, and what to do instead. */
  message: string;
}

/**
 * The variables an install must set (DR-26 step 2; owner 2026-11-16 item 12):
 * the whole required set, in one place, checked once at boot before anything
 * else starts. Everything else the engine reads has a working default
 * (docs/platform/environment-reference.md, which lists this table).
 *
 * `production: true` entries are required only where `isProduction` holds; a
 * development box runs on localhost with in-process caches. A `<NAME>_FILE`
 * secret (lib/secret-files.ts) has already been read into `<NAME>` by then.
 */
export interface RequiredVariable {
  /** Any one of these satisfies the entry; the first is the one named. */
  names: readonly [string, ...string[]];
  production?: true;
  satisfied: (env: Record<string, string | undefined>) => boolean;
  /** Why it is required, completing "<name> is …". */
  message: (env: Record<string, string | undefined>) => string;
}

export const REQUIRED_VARIABLES: readonly RequiredVariable[] = [
  {
    names: ['DATABASE_URL'],
    satisfied: (env) => !!env.DATABASE_URL,
    message: () => 'unset. Set it to the PostgreSQL connection URL the engine runs on.',
  },
  {
    names: ['BETTER_AUTH_SECRET', 'BETTER_AUTH_SECRETS'],
    satisfied: (env) => !!(env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRETS),
    message: () =>
      'unset, and so is BETTER_AUTH_SECRETS. One of them signs sessions and seals ' +
      'pagination cursors. Generate one with `openssl rand -hex 32`.',
  },
  // BETTER_AUTH_URL unset does not fail — it rewrites.
  //
  // `baseURL` falls back to `http://localhost:${PORT}`, and everything downstream
  // is built from it: the passkey relying-party id and origin, the trusted-origin
  // list when CORS_ORIGINS is also unset, and — the one with real consequence —
  // the links Better Auth puts in the mail it sends. A password-reset e-mail then
  // carries `http://localhost:3000/...`, which reaches the person who asked for it
  // and cannot work for them. Nothing errors: the send succeeds, the link is well
  // formed, and the account stays locked out.
  {
    names: ['BETTER_AUTH_URL'],
    production: true,
    satisfied: (env) => !!env.BETTER_AUTH_URL,
    message: () =>
      'unset, so the engine builds every absolute URL from `http://localhost:<port>`. ' +
      'That is the address written into password-reset, e-mail-verification and ' +
      'magic-link mail — links that arrive well formed and cannot work — and it is ' +
      'also the passkey relying-party origin and, when CORS_ORIGINS is unset, the ' +
      'trusted-origin list. Set BETTER_AUTH_URL to the URL browsers actually use.',
  },
  // VALKEY_URL absent is not a lighter configuration — it is a set of security
  // controls degrading in silence.
  //
  // The realtime bus has a real second backend — `PgNotifyRealtimeBus` uses
  // LISTEN/NOTIFY on its own connection, crosses instances, and applies the same
  // self-echo filter. That one is a choice, not a loss.
  //
  // What IS silent: the permission and identity caches. Without Valkey,
  // `isGodUser` and `resolveUserRole` go to the database on every request, and
  // an invalidation — a demoted god, a revoked grant — reaches only the process
  // that performed it. Every other replica keeps serving the old answer until
  // its own in-process entry expires. Nothing reports that.
  //
  // Every shipped install path provisions Valkey (docker-compose depends on it
  // being healthy; both installers build it from source rather than skip it).
  // An operator who runs one process says so with ZVELTIO_SINGLE_INSTANCE=1; the
  // instances then check each other through Postgres and only the newest serves
  // (lib/runtime/single-instance.ts), so the in-process caches are correct.
  {
    names: ['VALKEY_URL', 'ZVELTIO_SINGLE_INSTANCE'],
    production: true,
    satisfied: (env) => !!env.VALKEY_URL || modeOn('ZVELTIO_SINGLE_INSTANCE', env),
    message: (env) =>
      'unset, so the engine runs with no cache. That is not a smaller install: god and ' +
      'role checks hit the database on every request, and a revoked permission reaches ' +
      'only the replica that revoked it — the invalidation is sent to a cache that is ' +
      'not there, and every other replica serves the old answer until its own in-process ' +
      'entry expires. (Realtime is fine either way: it falls back to Postgres ' +
      'LISTEN/NOTIFY, which is a documented backend, not a degradation.) ' +
      'Every shipped install path provisions Valkey — docker-compose depends on it being ' +
      'healthy, and both installers build it from source rather than skip it. ' +
      'Set VALKEY_URL. To run exactly one instance without it, set ZVELTIO_SINGLE_INSTANCE=1: ' +
      'instances then check each other through Postgres, and when a newer one starts the ' +
      'older stops serving.' +
      (env.ZVELTIO_ALLOW_NO_CACHE === '1'
        ? ' ZVELTIO_ALLOW_NO_CACHE=1 is no longer read; ZVELTIO_SINGLE_INSTANCE=1 replaces it.'
        : ''),
  },
];

/** Each required entry the environment leaves unset, in table order. */
export function missingRequired(
  env: Record<string, string | undefined>,
): ProductionGuardViolation[] {
  const production = isProduction(env);
  return REQUIRED_VARIABLES.filter((r) => (production || !r.production) && !r.satisfied(env)).map(
    (r) => ({ variable: r.names[0], message: r.message(env) }),
  );
}

/**
 * What `ZVELTIO_PROFILE=locked` lets stay on although the register lists it
 * (ADR 0068 point 5). Every other mode with a value is refused there.
 * `check:env-reference` keeps the refused set equal to the classification's
 * `weakens` set minus `NODE_ENV` and `ZVELTIO_SINGLE_INSTANCE`, so a new
 * weakening variable is refused in `locked` without anyone remembering.
 */
const LOCKED_ALLOWS = new Set([
  // A topology, the required alternative to VALKEY_URL on one machine.
  'ZVELTIO_SINGLE_INSTANCE',
  // Read by gates and the harness lane, never by a running engine.
  'ZVELTIO_ALLOW_MISSING_DB',
]);

/** The modes `locked` refuses to boot with. `NODE_ENV` (platform) is point 2's. */
export const LOCKED_REFUSED: readonly string[] = (Object.entries(MODES) as [string, Mode][])
  .filter(
    ([name, m]) =>
      m.on !== undefined &&
      (m.class === 'dated' || m.class === 'permanent') &&
      !LOCKED_ALLOWS.has(name),
  )
  .map(([name]) => name);

/**
 * The profile (ADR 0068): a known name, agreeing with `NODE_ENV` — the one
 * production switch (ADR 0058 d4) — and under `locked`, no mode on. Every
 * offending variable at once, as the required set does.
 */
export function profileViolations(
  env: Record<string, string | undefined>,
): ProductionGuardViolation[] {
  const raw = env.ZVELTIO_PROFILE?.trim();
  if (raw && !ENGINE_PROFILES.includes(raw as EngineProfile)) {
    return [
      {
        variable: 'ZVELTIO_PROFILE',
        message:
          `set to \`${raw}\`, which is not a profile. Set \`development\`, \`standard\` or ` +
          '`locked`, or unset it: it then follows NODE_ENV.',
      },
    ];
  }
  const profile = engineProfile(env);
  const nodeEnvIs = env.NODE_ENV === undefined ? 'unset' : `\`${env.NODE_ENV}\``;
  if (profile === 'development' && isProduction(env)) {
    return [
      {
        variable: 'ZVELTIO_PROFILE',
        message:
          `\`development\`, but NODE_ENV is ${nodeEnvIs}, which is production (every NODE_ENV ` +
          'but `development` and `test`, unset included). Set NODE_ENV=development on a machine ' +
          'that serves nobody, or ZVELTIO_PROFILE=standard or locked.',
      },
    ];
  }
  if (profile !== 'development' && !isProduction(env)) {
    return [
      {
        variable: 'ZVELTIO_PROFILE',
        message:
          `\`${profile}\`, but NODE_ENV is ${nodeEnvIs}, which turns the production refusals ` +
          `off. Unset NODE_ENV (or set it to \`production\`) to run ${profile}, or unset ` +
          'ZVELTIO_PROFILE to run as development.',
      },
    ];
  }
  if (profile !== 'locked') return [];
  return LOCKED_REFUSED.filter((name) =>
    (MODES[name as keyof typeof MODES] as Mode).on?.(env[name]),
  ).map((name) => ({
    variable: name,
    message:
      'on, and ZVELTIO_PROFILE=locked refuses every setting that switches a guarantee off ' +
      '(the "Escape hatches" table in docs/platform/configuration.md). Unset it, or run ' +
      'ZVELTIO_PROFILE=standard.',
  }));
}

/** Secrets this project's documentation printed as examples: anyone can read them. */
const PUBLISHED_SECRETS = new Set([
  'your-super-secret-32-char-key-here',
  'dev-secret-change-in-production-32chars',
  'your-32-char-secret-minimum',
  'CHANGE_ME_64_RANDOM_CHARACTERS',
]);
const MIN_SECRET_LENGTH = 32;

/**
 * The secret in use must be one nobody can know: it signs sessions, cache
 * entries and file addresses. A value copied from the documentation, or a short
 * one, forges all three. Only the one in use is judged, the first of
 * `BETTER_AUTH_SECRETS`: the rest are on their way out, and rotating away from a
 * bad secret needs it listed until what it sealed is written again.
 */
export function authSecretViolations(
  env: Record<string, string | undefined>,
): ProductionGuardViolation[] {
  if (!isProduction(env)) return [];
  const list = env.BETTER_AUTH_SECRETS?.trim();
  const variable = list ? 'BETTER_AUTH_SECRETS' : 'BETTER_AUTH_SECRET';
  const current = list
    ? list.split(',')[0]!.trim().replace(/^\d+:/, '')
    : env.BETTER_AUTH_SECRET?.trim();
  if (!current) return [];
  const rotate =
    'Generate one with `openssl rand -hex 32` and move to it as docs/platform/security.md ' +
    'describes (BETTER_AUTH_SECRETS), so that what this one sealed stays readable.';
  if (PUBLISHED_SECRETS.has(current)) {
    return [
      {
        variable,
        message: `an example from the documentation, which anyone can read and sign sessions with. ${rotate}`,
      },
    ];
  }
  if (current.length < MIN_SECRET_LENGTH) {
    return [
      {
        variable,
        message: `${current.length} characters long; at least ${MIN_SECRET_LENGTH} are needed. ${rotate}`,
      },
    ];
  }
  return [];
}

/** Everything that refuses a boot: the required set, the profile, then the production guard. */
export function bootConfigViolations(
  env: Record<string, string | undefined>,
): ProductionGuardViolation[] {
  return [
    ...missingRequired(env),
    ...authSecretViolations(env),
    ...profileViolations(env),
    ...productionGuardViolations(env),
  ];
}

/**
 * Check an environment for settings that disable a security control.
 *
 * Returns every violation rather than the first: an operator who has set two
 * hatches should learn that in one restart, not two.
 */
export function productionGuardViolations(
  env: Record<string, string | undefined>,
): ProductionGuardViolation[] {
  if (!isProduction(env)) return [];

  const violations: ProductionGuardViolation[] = [];

  // CORS_ORIGINS=* is not a loose setting, it is the absence of one. The
  // WebSocket origin check honours `*` explicitly (lib/security/ws-origin.ts),
  // and Better Auth's trustedOrigins is built from the same list — so a single
  // asterisk turns off both the CSRF origin check on every auth endpoint and
  // the origin check on the realtime socket, for every site on the internet.
  //
  // Unset is deliberately NOT a violation. CORS then denies by default and only
  // trustedOrigins falls back to auto-detected local origins, which is the
  // normal shape of a self-hosted intranet install; auth.ts already warns. `*`
  // is different because there is no configuration under which it is what
  // someone meant.
  const corsOrigins = (env.CORS_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  if (corsOrigins.includes('*')) {
    violations.push({
      variable: 'CORS_ORIGINS',
      message:
        'set to `*`, which disables the cross-origin checks on every auth endpoint and on the ' +
        'realtime socket. List the origins that may reach this instance instead.',
    });
  }

  // ADR 0059 decision 3: only a malformed CURRENT key refuses the boot — an
  // older entry that is not a key is skipped (keyring `keyList`), and a dropped
  // one is the operator's step after `rotate-keys`. A malformed current key used
  // to boot and fail at the first webhook create or `encrypted: true` write —
  // long after the deploy looked healthy.
  for (const keyring of ['field', 'mail'] as const) {
    const list = keyList(keyring, env);
    if (list.malformed.includes(1)) {
      violations.push({
        variable: list.source,
        message:
          `set, but its ${list.source.endsWith('S') ? 'first entry (the current key) is' : 'value is'} ` +
          `not ${keyring === 'mail' ? 'at least ' : ''}64 hex characters. Generate one with ` +
          '`openssl rand -hex 32`. (Unset is still allowed: encrypted values are then refused, ' +
          'with a warning at boot.)',
      });
    }
  }

  // ADR 0058 decision 2: production runs every edge function and flow script on
  // the extension runner (edgeTransport() ignores this). Refused by name, like
  // ZVELTIO_EXT_TRANSPORT=process for an extension, so nobody believes it works.
  if (modeOn('ZVELTIO_EDGE_TRANSPORT', env)) {
    violations.push({
      variable: 'ZVELTIO_EDGE_TRANSPORT',
      message:
        'set to `process`, which would run edge functions and flow scripts as children of the ' +
        "engine, under its uid, where they can read the engine's environment (DATABASE_URL, " +
        'BETTER_AUTH_SECRET) through /proc. Production runs them on the extension runner only; ' +
        'unset it.',
    });
  }

  return violations;
}

/**
 * Apply the checks, throwing if a required variable is unset or production is
 * misconfigured.
 *
 * Throwing rather than warning, for the same reason the RLS check throws: a
 * warning does not fail a readiness probe, so a misconfigured replica takes
 * traffic either way.
 */
export function assertBootConfig(env: Record<string, string | undefined> = process.env): void {
  const violations = bootConfigViolations(env);
  if (violations.length === 0) return;

  for (const v of violations) {
    console.error(`❌ [startup] ${v.variable} is ${v.message}`);
  }
  // Neutral wording, because not every violation is a setting that was TURNED
  // ON: `VALKEY_URL` is fatal when it is ABSENT, and "VALKEY_URL disables a
  // security control" reads as though someone set it to something harmful.
  // Once each: under `locked` a variable the production guard refuses is refused twice.
  const names = [...new Set(violations.map((v) => v.variable))];
  throw new Error(
    `Refusing to start — ${names.length === 1 ? 'this must' : 'these must'} ` +
      `be resolved first: ${names.join(', ')}.`,
  );
}

/**
 * `ZVELTIO_TENANT_ID` must name a `zv_tenants` row. An id with no row still
 * resolved every request into it: god's visible set omitted it (reads came back
 * empty, REST creates 403), no user could be a member (FK), and a write landed
 * in a tenant nobody could read. Compared as text, so a non-uuid is refused here
 * rather than failing every request with 22P02.
 */
export async function assertEnvTenantExists(
  db: Database,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const id = env.ZVELTIO_TENANT_ID;
  if (!id) return;
  const { rows } = await sql`SELECT 1 FROM zv_tenants WHERE id::text = ${id}`.execute(db);
  if (rows.length > 0) return;
  throw new Error(
    `ZVELTIO_TENANT_ID=${id} names no tenant in zv_tenants. Create that tenant, ` +
      'or unset ZVELTIO_TENANT_ID to serve the default tenant.',
  );
}

/**
 * Report the concurrency ceiling this instance is running under.
 *
 * `DB_POOL_MAX` is not a throughput knob — it is a hard ceiling on how many
 * requests can be in flight at once, because the tenant transaction pins one
 * pooled connection for the whole request. Measured on 2026-08-26 with
 * `scripts/bench-concurrency.ts` against `/api/me`: at the default of 10 the
 * curve breaks at about 20 concurrent requests and throughput falls from
 * ~690 req/s to 22 req/s; at 40 it stays flat past 80 with no errors.
 *
 * The default WAS raised to 40, as an owner decision on 2026-08-30 — see the
 * note in `db/index.ts`. It is not free: a default is inherited by every
 * install, including ones running several engines against one Postgres, so the
 * same `max_connections` now carries fewer of them (5 instead of 8, at 200).
 * That trade was made knowingly, against the measurement above.
 *
 * So this prints the arithmetic instead of hiding it: what the ceiling is, what
 * the server allows, and how much room is left. Advisory only — it never
 * refuses to start, because being wrong about the instance count must not take
 * a deployment down.
 */
export async function reportConcurrencyCeiling(db: {
  // biome-ignore lint/suspicious/noExplicitAny: minimal structural shape, avoids importing Kysely here
  executeQuery?: any;
}): Promise<void> {
  const poolMax = activePoolMax();
  try {
    const { sql } = await import('kysely');
    const res = await sql<{ max_connections: string }>`SHOW max_connections`.execute(db as never);
    const serverMax = Number(res.rows[0]?.max_connections ?? 0);
    if (!Number.isFinite(serverMax) || serverMax <= 0) return;

    // Postgres reserves superuser slots, and migrations/pg-boss/realtime each
    // want one outside the request pool. Ten is a deliberately rough allowance.
    const usable = Math.max(1, serverMax - 10);
    const instances = Math.floor(usable / poolMax);

    console.log(
      `   Concurrency ceiling: DB_POOL_MAX=${poolMax} in-flight requests per instance ` +
        `(server max_connections=${serverMax}, so ~${instances} instance(s) fit).`,
    );
    if (instances >= 4 && poolMax < 40) {
      console.log(
        `   → Room to raise it: DB_POOL_MAX=${Math.floor(usable / Math.max(1, Math.min(instances, 4)))} ` +
          `would still fit 4 instances. Verify with scripts/bench-concurrency.ts.`,
      );
    }
    if (instances < 2) {
      console.warn(
        `   ⚠ DB_POOL_MAX=${poolMax} leaves room for fewer than 2 engine instances ` +
          `against max_connections=${serverMax}. A second instance will fail with ` +
          `"sorry, too many clients already".`,
      );
    }
  } catch {
    // Diagnostics must never be the reason a boot fails.
  }
}

/**
 * Variables this engine no longer reads. Left set, they still promise the
 * behaviour they once switched on, and nothing said otherwise: an operator who
 * set one to run a third-party extension inline learned it was gone only when the
 * extension refused to load.
 */
const REMOVED_VARIABLES: Record<string, string> = {
  // ADR 0067: live tuning moved to instance settings (PUT /api/settings/:key).
  MAX_UPLOAD_BYTES: 'set the `max_upload_size_mb` setting instead',
  MAX_EXT_BODY_BYTES: 'set the `max_ext_body_size_mb` setting instead',
  QUERY_CACHE_TTL_SECONDS: 'set the `query_cache_ttl_seconds` setting instead',
  REQUEST_LOG_RETENTION_DAYS: 'set the `request_log_retention_days` setting instead',
  REQUEST_LOG_SAMPLE_RATE: 'set the `request_log_sample_rate` setting instead',
  SLOW_QUERY_THRESHOLD_MS: 'set the `slow_query_threshold_ms` setting instead',
  // Replaced by ZVELTIO_SINGLE_INSTANCE (one process only), which the VALKEY_URL refusal names.
  ZVELTIO_ALLOW_NO_CACHE: 'set VALKEY_URL, or ZVELTIO_SINGLE_INSTANCE=1 for exactly one instance',
};

/** One warning per removed variable that is still set, whatever its value. */
export function removedVariableWarnings(env: Record<string, string | undefined>): string[] {
  return Object.entries(REMOVED_VARIABLES)
    .filter(([name]) => env[name] !== undefined)
    .map(([name, why]) => `${name} is set but no longer read: ${why}. Unset it.`);
}
