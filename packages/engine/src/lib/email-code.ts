/**
 * Signing in with a six-digit code sent to the account's address, off until an
 * administrator turns `email_code_sign_in` on. As strong as the mailbox and no
 * stronger: it is never a second factor, and an account that has one is asked for
 * it after the code (`lib/second-factor.ts`).
 *
 * Better Auth's plugin does more than that: it also confirms addresses, changes
 * them and resets passwords by code. A reset there would pass by what
 * `/reset-password` does here (API keys end, `lib/auth.ts`), so everything but the
 * sign-in is closed.
 */

import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { emailOTP } from 'better-auth/plugins';
import { mailInBackground } from './account-mail.js';
import { mac } from './known-browser.js';
import { emailCodeSignIn } from './service-settings.js';
import { countWithin, tooManyAttemptsError } from './sign-in-attempts.js';

export const EMAIL_CODE_SEND = '/email-otp/send-verification-otp';
export const EMAIL_CODE_SIGN_IN = '/sign-in/email-otp';

/** Three tries at a code mean little to whoever may ask for a new one each time. */
const CODES_PER_HOUR = 5;

export const emailCode = () =>
  emailOTP({
    // A code signs people in; it creates no account, as the magic link does not.
    disableSignUp: true,
    storeOTP: 'hashed',
    otpLength: 6,
    expiresIn: 300,
    allowedAttempts: 3,
    // Only an existing account gets one, so nobody waits for the mail server.
    sendVerificationOTP: async ({ email, otp }) =>
      mailInBackground('sign_in_code', email, { code: otp }),
  });

/** Before the plugin above answers: only its sign-in, only where it is on, and only so often. */
export function emailCodeGuard(): BetterAuthPlugin {
  return {
    id: 'zveltio-email-code',
    hooks: {
      before: [
        {
          matcher: ({ path = '' }) => path.startsWith('/email-otp/') || path.endsWith('/email-otp'),
          handler: createAuthMiddleware(async (ctx) => {
            const body = (ctx.body ?? {}) as { email?: unknown; type?: unknown };
            const sends = ctx.path === EMAIL_CODE_SEND && body.type === 'sign-in';
            if (!sends && ctx.path !== EMAIL_CODE_SIGN_IN) throw new APIError('NOT_FOUND');
            if (!emailCodeSignIn()) {
              throw new APIError('FORBIDDEN', {
                code: 'email_code_disabled',
                message: 'This instance does not sign people in by an e-mailed code.',
              });
            }
            if (!sends || typeof body.email !== 'string') return;
            const key = `signin:codes:${mac('codes', body.email.trim().toLowerCase())}`;
            const wait = await countWithin(key, CODES_PER_HOUR, 60 * 60);
            if (wait > 0) throw tooManyAttemptsError(wait);
          }),
        },
      ],
    },
  };
}
