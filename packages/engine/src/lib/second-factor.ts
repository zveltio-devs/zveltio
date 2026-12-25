/**
 * The proof of a second factor, on the session (ADR 0087): `session.secondFactor`,
 * true once the session signed in with one or confirmed one since.
 *
 * Recorded whether or not the instance demands it (`two_factor_enabled`), so the
 * day the demand is turned on, who already proved a factor is not asked again.
 * `middleware/second-factor.ts` is what refuses a session without it.
 *
 * A better-auth session field, so it is where the session is, the table or
 * Valkey, and a session better-auth replaces hands it to its successor. `input:
 * false`: no request sets it.
 */

import type { BetterAuthPlugin } from 'better-auth';
import { createAuthMiddleware, isAPIError } from 'better-auth/api';
import { getAuth } from './auth.js';
import { hasStepUpFactor, isSsoSignIn, userVerified } from './step-up.js';
import { revalidatePrincipalsEverywhere } from './tenancy/index.js';

export const SECOND_FACTOR_FIELD = {
  secondFactor: { type: 'boolean', required: false, input: false },
} as const;

/** What the session's create hook knows of the request that creates it. */
interface CreateCtx {
  path?: string;
  body?: { response?: { response?: { authenticatorData?: unknown } } };
  context?: {
    session?: { session: { userId: string; secondFactor?: boolean | null } } | null;
  };
}

/**
 * Does the sign-in creating `session` prove a second factor? Asked from
 * better-auth's session create hook, after the endpoint has checked what was
 * presented. Everything not named proves none: a password alone, a magic link,
 * a social provider, a sign-up.
 */
export function provesSecondFactor(
  session: { userId: string; secondFactor?: boolean | null },
  ctx: CreateCtx | null | undefined,
): boolean {
  // The one it replaces had it, or the engine creates it so (`createBetterAuthSession`).
  if (session.secondFactor === true) return true;
  switch (ctx?.path) {
    case '/two-factor/verify-totp':
    case '/two-factor/verify-backup-code':
      return true;
    // Better Auth takes a touch alone here; that proves the key, not its owner.
    case '/passkey/verify-authentication':
      return userVerified(ctx.body?.response?.response?.authenticatorData);
    // The one replacement that starts the new session from nothing.
    case '/change-password': {
      const own = ctx.context?.session?.session;
      return own?.userId === session.userId && own.secondFactor === true;
    }
    default:
      return isSsoSignIn(ctx?.path);
  }
}

type Store = Awaited<ReturnType<typeof getAuth>['$context']>['internalAdapter'];

/** `updatedAt` as it was: better-auth would move it, and an idle session's life with it. */
async function mark(
  store: Store,
  s: { token: string; updatedAt: Date },
  secondFactor: boolean,
): Promise<void> {
  await store.updateSession(s.token, { secondFactor, updatedAt: s.updatedAt });
}

/** The session `sessionId` of `userId` proved a second factor: a step-up, a backup code, a first enrollment. */
export async function confirmSecondFactor(userId: string, sessionId: string): Promise<void> {
  const store = (await getAuth().$context).internalAdapter;
  const s = (await store.listSessions(userId)).find((row) => row.id === sessionId);
  if (s && (s as { secondFactor?: boolean | null }).secondFactor !== true) {
    await mark(store, s, true);
  }
}

/** With no factor left on the account, what its sessions proved no longer holds. */
async function withdrawIfNoneLeft(userId: string): Promise<void> {
  if (await hasStepUpFactor(userId)) return;
  const store = (await getAuth().$context).internalAdapter;
  // Not "those with the proof": one being marked right now would keep it.
  for (const s of await store.listSessions(userId)) await mark(store, s, false);
  revalidatePrincipalsEverywhere();
}

const FACTOR_REMOVED = new Set(['/passkey/delete-passkey', '/two-factor/disable']);
/**
 * On a live session: the first passkey (any later one takes a step-up), or a
 * backup code. Enrolling TOTP replaces the session, so the create hook marks it.
 */
const FACTOR_SHOWN = new Set(['/passkey/verify-registration', '/two-factor/verify-backup-code']);

/**
 * After the two-factor plugin in the list: a password sign-in it let stand on an
 * account with TOTP came from a device it trusts (its thirty-day cookie), which
 * gave the code once. One it held at the challenge has no `newSession` left.
 */
export function secondFactorProof(): BetterAuthPlugin {
  return {
    id: 'zveltio-second-factor',
    hooks: {
      after: [
        {
          matcher: (ctx) =>
            ctx.path === '/sign-in/email' ||
            FACTOR_SHOWN.has(ctx.path ?? '') ||
            FACTOR_REMOVED.has(ctx.path ?? ''),
          // Awaited, and a failure fails the call: a proof is never left standing
          // after its factor, nor a person told they are in who is not.
          handler: createAuthMiddleware(async (ctx) => {
            if (isAPIError(ctx.context.returned)) return;
            if (ctx.path === '/sign-in/email') {
              const s = ctx.context.newSession;
              if (s?.user.twoFactorEnabled) await confirmSecondFactor(s.user.id, s.session.id);
              return;
            }
            // Without a live session the code was a sign-in, and the create hook's.
            const live = ctx.context.session;
            if (!live?.session) return;
            if (FACTOR_REMOVED.has(ctx.path)) return withdrawIfNoneLeft(live.user.id);
            await confirmSecondFactor(live.user.id, live.session.id);
          }),
        },
      ],
    },
  };
}
