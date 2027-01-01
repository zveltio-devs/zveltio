<script lang="ts">
import { passkeysSupported } from '@zveltio/ui/passkeys';
import { Fingerprint } from '@lucide/svelte';
import { m } from '#lib/i18n.svelte.js';
import { passkeyProblem } from '#lib/passkeys.js';
import { useAuth } from '#lib/stores/auth.svelte.js';

const auth = useAuth();
const supported = passkeysSupported('get');
let problem = $state<string | null>(null);
let busy = $state(false);

async function signIn() {
  problem = null;
  busy = true;
  try {
    await auth.signInWithPasskey();
  } catch (e) {
    problem = passkeyProblem(e);
  } finally {
    busy = false;
  }
}
</script>

{#if supported}
  {#if problem}<div role="alert" class="alert alert-error text-sm">{problem}</div>{/if}
  <button type="button" class="btn btn-ghost btn-sm" disabled={busy} onclick={signIn}>
    <Fingerprint size={16} />
    {m['auth.passkey']()}
  </button>
{/if}
