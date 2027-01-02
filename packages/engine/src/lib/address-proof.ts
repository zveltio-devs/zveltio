/**
 * What an account keeps when somebody proves they own its address (ADR 0087,
 * amendment 2026-12-29). With self-registration on, anybody may register another
 * person's address first: until the address is confirmed, nothing on the account
 * was shown to belong to the owner of the mailbox.
 *
 *  - The verification link counts only where its account is signed in.
 *  - A password reset by mail takes everything out of an account not confirmed
 *    before it, second factors included, and confirms it.
 *  - A sign-in by mail (Better Auth's `revokeUnprovenAccountAccess`) or through an
 *    extension's provider takes everything out but the factors. An account that
 *    has one is confirmed when it is proved, not before: a reset would then find
 *    it confirmed, and leave its owner outside a stranger's factor.
 *  - An invitation confirms it when the token is the one only its mail carried.
 *  - An administrator confirms it by hand, shown what the account holds.
 */

import type { AuthContext } from 'better-auth';
import { APIError } from 'better-auth/api';
import type { Context } from 'hono';
import { type RawBuilder, sql } from 'kysely';
import { type Database, getDb } from '../db/index.js';
import { mailLanguage, renderAccountMail } from './account-mail.js';
import { VERIFY_LINK_PAGE } from './account-mail-texts.js';
import { auditLog } from './audit.js';
import { authPool, getAuth, revokeUserApiKeys } from './auth.js';
import { asEngineRole } from './role-window.js';
import { getCache } from './runtime/index.js';
import type { SecondFactorMarks } from './second-factor.js';
import { siteIdentity } from './site-identity.js';
import { closeStepUps, hasPassword, hasStepUpFactor, totpActive } from './step-up.js';
import { revalidatePrincipalsEverywhere } from './tenancy/index.js';
import { forgetDevices, revokeThroughCommit } from './users.js';

type Store = AuthContext['internalAdapter'];

/** The account as Better Auth read it. */
interface Account {
  id: string;
  email: string;
  emailVerified?: boolean | null;
}

/** What a value of `verification` must hold to be about this account: its id, or its address. */
const about = (user: { id: string; email: string }): [string, string] => [
  JSON.stringify(user.id),
  JSON.stringify(user.email),
];

/**
 * The account's single-use values, wherever Better Auth keeps them: the devices it
 * trusts, a TOTP challenge, a provider being linked, links and codes already mailed.
 */
export async function dropSingleUse(user: { id: string; email: string }): Promise<void> {
  const [byId, byEmail] = about(user);
  await sql`DELETE FROM verification
             WHERE value = ${user.id} OR strpos(value, ${byId}) > 0
                OR strpos(value, ${byEmail}) > 0`.execute(authPool());
  const cache = getCache();
  if (cache) {
    let cursor = '0';
    do {
      const [next, keys] = await cache.scan(cursor, 'MATCH', 'verification:*', 'COUNT', 500);
      cursor = next;
      for (const key of keys) {
        // JSON in JSON, up to three deep.
        const raw = (await cache.get(key))?.replaceAll('\\', '') ?? '';
        if (raw.includes(byId) || raw.includes(byEmail)) await cache.del(key);
      }
    } while (cursor !== '0');
  }
  // The one that names its account in the identifier, which is stored hashed.
  const store = (await getAuth().$context).internalAdapter;
  await store.deleteVerificationByIdentifier(`sign-in-otp-${user.email.toLowerCase()}`);
}

/**
 * Everything that signs in as `user`, and the devices their notifications go to,
 * gone in one transaction that holds the account's row: a passkey or key being
 * added is seen by it, or waits for it.
 * With `confirm`, the password the reset has just set stays and the same commit
 * confirms the address, so it is never confirmed beside an old factor.
 */
