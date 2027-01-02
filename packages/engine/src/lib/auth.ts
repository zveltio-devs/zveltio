import { isProduction, modeOn } from './operational-modes.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  getCurrentTenantTrx,
  grantMemberRole,
  onAfterCommit,
  revalidatePrincipalsEverywhere,
  runWithoutTenantTrx,
} from './tenancy/index.js';
import { type BetterAuthOptions, betterAuth } from 'better-auth';
import { kyselyAdapter } from '@better-auth/kysely-adapter';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { parseCookies } from 'better-auth/cookies';
import { bearer, twoFactor } from 'better-auth/plugins';
import { magicLink } from 'better-auth/plugins';
import { passkey } from '@better-auth/passkey';
import {
  emptyUnconfirmed,
  recoverAccount,
  refuseEnded,
  refuseReplacedPassword,
  refuseUnlessSignedIn,
  TAKES_OVER,
  takingOver,
} from './address-proof.js';
import { signInAudit } from './auth-sign-in-audit.js';
import { mailInBackground, sendAccountMail } from './account-mail.js';
import { MAIL_LANGUAGES } from './account-mail-texts.js';
import { EMAIL_CODE_SEND, emailCode, emailCodeGuard } from './email-code.js';
import { knownBrowsers } from './known-browser.js';
import { signInAttempts } from './sign-in-attempts.js';
import {
  notePasswordByMail,
  SECOND_FACTOR_FIELD,
  secondFactorMarks,
  secondFactorProof,
} from './second-factor.js';
import { Kysely, sql } from 'kysely';
import { z } from 'zod';
import { BunSqlDialect } from '../db/bun-sql-dialect.js';
import { auditLog } from './audit.js';
import { withStoredEmailLookup } from './auth-email.js';
import {
  authRequestIp,
  type SsoHookCtx,
  ssoAdmitAccountCreation,
  ssoAdmitLink,
  ssoAdmitSession,
  ssoAuditSignIn,
  ssoEnabled,
  ssoPlugin,
  withEngineSsoProviders,
} from './auth-sso.js';
import type { Database } from '../db/index.js';
import { withIdleInTransactionTimeout } from '../db/index.js';
import type { DbSchema } from '../db/schema.js';
import { _internalForTests as emailInternals, isEmailConfigured } from './email.js';
import {
  BREACHED,
  isBreachedPassword,
  MIN_PASSWORD_LENGTH,
  passwordProblem,
  readAuthSecrets,
} from './security/index.js';
import { breachedPasswordCheck } from './service-settings.js';
import { siteIdentity } from './site-identity.js';
import { readLiveSession } from './live-session.js';
import { followSessionSetting, withinSetting } from './session-expiry.js';

let _auth: ReturnType<typeof betterAuth> | null = null;

// ── Self-registration: one chokepoint instead of one per flow ───────────────
//
// The registration gate is HTTP middleware on `POST /api/auth/sign-up/*`. That
// covers exactly one way to acquire an account. Magic link found the gap first
// — it signs people in, so it is not a sign-up route, and it created users
// until `disableSignUp: true` was added. OAuth had the same shape and no such
// flag: on any instance with a social provider configured, and with
// `registration_enabled` at its default of OFF, signing in with an unknown
// Google account created one.
//
// Rather than chase each plugin, the check moves to the single thing every
// flow must do — insert a row into `user`. A `before` hook there is
// provider-agnostic and evaluated per request, so toggling the setting still
// takes effect without a restart, and a plugin added next year is covered on
// the day it ships.
//
// Two paths legitimately create users while self-registration is off: an admin
// consuming an invitation, and the CLI creating the first god user. Both run
// in-process rather than over HTTP, so they announce themselves through this
// ALS rather than by being absent from a URL pattern.
const authorizedUserCreation = new AsyncLocalStorage<true>();

/**
 * Run `fn` with permission to create a user even when self-registration is
 * disabled. For deliberate, already-authorized creation only — an admin's
 * invitation or the CLI's first-user bootstrap.
 */
export function withAuthorizedUserCreation<T>(fn: () => Promise<T>): Promise<T> {
  return authorizedUserCreation.run(true, fn);
}

// ── S4-09: scrypt → argon2id silent migration ──────────────────────────────
//
// When a legacy scrypt verification succeeds, we re-hash the password with
// argon2id and write it back to better-auth's `account` table. The next
// sign-in for the same user hits the argon2id branch and finishes faster.
//
// PASSWORD_LEGACY_SCRYPT_DEADLINE (ISO date) is a hard cut-off: after that
// date, scrypt verification is refused even on correct input. Operators
// monitor `countLegacyScryptHashes(db)` to know when it's safe to set the
// deadline — typically 90 days after the first deployment of this code.
// Default: unset, meaning "accept scrypt indefinitely".

function isLegacyScryptDeadlinePassed(): boolean {
  const deadline = process.env.PASSWORD_LEGACY_SCRYPT_DEADLINE;
  if (!deadline) return false;
  const d = new Date(deadline);
  if (Number.isNaN(d.getTime())) return false;
  return Date.now() > d.getTime();
}

/**
 * Argon2id at the OWASP minimum, 19 MiB and 2 iterations: about 30 ms a hash.
 * Bun hashes on a pool of one thread per core, so sign-ins that arrive together
 * hold that much memory per core, not per sign-in (50 at once on 4 cores:
 * 61 MiB). Lowered only by the environment, for a machine that cannot; clamped
 * so a typo doesn't make every login take 30 seconds.
 */
function argonMemoryCost(): number {
  const env = parseInt(process.env.ARGON_MEMORY_COST_KIB || '', 10);
  if (Number.isFinite(env) && env >= 1024 && env <= 1_048_576) return env;
  return 19_456;
}
function argonTimeCost(): number {
  const env = parseInt(process.env.ARGON_TIME_COST || '', 10);
  if (Number.isFinite(env) && env >= 1 && env <= 20) return env;
  return 2;
}

function argonOptions(): { algorithm: 'argon2id'; memoryCost: number; timeCost: number } {
  return { algorithm: 'argon2id', memoryCost: argonMemoryCost(), timeCost: argonTimeCost() };
}

