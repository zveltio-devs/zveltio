/** The kit's passkeys (`@zveltio/ui/passkeys`) for the App: the session cookie, the App's words. */
import { createPasskeys, passkeyDismissed, PasskeyElsewhere } from '@zveltio/ui/passkeys';
import { refusalText } from '#lib/auth-post.js';
import { m } from '#lib/i18n.svelte.js';
import { ENGINE_URL, StepUpCancelled } from '#lib/step-up.svelte.js';
import { workspaceFetch } from '#lib/tenant.js';

export const passkeys = createPasskeys({
  fetch: (path, init) =>
    workspaceFetch(fetch)(`${ENGINE_URL}${path}`, { ...init, credentials: 'include' }),
  refusalText,
});

/** What the person reads when one of these fails; null when they backed out themselves. */
export function passkeyProblem(e: unknown): string | null {
  if (e instanceof StepUpCancelled || passkeyDismissed(e)) return null;
  if (e instanceof PasskeyElsewhere) return m['passkeys.elsewhere']({ address: e.address });
  return e instanceof Error ? e.message : String(e);
}