async function takeOut(user: Account, confirm: boolean, ip: string | null): Promise<void> {
  const { id } = user;
  // First: whatever a request adds after this finds its session gone and takes it
  // back (`refuseEnded`), and what it added before is found below.
  await (await getAuth().$context).internalAdapter.deleteUserSessions(id);
  const removed = await authPool()
    .transaction()
    .execute(async (trx) => {
      await sql`SELECT 1 FROM "user" WHERE id = ${id} FOR UPDATE`.execute(trx);
      const api_keys = await revokeUserApiKeys(trx, id);
      const gone = async (from: RawBuilder<unknown>) =>
        (await sql`DELETE FROM ${from} RETURNING id`.execute(trx)).rows.length;
      const passkeys = await gone(sql`passkey WHERE "userId" = ${id}`);
      const totp = await gone(sql`"twoFactor" WHERE "userId" = ${id}`);
      const external_accounts = await gone(
        sql`account WHERE "userId" = ${id} AND "providerId" <> 'credential'`,
      );
      // The row, not only the hash in it: a change of password under way writes to
      // the row it read, and would put the stranger's back.
      if (!confirm) await gone(sql`account WHERE "userId" = ${id}`);
      await gone(sql`session WHERE "userId" = ${id}`);
      await sql`UPDATE "user"
                   SET "twoFactorEnabled" = false, "passwordByMail" = false,
                       "emailVerified" = "emailVerified" OR ${confirm}, "updatedAt" = now()
                 WHERE id = ${id}`.execute(trx);
      const push_devices = await forgetDevices(trx, id);
      return { passkeys, totp, api_keys, external_accounts, push_devices };
    });
  await closeStepUps(id);
  // Those in Valkey, and one written while the transaction ran.
  await (await getAuth().$context).internalAdapter.deleteUserSessions(id);
  revalidatePrincipalsEverywhere(true);
  if (Object.values(removed).some((n) => n > 0)) {
    await auditLog(authPool(), {
      type: 'user.recovered_by_mail',
      tenantId: null,
      resourceId: id,
      resourceType: 'user',
      ...(ip ? { ip } : {}),
      metadata: removed,
    });
  }
}

/**
 * Before a reset by mail sets the password: an account whose address nobody has
 * confirmed is emptied. It stays unconfirmed, so a reset that fails half-way
 * leaves nobody in, and the next one starts from the same place.
 */
export async function emptyUnconfirmed(user: Account, ip: string | null): Promise<void> {
  if (!user.emailVerified) await takeOut(user, false, ip);
}

/**
 * After it, `user` being the account as the reset found it: emptied once more of
 * what was added meanwhile, and confirmed. One confirmed already keeps its factors,
 * and only its push devices go: a stolen one would go on showing its notifications.
 */
export async function recoverAccount(user: Account, ip: string | null): Promise<void> {
  if (user.emailVerified) {
    // The sessions first (Better Auth ends them after this): none is left to add one back.
    await (await getAuth().$context).internalAdapter.deleteUserSessions(user.id);
    await forgetDevices(authPool(), user.id);
    // Those ended before the reset, and one made between that and its sessions' end.
    await revokeUserApiKeys(authPool(), user.id);
    return;
  }
  await dropSingleUse(user);
  await takeOut(user, true, ip);
}

/** Confirm the address, unless the account has a factor: then false, until it is proved. */
async function confirmUnlessFactor(trx: Database, userId: string): Promise<boolean> {
  await sql`SELECT 1 FROM "user" WHERE id = ${userId} FOR UPDATE`.execute(trx);
  const r = await sql`
    UPDATE "user" u SET "emailVerified" = true, "updatedAt" = now()
     WHERE u.id = ${userId}
       AND NOT EXISTS (SELECT 1 FROM passkey p WHERE p."userId" = u.id)
       AND NOT (u."twoFactorEnabled"
                AND EXISTS (SELECT 1 FROM "twoFactor" t WHERE t."userId" = u.id AND t.verified))
    RETURNING u.id`.execute(trx);
  return r.rows.length > 0;
}

/** Confirm the address, in the sessions cached in Valkey too. */
export async function markConfirmed(userId: string): Promise<void> {
  await (await getAuth().$context).internalAdapter.updateUser(userId, { emailVerified: true });
}

/**
 * The account an invitation was accepted for, by a token only its mailbox was sent:
 * the one just made for it, or the one signed in (`session`). The link proves no more
 * than a verification link does, and no less. An account with a factor this session
 * has not proved waits for the proof, as after a sign-in by mail.
 */
export async function confirmByInvitation(
  userId: string,
  session?: SecondFactorMarks,
): Promise<void> {
  if (session?.secondFactor === true || !(await hasStepUpFactor(userId))) {
    await markConfirmed(userId);
  }
}

