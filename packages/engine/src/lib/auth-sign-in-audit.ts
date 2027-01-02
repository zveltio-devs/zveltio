/**
 * The audit rows of Better Auth's own sign-in methods: password, passkey, a
 * second factor, magic link, OAuth, a sign-up's own sign-in (the CLI's is in
 * lib/cli-sign-in.ts). SSO audits in its own hooks
 * (lib/auth-sso.ts) and an extension's provider in `host.identity`
 * (lib/extensions/sign-in.ts); neither path is listed here, so neither writes twice.
 *
 * Same shape as theirs: `auth.login_success` / `auth.login_failed`, the method
 * in `provider`, ids and a keyed hash of a typed address, never the address
 * (ADR 0060 decision 2), in the tenant the request resolved.
 */

import type { BetterAuthPlugin } from 'better-auth';
import { createAuthMiddleware, getOAuthState, isAPIError } from 'better-auth/api';
import { getDb } from '../db/index.js';
import { auditLog } from './audit.js';
import { authRequestIp } from './auth-sso.js';
import { DEFAULT_TENANT_ID, getCurrentDomainOrNull, membershipStanding } from './tenancy/index.js';

type HookCtx = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

/** Each sign-in endpoint, by the method its rows name. */
const METHODS: Record<string, (ctx: HookCtx) => string> = {
  '/sign-in/email': () => 'password',
  // A sign-up's automatic sign-in; a refused sign-up is no sign-in attempt.
  '/sign-up/email': () => 'password',
  '/sign-in/social': (ctx) => `oauth:${String(ctx.body?.provider)}`,
  '/callback/:id': (ctx) => `oauth:${String(ctx.params?.id)}`,
  '/magic-link/verify': () => 'magic_link',
  '/sign-in/email-otp': () => 'email_code',
  '/passkey/verify-authentication': () => 'passkey',
  '/two-factor/verify-totp': () => 'two_factor:totp',
  '/two-factor/verify-backup-code': () => 'two_factor:backup_code',
  '/two-factor/verify-otp': () => 'two_factor:otp',
};

/** Why the sign-in failed, or null when it did not end in a failure. */
function failure(returned: unknown): string | null {
  // `isAPIError`, not `instanceof`: a redirect is better-call's APIError, the base class.
  if (!isAPIError(returned)) return null;
  // A redirect is the answer of the browser flows, a failed one with `?error=`.
  if (returned.statusCode === 302) {
    const location = new Headers(returned.headers).get('location') ?? '';
    return new URL(location, 'http://_').searchParams.get('error');
  }
  const code = (returned.body as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? code : String(returned.status);
}

async function auditSignIn(ctx: HookCtx): Promise<void> {
  const twoFactor = ctx.path.startsWith('/two-factor/');
  const challenge = twoFactor
    ? await ctx.getSignedCookie(ctx.context.createAuthCookie('two_factor').name, ctx.context.secret)
    : null;
  // The two-factor plugin's own choice: with a live session in the request it
  // verifies that session (enrolling a factor) and leaves it in
  // `ctx.context.session`, whatever challenge cookie rides along; only without
  // one does it spend the challenge, which is the sign-in.
  if (twoFactor && (!challenge || ctx.context.session?.session)) return;
  // Linking a provider to the signed-in account is not a sign-in, failed or not.
  if (ctx.path === '/callback/:id' && (await getOAuthState())?.link) return;

  const returned = ctx.context.returned;
  const refused = isAPIError(returned) && returned.statusCode !== 302;
  const session = refused ? null : ctx.context.newSession;
  const reason = session ? null : failure(returned);
  // No session and no failure: the second-factor challenge (the two-factor
  // plugin, before this one, took the password's session back) or an OAuth start.
  if (!session && (!reason || ctx.path === '/sign-up/email')) return;

  const tenant = getCurrentDomainOrNull();
  const email = typeof ctx.body?.email === 'string' ? ctx.body.email.toLowerCase() : null;
  let userId = session?.user.id;
  if (!userId && email) {
    userId = (await ctx.context.internalAdapter.findUserByEmail(email))?.user.id;
  } else if (!userId && challenge) {
    userId = (await ctx.context.internalAdapter.findVerificationValue(challenge))?.value;
  }
  // A unit's administrator reads these rows: a failed attempt must not tell them
  // that somebody who was never of the unit has an account (ADR 0105 d5).
  if (!session && userId && tenant && tenant !== DEFAULT_TENANT_ID) {
    if ((await membershipStanding(getDb(), userId, tenant)) === 'none') userId = undefined;
  }
  const { idpIdentifierHash } = await import('./extensions/index.js');
  const ip = ctx.request ? authRequestIp(ctx.request) : null;
  await auditLog(getDb(), {
    type: session ? 'auth.login_success' : 'auth.login_failed',
    resourceType: 'session',
    ...(userId ? { userId } : {}),
    ...(ip ? { ip } : {}),
    tenantId: tenant,
    metadata: {
      provider: METHODS[ctx.path]!(ctx),
      user_agent: ctx.request?.headers.get('user-agent') ?? undefined,
      ...(email ? { identifier_hash: idpIdentifierHash(email, tenant) } : {}),
      ...(session ? {} : { reason }),
      ...(ctx.path === '/sign-up/email' ? { sign_up: true } : {}),
    },
  });
}

/**
 * A sign-out ends the session the request carries. Written before the endpoint
 * runs, because after it the session is gone; better-auth's sign-out cannot
 * refuse once it reads a live session, it only logs a failed delete.
 *
 * Read through `getSession`, not from the cookie: every before hook is given
 * the request as it came, so the cookie the bearer plugin makes of a token is
 * not in this one. No cookie cache (it outlives a revoked session), no refresh.
 */
async function auditSignOut(ctx: HookCtx): Promise<void> {
  if (!ctx.headers) return;
  const { getAuth } = await import('./auth.js');
  const found = await getAuth().api.getSession({
    headers: ctx.headers,
    query: { disableCookieCache: true, disableRefresh: true },
  });
  if (!found) return;
  const ip = ctx.request ? authRequestIp(ctx.request) : null;
  await auditLog(getDb(), {
    type: 'auth.logout',
    resourceType: 'session',
    resourceId: found.session.id,
    userId: found.user.id,
    ...(ip ? { ip } : {}),
    tenantId: getCurrentDomainOrNull(),
    metadata: { user_agent: ctx.request?.headers.get('user-agent') ?? undefined },
  });
}

/**
 * Last in the plugin list: Better Auth runs plugin hooks in order, and the
 * two-factor plugin's must have withdrawn a password's session held at the
 * challenge before this one reads `newSession`.
 *
 * Fails OPEN, as every audit write (`writeAuditRow`): the sign-in has already
 * been decided, and an audit outage must not lock every account out.
 */
export function signInAudit(): BetterAuthPlugin {
  return {
    id: 'zveltio-sign-in-audit',
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path === '/sign-out',
          handler: createAuthMiddleware(async (ctx) => {
            await auditSignOut(ctx).catch((err: Error) =>
              console.error('[auth] sign-out audit failed:', err?.message ?? err),
            );
          }),
        },
      ],
      after: [
        {
          matcher: (ctx) => Object.hasOwn(METHODS, ctx.path ?? ''),
          handler: createAuthMiddleware(async (ctx) => {
            await auditSignIn(ctx).catch((err: Error) =>
              console.error('[auth] sign-in audit failed:', err?.message ?? err),
            );
          }),
        },
      ],
    },
  };
}
