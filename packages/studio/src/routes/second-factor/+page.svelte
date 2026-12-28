<!--
  Where a session without the second factor the instance demands ends up (ADR
  0087, lib/second-factor.ts): add a first one, or confirm the one there is.
  Outside the admin shell, whose every request the engine refuses until then.
-->
<script lang="ts">
import { onMount } from 'svelte';
import { goto } from '$app/navigation';
import { resolve } from '$app/paths';
import { page } from '$app/state';
import { api } from '#lib/api.js';
import { auth } from '#lib/auth.svelte.js';
import PasskeysSection from '#lib/components/common/PasskeysSection.svelte';
import StepUpModal from '#lib/components/common/StepUpModal.svelte';
import ToastContainer from '#lib/components/common/ToastContainer.svelte';
import TotpSection from '#lib/components/common/TotpSection.svelte';
import { m } from '#lib/i18n.svelte.js';
import { basePath } from '#lib/paths.js';
import { refusalText, stepUp, StepUpCancelled } from '#lib/step-up.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { safeRedirect } from '#lib/utils/safe-redirect.js';

const back = $derived(safeRedirect(page.url.searchParams.get('redirect'), basePath));

/** `confirm` once the account has a factor; null while that is being asked. */
let mode = $state<'enroll' | 'confirm' | null>(null);
let totp = $state(false);
let code = $state('');
let busy = $state(false);

/** Is this session let in now? Then it goes back where it was going. */
async function proceed(): Promise<boolean> {
  const res = await api.fetch('/api/auth/get-session');
  const body = (await res.json().catch(() => null)) as {
    session: { secondFactor?: boolean | null };
    user: { twoFactorEnabled?: boolean | null };
  } | null;
  if (!body) {
    await goto(resolve(`login?${new URLSearchParams({ redirect: back })}`));
    return true;
  }
  totp = body.user.twoFactorEnabled === true;
  if (body.session.secondFactor !== true) return false;
  await goto(back);
  return true;
}

onMount(async () => {
  if (await proceed()) return;
  const res = await api.fetch('/api/auth/passkey/list-user-passkeys');
  const passkeys = (await res.json().catch(() => [])) as unknown[];
  mode = totp || passkeys.length > 0 ? 'confirm' : 'enroll';
});

async function confirm(): Promise<void> {
  try {
    await stepUp.token('session.confirm');
    await proceed();
  } catch (e) {
    if (!(e instanceof StepUpCancelled)) toast.error(e instanceof Error ? e.message : String(e));
  }
}

async function useBackupCode(): Promise<void> {
  busy = true;
  try {
    const res = await api.fetch('/api/auth/two-factor/verify-backup-code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code.trim() }),
    });
    if (!res.ok) toast.error(refusalText(await res.json().catch(() => ({})), res.status));
    else await proceed();
  } finally {
    busy = false;
  }
}

async function signOut(): Promise<void> {
  await auth.signOut();
  await goto(resolve(`login?reason=signed_out`));
}
</script>

<svelte:head><title>{m['secondFactor.title']()}</title></svelte:head>

<div class="min-h-screen bg-base-200 p-4 flex justify-center items-start sm:items-center">
  <main class="w-full max-w-2xl space-y-4">
    <div>
      <h1 class="text-2xl font-semibold">{m['secondFactor.title']()}</h1>
      {#if mode}
        <p class="text-sm text-base-content/65 mt-1">{m[`secondFactor.${mode}`]()}</p>
      {/if}
    </div>

    {#if mode === 'enroll'}
      <PasskeysSection />
      <TotpSection />
    {:else if mode === 'confirm' && totp}
      <form
        class="card bg-base-100"
        onsubmit={(e) => {
          e.preventDefault();
          void useBackupCode();
        }}
      >
        <div class="card-body">
          <label class="label" for="backup-code">
            <span class="label-text">{m['secondFactor.backup']()}</span>
          </label>
          <div class="flex gap-2">
            <input
              id="backup-code"
              class="input input-bordered font-mono flex-1"
              autocomplete="one-time-code"
              required
              bind:value={code}
            />
            <button type="submit" class="btn btn-ghost" disabled={busy}>
              {m['stepUp.verifyCode']()}
            </button>
          </div>
        </div>
      </form>
    {/if}

    <div class="flex justify-between">
      <button type="button" class="btn btn-ghost" onclick={signOut}>{m['nav.signOut']()}</button>
      {#if mode === 'confirm'}
        <button type="button" class="btn btn-primary" onclick={confirm}>
          {m['stepUp.title']()}
        </button>
      {:else if mode === 'enroll'}
        <button
          type="button"
          class="btn btn-primary"
          onclick={async () => {
            if (!(await proceed())) toast.warning(m['secondFactor.notYet']());
          }}
        >
          {m['secondFactor.continue']()}
        </button>
      {/if}
    </div>
  </main>
</div>

<StepUpModal />
<ToastContainer />
