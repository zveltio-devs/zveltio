/**
 * How many times a password or a sign-in code may be guessed for one account.
 *
 * The `auth` rate limit counts per address, so guesses sent from many addresses
 * were not slowed at all. This counts per account, whatever the address: the
 * first `FREE` are answered at once, then each waits longer than the one
 * before, up to a minute. A delay, never a lock, and an address with no account
 * is counted the same, so the answer does not say which addresses have one.
 *
 * Somebody guessing at an account must not keep its owner out, so a browser
 * that has signed in to it before (lib/known-browser.ts) is counted on its own.
 *
 * Counted in Valkey, for every instance at once; in this process where there is
 * none, or while it does not answer.
 */

import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api';
import type { Context } from 'hono';
import { type HookCtx, knownBrowser, mac } from './known-browser.js';
import { getCache } from './runtime/index.js';

const FREE = 5;
const MAX_WAIT_SECONDS = 60;
const FORGET_MS = 60 * 60_000;

/** Seconds the next attempt waits after `count` of them failed: 0 ×4, then 1, 2, 4 … 60. */
export function waitAfter(count: number): number {
  return count < FREE ? 0 : Math.min(2 ** Math.min(count - FREE, 10), MAX_WAIT_SECONDS);
}

/**
 * One step, so attempts that arrive together see one another: refused while a
 * wait runs (which a refusal does not extend), else counted as a failure before
 * the password is looked at. A success forgets the count.
 */
const RESERVE_LUA = `
local now = tonumber(ARGV[1])
local wait = tonumber(redis.call('HGET', KEYS[1], 'until') or '0') - now
if wait > 0 then return wait end
local n = redis.call('HINCRBY', KEYS[1], 'n', 1)
local pause = 0
if n >= tonumber(ARGV[2]) then
  pause = math.min(2 ^ math.min(n - tonumber(ARGV[2]), 10), tonumber(ARGV[3])) * 1000
end
redis.call('HSET', KEYS[1], 'until', string.format('%.0f', now + pause))
redis.call('PEXPIRE', KEYS[1], ARGV[4])
return 0
`;

const local = new Map<string, { n: number; until: number; seen: number }>();
const LOCAL_MAX = 20_000;

function reserveLocally(key: string, now: number): number {
  const kept = local.get(key);
  const entry = kept && now - kept.seen < FORGET_MS ? kept : { n: 0, until: 0, seen: now };
  if (entry.until > now) return entry.until - now;
  entry.n++;
  entry.until = now + waitAfter(entry.n) * 1000;
  entry.seen = now;
  // Re-inserted, so the map runs from the longest unseen to the latest.
  local.delete(key);
  local.set(key, entry);
  for (const [old, e] of local) {
    if (local.size <= LOCAL_MAX && now - e.seen < FORGET_MS) break;
    local.delete(old);
  }
  return 0;
}

/** Count one attempt on `key`: 0 when it may go on, else the seconds to wait. */
export async function reserveAttempt(key: string): Promise<number> {
  const now = Date.now();
  const cache = getCache();
  let ms: number | null = null;
  if (cache) {
    try {
      ms = Number(await cache.eval(RESERVE_LUA, 1, key, now, FREE, MAX_WAIT_SECONDS, FORGET_MS));
    } catch (err) {
      console.warn(`[auth] sign-in attempts counted in this process: ${(err as Error).message}`);
    }
  }
  return Math.ceil((ms ?? reserveLocally(key, now)) / 1000);
}

