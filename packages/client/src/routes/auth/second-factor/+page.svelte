<!--
  Where a session without the second factor the instance demands ends up (ADR
  0087, `#lib/second-factor.ts`): set up an authenticator app, or confirm the
  factor there is. An app, not a passkey: it works on any address, and the
  sign-in form asks for its code.
-->
<script lang="ts">
import { onMount } from 'svelte';
import type { FirstFactor } from '@zveltio/ui/step-up';
import StepUpDialog from '@zveltio/ui/StepUpDialog.svelte';
import { goto } from '$app/navigation';
import { page } from '$app/state';
import { authClient } from '#lib/auth-client.js';
import { authPost } from '#lib/auth-post.js';
import AuthenticatorSetup from '#lib/components/account/AuthenticatorSetup.svelte';
import { afterSignIn } from '#lib/guards.js';
import { openWorkspace } from '#lib/offline.js';
import { m } from '#lib/i18n.svelte.js';
import { stepUp, StepUpCancelled, stepUpLabels } from '#lib/step-up.svelte.js';
import { useAuth } from '#lib/stores/auth.svelte.js';

const auth = useAuth();

let step = $state<'loading' | 'enroll' | 'confirm'>('loading');
let phase = $state<'start' | 'verify' | 'saved'>('start');
/** What confirms the first factor: the password, or a sign-in just made. */
let first = $state<FirstFactor>('password');
let totp = $state(false);
let code = $state('');
let problem = $state<string | null>(null);
let busy = $state(false);

const back = () => afterSignIn(new URL(page.url.href));
const leave = () => openWorkspace(back());

async function run(action: () => Promise<void>): Promise<void> {
  problem = null;
  busy = true;
  try {
    await action();
  } catch (e) {
    if (!(e instanceof StepUpCancelled)) problem = e instanceof Error ? e.message : String(e);
  } finally {
    busy = false;
  }
}

onMount(() =>
  run(async () => {
    const { data } = await authClient.getSession();
    const session = data?.session as { secondFactor?: boolean | null } | undefined;
    if (!session) {
      await goto(`/auth/login?returnTo=${encodeURIComponent(back())}`);
      return;
    }
    if (session.secondFactor === true) return leave();
    totp =
      (data?.user as { twoFactorEnabled?: boolean | null } | undefined)?.twoFactorEnabled === true;
    const missing = await stepUp.firstFactor('session.confirm');
    if (missing) first = missing;
    step = missing ? 'enroll' : 'confirm';
  }),
);

const confirm = () =>
  run(async () => {
    await stepUp.token('session.confirm');
    await leave();
  });

const useBackupCode = () =>
  run(async () => {
    await authPost('/two-factor/verify-backup-code', { code: code.trim() });
    await leave();
  });
</script>

<svelte:head><title>{m['secondFactor.title']()}</title></svelte:head>

<div class="min-h-screen flex items-center justify-center bg-base-200 p-4">
  <div class="card w-full max-w-md bg-base-100 shadow-xl">
    <div class="card-body gap-4">
      <h1 class="card-title text-2xl">{m['secondFactor.title']()}</h1>
      {#if problem}<div role="alert" class="alert alert-error text-sm">{problem}</div>{/if}

      {#if step === 'enroll'}
        <AuthenticatorSetup {first} hasPassword={first === 'password'} bind:phase ondone={leave}>
          {#snippet intro()}<p class="text-sm">{m['secondFactor.enroll']()}</p>{/snippet}
        </AuthenticatorSetup>
      {:else if step === 'confirm'}
        <p class="text-sm">{m['secondFactor.confirm']()}</p>
        <button class="btn btn-primary" onclick={confirm} disabled={busy}>{m['stepUp.title']()}</button>
        {#if totp}
          <form
            class="flex gap-2 items-end"
            onsubmit={(e) => {
              e.preventDefault();
              void useBackupCode();
            }}
          >
            <label class="floating-label flex-1">
              <span>{m['secondFactor.backup']()}</span>
              <input
                class="input w-full font-mono"
                autocomplete="one-time-code"
                placeholder={m['secondFactor.backup']()}
                bind:value={code}
                required
              />
            </label>
            <button class="btn btn-ghost" disabled={busy}>{m['stepUp.verifyCode']()}</button>
          </form>
        {/if}
      {/if}

      {#if step !== 'loading' && phase !== 'saved'}
        <button class="btn btn-ghost btn-sm" onclick={() => auth.signOut()}>{m['app.sign_out']()}</button>
      {/if}
    </div>
  </div>
</div>

<StepUpDialog {stepUp} labels={stepUpLabels} />
