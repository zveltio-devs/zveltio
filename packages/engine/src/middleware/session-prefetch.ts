// packages/engine/src/middleware/session-prefetch.ts
//
// Resolve the session BEFORE the tenant transaction opens.
//
// `tenantMiddleware` runs the whole request inside `withTenantIsolation`, which
// does `SET LOCAL ROLE zveltio_rls` — a role that deliberately cannot read
// Better Auth's tables. Migration 044 leaves `session`, `account`, `user`,
// `verification` and `twoFactor` without RLS precisely so nothing scopes them,
// and `zveltio_rls` is not granted SELECT on them because an extension holding
// that role must never read `session.token`.
//
// So every route that authenticates INSIDE the transaction asks a role that is
// forbidden to answer. Measured with a probe at the call site:
//
//   [authenticate] db => current_user=zveltio_rls tenant=00000000-…
//   ERROR [Better Auth]: permission denied for table session
//
// The failure is not the 401 it produces. `permission denied` ABORTS the
// transaction, so every later statement on that connection answers "current
// transaction is aborted" — the request log, the tenant context, whatever ran
// next. One forbidden read poisons the rest of the request. Under load: 35
// permission errors and 84 aborted-transaction errors in a single run, and
// requests that had nothing to do with any of it answering 401 and 500.
//
// Resolving the session here, on the pool, before any role is dropped, removes
// the forbidden read rather than permitting it. Granting `zveltio_rls` SELECT on
// `session` would also make the errors vanish — it was tried, and it works — but
// it hands every extension the session table, which is the thing migration 043
// and the worker-role split exist to prevent.
//
// Routes read the cached value through `requestSession`, so nothing pays for a
// second lookup.

import type { SecondFactorMarks } from '../lib/second-factor.js';
import type { RequestUser } from '@zveltio/sdk/extension';
import type { Session, User } from 'better-auth';
import { getCookies, parseCookies } from 'better-auth/cookies';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import type { Database } from '../db/index.js';
import { withReadAhead } from '../lib/runtime/index.js';
import type { ZvApiKeyRow } from '../db/schema.js';

/** Resolved once per request, before the tenant transaction. `null` = anonymous. */
export type PrefetchedSession = { user: unknown } | null;

declare module 'hono' {
  interface ContextVariableMap {
    /** Absent when the prefetch did not run; `null` when it ran and found none. */
    prefetchedSession?: PrefetchedSession;
    /**
     * The row for the request's `zvk_` key when there is no session: `null` =
     * looked up, no active key. NOT tenant-checked — `apiKeyActsIn` decides.
     */
    prefetchedApiKey?: ZvApiKeyRow | null;
    /**
     * `sweepGeneration()` as it stood BEFORE the lookups above. A realtime door
     * compares against this, not its own later read: a revoke landing between
     * the prefetch and the route swept before the connection existed.
     */
    prefetchSweepGen?: number;
  }
}

/**
 * What `getSession` answers with. `role` is NOT among it (no `additionalFields`
 * declares one; it reads `undefined`): it is typed as the `RequestUser` routes
 * publish it as, which is what their untyped `auth` let them assume before.
 */
export type RequestSession = {
  /** `secondFactor`: has it proven one (lib/second-factor.ts)? */
  session: Session & SecondFactorMarks;
  user: User & Pick<RequestUser, 'role'>;
};

/**
 * The request's session: the prefetch's answer when it ran, else a lookup of
 * the route's own (`undefined` = mounted outside it, or it threw). `auth` is
 * loose for the reason `admin-guard.ts` gives: the typed instance overloads it.
 */
export async function requestSession(
  c: Context,
  auth: { api: { getSession(args: { headers: Headers }): Promise<unknown> } },
): Promise<RequestSession | null> {
  const prefetched = c.get('prefetchedSession');
  // The prefetch stored exactly what this same instance's `getSession` returned.
  const session =
    prefetched !== undefined
      ? prefetched
      : await auth.api.getSession({ headers: c.req.raw.headers });
  return (session ?? null) as RequestSession | null;
}

