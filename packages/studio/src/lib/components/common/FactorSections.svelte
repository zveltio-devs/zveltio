<!--
  The account's second factors, or, for a first one on an address nobody has
  confirmed yet, the step before them (ADR 0087).
-->
<script lang="ts">
import { onMount } from 'svelte';
import ConfirmAddress from '@zveltio/ui/ConfirmAddress.svelte';
import { api } from '#lib/api.js';
import { m } from '#lib/i18n.svelte.js';
import { refusalText, stepUp } from '#lib/step-up.svelte.js';
import PasskeysSection from './PasskeysSection.svelte';
import TotpSection from './TotpSection.svelte';

/** The address to confirm first; null when factors can be added. */
let unconfirmed = $state<string | null>(null);

onMount(async () => {
  const res = await api.fetch('/api/auth/get-session');
  const body = (await res.json().catch(() => null)) as {
    user?: { email: string; emailVerified?: boolean | null };
  } | null;
  // The engine's answer decides: without a mail server nobody could confirm.
  if (
    body?.user?.emailVerified === false &&
    (await stepUp.firstFactor('factor.passkey.add')) === 'confirm_address'
  ) {
    unconfirmed = body.user.email;
  }
});

async function send() {
  const res = await api.fetch('/api/auth/send-verification-email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: unconfirmed, callbackURL: window.location.href }),
  });
  if (res.ok) return;
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  // Confirmed meanwhile, in another tab or by an administrator.
  if (body.code === 'EMAIL_ALREADY_VERIFIED') unconfirmed = null;
  else throw new Error(refusalText(body, res.status));
}
</script>

{#if unconfirmed}
  <section class="card bg-base-100">
    <div class="card-body">
      <ConfirmAddress
        {send}
        labels={{
          intro: m['confirmAddress.intro']({ email: unconfirmed }),
          send: m['confirmAddress.send'](),
          sent: m['confirmAddress.sent']({ email: unconfirmed }),
        }}
      />
    </div>
  </section>
{:else}
  <PasskeysSection />
  <TotpSection />
{/if}
