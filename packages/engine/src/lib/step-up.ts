/**
 * God step-up (RFC extension model v3, "Installing and trusting code", item 3).
 *
 * A session alone does not install code. A mutation that does asks for a token
 * minted by a fresh passkey assertion (with user verification) or a TOTP code
 * from an enrolled authenticator app — bound to that session and to one named action, good for two
 * minutes and for one use. There is no password fallback: a password is what a
 * stolen session's owner is most likely to have lost along with it.
 *
 * Challenges, tokens and spent TOTP codes are rows in Better Auth's
 * `verification` table, on its own pool (`authPool`): a credential table that no
 * request or extension role can read (tenant-manager's credential list,
 * ext-db-role's NEVER_GRANTED). Each row's id is a SHA-256 over the secret, the
 * session id and the action, so a lookup with any of the three different finds
 * nothing, and the stored value never yields a usable secret.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Context } from 'hono';
import { sql } from 'kysely';
import {
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import { auth, authPool, passkeyRelyingParty } from './auth.js';
import { isEmailConfigured } from './email.js';
import { type RequestSession, requestSession } from '../middleware/session-prefetch.js';
import { refuseWithoutSession } from './admin-guard.js';
import { isTooManyAttempts, tooManyAttempts } from './sign-in-attempts.js';

export type StepUpMethod = 'passkey' | 'totp';

/** The twoFactor plugin's endpoint; the module's `auth` type does not carry plugin endpoints. */
interface TotpApi {
  verifyTOTP(args: { headers: Headers; body: { code: string } }): Promise<unknown>;
}

declare module 'hono' {
  interface ContextVariableMap {
    /** How the request's step-up token was earned, for the god audit row. */
    stepUpMethod?: StepUpMethod;
  }
}

export const STEP_UP_HEADER = 'X-Zveltio-Step-Up';
const TTL_SECONDS = 120;
/** `extension.install:crm`, `extension.config:storage/x`, `factor.passkey.add`. */
const ACTION_RE = /^[a-z][a-z0-9._-]*(:[a-z0-9._@/-]+)?$/i;

export const isStepUpAction = (a: unknown): a is string =>
  typeof a === 'string' && a.length <= 200 && ACTION_RE.test(a);

/** The user-verified flag of an assertion: a PIN or a fingerprint, not only a touch. */
export function userVerified(authenticatorData: unknown): boolean {
  if (typeof authenticatorData !== 'string') return false;
  return ((Buffer.from(authenticatorData, 'base64url')[32] ?? 0) & 0x04) !== 0;
}

export const rowId = (kind: string, ...parts: string[]) =>
  `step-up-${kind}:${createHash('sha256').update(parts.join('\n')).digest('base64url')}`;

interface PasskeyRow {
  id: string;
  credentialID: string;
  publicKey: string;
  counter: number;
  transports: string | null;
}

/** The factors that can step up: passkeys, and TOTP once its enrollment is verified. */
async function factorsOf(userId: string): Promise<{ passkeys: PasskeyRow[]; totp: boolean }> {
  const db = authPool();
  const passkeys = await sql<PasskeyRow>`
    SELECT id, "credentialID", "publicKey", counter, transports
      FROM passkey WHERE "userId" = ${userId}`.execute(db);
  const totp = await sql<{ enabled: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM "user" u JOIN "twoFactor" t ON t."userId" = u.id
       WHERE u.id = ${userId} AND u."twoFactorEnabled" AND t.verified
    ) AS enabled`.execute(db);
  return { passkeys: passkeys.rows, totp: totp.rows[0]?.enabled === true };
}

export async function hasStepUpFactor(userId: string): Promise<boolean> {
  const { passkeys, totp } = await factorsOf(userId);
  return passkeys.length > 0 || totp;
}

export async function totpActive(userId: string): Promise<boolean> {
  return (await factorsOf(userId)).totp;
}

export async function hasPassword(userId: string): Promise<boolean> {
  const r = await sql<{ yes: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM account
       WHERE "userId" = ${userId} AND "providerId" = 'credential' AND password IS NOT NULL
    ) AS yes`.execute(authPool());
  return r.rows[0]?.yes === true;
}

