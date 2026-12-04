/**
 * The sign-in block every session creator asks. The SSO session bridge itself
 * (`createBetterAuthSession`) lives in `lib/users.ts`: it writes through
 * better-auth, which this file must not import — the worker runtime inlines it.
 */

import { sql } from 'kysely';
import type { Database } from '../../db/index.js';

export const SIGN_IN_BLOCKED = 'This account is disabled.';

/** A refused sign-in. `code` matches the one better-auth's hook answers with,
 *  so an SSO extension can answer 403 instead of a 500. */
export class SignInBlockedError extends Error {
  readonly code = 'account_disabled';
  constructor() {
    super(SIGN_IN_BLOCKED);
    this.name = 'SignInBlockedError';
  }
}

/**
 * The user row `table` is barred from signing in now: banned, with no end or an
 * end still ahead (ADR 0066). The one TypeScript spelling of the rule; it asks
 * the SQL function that owns it (`zveltio_user_barred`, migration 138), so a
 * lapsed ban stops counting without a job lifting it. Every reader of
 * `"user".banned` asks this, never the column alone.
 */
export function userBarred(table = 'user') {
  return sql<boolean>`zveltio_user_barred(${sql.ref(`${table}.banned`)}, ${sql.ref(`${table}.banned_until`)})`;
}

/**
 * Whether `userId` may not sign in (`userBarred`; set by `setUserActive` in
 * `lib/users.ts` and by `users.import`). Asked wherever a session is created:
 * better-auth's `session.create.before` hook (password, magic link, passkey,
 * OAuth, two-factor) and `createBetterAuthSession` in `lib/users.ts`, which
 * checks the caller's own transaction first. Kept here, free of imports, because
 * the worker runtime inlines this file.
 */
export async function isSignInBlocked(db: Database, userId: string): Promise<boolean> {
  const r = await sql<{ barred: boolean }>`
    SELECT ${userBarred()} AS barred FROM "user" WHERE id = ${userId}
  `.execute(db);
  return r.rows[0]?.barred === true;
}