/** Is `hash` cheaper to guess than one made today? Never true of a stronger one, imported or older. */
function weakerThanToday(hash: string): boolean {
  const cost = /^\$argon2id\$v=\d+\$m=(\d+),t=(\d+),/.exec(hash);
  if (!cost) return true;
  const memory = Number(cost[1]);
  const today = argonOptions();
  return (
    memory < today.memoryCost || (memory === today.memoryCost && Number(cost[2]) < today.timeCost)
  );
}

function hashPassword(password: string) {
  return Bun.password.hash(password, argonOptions());
}

async function verifyPassword({
  hash,
  password,
}: {
  hash: string;
  password: string;
}): Promise<boolean> {
  // PHC hashes (argon2*, bcrypt) start with '$'. An imported one (POST /api/users/import)
  // or one made at a lower cost is rehashed once it verifies; one Bun cannot parse is a wrong
  // password, not a 500.
  if (hash.startsWith('$')) {
    const ok = await Bun.password.verify(password, hash).catch(() => false);
    if (ok && weakerThanToday(hash)) {
      rehashLegacyAccountToArgon2id(_authDb, hash, password).catch((err) => {
        console.warn('[auth] Re-hash to argon2id failed (will retry on next login):', err.message);
      });
    }
    return ok;
  }
  // S4-09: legacy scrypt path. Verify, then schedule a silent
  // re-hash so the next sign-in goes through the argon2id branch.
  if (isLegacyScryptDeadlinePassed()) {
    console.warn('[auth] Refusing legacy scrypt hash — past PASSWORD_LEGACY_SCRYPT_DEADLINE.');
    return false;
  }
  // Legacy hashes: better-auth default scrypt format "salt:hexkey"
  const [salt, key] = hash.split(':');
  if (!salt || !key) return false;
  try {
    const { scryptSync, timingSafeEqual } = await import('crypto');
    const derived = scryptSync(password, salt, 64, { N: 16384, r: 16, p: 1 });
    const stored = Buffer.from(key, 'hex');
    // Constant-time like every other secret comparison here. A key of the
    // wrong length is a wrong key, and timingSafeEqual throws on one.
    if (stored.length !== derived.length || !timingSafeEqual(derived, stored)) return false;
    // Schedule re-hash — fire-and-forget so a DB error doesn't
    // block sign-in. The user is already authenticated.
    rehashLegacyAccountToArgon2id(_authDb, hash, password).catch((err) => {
      console.warn('[auth] Re-hash to argon2id failed (will retry on next login):', err.message);
    });
    return true;
  } catch {
    return false;
  }
}

/** Patched getSession wrapper — exported for unit tests. */
export function wrapGetSession<T extends (...args: never[]) => Promise<unknown>>(orig: T): T {
  return (async (...args: Parameters<T>) => {
    try {
      return await orig(...args);
    } catch (err) {
      if (isBenignGetSessionError(err)) {
        return null;
      }
      const e = err as { message?: string };
      console.error('[getSession] Unexpected error — re-throwing:', e?.message ?? err);
      throw err;
    }
  }) as T;
}

/**
 * Rewrite a successful scrypt, bcrypt or argon2i/d verification's password
 * column with a fresh argon2id hash. Lookups by the old hash value — better-auth stores
 * one row per (user, provider) in `account`, and the password is unique
 * enough (per-user salt) to identify the row.
 *
 * Fire-and-forget; failures are logged but don't fail the sign-in.
 */
async function rehashLegacyAccountToArgon2id(
  db: Database | null,
  oldHash: string,
  password: string,
): Promise<void> {
  if (!db) return;
  const row = await db
    .selectFrom('account')
    .select(['id', 'password'])
    .where('password', '=', oldHash)
    .executeTakeFirst();
  if (!row) return; // row updated already by a concurrent login? Either way: stop.

  const newHash = await Bun.password.hash(password, argonOptions());
  await db
    .updateTable('account')
    .set({ password: newHash, updatedAt: new Date() })
    .where('id', '=', row.id)
    .where('password', '=', oldHash) // optimistic: only update if still the old hash
    .execute();
}

/**
 * Count rows in `account` whose password column still uses the legacy
 * scrypt format (`salt:hexkey`). Operators run this against production to
 * decide when to set `PASSWORD_LEGACY_SCRYPT_DEADLINE`. Returns 0 means
 * "safe to enforce the deadline immediately".
 *
 * Detection: argon2id / bcrypt hashes start with `$`. scrypt rows don't.
 * NULL password (OAuth-only accounts) is excluded.
 */
/**
 * End every session belonging to `userId`, in the database AND in the cache.
 *
 * Deleting the `user` row cascades the `session` table, which looked like
 * enough — but when VALKEY_URL is set, better-auth is given a
 * `secondaryStorage` and reads sessions from THERE first. The cascade never
 * touches it, so a deleted user's cookie kept working until the entry aged out
 * of the cache. Deactivating an account is the one moment where "eventually"
 * is the wrong answer, and the recommended production setup is precisely the
 * one that has the cache.
 *
 * better-auth keeps `active-sessions-<userId>` as a list of `{ token }` and a
 * separate entry per token, so both have to go. The list is read through the
 * raw cache client rather than the adapter because the adapter is only handed
 * to better-auth; the value is double-encoded (the adapter JSON-stringifies
 * what better-auth already stringified), which is why it is parsed twice.
 *
 * Best-effort on the cache: a purge that throws must not stop an administrator
 * from deleting an account. The DB rows are removed either way, so the session
 * cannot outlive the cache TTL even in the worst case.
 */