/**
 * Better Auth's endpoints that create a session from an OAuth provider's answer,
 * a magic link or a single sign-on provider (ADR 0064): each proves who signs in
 * without a password (owner 2026-11-22, SSO 2026-12-05).
 */
const SIGN_IN_ORIGIN_PATHS = new Map<string, SignInOrigin>([
  ['/callback/:id', 'oauth'],
  ['/sign-in/social', 'oauth'],
  ['/magic-link/verify', 'magic_link'],
  ['/sign-in/email-otp', 'email_code'],
  ['/sso/callback/:providerId', 'sso'],
  ['/sso/saml2/sp/acs/:providerId', 'sso'],
]);
/** Is this better-auth's endpoint that ends a sign-in through a SAML or OIDC provider? */
export const isSsoSignIn = (path: string | undefined): boolean =>
  path !== undefined && SIGN_IN_ORIGIN_PATHS.get(path) === 'sso';
const SIGN_IN_ORIGIN_SECONDS = 300;
/**
 * Which sign-in it was: the audit's `confirmed_by` for a first factor it confirms.
 * `sso` is a sign-in provider's: the engine's SAML/OIDC, or an extension's
 * through `host.identity.signIn` (`createBetterAuthSession`'s `signInOrigin`).
 */
export type SignInOrigin = 'oauth' | 'magic_link' | 'email_code' | 'sso';
// The row kind keeps its first name: renaming it would only orphan live rows.
const SIGN_IN_ORIGIN_KIND = 'oauth-sign-in';

/** Note that a sign-in of kind `origin` created the session `token`, for five minutes. */
export async function noteSignInOrigin(token: string, origin: SignInOrigin): Promise<void> {
  await put(rowId(SIGN_IN_ORIGIN_KIND, token), SIGN_IN_ORIGIN_KIND, origin, SIGN_IN_ORIGIN_SECONDS);
}

/**
 * Note a session a passwordless sign-in endpoint is creating; called from Better
 * Auth's session create hook, the one place that sees both the new token and the
 * endpoint. The session row records neither the method nor survives a replacement
 * unchanged, so this row — five minutes, keyed by the token's hash — is the record.
 */
export async function noteSessionOrigin(token: string, path: string | undefined): Promise<void> {
  const origin = path && SIGN_IN_ORIGIN_PATHS.get(path);
  if (origin) await noteSignInOrigin(token, origin);
}

/** The sign-in that created this session at most five minutes ago, if one did. */
export async function signInOrigin(sessionToken: string): Promise<SignInOrigin | undefined> {
  const r = await sql<{ value: string }>`
    SELECT value FROM verification
     WHERE id = ${rowId(SIGN_IN_ORIGIN_KIND, sessionToken)} AND "expiresAt" > now()`.execute(
    authPool(),
  );
  const v = r.rows[0]?.value;
  if (v === undefined) return undefined;
  // A row written before the origin was recorded holds '': only OAuth wrote those.
  return v === 'magic_link' || v === 'sso' ? v : 'oauth';
}

/**
 * What enrolls this account's first factor: its password; or, with none, this
 * session if an OAuth, magic-link or sign-in provider's sign-in created it at
 * most five minutes ago, else a new sign-in.
 */
export type FirstFactor = 'password' | 'recent_sign_in' | 'sign_in_again';

export async function firstFactorRule(userId: string, sessionToken: string): Promise<FirstFactor> {
  if (await hasPassword(userId)) return 'password';
  return (await signInOrigin(sessionToken)) ? 'recent_sign_in' : 'sign_in_again';
}

/**
 * Must this account confirm its address before it adds a first factor (ADR 0087,
 * amendment 2026-12-29)? Whoever registers another person's address could
 * otherwise put their own factor on it. Only where a mail server is set, or
 * nobody could confirm; never for god, whose address counts as confirmed: a mail
 * server that does not answer is repaired in Settings, behind a step-up.
 */
