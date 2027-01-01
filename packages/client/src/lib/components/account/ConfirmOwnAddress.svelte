<!-- The step before a first second factor, while nobody has confirmed the address (ADR 0087). -->
<script lang="ts">
import ConfirmAddress from '@zveltio/ui/ConfirmAddress.svelte';
import { authClient } from '#lib/auth-client.js';
import { type Refusal, refusalText } from '#lib/auth-post.js';
import { m } from '#lib/i18n.svelte.js';
import { useAuth } from '#lib/stores/auth.svelte.js';

const auth = useAuth();
const email = $derived(auth.user?.email ?? '');

async function send() {
  const { error } = await authClient.$fetch('/send-verification-email', {
    method: 'POST',
    body: { email, callbackURL: window.location.href },
  });
  if (!error) return;
  const e = error as Refusal & { status: number };
  // Confirmed meanwhile, in another tab or by an administrator.
  if (e.code === 'EMAIL_ALREADY_VERIFIED') window.location.reload();
  else throw new Error(refusalText(e, e.status));
}
</script>

<ConfirmAddress
  {send}
  labels={{
    intro: m['confirmAddress.intro']({ email }),
    send: m['confirmAddress.send'](),
    sent: m['confirmAddress.sent']({ email }),
  }}
/>
