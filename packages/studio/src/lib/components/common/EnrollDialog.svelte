<!-- Add a first passkey or authenticator app without leaving the page (enroll.svelte.ts). -->
<script lang="ts">
import { enroll } from '#lib/enroll.svelte.js';
import { m } from '#lib/i18n.svelte.js';
import { stepUp } from '#lib/step-up.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import Modal from './Modal.svelte';
import PasskeysSection from './PasskeysSection.svelte';
import TotpSection from './TotpSection.svelte';

$effect(() => enroll.mount());

let busy = $state(false);

async function proceed() {
  busy = true;
  try {
    if ((await stepUp.firstFactor('config')) === null) enroll.answer(true);
    else toast.warning(m['secondFactor.notYet']());
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  } finally {
    busy = false;
  }
}
</script>

<Modal open={enroll.open} title={m['stepUp.enrollTitle']()} size="lg" onClose={() => enroll.answer(false)}>
  <p class="text-sm text-base-content/70">{m['stepUp.enrollIntro']()}</p>
  <div class="mt-4 space-y-3">
    <PasskeysSection />
    <TotpSection />
  </div>
  <div class="modal-action">
    <button type="button" class="btn btn-ghost btn-sm" onclick={() => enroll.answer(false)}>
      {m['common.cancel']()}
    </button>
    <button type="button" class="btn btn-primary btn-sm" disabled={busy} onclick={proceed}>
      {m['secondFactor.continue']()}
    </button>
  </div>
</Modal>