export async function addressFirst(userId: string): Promise<boolean> {
  if (!isEmailConfigured()) return false;
  const r = await sql`SELECT 1 FROM "user"
     WHERE id = ${userId} AND "emailVerified" IS NOT TRUE AND role <> 'god'`.execute(authPool());
  return r.rows.length > 0 && !(await hasStepUpFactor(userId));
}

/** `errors.first_factor` of a refusal whose account confirms its address before anything else. */
export const CONFIRM_ADDRESS = 'confirm_address';

/** Store a row; false when one with this id is already there (a replayed TOTP code). */
export async function put(
  id: string,
  kind: string,
  value: string,
  ttl = TTL_SECONDS,
): Promise<boolean> {
  const db = authPool();
  // Better Auth never reads these, so nothing else sweeps them.
  await sql`DELETE FROM verification
             WHERE identifier LIKE 'step-up:%' AND "expiresAt" < now()`.execute(db);
  const r = await sql<{ id: string }>`
    INSERT INTO verification (id, identifier, value, "expiresAt")
    VALUES (${id}, ${`step-up:${kind}`}, ${value}, now() + make_interval(secs => ${ttl}))
    ON CONFLICT (id) DO NOTHING RETURNING id`.execute(db);
  return r.rows.length === 1;
}

/**
 * Wrong TOTP codes an account may send to step-up per window. The per-IP auth
 * limit alone let a stolen session guess from as many addresses as it had: one
 * code in ~333k is accepted, and nothing counted per account.
 */
const TOTP_MAX_FAILURES = 5;
const TOTP_FAILURE_SECONDS = 900;

/**
 * Reserve one TOTP attempt for `userId`: the row's id when it is within the
 * budget, else null. Reserved before the code is checked, so concurrent guesses
 * each see the others' rows and at most `TOTP_MAX_FAILURES` get through.
 */
async function reserveTotpAttempt(userId: string): Promise<string | null> {
  const id = rowId('totp-attempt', randomBytes(16).toString('base64url'));
  const kind = `totp-attempt:${userId}`;
  await put(id, kind, '', TOTP_FAILURE_SECONDS);
  const r = await sql<{ n: number }>`
    SELECT count(*)::int AS n FROM verification
     WHERE identifier = ${`step-up:${kind}`} AND "expiresAt" > now()`.execute(authPool());
  if ((r.rows[0]?.n ?? 0) <= TOTP_MAX_FAILURES) return id;
  await take(id); // A refused attempt does not extend the lock.
  return null;
}

/** A live row's value, left in place. */
export async function peek(id: string): Promise<string | null> {
  const r = await sql<{ value: string }>`
    SELECT value FROM verification WHERE id = ${id} AND "expiresAt" > now()`.execute(authPool());
  return r.rows[0]?.value ?? null;
}

/** Delete and return a live row: the one statement makes it single-use under concurrency. */
export async function take(id: string): Promise<string | null> {
  const r = await sql<{ value: string }>`
    DELETE FROM verification WHERE id = ${id} AND "expiresAt" > now() RETURNING value`.execute(
    authPool(),
  );
  return r.rows[0]?.value ?? null;
}

/**
 * The refusal of an account with no factor for `action`, and what adds its first one:
 * `first_factor` rides in `errors`, the one extra member the problem+json envelope keeps.
 */
async function enrollmentRequired(
  c: Context,
  session: RequestSession,
  action: string,
): Promise<Response> {
  const userId = session.user.id;
  return c.json(
    {
      error:
        'This action needs a passkey or an authenticator app on your account. Add one in your security settings first.',
      code: 'step_up_enrollment_required',
      errors: {
        first_factor:
          // Erasing the account adds no factor: `reauthenticate` asks for the password.
          action !== 'account.delete' && (await addressFirst(userId))
            ? CONFIRM_ADDRESS
            : await firstFactorRule(userId, session.session.token),
      },
    },
    403,
  );
}

