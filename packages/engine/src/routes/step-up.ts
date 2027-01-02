/**
 * Step-up endpoints and the gates on changing a sign-in factor.
 *
 * Mounted before the Better Auth catch-all, so these run first on its paths.
 *
 * A factor is what step-up trusts, so changing one is guarded like what it
 * guards. Better Auth asks only for a session — a fresh one — to register a
 * passkey or delete one; a stolen cookie could add the thief's authenticator and
 * then pass every step-up. So:
 * - the FIRST factor needs the password (TOTP enable already demands it; the
 *   passkey path is gated here), since there is nothing stronger to ask for. An
 *   account with no password (OAuth only) instead needs a session that an OAuth
 *   sign-in created at most five minutes ago: the provider just checked the person.
 *   Where a mail server is set, only once the account's address is confirmed
 *   (`addressFirst`), asked before the password;
 * - once one exists, adding a passkey or TOTP, deleting a passkey, disabling
 *   TOTP, reading its secret back or regenerating backup codes needs a step-up
 *   token earned with an existing factor.
 * Each change is audited and, where SMTP is configured, mailed to the account.
 */
import {
  decodeAttestationObject,
  isoBase64URL,
  parseAuthenticatorData,
} from '@simplewebauthn/server/helpers';
import type { Context, Hono, Next } from 'hono';
import type { Database } from '../db/index.js';
import { mailFactorChange } from '../lib/account-mail.js';
import type { MailedFactorChange } from '../lib/account-mail-texts.js';
import { auth } from '../lib/auth.js';
import { auditLog } from '../lib/audit.js';
import { refuseWithoutSession } from '../lib/admin-guard.js';
import { clientIpForAudit } from '../lib/security/index.js';
import { isTooManyAttempts, tooManyAttempts } from '../lib/sign-in-attempts.js';
import {
  addressFirst,
  firstFactorRule,
  hasStepUpFactor,
  requireStepUp,
  signInOrigin,
  stepUpOptions,
  stepUpVerify,
  totpActive,
} from '../lib/step-up.js';
import { type RequestSession, requestSession } from '../middleware/session-prefetch.js';

type FactorChange =
  | 'passkey.add'
  | 'passkey.remove'
  | 'totp.add'
  | 'totp.disable'
  | 'totp.reveal'
  | 'backup-codes.regenerate';

/** The changes that are recorded and mailed; the others change no factor. */
const MAILED: Partial<Record<FactorChange, MailedFactorChange>> = {
  'passkey.add': 'passkey_added',
  'passkey.remove': 'passkey_removed',
  'totp.add': 'totp_added',
  'totp.disable': 'totp_removed',
};

function recordFactorChange(
  c: Context,
  poolDb: Database,
  user: RequestSession['user'],
  change: FactorChange,
  confirmedBy: string,
): void {
  auditLog(poolDb, {
    type: 'auth.factor_changed',
    userId: user.id,
    resourceType: 'auth_factor',
    resourceId: user.id,
    metadata: { change, confirmed_by: confirmedBy },
    ip: clientIpForAudit(c) ?? undefined,
    tenantId: null,
  }).catch((err: Error) => console.error('[step-up] factor-change audit failed:', err.message));
  const mailed = MAILED[change];
  if (mailed) mailFactorChange(user.email, mailed);
}

/** Does the body's password match; or the refusal, after too many that did not. */
async function passwordMatches(c: Context): Promise<boolean | Response> {
  let password: unknown;
  try {
    password = ((await c.req.raw.clone().json()) as { password?: unknown }).password;
  } catch {
    return false;
  }
  if (typeof password !== 'string' || !password) return false;
  try {
    await auth.api.verifyPassword({ headers: c.req.raw.headers, body: { password } });
    return true;
  } catch (err) {
    return isTooManyAttempts(err) ? tooManyAttempts(c, err) : false;
  }
}

/** The refusal of a first factor on an account whose address nobody has confirmed. */
const confirmAddressFirst = (c: Context) =>
  c.json(
    {
      error:
        'Confirm your e-mail address first: ask for the mail, then open its link in this browser.',
      code: 'address_not_confirmed',
    },
    403,
  );

/**
 * What confirms `change`, or the refusal: a step-up from an existing factor; for
 * the first one, the password — or, on an account that has none, a fresh OAuth,
 * magic-link or sign-in provider sign-in.
 */
async function confirmChange(
  c: Context,
  session: RequestSession,
  change: FactorChange,
): Promise<string | Response> {
  const userId = session.user.id;
  if (await hasStepUpFactor(userId)) return requireStepUp(c, `factor.${change}`);
  if (await addressFirst(userId)) return confirmAddressFirst(c);
  const rule = await firstFactorRule(userId, session.session.token);
  if (rule === 'password') {
    // Better Auth checks it on its two-factor routes; its passkey route asks for none.
    const matches = change !== 'passkey.add' || (await passwordMatches(c));
    if (matches) return matches === true ? 'password' : matches;
    return c.json(
      { error: 'Enter your password to add your first sign-in factor', code: 'password_required' },
      403,
    );
  }
  // Read again, not assumed: the row may have expired since the rule was asked.
  const origin = rule === 'recent_sign_in' && (await signInOrigin(session.session.token));
  if (origin) return origin;
  return c.json(
    {
      error:
        'Sign in again with your sign-in provider, then add your first sign-in factor within five minutes.',
      code: 'recent_sign_in_required',
    },
    403,
  );
}

