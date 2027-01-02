/**
 * The proof of a second factor, on the session (ADR 0087): `session.secondFactor`,
 * true once the session signed in with one or confirmed one since.
 *
 * Recorded whether or not the instance demands it (`two_factor_enabled`), so the
 * day the demand is turned on, who already proved a factor is not asked again.
 * `middleware/second-factor.ts` is what refuses a session without it.
 *
 * `session.secondFactorOwed` is the account's own demand, whatever the instance's:
 * set on a session that rests on the mailbox alone (a mailed link or code, or a
 * password a mailed link set) on an account that has a factor, which stays
 * refused until it proves one.
 *
 * A better-auth session field, so it is where the session is, the table or
 * Valkey, and a session better-auth replaces hands it to its successor. `input:
 * false`: no request sets it.
 */

import type { BetterAuthPlugin } from 'better-auth';
import { createAuthMiddleware, isAPIError } from 'better-auth/api';
import { sql } from 'kysely';
import { dropSingleUse, refuseEnded } from './address-proof.js';
import { authPool, getAuth } from './auth.js';
import { secondFactorRequired } from './service-settings.js';
import { hasStepUpFactor, isSsoSignIn, openConfigWindow, userVerified } from './step-up.js';
import { revalidatePrincipalsEverywhere } from './tenancy/index.js';

export const SECOND_FACTOR_FIELD = {
  secondFactor: { type: 'boolean', required: false, input: false },
  secondFactorOwed: { type: 'boolean', required: false, input: false },
} as const;

/** What a session says of its second factor. */
export interface SecondFactorMarks {
  secondFactor?: boolean | null;
  secondFactorOwed?: boolean | null;
}

/**
 * Is this session refused until it proves a second factor: because the instance
 * demands one of everybody, or because the account's own is still to be asked?
 */
export function lacksSecondFactor(session: SecondFactorMarks): boolean {
  if (session.secondFactor === true) return false;
  return secondFactorRequired() || session.secondFactorOwed === true;
}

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
 * presented. Everything not named proves none: a password alone, a magic link, an e-mailed code,
 * a social provider, a sign-up.
 */
function provesSecondFactor(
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

/**
 * The sign-ins that rest on a mailbox alone. Better Auth asks for TOTP only after
 * a password, so whoever reads the mail would be past the account's factor.
 */
const BY_MAIL = new Set(['/magic-link/verify', '/sign-in/email-otp', '/verify-email']);

/**
 * Record where the account's password comes from: `true` before a mailed link
 * sets it, `false` after its owner changes it from inside the account. An account
 * with no factor has none to go past, and is not marked: a factor added later is
 * added with the password, by whoever knows it.
 */
export async function notePasswordByMail(userId: string, byMail: boolean): Promise<void> {
  const mark = byMail && (await hasStepUpFactor(userId));
  await sql`UPDATE "user" SET "passwordByMail" = ${mark}
             WHERE id = ${userId} AND "passwordByMail" IS DISTINCT FROM ${mark}`.execute(
    authPool(),
  );
}

/** Was the account's password set through its mailbox, past a factor it had? */
async function passwordByMail(userId: string): Promise<boolean> {
  const r = await sql<{ yes: boolean | null }>`
    SELECT "passwordByMail" AS yes FROM "user" WHERE id = ${userId}`.execute(authPool());
  return r.rows[0]?.yes === true;
}

/** What the session being created says of a second factor. */
export async function secondFactorMarks(
  session: { userId: string; secondFactor?: boolean | null },
  ctx: CreateCtx | null | undefined,
): Promise<SecondFactorMarks> {
  if (provesSecondFactor(session, ctx)) return { secondFactor: true };
  const byMail =
    BY_MAIL.has(ctx?.path ?? '') ||
    (ctx?.path === '/sign-in/email' && (await passwordByMail(session.userId)));
  if (!byMail) return {};
  return (await hasStepUpFactor(session.userId)) ? { secondFactorOwed: true } : {};
}

type Store = Awaited<ReturnType<typeof getAuth>['$context']>['internalAdapter'];

/** `updatedAt` as it was: better-auth would move it, and an idle session's life with it. */
async function mark(
  store: Store,
  s: { token: string; updatedAt: Date },
  marks: SecondFactorMarks,
): Promise<void> {
  await store.updateSession(s.token, { ...marks, updatedAt: s.updatedAt });
}

/**
 * The session `sessionId` of `userId` proved a second factor: a step-up, a backup
 * code, a first enrollment. One that owed it was opened from the mailbox, so the
 * account's address is confirmed too (lib/address-proof.ts).
 */
export async function confirmSecondFactor(userId: string, sessionId: string): Promise<void> {
  const store = (await getAuth().$context).internalAdapter;
  const s = (await store.listSessions(userId)).find((row) => row.id === sessionId);
  if (!s || (s as SecondFactorMarks).secondFactor === true) return;
  await mark(store, s, { secondFactor: true });
  if ((s as SecondFactorMarks).secondFactorOwed === true) {
    await store.updateUser(userId, { emailVerified: true });
  }
}

/** With no factor left on the account, what its sessions proved no longer holds. */
async function withdrawIfNoneLeft(userId: string): Promise<void> {
  if (await hasStepUpFactor(userId)) return;
  await notePasswordByMail(userId, false);
  const store = (await getAuth().$context).internalAdapter;
  // Not "those with the proof": one being marked right now would keep it.
  for (const s of await store.listSessions(userId)) {
    await mark(store, s, { secondFactor: false, secondFactorOwed: false });
  }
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
            ctx.path === '/two-factor/enable' ||
            ctx.path === '/two-factor/verify-totp' ||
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
            if (ctx.path === '/two-factor/verify-totp') {
              // The code that turns the authenticator on, in the session that replaces this one.
              // With no session before it, the code was a sign-in, which opens nothing (ADR 0010).
              const s = ctx.context.newSession;
              if (s && ctx.context.session?.session)
                await openConfigWindow(s.session.id, s.user.id, 'totp');
              return;
            }
            await refuseEnded(ctx);
            if (ctx.path === '/two-factor/enable') {
              // A device trusted with the authenticator before this one gave no code of
              // this one: its cookie names a record that goes, with every other link
              // and code already sent for the account.
              const user = ctx.context.session?.user;
              if (user) await dropSingleUse(user);
              return;
            }
            // Without a live session the code was a sign-in, and the create hook's.
            const live = ctx.context.session;
            if (!live?.session) return;
            if (FACTOR_REMOVED.has(ctx.path)) return withdrawIfNoneLeft(live.user.id);
            // A backup code of a TOTP nobody finished setting up proves no factor.
            if (!(await hasStepUpFactor(live.user.id))) return;
            await confirmSecondFactor(live.user.id, live.session.id);
            if (ctx.path === '/passkey/verify-registration') {
              await openConfigWindow(live.session.id, live.user.id, 'passkey');
            }
          }),
        },
      ],
    },
  };
}