/** POST /api/auth/step-up/options — what the client must present for `action`. */
export async function stepUpOptions(c: Context): Promise<Response> {
  const session = await requestSession(c, auth);
  if (!session) return refuseWithoutSession(c);
  const body = (await c.req.json().catch(() => ({}))) as { action?: unknown };
  if (!isStepUpAction(body.action)) return c.json({ error: 'A valid action is required' }, 400);

  const { passkeys, totp } = await factorsOf(session.user.id);
  if (passkeys.length > 0) {
    const options = await generateAuthenticationOptions({
      rpID: passkeyRelyingParty().rpID,
      userVerification: 'required',
      timeout: TTL_SECONDS * 1000,
      allowCredentials: passkeys.map((p) => ({
        id: p.credentialID,
        transports: p.transports?.split(',').filter(Boolean) as AuthenticatorTransportFuture[],
      })),
    });
    await put(
      rowId('challenge', options.challenge, session.session.id, body.action),
      'challenge',
      '',
    );
    // `totp`: the authenticator app is accepted too, for a key that cannot verify its user.
    return c.json({ method: 'passkey', action: body.action, options, totp });
  }
  if (totp) return c.json({ method: 'totp', action: body.action });
  return enrollmentRequired(c, session, body.action);
}

/** POST /api/auth/step-up/verify — a passkey assertion or TOTP code in, a token out. */
export async function stepUpVerify(c: Context): Promise<Response> {
  const session = await requestSession(c, auth);
  if (!session) return refuseWithoutSession(c);
  const body = (await c.req.json().catch(() => ({}))) as {
    action?: unknown;
    response?: AuthenticationResponseJSON;
    code?: unknown;
  };
  const action = body.action;
  if (!isStepUpAction(action)) return c.json({ error: 'A valid action is required' }, 400);
  const sessionId = session.session.id;
  const userId = session.user.id;
  const refuse = (error: string) => c.json({ error, code: 'step_up_failed' }, 403);

  const { passkeys, totp } = await factorsOf(userId);
  let method: StepUpMethod;
  // A code is taken whenever TOTP is enrolled, beside a passkey too (owner, 2026-10-18).
  if (passkeys.length > 0 && !(totp && body.code !== undefined)) {
    const resp = body.response;
    let challenge: unknown;
    try {
      challenge = JSON.parse(
        Buffer.from(resp?.response?.clientDataJSON ?? '', 'base64url').toString('utf8'),
      ).challenge;
    } catch {
      return refuse('A passkey assertion is required');
    }
    if (typeof challenge !== 'string') return refuse('A passkey assertion is required');
    if ((await take(rowId('challenge', challenge, sessionId, action))) === null) {
      return refuse('The challenge is unknown, expired, or for another action');
    }
    const pk = passkeys.find((p) => p.credentialID === resp?.id);
    if (!resp || !pk) return refuse('That passkey is not registered to this account');
    // A security key with no PIN signs on a touch: that proves a key, not its owner.
    if (!userVerified(resp.response.authenticatorData)) {
      return c.json(
        {
          error: `This passkey confirmed a touch but not you. Set a PIN or turn on fingerprint or face unlock for it, then try again${totp ? ', or use the code from your authenticator app' : ''}.`,
          code: 'step_up_user_verification_required',
        },
        403,
      );
    }
    const { rpID, origin } = passkeyRelyingParty();
    let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
    try {
      verification = await verifyAuthenticationResponse({
        response: resp,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        credential: {
          id: pk.credentialID,
          publicKey: new Uint8Array(Buffer.from(pk.publicKey, 'base64')),
          counter: pk.counter,
        },
        // Unlike Better Auth's passkey sign-in, which takes presence alone.
        requireUserVerification: true,
      });
    } catch {
      return refuse('The passkey assertion did not verify');
    }
    if (!verification.verified) return refuse('The passkey assertion did not verify');
    // Compare-and-set: two concurrent assertions read the same stored counter and
    // both verify; only the one whose update lands counts. An authenticator that
    // never counts (0 stored, 0 sent) is left alone, as the library allows.
    const newCounter = verification.authenticationInfo.newCounter;
    const advanced = await sql`UPDATE passkey SET counter = ${newCounter}
               WHERE id = ${pk.id}
                 AND (counter < ${newCounter} OR (counter = 0 AND ${newCounter} = 0))
               RETURNING id`.execute(authPool());
    if (advanced.rows.length === 0) return refuse('The passkey assertion did not verify');
    method = 'passkey';
  } else if (totp) {
    const code = body.code;
    if (typeof code !== 'string' || !/^\d{6}$/.test(code))
      return refuse('A 6-digit code is required');
    const attempt = await reserveTotpAttempt(userId);
    if (!attempt) {
      return c.json(
        {
          error: 'Too many wrong codes. Wait a few minutes, then try again.',
          code: 'step_up_locked',
        },
        429,
      );
    }
    try {
      // Better Auth's own check, against its encrypted secret; with a session it
      // verifies and creates nothing.
      await (auth.api as unknown as TotpApi).verifyTOTP({
        headers: c.req.raw.headers,
        body: { code },
      });
    } catch {
      return refuse('The code is not valid'); // The attempt row stays: it was a guess.
    }
    await take(attempt);
    // A code stays valid for its whole window; one code mints one token.
    if (!(await put(rowId('totp', userId, code), 'totp', ''))) {
      return refuse('This code was already used. Wait for the next one.');
    }
    method = 'totp';
  } else {
    return enrollmentRequired(c, session, action);
  }

  const token = await mintStepUpToken(sessionId, userId, action, method);
  return c.json({ token, method, action, expires_in: TTL_SECONDS });
}