/**
 * The refusal of a new passkey that felt a touch and never asked who touched it.
 * It would count as a second factor on this session and be refused by the next
 * step-up, leaving its owner out. What cannot be read is Better Auth's to refuse.
 */
async function refuseUnverifiedPasskey(c: Context): Promise<Response | null> {
  let uv: boolean;
  try {
    const body = (await c.req.raw.clone().json()) as {
      response: { response: { attestationObject: string } };
    };
    const attestation = decodeAttestationObject(
      isoBase64URL.toBuffer(body.response.response.attestationObject),
    );
    uv = parseAuthenticatorData(attestation.get('authData')).flags.uv;
  } catch {
    return null;
  }
  if (uv) return null;
  return c.json(
    {
      error:
        'This passkey confirmed a touch but not you. Set a PIN or turn on fingerprint or face unlock for it, then try again.',
      code: 'step_up_user_verification_required',
    },
    403,
  );
}

export function registerStepUpRoutes(app: Hono, poolDb: Database): void {
  app.post('/api/auth/step-up/options', stepUpOptions);
  app.post('/api/auth/step-up/verify', stepUpVerify);

  // Whether the password confirms the account's first passkey, asked BEFORE the
  // WebAuthn ceremony: a refusal at verify-registration comes after the
  // authenticator has created a discoverable credential the server never stores.
  // Answers only where verify-registration checks the password, so it tells a
  // session nothing that route (or sign-in itself) does not; same per-IP auth
  // limit. verify-registration still checks it — this decides nothing.
  app.post('/api/auth/step-up/check-password', async (c) => {
    const session = await requestSession(c, auth);
    if (!session) return refuseWithoutSession(c);
    if (await addressFirst(session.user.id)) return confirmAddressFirst(c);
    if (
      (await hasStepUpFactor(session.user.id)) ||
      (await firstFactorRule(session.user.id, session.session.token)) !== 'password'
    ) {
      return c.json(
        { error: 'No password confirms a factor on this account', code: 'password_not_used' },
        409,
      );
    }
    const matches = await passwordMatches(c);
    if (matches instanceof Response) return matches;
    if (!matches) {
      return c.json({ error: 'That password is not correct', code: 'password_required' }, 403);
    }
    return c.body(null, 204);
  });

  const gate = (change: FactorChange) => async (c: Context, next: Next) => {
    const session = await requestSession(c, auth);
    if (!session) return next(); // Better Auth refuses it in its own words.
    const unverified = change === 'passkey.add' && (await refuseUnverifiedPasskey(c));
    if (unverified) return unverified;
    const confirmedBy = await confirmChange(c, session, change);
    if (confirmedBy instanceof Response) return confirmedBy;
    await next();
    // A TOTP secret is live only once verify-totp confirms it; that is audited there.
    if (c.res.status < 400 && change !== 'totp.add' && MAILED[change]) {
      recordFactorChange(c, poolDb, session.user, change, confirmedBy);
    }
  };
  // Ask the browser for the PIN or fingerprint, so a key without one gets it set up
  // there. Not in the plugin's own options: those hold for its sign-in too, where a
  // touch is enough.
  app.get('/api/auth/passkey/generate-register-options', async (c, next) => {
    const session = await requestSession(c, auth);
    if (session && (await addressFirst(session.user.id))) return confirmAddressFirst(c);
    await next();
    if (!c.res.ok) return;
    const options = (await c.res.json()) as { authenticatorSelection?: object };
    const headers = new Headers(c.res.headers);
    headers.delete('content-length');
    c.res = Response.json(
      {
        ...options,
        authenticatorSelection: { ...options.authenticatorSelection, userVerification: 'required' },
      },
      { status: c.res.status, headers },
    );
  });
  app.post('/api/auth/passkey/verify-registration', gate('passkey.add'));
  app.post('/api/auth/passkey/delete-passkey', gate('passkey.remove'));
  app.post('/api/auth/two-factor/enable', gate('totp.add'));
  app.post('/api/auth/two-factor/disable', gate('totp.disable'));
  // With `allowPasswordless`, Better Auth asks an account with no password for nothing here.
  app.post('/api/auth/two-factor/get-totp-uri', gate('totp.reveal'));
  app.post('/api/auth/two-factor/generate-backup-codes', gate('backup-codes.regenerate'));

  app.post('/api/auth/two-factor/verify-totp', async (c, next) => {
    const session = await requestSession(c, auth);
    // Without a session this is the sign-in challenge, not an enrollment.
    const enrolling = !!session && !(await totpActive(session.user.id));
    // With a session and TOTP already on, Better Auth only answers right or
    // wrong: an uncounted oracle for the code step-up would then accept.
    if (session && !enrolling) {
      return c.json({ error: 'TOTP is already enabled', code: 'totp_already_enabled' }, 400);
    }
    // One begun before the mail server was set.
    if (session && (await addressFirst(session.user.id))) return confirmAddressFirst(c);
    await next();
    if (session && enrolling && c.res.status < 400 && (await totpActive(session.user.id))) {
      recordFactorChange(c, poolDb, session.user, 'totp.add', 'totp');
    }
  });
}
