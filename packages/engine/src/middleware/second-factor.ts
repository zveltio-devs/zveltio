/**
 * The second factor an instance can demand (`two_factor_enabled`, ADR 0087), and
 * the account's own after a sign-in by mail: a session that never proved one
 * where either asks for it (lib/second-factor.ts `lacksSecondFactor`) is refused on
 * `/api/*`, `/ext/*` and `/files/*` with 403, naming what its owner lacks:
 * `second_factor_required` (confirm the factor you have) or
 * `second_factor_enrollment_required` (add one). The second carries
 * `errors.first_factor: "confirm_address"` for an account that must confirm its
 * address before it can.
 *
 * A list of what stays open, not of what is closed: a door nobody listed is
 * shut. Open is what such a person needs to sign in again, sign out, add a
 * factor or confirm one, and what the pages for it read; nothing that reads or
 * writes data. A request without a session is not this gate's: an API key is
 * judged by its own rules, a visitor by the route's. One that carries both is a
 * session here, as it is in `authenticate`.
 *
 * Mounted beside `maintenanceGate`, for the same reasons in the same places.
 */
import type { Context, MiddlewareHandler } from 'hono';
import { offersSignIn } from '../lib/extensions/index.js';
import { problem } from '../lib/problem.js';
import { lacksSecondFactor } from '../lib/second-factor.js';
import { addressFirst, CONFIRM_ADDRESS, hasStepUpFactor } from '../lib/step-up.js';
import { isPublicKey } from '../lib/storage/index.js';
import { publicRouteRequest } from './extension-auth-gate.js';
import { requestSession } from './session-prefetch.js';

const OPEN = new Set([
  // Who am I, and out.
  '/api/auth/get-session',
  '/api/auth/sign-out',
  // Signing in, again or another way.
  '/api/auth/sign-in/email',
  '/api/auth/sign-in/magic-link',
  '/api/auth/email-otp/send-verification-otp',
  '/api/auth/sign-in/email-otp',
  '/api/auth/sign-in/social',
  '/api/auth/sign-in/sso',
  '/api/auth/magic-link/verify',
  '/api/auth/passkey/generate-authenticate-options',
  '/api/auth/passkey/verify-authentication',
  '/api/auth/two-factor/verify-totp',
  '/api/auth/two-factor/verify-backup-code',
  '/api/auth/request-password-reset',
  '/api/auth/reset-password',
  // Better Auth sends it to the signed-in account's own address and refuses any other.
  '/api/auth/send-verification-email',
  '/api/auth/verify-email',
  '/api/auth/error',
  '/api/sign-in/providers',
  // Adding a factor; the last two also confirm one (above).
  '/api/auth/two-factor/enable',
  '/api/auth/passkey/generate-register-options',
  '/api/auth/passkey/verify-registration',
  '/api/auth/passkey/list-user-passkeys',
  '/api/auth/step-up/check-password',
  // Confirming one, here or for a CLI session in the browser.
  '/api/auth/step-up/options',
  '/api/auth/step-up/verify',
  '/api/auth/cli/start',
  '/api/auth/cli/poll',
  // What the pages for all this read before anyone is signed in.
  '/api/settings/public',
  '/api/health',
  // The god recovery: its token is the authority, not the session.
  '/api/permissions/bootstrap',
]);
/** The same, where a segment names the provider or carries the mail's token. */
const OPEN_BY_NAME =
  /^\/api\/auth\/(callback|reset-password|sso\/callback|sso\/saml2\/sp\/acs)\/[^/]+$/;

/** A file anyone may read without signing in: a logo on the page that asks for the factor. */
function publicFile(path: string): boolean {
  if (!path.startsWith('/files/')) return false;
  try {
    return isPublicKey(decodeURIComponent(path.slice('/files/'.length)));
  } catch {
    return false;
  }
}

/** The 403 for `userId`'s session without the proof. */
export async function secondFactorRefusal(userId: string): Promise<Error> {
  if (await hasStepUpFactor(userId)) {
    return problem(
      'second_factor_required',
      403,
      'Confirm it is you with your passkey or authenticator app.',
    );
  }
  const needs = 'This instance asks for two-factor authentication.';
  return (await addressFirst(userId))
    ? problem(
        'second_factor_enrollment_required',
        403,
        `${needs} Confirm your e-mail address, then add a passkey or an authenticator app to your account.`,
        { first_factor: CONFIRM_ADDRESS },
      )
    : problem(
        'second_factor_enrollment_required',
        403,
        `${needs} Add a passkey or an authenticator app to your account.`,
      );
}

export function secondFactorGate(auth: Parameters<typeof requestSession>[1]): MiddlewareHandler {
  return async (c: Context, next) => {
    const { path } = c.req;
    if (OPEN.has(path) || OPEN_BY_NAME.test(path) || publicFile(path)) return next();
    const step = publicRouteRequest(c);
    if (step && offersSignIn(step.extName)) return next();
    const session = await requestSession(c, auth);
    if (!session || !lacksSecondFactor(session.session)) return next();
    throw await secondFactorRefusal(session.user.id);
  };
}