/**
 * A step-up token for `action` on session `sessionId`, earned with `method`; it
 * opens that session's configuration window and proves its second factor (ADR
 * 0087), as any step-up does. Callers have
 * checked the factor: `stepUpVerify` here, a browser confirmation for the CLI
 * (lib/cli-sign-in.ts).
 */
export async function mintStepUpToken(
  sessionId: string,
  userId: string,
  action: string,
  method: StepUpMethod,
): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await put(rowId('token', token, sessionId, action), `token:${userId}`, method);
  await openConfigWindow(sessionId, userId, method);
  const { confirmSecondFactor } = await import('./second-factor.js');
  await confirmSecondFactor(userId, sessionId);
  return token;
}

/**
 * How long a step-up opens configuration changes to its session (ADR 0006: an
 * XSS in the App riding an administrator's cookie meets this, not the cookie
 * alone). Fixed from the step-up, never slid by use. Any step-up opens it, so
 * the per-action ones (extensions, factors) that ask a token on top count too.
 */
export const CONFIG_WINDOW_SECONDS = 300;
/** The action a configuration refusal names: the client steps up for it and retries. */
export const CONFIG_ACTION = 'config';

/**
 * Also when a factor is added: who adds it has just used it, and proved the password
 * or an older factor before (ADR 0010, amendment 2027-01-01).
 */
export async function openConfigWindow(
  sessionId: string,
  userId: string,
  method: StepUpMethod,
): Promise<void> {
  await sql`
    INSERT INTO verification (id, identifier, value, "expiresAt")
    VALUES (${rowId('window', sessionId)}, ${`step-up:window:${userId}`}, ${method},
            now() + make_interval(secs => ${CONFIG_WINDOW_SECONDS}))
    ON CONFLICT (id) DO UPDATE SET value = excluded.value, "expiresAt" = excluded."expiresAt"
  `.execute(authPool());
}

/**
 * Close every step-up `userId` holds, on all their sessions: the configuration
 * window and unspent tokens. Called when a factor goes or the password changes
 * (lib/auth.ts, lib/users.ts): a step-up proves the factors the account had then,
 * so it must not outlive one of them. Rows are found by the user in their
 * `identifier`; their ids hash the session and cannot be listed.
 */
