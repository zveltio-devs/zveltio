import type { Context, ContextVariableMap } from 'hono';
import { type Database, getDb } from '../db/index.js';
import { type RequestSession, requestSession } from '../middleware/session-prefetch.js';
import {
  apiKeyHoldsScope,
  authenticate,
  findApiKey,
  type RequestUser,
  requestApiKey,
  stillAuthenticated,
} from './data/index.js';
import { tenantId } from './route-db.js';
import { apiKeyActsIn, onAfterCommit } from './tenancy/index.js';

/** The user a guarded route publishes as `c.set('user', …)`. */
type SessionUser = ContextVariableMap['user'];

/**
 * Loose on purpose: routes hold better-auth as `any`, and the typed instance
 * overloads `getSession` on `returnHeaders`, which no single signature matches.
 * Called without `returnHeaders`, it answers `{ session, user } | null`.
 */
export interface SessionSource {
  api: { getSession(opts: { headers: Headers }): Promise<unknown> };
}

/**
 * Session gate for routes that take a signed-in user and nothing else: the
 * session, or the refusal `refuseWithoutSession` picks.
 */
export async function guardSession(
  c: Context,
  auth: SessionSource,
): Promise<RequestSession | Response> {
  return (await requestSession(c, auth)) ?? refuseWithoutSession(c);
}

/**
 * The answer to a request with no session: 401 when it names nobody, 403 when
 * it carries a valid API key of this tenant.
 *
 * The two answers must stay apart. The SDK reads every 401 as "the session is
 * gone" and fires `onUnauthorized`, so a route that answered 401 to a valid key
 * signed an SDK client authenticated by that key out for touching it. A key is
 * somebody; it is refused, never let in — only the status depends on the key.
 * `unauthorized` keeps a route's existing 401 text.
 */
export async function refuseWithoutSession(
  c: Context,
  unauthorized = 'Unauthorized',
): Promise<Response> {
  return (await presentsUsableKey(c))
    ? c.json({ error: 'Session required' }, 403)
    : c.json({ error: unauthorized }, 401);
}

/**
 * Gate for a route a program may use as well as a person: the session user, or
 * the API-key principal when the key holds `scope` for `action`. No
 * credentials, an unknown, revoked or expired key, or another tenant's key →
 * 401; a valid key without the scope → 403 (never 401, see
 * `refuseWithoutSession`).
 *
 * The one model of a key principal — the data API's, which every route that
 * admits a key follows rather than re-deriving:
 * - Who: `authenticate` → `validateApiKey`: active, unexpired, issuer not
 *   banned, and `apiKeyActsIn` the request's tenant.
 * - Principal: `{ id: 'apikey:<uuid>', role: 'api_key', scopes, rlsBypass,
 *   authorUserId }`, told from a session by its id (`isApiKeyPrincipal`), never
 *   by `role`.
 * - RLS: `publishApiKeyActor` sets `zveltio.user_id` = that id, role(s)
 *   `api_key`, email `''`, `zveltio.rls_bypass` = the key's flag. A row rule's
 *   `user_id`/`user_email` resolve to its issuer instead (`zveltio.row_user_*`,
 *   ADR 0028), `''` when it has none. The tenant
 *   (`zveltio.current_tenant`) is the request's; the key changes nothing there.
 * - Grant: the key's scope AND its issuer's own permission, as it is now, for
 *   the same question in the request's tenant (`keyIssuerAllows`) — a key never
 *   exceeds the person it acts for, so demoting the issuer narrows their keys
 *   at once. Collections through `checkAccess`; a `$` surface through
 *   `apiKeyHoldsScope`, which a `*` collection does not reach, plus whatever
 *   that surface asks a session (`$schema`: `requireInstanceAdmin`; `$rpc`: the
 *   function's `required_role`; `$ext:<name>`: the
 *   action's own permission; `$storage`: nothing beyond signing in). Casbin holds
 *   no policy for the key itself.
 * - Ownership: the key owns nothing — owner rules compare `apikey:<uuid>`.
 *   Storage is the one exception: a key owns its own uploads through
 *   `zv_media_files.created_by_api_key` (lib/media-visibility.ts).
 *   `rlsBypass` is its one exemption, standing where a session's `data:view_all`
 *   or tenant admin does — and only while its issuer holds that.
 * - Authorship: `created_by`-style FK columns take `rowAuthorId` — the issuer,
 *   or NULL.
 */
export async function guardSessionOrKey(
  c: Context,
  auth: SessionSource,
  db: Database,
  scope: string,
  /** The action the key's scope must carry, or several any one of which will do. */
  action: string | readonly string[],
): Promise<RequestUser | Response> {
  const principal = await authenticate(c, auth, db);
  if (!principal) return c.json({ error: 'Unauthorized' }, 401);
  const actions = typeof action === 'string' ? [action] : action;
  if (
    principal.authType === 'api_key' &&
    !actions.some((a) => apiKeyHoldsScope(principal.user.scopes, scope, a))
  )
    return c.json({ error: `API key lacks the ${scope} scope for ${actions.join(' or ')}` }, 403);
  return principal.user;
}

/**
 * Session + role gate for admin-only routes: `guardSession`'s refusal when
 * nobody is signed in, 403 when somebody is but `allowed` refuses them,
 * otherwise the session user. A 401 to a signed-in member would sign them out
 * in the SDK exactly as it would a key.
 *
 * `allowed` is the route's own check (`requireInstanceAdmin`, `isTenantAdmin`,
 * `isGodUser`): this helper decides the status code, never who gets through.
 */
export async function guardAdmin(
  c: Context,
  auth: SessionSource,
  allowed: (userId: string) => Promise<boolean>,
): Promise<SessionUser | Response> {
  const session = await guardSession(c, auth);
  if (session instanceof Response) return session;
  if (!(await allowed(session.user.id))) return c.json({ error: 'Admin access required' }, 403);
  return session.user;
}

/**
 * Does the request carry a key that authenticates in this request's tenant —
 * the same `findApiKey` + `apiKeyActsIn` test `validateApiKey` applies? Reuses
 * the prefetched row; looks it up only where the prefetch did not run.
 */
export async function presentsUsableKey(c: Context): Promise<boolean> {
  const raw = requestApiKey(c);
  if (!raw) return false;
  let key = c.get('prefetchedApiKey');
  if (key === undefined) {
    // A failed lookup answers 401, as a missing key would: it decides only the status.
    try {
      key = await findApiKey(getDb(), raw);
    } catch {
      key = null;
    }
  }
  return !!key && (await apiKeyActsIn(key, tenantId(c)));
}

/**
 * Take what a session just added to its account (a device, an API key) back out if
 * that session has ended.
 *
 * What ends the sessions deletes such things after them, and misses one whose
 * request passed the session check before and commits after. Asked once this one is
 * committed, there is no such gap: either the session is gone here, or it ends
 * later and the deletion finds the row.
 */
export async function keepOnlyIfSignedIn(
  c: Context,
  auth: SessionSource,
  db: Database,
  remove: () => Promise<unknown>,
): Promise<void> {
  const own = await requestSession(c, auth);
  const session = {
    kind: 'session' as const,
    token: own?.session.token ?? '',
    userId: own?.user.id ?? '',
  };
  onAfterCommit(async () => {
    const { live } = await stillAuthenticated(db, [session]);
    if (!live.has(session)) await remove();
  });
}