export async function revokeAllUserSessions(
  db: Database,
  userId: string,
  /**
   * A session token to spare. Used when the reason for revoking is that the
   * user just hardened their own account — logging them out of the tab they
   * did it in would read as a failure, not as protection.
   */
  exceptToken?: string,
): Promise<void> {
  const { getCache, swapCached } = await import('./runtime/index.js');
  const cache = getCache();
  if (cache) {
    try {
      const listKey = `active-sessions-${userId}`;
      const revoke = async (raw: string | null): Promise<void> => {
        const kept: unknown[] = [];
        if (raw) {
          let list: unknown = raw;
          for (let i = 0; i < 2 && typeof list === 'string'; i++) {
            try {
              list = JSON.parse(list);
            } catch {
              break;
            }
          }
          if (Array.isArray(list)) {
            for (const entry of list) {
              const token = (entry as { token?: string })?.token;
              if (!token) continue;
              if (token === exceptToken) {
                kept.push(entry);
                continue;
              }
              await cache.del(token).catch(() => {});
            }
          }
        }

        // One decision, taken once, whatever the index turned out to be.
        //
        // This was two branches and an unparseable index fell between them: not an
        // array, so nothing rewrote it, and not absent, so nothing deleted it —
        // the malformed entry survived a revocation whose whole job is to leave
        // nothing behind. Rewriting when a session is spared keeps it visible to
        // `listSessions`, and present-but-unlistable is its own kind of broken.
        // Double-encoded on the way in, matching how the adapter stores what
        // better-auth already stringified.
        // KEEPTTL: the adapter wrote this key with SETEX; a plain SET dropped the
        // expiry and left the index in Valkey for good.
        // A sign-in may have joined the list since it was read: its session goes too.
        const next = kept.length > 0 ? JSON.stringify(JSON.stringify(kept)) : null;
        const now = await swapCached(cache, listKey, raw, next);
        if (now !== null) await revoke(now || null);
      };
      await revoke(await cache.get(listKey));
    } catch (err) {
      console.error(`[auth] could not purge cached sessions for ${userId}:`, err);
    }
  }

  // Explicit rather than left to the FK cascade: this runs before the user row
  // is gone, and it is what makes the function correct on its own. It is also
  // the ONLY thing that revokes sessions on the 2FA path, where nothing is being
  // deleted and no cascade can help.
  //
  // `db` must be a PRIVILEGED handle, not the request's tenant-scoped one.
  // Requests run under `SET LOCAL ROLE zveltio_rls`, and migration 044 took that
  // role's grants on `session` away on purpose — reading a bearer token is what
  // C-14 and C-10 did. So this statement cannot run there, and both call sites
  // pass `poolDb`.
  //
  // No `.catch` here any more. It swallowed the JavaScript error and did not
  // un-abort the PostgreSQL transaction, so a `permission denied` surfaced three
  // statements later as `current transaction is aborted` — the only error anyone
  // could see, on a line that had nothing to do with it. The comment said "table
  // shape varies on fresh installs"; the shape was always fine, it was the grant.
  //
  // A failure here has to reach the caller. Revoking sessions is the security
  // half of both operations that call this, and a silent no-op is the worst
  // possible outcome: the account looks hardened and every other session lives.
  let del = db.deleteFrom('session').where('userId', '=', userId);
  if (exceptToken) del = del.where('token', '!=', exceptToken);
  await del.execute();
  // Sparing no session is a lockout — delete, ban, factor reset, an
  // administrator's "revoke all" — and the user's API keys end with it (ADR
  // 0010). Sparing one is the user hardening their own account from it.
  if (!exceptToken) await revokeUserApiKeys(db, userId);
  // A socket or stream authenticates once, at open: close the ones these
  // sessions opened, on every instance.
  revalidatePrincipalsEverywhere(!db.isTransaction);
}

/**
 * Deactivate every API key `userId` issued, in every tenant, on `db` — the
 * caller's transaction, so the keys end with the event that ends the user's
 * access, or the event fails. Revoked, not deleted: the access log cascades with
 * the key row. Nothing sets them active again: a key outlives the lockout that
 * should have ended it only by being re-issued. Before this, only deleting the
 * user revoked them, and a ban merely hid them (`apiKeyUsable`) until it was
 * lifted.
 */
export async function revokeUserApiKeys(db: Database, userId: string): Promise<number> {
  // SECURITY DEFINER (migration 065): under the request role a plain UPDATE
  // reaches only the acting tenant's keys.
  const r = await sql<{ n: number }>`SELECT zveltio_revoke_user_api_keys(${userId}) AS n`.execute(
    db,
  );
  const count = r.rows[0]?.n ?? 0;
  if (count === 0) return 0;
  await auditLog(db, {
    type: 'api_key.revoked',
    tenantId: null,
    resourceId: userId,
    resourceType: 'user',
    metadata: { count },
  });
  return count;
}

export async function countLegacyScryptHashes(db: Database): Promise<number> {
  try {
    const rows = await db
      .selectFrom('account')
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      .select((eb: any) => eb.fn.count('id').as('count'))
      .where('password', 'is not', null)
      // SQL pattern: anything that DOES NOT start with `$`.
      .where('password', 'not like', '$%')
      .executeTakeFirst();
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    return Number((rows as any)?.count ?? 0);
  } catch {
    return 0; // table missing on fresh installs, etc.
  }
}

// Db reference used by the password.verify callback for the re-hash
// side effect. Captured from the initAuth parameter — the verify closure
// reads this module-level binding so it sees the value after init.
let _authDb: Database | null = null;
// The pool the current auth instance was built on. Only a test that calls
// initAuth() a second time needs it: each call opens a new one.
let _authPool: Kysely<DbSchema> | null = null;

/**
 * Endpoints that exist to send a mail. Refused as a whole while no mail server
 * is configured, before anything about the address is read.
 */
const MAIL_PATHS = new Set([
  '/request-password-reset',
  '/send-verification-email',
  '/sign-in/magic-link',
  EMAIL_CODE_SEND,
]);

// Re-export auth instance for convenience in routes
export const auth = {
  get api() {
    if (!_auth) throw new Error('Auth not initialized. Call initAuth() first.');
    return _auth.api;
  },
};

/** Endpoints after which an open socket's session may no longer exist. */
const SESSION_ENDING_PATHS = new Set([
  '/sign-out',
  '/revoke-session',
  '/revoke-sessions',
  '/revoke-other-sessions',
  '/change-password',
  '/reset-password',
  '/delete-user',
  '/delete-user/callback',
]);

/**
 * Endpoints that take a factor away or change the password; each closes the
 * user's step-ups (lib/step-up.ts `closeStepUps`). `/reset-password` has no
 * session to name the user, and ends every session of the account besides.
 */
const FACTOR_CHANGING_PATHS = new Set([
  '/passkey/delete-passkey',
  '/two-factor/disable',
  '/change-password',
]);

