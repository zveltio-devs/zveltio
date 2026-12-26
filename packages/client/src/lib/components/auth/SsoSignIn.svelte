<script lang="ts">
import { page } from '$app/state';
import { authClient } from '#lib/auth-client.js';
import { afterSignIn } from '#lib/guards.js';
import { m } from '#lib/i18n.svelte.js';

/**
 * Signing in at the organization's identity provider (ADR 0064): the link an
 * administrator copies from Studio opens the sign-in page with `?sso=<provider>`.
 * A press starts it, never the page itself, so that a link cannot sign anybody
 * in by being opened. A refusal comes back here as `?error=<code>`.
 */
let { providerId }: { providerId: string } = $props();

const REFUSALS = new Map<string | null, () => string>([
  ['not_a_member', m['auth.sso_not_member']],
  ['provider_unverified', m['auth.sso_not_member']],
  // better-auth's own code: the address has an account, and the domain is not proven.
  ['account not linked', m['auth.sso_exists']],
  ['account_exists', m['auth.sso_exists']],
  ['account_disabled', m['auth.sso_disabled']],
]);

let failed = $state(false);
let busy = $state(false);
const refused = $derived(page.url.searchParams.get('error'));
const problem = $derived(
  failed || refused ? (REFUSALS.get(failed ? null : refused) ?? m['auth.sso_failed'])() : null,
);

async function start() {
  busy = true;
  failed = false;
  const back = new URL(page.url.href);
  back.searchParams.delete('error');
  back.searchParams.delete('error_description');
  const { data } = await authClient
    .$fetch<{ url?: string }>('/sign-in/sso', {
      method: 'POST',
      body: {
        providerId,
        callbackURL: afterSignIn(back),
        errorCallbackURL: back.pathname + back.search,
      },
    })
    .catch(() => ({ data: null }));
  if (data?.url) {
    window.location.assign(data.url);
    return;
  }
  failed = true;
  busy = false;
}
</script>

{#if problem}<div role="alert" class="alert alert-error text-sm">{problem}</div>{/if}
<button class="btn btn-primary w-full" onclick={start} disabled={busy}>{m['auth.sso']()}</button>
<div class="divider text-sm">{m['auth.or']()}</div>