/**
 * Mounted BEFORE `tenantMiddleware`, so `getSession` runs on a pool connection
 * as the engine's own role.
 *
 * A failure here is not fatal: the request continues without a cached session
 * and whatever authenticates later falls back to asking directly. That path is
 * the one this exists to avoid, not a path that must not exist — a transient
 * lookup failure should not turn into a 500 before the route is even reached.
 */
/**
 * The one method needed here. Typed narrowly rather than `any` for the same
 * reason `extension-auth-gate.ts` does it: better-auth exports no instance type,
 * and a structural type says exactly what is used.
 */
interface SessionReader {
  api: {
    getSession(args: { headers: Headers; returnHeaders: true }): Promise<{
      headers: Headers;
      response: { user: unknown } | null;
    } | null>;
  };
  /** Where a custom `advanced.cookiePrefix` or session cookie name lives. */
  options?: Parameters<typeof getCookies>[0];
}

/**
 * The session cookie's name as this instance sets it, without the `__Secure-`
 * prefix (accepted either way, as better-auth's own reader does). Not
 * `getSessionCookie(headers)`: that assumes the default `better-auth` prefix,
 * so under a configured one every signed-in caller looked anonymous here.
 */
export function sessionCookieName(options: SessionReader['options']): string {
  if (!options) return 'better-auth.session_token';
  return getCookies(options).sessionToken.name.replace(/^__Secure-/, '');
}

/** Does the request carry the session cookie `sessionCookieName` names, either prefix? */
export function hasSessionCookie(headers: Headers, cookieName: string): boolean {
  const cookies = parseCookies(headers.get('cookie') ?? '');
  return Boolean(cookies.get(cookieName) || cookies.get(`__Secure-${cookieName}`));
}

/**
 * Give the browser the cookie a renewal re-issued. This lookup is the one that
 * renews a session, on `/api/auth/get-session` too, and it dropped the new
 * cookie: the browser's kept the max-age of the sign-in, so a person at work was
 * signed out one session length after it.
 *
 * Not over a cookie the handler set itself (a sign-out, another sign-in), and
 * never on a response a shared cache may keep; a later renewal carries it then.
 */
function sendRenewed(c: Context, cookies: string[]): void {
  const caching = c.res.headers.get('cache-control');
  if (caching && /\b(public|s-maxage)\b/i.test(caching)) return;
  if (!caching) c.header('Cache-Control', 'private');
  const set = c.res.headers.getSetCookie();
  for (const cookie of cookies) {
    const name = cookie.slice(0, cookie.indexOf('=') + 1);
    if (!set.some((s) => s.startsWith(name))) c.header('Set-Cookie', cookie, { append: true });
  }
}

/**
 * The tenant a request names. A browser cannot set a header on a WebSocket, so
 * the upgrade names it in the URL; membership is asked of it as of the header.
 */
export function namedTenant(c: Context): string | undefined {
  return (
    c.req.header('x-tenant-slug') || (c.req.path === '/api/ws' ? c.req.query('tenant') : undefined)
  );
}

/**
 * Loaded on first use, not at the top: both barrels reach back to this file's
 * importers. Kept, because an `import()` of a loaded module still costs every
 * request a turn of the module loader.
 */
let tenancy: typeof import('../lib/tenancy/index.js') | undefined;
let data: typeof import('../lib/data/index.js') | undefined;