export async function closeStepUps(userId: string): Promise<void> {
  await sql`DELETE FROM verification
             WHERE identifier IN (${`step-up:window:${userId}`}, ${`step-up:token:${userId}`})`.execute(
    authPool(),
  );
}

/**
 * Null when the session's configuration window is open (publishing how it was
 * opened as `stepUpMethod`); else the 403: `step_up_required` naming
 * `CONFIG_ACTION`, or `step_up_enrollment_required` when there is no factor yet.
 */
export async function requireConfigWindow(
  c: Context,
  session: RequestSession,
): Promise<Response | null> {
  const r = await sql<{ value: string }>`
    SELECT value FROM verification
     WHERE id = ${rowId('window', session.session.id)} AND "expiresAt" > now()`.execute(authPool());
  const method = r.rows[0]?.value;
  if (method === 'passkey' || method === 'totp') {
    c.set('stepUpMethod', method);
    return null;
  }
  if (!(await hasStepUpFactor(session.user.id))) {
    return enrollmentRequired(c, session, CONFIG_ACTION);
  }
  return c.json(
    {
      error: 'Configuration changes need a fresh step-up confirmation',
      code: 'step_up_required',
      errors: { action: CONFIG_ACTION },
    },
    403,
  );
}

/**
 * Spend the request's step-up token for `action`. The method it was earned with,
 * also published as `stepUpMethod`; or the 403 to answer with.
 */
export async function requireStepUp(c: Context, action: string): Promise<StepUpMethod | Response> {
  const session = await requestSession(c, auth);
  if (!session) return refuseWithoutSession(c);
  const token = c.req.header(STEP_UP_HEADER);
  if (token) {
    const method = await take(rowId('token', token, session.session.id, action));
    if (method === 'passkey' || method === 'totp') {
      c.set('stepUpMethod', method);
      return method;
    }
  }
  if (!(await hasStepUpFactor(session.user.id))) return enrollmentRequired(c, session, action);
  return c.json(
    // `action` rides in `errors`, the one extra member problem+json keeps: the
    // client steps up for it and retries (Studio lib/api.ts).
    {
      error: 'This action needs a fresh step-up confirmation',
      code: 'step_up_required',
      errors: { action },
    },
    403,
  );
}

/**
 * Re-authenticate an act on the caller's own account (ADR 0046, erasing it): the
 * rule that confirms a first factor (routes/step-up.ts), asked every time. An
 * account with a passkey or TOTP steps up for `action` — no password fallback,
 * as above; one without, its password; one with no password either, a session an
 * OAuth, magic-link or sign-in provider's sign-in created at most five minutes
 * ago. How it was confirmed, or the 403.
 */
export async function reauthenticate(
  c: Context,
  session: RequestSession,
  action: string,
  password: string | undefined,
): Promise<StepUpMethod | 'password' | SignInOrigin | Response> {
  const userId = session.user.id;
  if (await hasStepUpFactor(userId)) return requireStepUp(c, action);
  const rule = await firstFactorRule(userId, session.session.token);
  if (rule === 'password') {
    if (password) {
      try {
        await auth.api.verifyPassword({ headers: c.req.raw.headers, body: { password } });
        return 'password';
      } catch (err) {
        if (isTooManyAttempts(err)) return tooManyAttempts(c, err);
        // Falls through to the refusal: a wrong password reads as a missing one.
      }
    }
    return c.json({ error: 'Enter your password to confirm', code: 'password_required' }, 403);
  }
  // Read again, not assumed: the row may have expired since the rule was asked.
  const origin = rule === 'recent_sign_in' && (await signInOrigin(session.session.token));
  if (origin) return origin;
  return c.json(
    {
      error: 'Sign in again with your sign-in provider, then confirm within five minutes.',
      code: 'recent_sign_in_required',
    },
    403,
  );
}
