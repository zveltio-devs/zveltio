/**
 * Step-up confirmation for the Studio: the kit's store (`@zveltio/ui/step-up`)
 * reaching the engine through `api` and wording refusals with the Studio's
 * catalogue. `stepUp.token(action)` opens the dialog (`StepUpModal`, mounted
 * once in the admin layout) and resolves with the token once the person confirms.
 */
import { goto } from '$app/navigation';
import { resolve } from '$app/paths';
import {
  createStepUp,
  STEP_UP_HEADER,
  type StepUp,
  StepUpCancelled,
  StepUpEnrollmentRequired,
} from '@zveltio/ui/step-up';
import { api } from './api.js';
import { enroll } from './enroll.svelte.js';
import { m } from './i18n.svelte.js';
import { toast } from './stores/toast.svelte.js';

export {
  type FirstFactor,
  STEP_UP_HEADER,
  StepUpCancelled,
  StepUpEnrollmentRequired,
} from '@zveltio/ui/step-up';

/** The engine's refusal (problem+json `detail`) in words; ours where the person must act. */
export function refusalText(body: Record<string, unknown>, status: number, totp = false): string {
  switch (body.code) {
    case 'step_up_user_verification_required':
      return totp ? m['stepUp.userVerificationOrCode']() : m['stepUp.userVerificationRequired']();
    case 'password_required':
      return m['passkeys.passwordWrong']();
    case 'recent_sign_in_required':
      return m['passkeys.signInAgain']();
    case 'too_many_attempts':
      return m['auth.tooManyAttempts']();
    case 'PASSWORD_TOO_SHORT':
      return m['portal.passwordMin']();
    case 'password_too_common':
      return m['auth.passwordTooCommon']();
    case 'password_too_personal':
      return m['auth.passwordTooPersonal']();
    case 'password_breached':
      return m['auth.passwordBreached']();
  }
  return String(body.detail ?? body.message ?? body.error ?? `HTTP ${status}`);
}

const kit = createStepUp({
  fetch: (path, init) => api.fetch(path, init),
  refusalText,
});

/** An account with no factor adds one first (enroll.svelte.ts), then confirms with it. */
async function token(action: string): Promise<string> {
  try {
    return await kit.token(action);
  } catch (e) {
    if (!(e instanceof StepUpEnrollmentRequired) || action.startsWith('factor.')) throw e;
    if (!(await enroll.ask())) throw e;
    return kit.token(action);
  }
}

export const stepUp: StepUp = {
  get pending() {
    return kit.pending;
  },
  firstFactor: kit.firstFactor,
  token,
  headers: async (action) => ({ [STEP_UP_HEADER]: await token(action) }),
  confirm: kit.confirm,
  cancel: kit.cancel,
};

/** `{ X-Zveltio-Step-Up: token }` for `action`. */
export async function stepUpHeaders(action: string): Promise<Record<string, string>> {
  return stepUp.headers(action);
}

/**
 * True when `e` ended a step-up rather than the action: the person cancelled, or
 * has no factor yet — then they are told so and sent to the security settings.
 */
export function stepUpAborted(e: unknown): boolean {
  if (e instanceof StepUpCancelled) return true;
  // The api client's error for the engine's own refusal counts too: a route
  // that answers `step_up_enrollment_required` before any dialog opens (an
  // account with no factor) reached the page as a bare toast, with no way on.
  const enrol =
    e instanceof StepUpEnrollmentRequired ||
    (e as { code?: unknown } | null)?.code === 'step_up_enrollment_required';
  if (!enrol) return false;
  toast.warning(m['stepUp.enrollFirst']());
  void goto(resolve(`account`));
  return true;
}