/** Every endpoint that sets a password, and the field it comes in; in-process calls pass here too. */
const PASSWORD_SETTING_PATHS = new Map([
  ['/sign-up/email', 'password'],
  ['/change-password', 'newPassword'],
  ['/set-password', 'newPassword'],
  ['/reset-password', 'newPassword'],
]);

/** Throws the refusal when `password` may not be set (lib/security/password-policy.ts). */
async function refuseWeakPassword(db: Database, password: string, known: unknown[]): Promise<void> {
  const site = await siteIdentity(db);
  const problem =
    passwordProblem(password, [
      ...known.filter((k): k is string => typeof k === 'string'),
      site.name,
      'zveltio',
    ]) ?? (breachedPasswordCheck() && (await isBreachedPassword(password)) ? BREACHED : null);
  if (problem) throw new APIError('BAD_REQUEST', { ...problem });
}

export async function initAuth(db: Database) {
  // Throws when neither variable is set or BETTER_AUTH_SECRETS is malformed.
  const authSecrets = readAuthSecrets();
  // S4-09: capture db so the password.verify callback can re-hash
  // scrypt → argon2id without taking db as a closure argument.
  _authDb = db;

  const port = process.env.PORT || '3000';
  const baseURL = process.env.BETTER_AUTH_URL || `http://localhost:${port}`;

  // Trusted origins: since studio and client are served by THIS engine (same origin),
  // we need to trust requests from any IP/hostname the server might be accessed via.
  // Detect all local network interfaces and add them as trusted origins.
  const localOrigins: string[] = [baseURL, `http://localhost:${port}`, `https://localhost:${port}`];
  try {
    const { networkInterfaces } = await import('os');
    for (const ifaces of Object.values(networkInterfaces())) {
      for (const iface of ifaces || []) {
        if (iface.family === 'IPv4' && !iface.internal) {
          localOrigins.push(`http://${iface.address}:${port}`);
          localOrigins.push(`https://${iface.address}:${port}`);
        }
      }
    }
  } catch {
    /* non-fatal */
  }

  // CORS_ORIGINS, if set, is the explicit allowlist (split + trim).
  // Otherwise we restrict to the engine's own baseURL plus auto-detected
  // local network interfaces (see localOrigins above) — this covers the
  // self-hosted case where the engine is reached via either localhost
  // or its LAN IP, without echoing arbitrary Origin headers back as
  // "trusted" (which would defeat CSRF protection with `credentials:
  // include` cookies). In production set CORS_ORIGINS explicitly.
  const trustedOrigins: string[] = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(',')
        .map((o) => o.trim())
        .filter(Boolean)
    : localOrigins;

  if (!process.env.CORS_ORIGINS && isProduction()) {
    console.warn(
      '[auth] CORS_ORIGINS is not set in production — falling back to ' +
        `auto-detected origins (${localOrigins.length} entries). Set ` +
        'CORS_ORIGINS explicitly to lock down the allowlist.',
    );
  }

  // Pass the engine's own Kysely (BunSqlDialect) instance to better-auth via the
  // { db, type } object form. createKyselyAdapter detects "db" in database and uses
  // db.db directly with databaseType = "postgres", skipping auto-detection entirely.
  //
  // Why NOT pg.Pool:
  //   - pg.Pool is a Node.js library; Bun's Node compat has subtle socket-level
  //     differences that cause silent connection failures at query time.
  //   - health check uses BunSqlDialect, so pg.Pool failures are invisible until
  //     the first auth request hits the DB.
  //
  // Why NOT BunSqlDialect passed directly (previous attempt):
  //   - createKyselyAdapter detects it via "createDriver" but can't identify the
  //     dialect type → falls back to databaseType = null → type: "sqlite" in the
  //     adapter → wrong SQL generation (no boolean/UUID/JSON support).
  //
  // This form is explicit: we reuse the already-working engine Kysely instance and
  // tell better-auth it's postgres, so all feature flags (booleans, UUIDs, JSON)
  // are enabled correctly.
  // Better Auth gets its OWN pool, never the one tenant transactions run on.
  //
  // A request abandoned mid-transaction — Bun.serve giving up on a slow handler,
  // a client disconnecting — returns its connection to the pool without COMMIT or
  // ROLLBACK, so `SET LOCAL ROLE zveltio_rls` is still in force on it. Postgres
  // reclaims such a transaction after `idle_in_transaction_session_timeout`
  // (60s here), and for that minute the connection is in the pool carrying a role
  // that cannot read `session`. Whoever borrows it next gets
  // `permission denied for table session` — and because that aborts THEIR
  // transaction, one contaminated connection fails a series of unrelated
  // requests. Demonstrated in isolation: release a reserved connection without
  // rolling back and the very next `pool.unsafe()` runs as `zveltio_rls`.
  //
  // Chasing every path that can abandon a transaction was tried and is not
  // winnable from here — the cleanup hook this file's sibling added fires once
  // per nineteen failures, so the rest happens inside the driver. Making the
  // reader immune is bounded and does not depend on catching them.
  //
  // Semantically right as well: `user`, `session`, `account`, `verification`,
  // `twoFactor` and `passkey` are global tables with no RLS by design
  // (migration 044). Nothing about them is tenant-scoped, so they have no
  // business sharing a pool with tenant transactions.
  //
  // Small on purpose. Auth queries are short (single-digit ms) and CI runs
  // several engines against one Postgres, where every extra connection per
  // instance is multiplied — see the note on `DB_POOL_MAX`.
  const authPoolMax = Number(process.env.DB_AUTH_POOL_MAX ?? 3);
  const authDb = new Kysely<DbSchema>({
    dialect: new BunSqlDialect({
      connectionString: withIdleInTransactionTimeout(process.env.DATABASE_URL ?? ''),
      max: authPoolMax,
    }),
  });
  _authPool = authDb;
  // An adapter of our own rather than `{ db, type }` so that every email lookup
  // better-auth makes resolves the stored spelling first (lib/auth-email.ts).
  // And SSO providers answered from the engine's own table (lib/auth-sso.ts).
  const database = (options: BetterAuthOptions) =>
    withEngineSsoProviders(
      withStoredEmailLookup(kyselyAdapter(authDb, { type: 'postgres' })(options), authDb),
      authDb,
    );
  const sso = ssoEnabled();

  // Optional cache secondary storage for sessions
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  let secondaryStorage: any;
  if (process.env.VALKEY_URL) {
    const { createCacheSecondaryStorage } = await import('./runtime/index.js');
    secondaryStorage = await createCacheSecondaryStorage();
  }

  // Cookie security posture — pinned explicitly instead of relying on
  // better-auth's auto-detect on baseURL. Auto-detect treats `https://`
  // as production but mis-classifies tunnels (cloudflared, ngrok) and
  // anything served behind a reverse proxy that terminates TLS upstream
  // of the engine. Every NODE_ENV but development/test, unset included, is
  // production here (ADR 0058, `isProduction`);
  // CROSS_DOMAIN_AUTH=true switches SameSite to None for setups where
  // Studio and engine run on different origins.
  const inProd = isProduction();
  const crossDomainAuth = modeOn('CROSS_DOMAIN_AUTH');
  const advancedCookieConfig = {
    defaultCookieAttributes: {
      httpOnly: true,
      secure: inProd || crossDomainAuth,
      sameSite: crossDomainAuth ? ('none' as const) : ('lax' as const),
    },
  };

  // @ts-ignore — better-auth generics diverge between plugin overloads
  const authInstance = betterAuth({
    baseURL,
    trustedOrigins,
    // Passed explicitly so Better Auth reads the same values the engine does
    // (lib/security/auth-secret.ts): `secrets` first entry current, `secret`
    // the legacy key for values written before the list.
    secret: authSecrets.legacy,
    secrets: authSecrets.secrets,
    database,

    // Hash single-use tokens at rest. Better-Auth 1.6 supports this and defaults
    // to plaintext (`processIdentifier`: `if (!option || option === "plain")
    // return identifier;`), so password-reset and e-mail-verification rows landed
    // in `verification.identifier` as `reset-password:<raw token>` — the token
    // itself, readable by anything that can read one table.
    //
    // That table is one of the unprefixed Better-Auth tables, which is exactly
    // the set two separate SQL guards failed to block (C-14, C-10) and which had
    // no RLS until migration 044. Those holes are closed; this is the layer that
    // decides how bad the next one is. With plaintext, one SELECT is every live
    // reset token on the instance and a full account takeover of anyone who
    // clicked "forgot password" in the last hour — including an admin. With the
    // rows hashed, the same SELECT yields digests that cannot be presented to
    // `/api/auth/reset-password`.
    //
    // `hashed` uses Better-Auth's own SHA-256 + base64url. That is the right
    // primitive here and not a password-hashing question: these tokens are
    // high-entropy random values with a one-hour life, so there is nothing to
    // brute-force and a slow KDF would only add latency to every verification.
    //
    // With single sign-on on, in the database as well as Valkey: the SAML ACS
    // reserves each assertion ID there (replay protection), which better-auth
    // refuses to do on secondary storage alone.
    verification: { storeIdentifier: 'hashed', ...(sso ? { storeInDatabase: true } : {}) },
    // OAuth access and refresh tokens (social and SSO OIDC sign-in) were stored
    // in the clear: one SELECT on `account` was every user's standing access to
    // their Google, GitHub or IdP account, well beyond this instance. Better Auth
    // encrypts them with the auth secret (as the TOTP secret) and decrypts on
    // read; rows from before are sealed at boot (lib/security/oauth-token-reencrypt.ts).
    account: { encryptOAuthTokens: true },
    advanced: advancedCookieConfig,
    ...(secondaryStorage ? { secondaryStorage } : {}),
    session: { additionalFields: SECOND_FACTOR_FIELD },
    user: {
      additionalFields: {
        // What its mails are written in; the person's own to set (`/update-user`, sign-up).
        language: {
          type: 'string',
          required: false,
          validator: { input: z.enum(MAIL_LANGUAGES).nullish() },
        },
      },
    },

    // better-auth's own ways of ending a session. With Valkey no database hook
    // fires for them, so the path is what says a session may have ended.
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        // Asked on every request: the mail server can be set or removed in
        // Settings while the engine runs.
        if (MAIL_PATHS.has(ctx.path) && !isEmailConfigured()) {
          throw new APIError('SERVICE_UNAVAILABLE', {
            code: 'email_not_configured',
            message: 'This instance has no mail server configured, so it cannot send this mail.',
          });
        }
        if (TAKES_OVER.has(ctx.path)) {
          ctx.context.internalAdapter = takingOver(ctx.context.internalAdapter);
        }
        const field = PASSWORD_SETTING_PATHS.get(ctx.path);
        if (!field) return;
        let resets: string | null = null;
        if (ctx.path === '/reset-password') {
          const token = ctx.body?.token || ctx.query?.token;
          if (typeof token !== 'string' || !token) return;
          const v = await ctx.context.internalAdapter.findVerificationValue(
            `reset-password:${token}`,
          );
          // Better Auth refuses the link in its own words.
          if (!v || v.expiresAt <= new Date()) return;
          resets = v.value;
        }
        const password = ctx.body?.[field];
        if (typeof password === 'string') {
          const account = resets
            ? await ctx.context.internalAdapter.findUserById(resets)
            : ctx.path === '/sign-up/email' || !ctx.headers
              ? null
              : (await auth.api.getSession({ headers: ctx.headers }))?.user;
          await refuseWeakPassword(db, password, [
            account?.email ?? ctx.body?.email,
            account?.name ?? ctx.body?.name,
          ]);
          // Not for a password Better Auth refuses next: the reset would not happen.
          if (
            resets &&
            account &&
            password.length <= ctx.context.password.config.maxPasswordLength
          ) {
            await emptyUnconfirmed(account, ctx.request ? authRequestIp(ctx.request) : null);
          }
        }
        // A password reset ends the account's API keys (ADR 0010). Before the
        // reset, for a token that names a user: a failure refuses the reset, and
        // the reset commits on better-auth's own connection, out of reach of ours.
        if (resets) {
          await revokeUserApiKeys(db, resets);
          // Before it too: no sign-in with the new password finds the account unmarked.
          await notePasswordByMail(resets, true);
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        // "Revoke all sessions" and "sign out everywhere else" end the API keys
        // too, as `revokeAllUserSessions` does for the engine's own lockouts; a
        // password change or factor removal does not (ADR 0010 amendment).
        // Awaited: a failure fails the call.
        const ended = ctx.context.session?.user.id;
        if (
          (ctx.path === '/revoke-sessions' || ctx.path === '/revoke-other-sessions') &&
          ended &&
          !(ctx.context.returned instanceof APIError)
        ) {
          await revokeUserApiKeys(db, ended);
          // Not on "everywhere else": a device belongs to no session, so the browser
          // in use would go quiet too.
          if (ctx.path === '/revoke-sessions') {
            const { forgetDevices } = await import('./users.js');
            await forgetDevices(db, ended);
          }
        }
        if (SESSION_ENDING_PATHS.has(ctx.path)) revalidatePrincipalsEverywhere();
        // A step-up proved the factors the account had; one is gone or the
        // password changed, so close them all. Awaited: a failure fails the call.
        const userId = ctx.context.session?.user.id;
        if (
          userId &&
          FACTOR_CHANGING_PATHS.has(ctx.path) &&
          !(ctx.context.returned instanceof APIError)
        ) {
          const { closeStepUps } = await import('./step-up.js');
          await closeStepUps(userId);
          if (ctx.path === '/change-password') await notePasswordByMail(userId, false);
        }
      }),
    },

    databaseHooks: {
      user: {
        create: {
          before: async (user: { email?: string }, ctx: SsoHookCtx) => {
            if (authorizedUserCreation.getStore()) return { data: user };
            // A sign-in through an SSO provider creates an account only where
            // the provider's tenant admits it (lib/auth-sso.ts).
            const confirmed = await ssoAdmitAccountCreation(db, user, ctx);
            const { isRegistrationEnabled } = await import('../routes/settings.js');
            if (await isRegistrationEnabled(db)) {
              return { data: confirmed ? { ...user, emailVerified: true } : user };
            }
            console.warn(
              `[auth] refused to create an account for ${user.email ?? 'unknown'}: ` +
                `self-registration is disabled on this instance`,
            );
            throw new APIError('FORBIDDEN', {
              code: 'registration_disabled',
              message: 'Self-registration is disabled on this instance.',
            });
          },
          // Every account is a `member` in Casbin, the one source of roles. The
          // ROW is written by a trigger on "user" (migration 059), inside the
          // transaction that creates the account: better-auth runs this hook
          // only after its own transaction has committed, so a failure here
          // used to leave a committed account with no row. This puts the row in
          // the live model and tells the other replicas (the adapter treats the
          // row the trigger wrote as held). Inside a tenant transaction
          // (provisioning), after its commit: the enforcer writes on the pool.
          // Not fatal: the account and its row are committed whatever happens
          // here, and a replica whose model lacks the row reads the table.
          after: async (user: { id: string }) => {
            const load = () =>
              grantMemberRole(user.id).catch((err: Error) => {
                console.warn('[auth] member row not loaded into the live model:', err.message);
              });
            if (getCurrentTenantTrx()) onAfterCommit(load);
            else await load();
          },
        },
      },
      // An SSO provider is linked to an account only under the engine's linking
      // rule, for a member of the provider's tenant (lib/auth-sso.ts).
      account: {
        create: {
          before: async (
            account: { providerId: string; accountId: string; userId: string },
            ctx: SsoHookCtx,
          ) => {
            await ssoAdmitLink(db, account, ctx);
            return { data: account };
          },
        },
      },
      // Every sign-in method ends here — password, magic link, passkey, OAuth,
      // two-factor — so a deactivated user is refused by all of them at once.
      //
      // Fails CLOSED. better-auth awaits this before writing the session and
      // catches nothing around it (`createWithHooks`, db/with-hooks), so any
      // throw means no session. A failed lookup is still turned into the same
      // FORBIDDEN rather than left as a raw error: that is one refusal every
      // plugin handles, not a 500 some callback may treat differently.
      session: {
        create: {
          before: async (
            session: { userId: string; token: string; expiresAt: Date; updatedAt: Date },
            ctx: SsoHookCtx,
          ) => {
            const { isSignInBlocked, SIGN_IN_BLOCKED } = await import('./security/index.js');
            let blocked: boolean;
            try {
              blocked = await isSignInBlocked(db, session.userId);
            } catch (err) {
              console.error('[auth] sign-in block lookup failed; refusing the session:', err);
              throw new APIError('FORBIDDEN', {
                code: 'sign_in_check_failed',
                message: 'Sign-in is temporarily unavailable.',
              });
            }
            // Through an SSO provider: the provider's tenant must admit the
            // person, and a refusal is audited there, the disabled one included.
            await ssoAdmitSession(db, session.userId, blocked, ctx);
            if (blocked) {
              throw new APIError('FORBIDDEN', {
                code: 'account_disabled',
                message: SIGN_IN_BLOCKED,
              });
            }
            // What lets an account with no password enroll its first factor (lib/step-up.ts).
            // Not fatal: without the note that account re-signs in, nothing else is lost.
            const { noteSessionOrigin } = await import('./step-up.js');
            await noteSessionOrigin(session.token, ctx?.path).catch((err: Error) =>
              console.error('[auth] sign-in origin note failed:', err.message),
            );
            return {
              data: { ...withinSetting(session), ...(await secondFactorMarks(session, ctx)) },
            };
          },
          after: async (session: { userId: string; token: string }, ctx: SsoHookCtx) => {
            await refuseReplacedPassword(session, ctx);
            await refuseEnded(ctx, session);
            await ssoAuditSignIn(db, session.userId, ctx);
          },
        },
      },
    },

    emailAndPassword: {
      enabled: true,
      minPasswordLength: MIN_PASSWORD_LENGTH,
      // Completing a password reset ends every existing session.
      //
      // Without this, the flow that exists BECAUSE an account may be
      // compromised leaves the attacker's session alive: the owner resets,
      // regains the ability to log in, and whoever was already signed in stays
      // signed in. Better-Auth deletes the user's sessions itself when this is
      // set — see `revokeSessionsOnPasswordReset` in its reset-password route.
      revokeSessionsOnPasswordReset: true,
      // Awaited: a failure fails the call, and leaves the address unconfirmed.
      onPasswordReset: async (
        { user }: { user: { id: string; email: string; emailVerified: boolean } },
        request?: Request,
      ) => recoverAccount(user, request ? authRequestIp(request) : null),
      sendResetPassword: async ({ user, url }: { user: { email: string }; url: string }) =>
        mailInBackground('reset_password', user.email, { link: url }),
      // argon2id via Bun.password (`argonMemoryCost`) instead of better-auth's
      // default scrypt.
      // Legacy scrypt hashes (salt:hexkey format) are verified transparently
      // so existing users are not locked out after upgrading. Successful
      // scrypt verifications trigger a silent re-hash to argon2id, so the
      // population of scrypt rows drains naturally as users sign in
      // (S4-09 migration). After PASSWORD_LEGACY_SCRYPT_DEADLINE has
      // passed, scrypt verification fails — by then nobody should be left.
      password: {
        hash: hashPassword,
        verify: verifyPassword,
      },
    },

    socialProviders: {
      ...(process.env.GOOGLE_CLIENT_ID
        ? {
            google: {
              clientId: process.env.GOOGLE_CLIENT_ID,
              clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
            },
          }
        : {}),
      ...(process.env.GITHUB_CLIENT_ID
        ? {
            github: {
              clientId: process.env.GITHUB_CLIENT_ID,
              clientSecret: process.env.GITHUB_CLIENT_SECRET || '',
            },
          }
        : {}),
      ...(process.env.MICROSOFT_CLIENT_ID
        ? {
            microsoft: {
              clientId: process.env.MICROSOFT_CLIENT_ID,
              clientSecret: process.env.MICROSOFT_CLIENT_SECRET || '',
              tenantId: process.env.MICROSOFT_TENANT_ID || 'common',
            },
          }
        : {}),
      ...(process.env.DISCORD_CLIENT_ID
        ? {
            discord: {
              clientId: process.env.DISCORD_CLIENT_ID,
              clientSecret: process.env.DISCORD_CLIENT_SECRET || '',
            },
          }
        : {}),
      ...(process.env.TWITTER_CLIENT_ID
        ? {
            twitter: {
              clientId: process.env.TWITTER_CLIENT_ID,
              clientSecret: process.env.TWITTER_CLIENT_SECRET || '',
            },
          }
        : {}),
      ...(process.env.APPLE_CLIENT_ID
        ? {
            apple: {
              clientId: process.env.APPLE_CLIENT_ID,
              clientSecret: process.env.APPLE_CLIENT_SECRET || '',
              teamId: process.env.APPLE_TEAM_ID || '',
              keyId: process.env.APPLE_KEY_ID || '',
              // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
            } as any,
          }
        : {}),
    },

    // Sent when asked for, never by itself: `sendOnSignUp` and `sendOnSignIn` stay off.
    emailVerification: {
      beforeEmailVerification: refuseUnlessSignedIn,
      sendVerificationEmail: async ({ user, url }: { user: { email: string }; url: string }) =>
        mailInBackground('verify_email', user.email, { link: url }),
    },

    plugins: [
      // TOTP 2FA — always enabled; users can opt in from their profile
      twoFactor({
        issuer: process.env.APP_NAME || 'Zveltio',
        totpOptions: { digits: 6, period: 30 },
        // Backup codes were stored in the clear. Better-Auth encrypts them only
        // when told to — `encodeBackupCodes` ends `return json` otherwise — and
        // this passed no options, so `twoFactor.backupCodes` held a plaintext
        // JSON array of ten `xxxxx-xxxxx` codes.
        //
        // The TOTP secret in the SAME ROW was already encrypted with
        // `BETTER_AUTH_SECRET`. That is the part that makes this worth fixing
        // rather than merely noting: a backup code is a complete second factor,
        // so encrypting the secret beside ten plaintext equivalents of it
        // protects nothing. Anything with a raw connection or a copy of a backup
        // had the second factor for every account that enabled 2FA.
        backupCodeOptions: { storeBackupCodes: 'encrypted' },
        // An account with no password has none to give. Better Auth then asks for
        // nothing; routes/step-up.ts asks for a step-up or a fresh passwordless sign-in.
        allowPasswordless: true,
      }),

      magicLink({
        // Magic link signs people IN; it does not create accounts.
        //
        // Without this the plugin creates a user whenever the address is
        // unknown, which walked straight past the self-registration gate:
        // that gate is mounted on `/api/auth/sign-up/*`, and this is a
        // sign-in route. So on any instance with SMTP configured — and
        // with `registration_enabled` at its default of OFF — anyone could
        // type an unknown address, receive a link, and end up with an
        // account and a session.
        //
        // Operators who want open registration turn it on, and the sign-up
        // route provides it under the gate that exists for the purpose.
        disableSignUp: true,
        // Same reason as `verification` above: the plugin's own default is
        // `storeToken: "plain"`, which puts the literal magic-link token in
        // `verification.identifier`. A magic link is a bearer credential —
        // whoever reads the row can sign in as that person.
        storeToken: 'hashed',
        // Awaited: every address gets one, so a failure says nothing about it.
        sendMagicLink: ({ email, url }) => sendAccountMail('sign_in_link', email, { link: url }),
      }),

      // Its hooks first: they decide what of the plugin answers at all.
      emailCodeGuard(),
      emailCode(),

      // A native client cannot hold a cookie jar; it presents the same session as
      // `Authorization: Bearer <token>` (ADR 0006: sign-in, refresh and step-up
      // without a cookie). Only the SIGNED token, as the cookie carries it:
      // `session.token` is stored raw, so accepting it unsigned would make a read
      // of that table a sign-in. A `zvk_` key has no dot and passes untouched.
      bearerSessions(),

      // WebAuthn / Passkeys — phishing-resistant credentials.
      // RP (relying party) settings: ID is the effective domain (must NOT
      // include scheme or port); origin is the full URL the browser will
      // see during ceremonies. For dev, both default to localhost. Set
      // BETTER_AUTH_URL / PASSKEY_RP_ID in production.
      passkey({
        rpID: passkeyRelyingParty().rpID,
        rpName: process.env.APP_NAME || 'Zveltio',
        // Origin must match the page the user is authenticating from.
        // Most installations serve Studio + API on the same baseURL.
        origin: passkeyRelyingParty().origin,
      }),

      // SAML and OIDC single sign-on (ADR 0064), off unless the operator turns it on.
      ...(sso ? [ssoPlugin()] : []),

      // Which sessions proved a second factor (ADR 0087). After `twoFactor`.
      secondFactorProof(),

      // Guesses at one account, counted (lib/sign-in-attempts.ts). After `twoFactor`.
      signInAttempts(),

      // The cookie that says so of a browser, and the mail about a new one. After `twoFactor`.
      knownBrowsers(),

      // The audit rows of the sign-ins above (lib/auth-sign-in-audit.ts). Last:
      // it reads what the two-factor plugin left of a password's session.
      signInAudit(),
    ],
  });

  const context = await authInstance.$context;
  followSessionSetting(context);
  const { keepingOthersWrites } = await import('./runtime/index.js');
  const store = context.internalAdapter as unknown as Record<string, (...a: unknown[]) => unknown>;
  // Everything there that changes a session held in Valkey, for the engine's own
  // calls; a request to Better Auth is one piece of work whole.
  for (const method of [
    'createSession',
    'updateSession',
    'deleteSession',
    'deleteUserSessions',
    'updateUser',
    'updateUserByEmail',
  ]) {
    const run = store[method]!;
    store[method] = (...args) => keepingOthersWrites(() => run(...args));
  }
  const handle = authInstance.handler;
  authInstance.handler = (request: Request) => keepingOthersWrites(() => handle(request));

  // Patch getSession to return null only for the expected "no/expired/
  // malformed cookie" cases that better-auth surfaces as APIError. A
  // database outage or programmer error should propagate so we see a
  // proper 500 instead of swallowing it into a silent 401. Without this
  // narrowing, every infrastructure failure looked like "logged out".
  const origGetSession = authInstance.api.getSession.bind(authInstance.api);
  // Outside the tenant transaction, always.
  //
  // Better Auth's tables are unreachable under `zveltio_rls`, which is what a
  // request runs as once `withTenantIsolation` opens. The refusal aborts the
  // transaction rather than merely failing the lookup, so one session read in the
  // wrong place takes the rest of the request with it. Wrapping here covers all
  // 55 engine and 99 extension call sites at once; wrapping at each of them would
  // be 154 chances to forget one.
  //
  // See `runWithoutTenantTrx` for the measurements, and for why granting the role
  // SELECT on `session` is not the fix even though it also makes them stop.
  const wrappedGetSession = wrapGetSession(origGetSession);
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  (authInstance.api as any).getSession = (...args: Parameters<typeof wrappedGetSession>) =>
    runWithoutTenantTrx(async () => {
      // Only for a caller that asks nothing special of the lookup.
      const { headers, returnHeaders, ...asked } = (args[0] ?? {}) as Record<string, unknown>;
      if (headers instanceof Headers && Object.keys(asked).length === 0) {
        // A failed read is Better Auth's to report: it asks the store again.
        const live = await readLiveSession(context, headers).catch(() => null);
        if (live) return returnHeaders ? { headers: new Headers(), response: live } : live;
      }
      return wrappedGetSession(...args);
    });

  // @ts-ignore — specific Auth<Options> not assignable to Auth<BetterAuthOptions>
  _auth = authInstance;
  return _auth;
}