/** What signs in to an account, for an administrator about to vouch for it. */
export interface AccountHoldings {
  password: boolean;
  passkeys: number;
  totp: boolean;
  /** Those that work now. A password reset ends them on a confirmed account too (ADR 0010). */
  api_keys: number;
  /** The providers linked to it: `google`, or the id of an SSO provider. */
  external_accounts: string[];
}

export async function accountHolds(userId: string): Promise<AccountHoldings> {
  const pool = authPool();
  const passkeys = await sql<{ n: number }>`
    SELECT count(*)::int AS n FROM passkey WHERE "userId" = ${userId}`.execute(pool);
  const keys = await sql<{ n: number }>`
    SELECT count(*)::int AS n FROM zv_api_keys
     WHERE created_by = ${userId} AND is_active
       AND (expires_at IS NULL OR expires_at > now())`.execute(pool);
  const linked = await sql<{ provider: string }>`
    SELECT DISTINCT "providerId" AS provider FROM account
     WHERE "userId" = ${userId} AND "providerId" <> 'credential' ORDER BY 1`.execute(pool);
  return {
    password: await hasPassword(userId),
    passkeys: passkeys.rows[0]?.n ?? 0,
    totp: await totpActive(userId),
    api_keys: keys.rows[0]?.n ?? 0,
    external_accounts: linked.rows.map((r) => r.provider),
  };
}

/** The sign-ins by mail that take an unconfirmed account over (`revokeUnprovenAccountAccess`). */
export const TAKES_OVER = new Set(['/magic-link/verify', '/sign-in/email-otp']);

/**
 * `store` for one of them. Better Auth has deleted the password, the external
 * accounts and the sessions when it confirms the address; the API keys and the push
 * devices go here, before that, and an account with a factor is left unconfirmed.
 */
export function takingOver(store: Store): Store {
  return {
    ...store,
    updateUser: (async (userId: string, data: { emailVerified?: boolean }) => {
      if (data.emailVerified !== true) return store.updateUser(userId, data);
      await authPool()
        .transaction()
        .execute(async (trx) => {
          await revokeUserApiKeys(trx, userId);
          await forgetDevices(trx, userId);
          await confirmUnlessFactor(trx, userId);
        });
      return store.findUserById(userId);
    }) as Store['updateUser'],
  };
}

/**
 * An extension's provider signs in to an account whose address is not confirmed:
 * the same, on the sign-in's own transaction. True when the account still owes the
 * proof of its factor.
 */
export async function takeOverByProvider(trx: Database, userId: string): Promise<boolean> {
  const confirmed = await asEngineRole(trx, async () => {
    const confirmed = await confirmUnlessFactor(trx, userId);
    await sql`DELETE FROM account WHERE "userId" = ${userId}`.execute(trx);
    await forgetDevices(trx, userId);
    return confirmed;
  });
  // The sessions, and the API keys with them.
  await revokeThroughCommit(trx, getDb(), userId);
  return !confirmed;
}

/** The field that holds the password a session was just opened with. */
const PASSWORD_OF = new Map([
  ['/sign-in/email', 'password'],
  ['/change-password', 'newPassword'],
]);

/**
 * A password was checked, then a reset emptied the account before the session was
 * written: the session is taken back. A reset's credential is a new row, so only
 * one made in the last minute is worth a second look.
 */
export async function refuseReplacedPassword(
  session: { userId: string; token: string },
  ctx: { path?: string; body?: Record<string, unknown> } | null | undefined,
): Promise<void> {
  const field = PASSWORD_OF.get(ctx?.path ?? '');
  if (!field) return;
  const r = await sql<{ password: string | null; fresh: boolean }>`
    SELECT password, "createdAt" > now() - interval '1 minute' AS fresh FROM account
     WHERE "userId" = ${session.userId} AND "providerId" = 'credential'`.execute(authPool());
  const now = r.rows[0];
  if (now && !now.fresh) return;
  const given = ctx?.body?.[field];
  if (
    now?.password &&
    typeof given === 'string' &&
    (await Bun.password.verify(given, now.password).catch(() => false))
  ) {
    return;
  }
  await (await getAuth().$context).internalAdapter.deleteSession(session.token);
  throw new APIError('UNAUTHORIZED', {
    code: 'INVALID_EMAIL_OR_PASSWORD',
    message: 'The password of this account has just been changed.',
  });
}