const COUNT_LUA = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
if n <= tonumber(ARGV[2]) then return 0 end
return math.max(redis.call('TTL', KEYS[1]), 1)
`;
const windows = new Map<string, { n: number; ends: number }>();

/** Count one use of `key`, `max` in each `seconds`: 0 when it may go on, else the seconds to wait. */
export async function countWithin(key: string, max: number, seconds: number): Promise<number> {
  const cache = getCache();
  if (cache) {
    try {
      return Number(await cache.eval(COUNT_LUA, 1, key, seconds, max));
    } catch (err) {
      console.warn(
        `[auth] ${key.split(':')[1]} counted in this process: ${(err as Error).message}`,
      );
    }
  }
  const now = Date.now();
  const kept = windows.get(key);
  const w = kept && kept.ends > now ? kept : { n: 0, ends: now + seconds * 1000 };
  w.n++;
  windows.set(key, w);
  for (const [old, e] of windows) {
    if (windows.size <= LOCAL_MAX && e.ends > now) break;
    windows.delete(old);
  }
  return w.n <= max ? 0 : Math.ceil((w.ends - now) / 1000);
}

export async function forgetAttempts(key: string): Promise<void> {
  local.delete(key);
  // Left to expire when Valkey does not answer: the person is in, and waits at most a minute next time.
  await getCache()
    ?.del(key)
    .catch(() => {});
}

type Ctx = HookCtx;

const normal = (email: string): string => email.trim().toLowerCase();

function bucket(ctx: Ctx, email: string): string {
  const browser = knownBrowser(ctx, email);
  return browser
    ? `signin:browser:${mac('browser', email, browser)}`
    : `signin:account:${mac('account', email)}`;
}

/** Name the account by its address. */
const TYPED_ADDRESS = new Set(['/sign-in/email', '/sign-in/email-otp']);
/** Finish a sign-in's second step for the account its challenge cookie names. */
const CODE_PATHS = new Set(['/two-factor/verify-totp', '/two-factor/verify-backup-code']);
/** Take the signed-in person's own password: a stolen session is no place to guess it either. */
const PASSWORD_PATHS = new Set([
  '/verify-password',
  '/change-password',
  '/delete-user',
  '/two-factor/enable',
  '/two-factor/disable',
  '/two-factor/get-totp-uri',
  '/two-factor/generate-backup-codes',
]);

/** Whose account the request guesses at, or null when it guesses at none. */
async function accountOf(ctx: Ctx): Promise<string | null> {
  const body = (ctx.body ?? {}) as Record<string, unknown>;
  if (TYPED_ADDRESS.has(ctx.path)) {
    return typeof body.email === 'string' ? normal(body.email) : null;
  }
  if (CODE_PATHS.has(ctx.path)) {
    const challenge = await ctx.getSignedCookie(
      ctx.context.createAuthCookie('two_factor').name,
      ctx.context.secret,
    );
    if (!challenge) return null;
    const pending = await ctx.context.internalAdapter.findVerificationValue(challenge);
    const user = pending && (await ctx.context.internalAdapter.findUserById(pending.value));
    return user ? normal(user.email) : null;
  }
  if (typeof (body.password ?? body.currentPassword) !== 'string' || !ctx.headers) return null;
  const { getAuth } = await import('./auth.js');
  const found = await getAuth().api.getSession({
    headers: ctx.headers,
    query: { disableCookieCache: true, disableRefresh: true },
  });
  return found ? normal(found.user.email) : null;
}

export const TOO_MANY_ATTEMPTS = 'too_many_attempts';

/** Was `err` the refusal below? A route that asks for the password itself passes it on. */
export const isTooManyAttempts = (err: unknown): err is APIError =>
  isAPIError(err) && (err.body as { code?: unknown } | undefined)?.code === TOO_MANY_ATTEMPTS;

export const tooManyAttemptsError = (wait: number): APIError =>
  new APIError(
    'TOO_MANY_REQUESTS',
    {
      code: TOO_MANY_ATTEMPTS,
      message: `Too many attempts for this account. Wait ${wait} seconds, then try again.`,
    },
    { 'Retry-After': String(wait) },
  );

export function tooManyAttempts(c: Context, err: APIError): Response {
  const wait = new Headers(err.headers).get('retry-after');
  if (wait) c.header('Retry-After', wait);
  return c.json({ error: err.message, code: TOO_MANY_ATTEMPTS }, 429);
}

const guesses = (ctx: { path?: string }): boolean =>
  TYPED_ADDRESS.has(ctx.path ?? '') ||
  CODE_PATHS.has(ctx.path ?? '') ||
  PASSWORD_PATHS.has(ctx.path ?? '');

/** After the two-factor plugin in the list: `newSession` is then only a finished sign-in's. */
export function signInAttempts(): BetterAuthPlugin {
  return {
    id: 'zveltio-sign-in-attempts',
    hooks: {
      before: [
        {
          matcher: guesses,
          handler: createAuthMiddleware(async (ctx) => {
            const email = await accountOf(ctx);
            const wait = email ? await reserveAttempt(bucket(ctx, email)) : 0;
            if (wait === 0) return;
            throw tooManyAttemptsError(wait);
          }),
        },
      ],
      after: [
        {
          matcher: guesses,
          handler: createAuthMiddleware(async (ctx) => {
            if (isAPIError(ctx.context.returned)) return;
            if (PASSWORD_PATHS.has(ctx.path)) {
              const own = ctx.context.session?.user.email;
              if (own) await forgetAttempts(bucket(ctx, normal(own)));
              return;
            }
            // None yet: the password was right and the second factor is still to come.
            const email = ctx.context.newSession && normal(ctx.context.newSession.user.email);
            if (!email) return;
            await forgetAttempts(bucket(ctx, email));
          }),
        },
      ],
    },
  };
}