/**
 * Better Auth's bearer plugin, issuing `set-auth-token` only to a caller that did
 * not send the session cookie. The cookie is httpOnly so page script can ride it
 * but not carry it off; the stock plugin echoes the token on every response that
 * re-sets the cookie (a refresh on `/api/auth/get-session`), which handed it to
 * any script on the page.
 */
export function bearerSessions() {
  const plugin = bearer({ requireSignature: true });
  const after = plugin.hooks.after.map((hook) => ({
    ...hook,
    matcher: (ctx: Parameters<typeof hook.matcher>[0]) =>
      !parseCookies(ctx.request?.headers.get('cookie') ?? '').has(
        ctx.context.authCookies.sessionToken.name,
      ),
  }));
  return { ...plugin, hooks: { ...plugin.hooks, after } };
}

/** True when getSession should return null (bad/expired cookie) instead of re-throwing. */
export function isBenignGetSessionError(err: unknown): boolean {
  const e = err as { name?: string; status?: number; statusCode?: number };
  return (
    e?.name === 'APIError' ||
    e?.name === 'BetterAuthError' ||
    (typeof e?.status === 'number' && e.status >= 400 && e.status < 500) ||
    (typeof e?.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 500)
  );
}

/** The relying party passkeys are registered under; step-up (lib/step-up.ts) verifies against the same. */
export function passkeyRelyingParty(): { rpID: string; origin: string } {
  const origin = process.env.BETTER_AUTH_URL || `http://localhost:${process.env.PORT || '3000'}`;
  return { rpID: process.env.PASSKEY_RP_ID || new URL(origin).hostname, origin };
}

/** Better Auth's own pool: the credential tables are not the request role's to read. */
export function authPool(): Kysely<DbSchema> {
  if (!_authPool) throw new Error('Auth not initialized. Call initAuth() first.');
  return _authPool;
}

export function getAuth() {
  if (!_auth) throw new Error('Auth not initialized. Call initAuth() first.');
  return _auth;
}

/** Test-only export — never import outside src/tests/. */
export const _internalForTests = {
  resetSmtpCacheForTests: emailInternals.resetSmtpCacheForTests,
  resetAuthModuleForTests() {
    _auth = null;
    _authDb = null;
    emailInternals.resetSmtpCacheForTests();
  },
  setAuthDbForTests(db: Database | null) {
    _authDb = db;
  },
  /** Put back the instance a test replaced with its own `initAuth` — suites
   *  that follow patch `getAuth()` and must reach the app's instance. */
  /** Close the pool the CURRENT auth instance opened. Call before restoring another instance. */
  async closeAuthPoolForTests() {
    await _authPool?.destroy();
    _authPool = null;
  },
  setAuthForTests(auth: typeof _auth) {
    _auth = auth;
  },
  hashPassword,
  verifyPassword,
  isLegacyScryptDeadlinePassed,
  wrapGetSession,
};
