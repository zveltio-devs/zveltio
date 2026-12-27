import { authClient } from '#lib/auth-client.js';
import { m } from '#lib/i18n.svelte.js';

/** What the engine and better-auth refuse at sign-in and on an account's own page, in the person's words. */
const REFUSALS: Record<string, () => string> = {
  INVALID_PASSWORD: () => m['account.wrong_password'](),
  password_required: () => m['account.wrong_password'](),
  PASSWORD_TOO_SHORT: () => m['auth.password_hint'](),
  password_too_common: () => m['auth.password_too_common'](),
  password_too_personal: () => m['auth.password_too_personal'](),
  password_breached: () => m['auth.password_breached'](),
  too_many_attempts: () => m['auth.too_many_attempts'](),
  INVALID_CODE: () => m['account.wrong_code'](),
  // An e-mailed code that is wrong, too old, or tried three times.
  INVALID_OTP: () => m['auth.email_code_wrong'](),
  OTP_EXPIRED: () => m['auth.email_code_wrong'](),
  TOO_MANY_ATTEMPTS: () => m['auth.email_code_wrong'](),
  recent_sign_in_required: () => m['account.sign_in_again'](),
  user_protected: () => m['account.delete_owner'](),
};

export interface Refusal {
  code?: string;
  detail?: string;
  message?: string;
  error?: string;
}

export const refusalText = (body: Refusal, status: number): string =>
  REFUSALS[body.code ?? '']?.() ?? body.detail ?? body.message ?? body.error ?? `HTTP ${status}`;

/** POST to `/api/auth<path>`; throws what the person reads. */
export async function authPost(
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  const { data, error } = await authClient.$fetch<Record<string, unknown>>(path, {
    method: 'POST',
    body,
    headers,
  });
  if (error) {
    const e = error as Refusal & { status: number };
    throw new Error(refusalText(e, e.status));
  }
  return data ?? {};
}