/** What a hook of Better Auth knows of a request that adds a factor to its own account. */
interface EnrollCtx {
  path?: string;
  body?: { response?: { id?: unknown } } | null;
  context?: { session?: { session: { userId: string; token: string } } | null };
}

/** The requests that add a passkey or a TOTP; the last puts a new session in place of its own. */
const ENROLS = new Set([
  '/passkey/verify-registration',
  '/two-factor/enable',
  '/two-factor/verify-totp',
]);

/**
 * A request was let in by its session, which then ended (a reset by mail, an
 * administrator's) before the request wrote a factor: the factor is taken back, and
 * `opened`, the session it opened, with it. Asked after the write, so what ends the
 * sessions first and the factors after them finds the factor, or this does.
 */
export async function refuseEnded(
  ctx: EnrollCtx | null | undefined,
  opened?: { userId: string; token: string },
): Promise<void> {
  const own = ctx?.context?.session?.session;
  if (!own || !ENROLS.has(ctx?.path ?? '') || own.token === opened?.token) return;
  const store = (await getAuth().$context).internalAdapter;
  if (await store.findSession(own.token)) return;
  if (opened) await store.deleteSession(opened.token);
  const credential = ctx?.body?.response?.id;
  if (typeof credential === 'string') {
    await sql`DELETE FROM passkey WHERE "userId" = ${own.userId}
                 AND "credentialID" = ${credential}`.execute(authPool());
  } else {
    await sql`DELETE FROM "twoFactor" WHERE "userId" = ${own.userId}
                 AND verified IS NOT TRUE`.execute(authPool());
    await sql`UPDATE "user" u SET "twoFactorEnabled" = false
               WHERE u.id = ${own.userId} AND NOT EXISTS (
                 SELECT 1 FROM "twoFactor" t WHERE t."userId" = u.id)`.execute(authPool());
  }
  throw new APIError('UNAUTHORIZED', {
    code: 'SESSION_ENDED',
    message: 'The session of this request has ended. Sign in again.',
  });
}

const SIGN_IN_TO_VERIFY = 'sign_in_to_verify';

/**
 * Better Auth's hook before a verification link confirms an address. The link
 * proves the mailbox, not who made the account, so whoever opens it must be signed
 * in to that account, with the factor it owes proved.
 */
export async function refuseUnlessSignedIn(user: { id: string }, request?: Request): Promise<void> {
  const own = request && (await getAuth().api.getSession({ headers: request.headers }));
  if (own && own.user.id === user.id) {
    const s = own.session as SecondFactorMarks;
    if (s.secondFactorOwed !== true || s.secondFactor === true) return;
  }
  throw new APIError('FORBIDDEN', {
    code: SIGN_IN_TO_VERIFY,
    message:
      'Sign in to this account in this browser, then open the link again. ' +
      'If you did not create the account, reset its password instead.',
  });
}

/**
 * That refusal, for a person: the link was opened from a mail, so no front end is
 * there to say what to do, and a `callbackURL` need not know the code. Anything
 * that did not ask for a page gets `answer` as it is.
 */
export async function verifyLinkAnswer(
  c: Context,
  db: Database,
  answer: Response,
): Promise<Response> {
  if (answer.status !== 403 || !c.req.header('accept')?.includes('text/html')) return answer;
  const { code } = (await answer.clone().json()) as { code?: string };
  if (code !== SIGN_IN_TO_VERIFY) return answer;
  const site = await siteIdentity(db);
  const wanted = (c.req.header('accept-language') ?? '').split(',');
  const language = wanted.map((tag) => mailLanguage(tag.split(';')[0])).find((l) => l) ?? 'en';
  const { subject, html } = renderAccountMail(VERIFY_LINK_PAGE[language], {
    site: site.name,
    link: site.url,
  });
  const title = Bun.escapeHTML(subject);
  return c.html(
    `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><title>${title}</title>` +
      '<meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light dark">' +
      '<style>body{font:1rem/1.5 system-ui,sans-serif;max-width:36rem;margin:12vh auto;padding:0 1rem}</style>' +
      `</head><body><main><h1>${title}</h1>${html}</main></body></html>`,
    403,
    {
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      // The address of this page holds the link's token.
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
    },
  );
}