export function sessionPrefetch(
  auth: SessionReader,
  db: Database,
  opts: { onlyWithCredentials?: boolean } = {},
) {
  const cookieName = sessionCookieName(auth.options);
  return createMiddleware(async (c, next) => {
    // For public surfaces (`/files/*`): a request with no session cookie and no
    // key header has no caller to find, and a gallery's Range bursts must not
    // pay a lookup each to learn that.
    if (
      opts.onlyWithCredentials &&
      !hasSessionCookie(c.req.raw.headers, cookieName) &&
      !c.req.header('authorization') &&
      !c.req.header('x-api-key')
    ) {
      return next();
    }
    // The tenant's row is read right after this, whoever is asking: on its way meanwhile.
    // `/files/*` resolves none.
    tenancy ??= await import('../lib/tenancy/index.js');
    const { tenantCacheKey } = tenancy;
    const ahead = opts.onlyWithCredentials
      ? []
      : [tenantCacheKey(namedTenant(c), c.req.header('host')?.split(':')[0])];
    return withReadAhead(ahead, () => prefetch(c, next));
  });

  async function prefetch(c: Context, next: () => Promise<void>): Promise<void> {
    let renewed: string[] = [];
    try {
      tenancy ??= await import('../lib/tenancy/index.js');
      const { sweepGeneration, isGodUser, resolveUserRole, keyIssuerRowActor, rowActor } = tenancy;
      c.set('prefetchSweepGen', sweepGeneration());
      const found = await auth.api.getSession({
        headers: c.req.raw.headers,
        returnHeaders: true,
      });
      const session = found?.response ?? null;
      // A bearer client sent no cookie and gets none.
      if (session && hasSessionCookie(c.req.raw.headers, cookieName)) {
        renewed = found?.headers.getSetCookie() ?? [];
      }
      c.set('prefetchedSession', (session ?? null) as PrefetchedSession);

      // The API key too, for the same reason and one more: the rate limiters
      // run before any route authenticates, and without this they saw no
      // caller at all and bucketed every key per IP. `authenticate` reuses the
      // row, so a key costs one lookup per request, as before.
      let issuer: string | null | undefined;
      if (!session) {
        data ??= await import('../lib/data/index.js');
        const { findApiKey, requestApiKey } = data;
        const rawKey = requestApiKey(c);
        if (rawKey) {
          const key = await findApiKey(db, rawKey);
          c.set('prefetchedApiKey', key);
          issuer = key?.created_by;
          // What a key request asks of its issuer inside the transaction
          // (`validateApiKey`, `getRlsFilters`): their row rules, and the email
          // a row rule resolves the key to (`rowActor`) — asked even where the
          // issuer's half stands down.
          if (key && issuer) {
            const principal = { id: `apikey:${key.id}`, authorUserId: issuer };
            await Promise.all([
              keyIssuerRowActor(principal).catch(() => null),
              rowActor(principal).catch(() => null),
            ]);
          }
        }
      }

      // Resolve the god flag HERE, where there is no transaction open yet.
      //
      // `checkPermission` asks `isGodUser` on nearly every authenticated
      // request, and it reads the pool. Asked from inside the request's tenant
      // transaction that is a SECOND connection, which is what makes the
      // instance stop rather than slow at `c = DB_POOL_MAX`. This middleware
      // already exists for exactly this reason — it resolves the session before
      // the transaction so the lookup does not happen inside it — so the god
      // flag belongs in the same place.
      //
      // Nothing is threaded through: the call fills the in-process cache in
      // `permissions.ts`, and the in-transaction call reads it from there.
      //
      // For a key, its ISSUER: every check of a key is also asked of the person
      // it acts for (`keyIssuerAllows`, `validateApiKey`), inside the
      // transaction, and a key idle past the 5 s memo took a second connection
      // per request for it (api-key-one-connection.test.ts).
      const userId = (session as { user?: { id?: unknown } } | null)?.user?.id ?? issuer;
      if (typeof userId === 'string' && userId !== '') {
        await Promise.all([
          isGodUser(userId).catch(() => false),
          // The write path asks for the role after the transaction is open, and
          // on an install without Valkey that read goes to the pool — a second
          // connection per write. Filled here, where there is no transaction yet.
          resolveUserRole({ id: userId }).catch(() => 'public'),
        ]);
      }
    } catch {
      /* leave unset — callers fall back to their own lookup */
    }
    await next();
    if (renewed.length > 0) sendRenewed(c, renewed);
  }
}
