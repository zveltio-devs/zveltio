/**
 * The browsers an account has signed in from, known by a cookie each carries: who
 * guesses at the account from elsewhere is counted apart from them
 * (`lib/sign-in-attempts.ts`), and a sign-in from one without it is mailed to the
 * account's owner. The idea is uhlaka's (ADR 0108 there); here the cookie carries
 * its own proof, so no list of browsers is kept.
 *
 * The first browser of an account is learned without a mail: otherwise everybody
 * would be told of themselves once. Single sign-on and an extension's provider
 * are not here: the company's provider watches its own sign-ins.
 */

import { createHmac, randomBytes } from 'node:crypto';
import type { BetterAuthPlugin } from 'better-auth';
import { createAuthMiddleware, isAPIError } from 'better-auth/api';
import { mailInBackground } from './account-mail.js';
import { authPool } from './auth.js';
import { authRequestIp } from './auth-sso.js';
import { currentAuthSecret, sameSecret } from './security/index.js';
import { withEveryTenant } from './tenancy/index.js';

export type HookCtx = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

/** The longest a browser keeps a cookie. */
const COOKIE_SECONDS = 400 * 24 * 60 * 60;

/** Keyed, so neither a cookie nor a key in Valkey names the address it is about. */
export const mac = (...parts: string[]): string =>
  createHmac('sha256', currentAuthSecret() ?? '')
    .update(['sign-in-attempts', ...parts].join('\n'))
    .digest('base64url');

/** This account's cookie: its name says nothing of the address to who holds the browser. */
const browserCookie = (ctx: HookCtx, email: string) =>
  ctx.context.createAuthCookie(`browser_${mac('name', email).slice(0, 12)}`, {
    maxAge: COOKIE_SECONDS,
  });

/** The id of a browser that signed in to `email` before, or null. */
export function knownBrowser(ctx: HookCtx, email: string): string | null {
  const [id, proof] = (ctx.getCookie(browserCookie(ctx, email).name) ?? '').split('.');
  return id && proof && sameSecret(proof, mac('browser', email, id)) ? id : null;
}

/** A browser's user agent in a few words, "Firefox · Windows". Nothing the client wrote is repeated. */
export function browserWords(agent: string): string {
  const pick = (names: [RegExp, string][]) => names.find(([re]) => re.test(agent))?.[1];
  const browser = pick([
    [/Edg(A|iOS)?\//, 'Edge'],
    [/OPR\//, 'Opera'],
    [/(Firefox|FxiOS)\//, 'Firefox'],
    [/(Chrome|CriOS)\//, 'Chrome'],
    [/Safari\//, 'Safari'],
    [/^curl\//, 'curl'],
  ]);
  const system = pick([
    [/Windows/, 'Windows'],
    [/Android/, 'Android'],
    [/iPhone|iPad/, 'iOS'],
    [/Mac OS X|Macintosh/, 'macOS'],
    [/CrOS/, 'ChromeOS'],
    [/Linux/, 'Linux'],
  ]);
  return [browser, system].filter(Boolean).join(' · ') || '?';
}

const SIGN_INS = new Set([
  '/sign-in/email',
  '/sign-in/email-otp',
  '/sign-up/email',
  '/sign-in/social',
  '/callback/:id',
  '/magic-link/verify',
  '/passkey/verify-authentication',
  '/two-factor/verify-totp',
  '/two-factor/verify-backup-code',
]);

/** The first browser learned for this account? Then there was none to compare with. */
async function firstBrowser(userId: string): Promise<boolean> {
  const learned = await authPool()
    .updateTable('user')
    .set({ browserSeen: true })
    .where('id', '=', userId)
    .where((eb) => eb.or([eb('browserSeen', 'is', null), eb('browserSeen', '=', false)]))
    .returning('id')
    .execute();
  return learned.length > 0;
}

/**
 * Has this account signed in before with the same program from the same address? A
 * script or a native app keeps no cookies, and would be mailed about every time.
 * Whichever tenant's address it used: the audit trail is kept by tenant.
 */
async function seenThere(
  userId: string,
  ip: string | null,
  agent: string,
  before: Date,
): Promise<boolean> {
  if (!ip || !agent) return false;
  const row = await withEveryTenant(authPool(), (trx) =>
    trx
      .selectFrom('zv_audit_log')
      .select('id')
      .where('event_type', '=', 'auth.login_success')
      .where('user_id', '=', userId)
      .where('ip', '=', ip)
      .where((eb) =>
        eb(
          eb.fn<string>('jsonb_extract_path_text', ['metadata', eb.val('user_agent')]),
          '=',
          agent,
        ),
      )
      .where('created_at', '<', before)
      .limit(1)
      .executeTakeFirst(),
  );
  return row !== undefined;
}

async function tellOwner(ctx: HookCtx, user: { id: string; email: string }, at: Date) {
  if (await firstBrowser(user.id)) return;
  const agent = ctx.headers?.get('user-agent') ?? '';
  const ip = ctx.request ? authRequestIp(ctx.request) : null;
  if (await seenThere(user.id, ip, agent, at)) return;
  mailInBackground('new_browser', user.email, {
    browser: browserWords(agent),
    address: ip ?? '?',
    time: at,
  });
}

/** After the two-factor plugin in the list: `newSession` is then only a finished sign-in's. */
export function knownBrowsers(): BetterAuthPlugin {
  return {
    id: 'zveltio-known-browsers',
    hooks: {
      after: [
        {
          matcher: (ctx) => SIGN_INS.has(ctx.path ?? ''),
          handler: createAuthMiddleware(async (ctx) => {
            const { returned, newSession } = ctx.context;
            // A browser flow ends in a redirect, which better-call throws too.
            if (!newSession || (isAPIError(returned) && returned.statusCode !== 302)) return;
            const { user, session } = newSession;
            const email = user.email.trim().toLowerCase();
            const known = knownBrowser(ctx, email);
            const id = known ?? randomBytes(16).toString('base64url');
            const { name, attributes } = browserCookie(ctx, email);
            ctx.setCookie(name, `${id}.${mac('browser', email, id)}`, attributes);
            if (known) return;
            // The sign-in is decided: what fails here costs a mail, never the sign-in.
            await tellOwner(ctx, user, new Date(session.createdAt)).catch((err: Error) =>
              console.error('[auth] new-browser check failed:', err.message),
            );
          }),
        },
      ],
    },
  };
}
