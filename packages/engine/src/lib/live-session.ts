/**
 * The session of a request that carries a live one, read without Better Auth's
 * endpoint machinery around it.
 *
 * `getSession` runs on every request, and answering "this signed token names a
 * live session" went through an endpoint context, the hooks of a dozen plugins
 * and four trips to the crypto thread pool: about a third of the time a
 * single-record read took. What decides is small: the token's signature, the
 * stored session, whether it was revoked, whether it has ended.
 *
 * It only ever says YES. Every other answer is `null`, "ask Better Auth": no
 * credential, a signature that does not verify, a token no session has, a
 * session that ended or is due to be renewed, a cookie sent twice. So a refusal,
 * a renewal and every cookie are still Better Auth's own.
 *
 * And the store is read through Better Auth's `findSession`, with its check of
 * revoked sessions and the engine's `session_expiry_hours` on it
 * (`followSessionSetting`): there is no second reading of either to keep in step.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AuthContext } from 'better-auth';
import { withReadAhead } from './runtime/index.js';

type LiveSession = NonNullable<Awaited<ReturnType<AuthContext['internalAdapter']['findSession']>>>;
type Context = Pick<AuthContext, 'authCookies' | 'secret' | 'sessionConfig'> & {
  internalAdapter: Pick<AuthContext['internalAdapter'], 'findSession'>;
};

const BEARER = 'bearer ';

/** The signed token, `<token>.<signature>`, the request presents; `null` unless it is exactly one. */
function presented(headers: Headers, cookieName: string): string | null {
  const auth = headers.get('authorization');
  let raw: string | undefined;
  if (auth !== null) {
    // Over the cookie, as the bearer plugin has it. Another scheme is not its business
    // here: `x-api-key` traffic and proxies' own credentials take the long way.
    if (auth.slice(0, BEARER.length).toLowerCase() !== BEARER) return null;
    raw = auth.slice(BEARER.length).trim();
  } else {
    const named = (headers.get('cookie') ?? '')
      .split(';')
      .map((part) => part.trim())
      .filter((part) => part.startsWith(`${cookieName}=`));
    if (named.length !== 1) return null;
    raw = named[0]!.slice(cookieName.length + 1);
  }
  try {
    return raw.includes('%') ? decodeURIComponent(raw) : raw;
  } catch {
    return null;
  }
}

/** The token, if `signed` carries this instance's signature of it (Better Auth's cookie format). */
export function verifiedToken(signed: string, secret: string): string | null {
  const dot = signed.indexOf('.');
  // A session token has no dot, and base64 has none.
  if (dot < 1 || dot !== signed.lastIndexOf('.')) return null;
  const token = signed.slice(0, dot);
  const given = Buffer.from(signed.slice(dot + 1));
  const expected = Buffer.from(createHmac('sha256', secret).update(token).digest('base64'));
  return given.length === expected.length && timingSafeEqual(given, expected) ? token : null;
}

/**
 * Whose session a token was, the last time it was read: a hint, so that the
 * revocation mark (`revoked-sessions-before-<user>`) is asked for with the
 * session instead of after it. Nothing is decided from it; a wrong or missing
 * one costs the round trip it would have saved.
 */
const ownerOf = new Map<string, string>();
const OWNERS_MAX = 10_000;

function rememberOwner(token: string, userId: string): void {
  if (ownerOf.get(token) === userId) return;
  if (ownerOf.size >= OWNERS_MAX) {
    const oldest = ownerOf.keys().next().value;
    if (oldest !== undefined) ownerOf.delete(oldest);
  }
  ownerOf.set(token, userId);
}

export async function readLiveSession(ctx: Context, headers: Headers): Promise<LiveSession | null> {
  const signed = presented(headers, ctx.authCookies.sessionToken.name);
  const token = signed && verifiedToken(signed, ctx.secret);
  if (!token) return null;
  const owner = ownerOf.get(token);
  const found = await withReadAhead(owner ? [token, `revoked-sessions-before-${owner}`] : [], () =>
    ctx.internalAdapter.findSession(token),
  );
  if (!found) return null;
  const ends = new Date(found.session.expiresAt).getTime();
  const now = Date.now();
  // Ended, or due for renewal: `shouldBeUpdated` in Better Auth's `getSession`.
  const { expiresIn, updateAge } = ctx.sessionConfig;
  if (!(ends > now) || ends - expiresIn * 1000 + updateAge * 1000 <= now) return null;
  rememberOwner(token, found.session.userId);
  return found;
}
