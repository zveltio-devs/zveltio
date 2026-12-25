<!--
  Where a session without the second factor the instance demands ends up (ADR
  0087, `#lib/second-factor.ts`): set up an authenticator app, or confirm the
  factor there is. An app, not a passkey: it works on any address, and the
  sign-in form asks for its code.
-->
<script lang="ts">
import { onMount } from 'svelte';
import StepUpDialog from '@zveltio/ui/StepUpDialog.svelte';
import QRCode from 'qrcode';
import { goto } from '$app/navigation';
import { page } from '$app/state';
import { authClient } from '#lib/auth-client.js';
import { afterSignIn } from '#lib/guards.js';
import { m } from '#lib/i18n.svelte.js';
import { stepUp, StepUpCancelled, stepUpLabels } from '#lib/step-up.svelte.js';
import { useAuth } from '#lib/stores/auth.svelte.js';

const auth = useAuth();

let step = $state<'loading' | 'enroll' | 'verify' | 'saved' | 'confirm'>('loading');
/** What confirms the first factor: the password, or a sign-in just made. */
let first = $state<'password' | 'recent_sign_in' | 'sign_in_again'>('password');
let totp = $state(false);
let password = $state('');
let code = $state('');
let secret = $state('');
let qr = $state('');
let backupCodes = $state<string[]>([]);
let problem = $state<string | null>(null);
let busy = $state(false);

const back = () => afterSignIn(new URL(page.url.href));
const leave = () => goto(back());

async function post(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { data, error } = await authClient.$fetch<Record<string, unknown>>(path, {
    method: 'POST',
    body,
  });
  if (error) {
    const e = error as { detail?: string; message?: string; status: number };
    throw new Error(e.detail ?? e.message ?? `HTTP ${e.status}`);
  }
  return data ?? {};
}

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

const enable = () =>
  run(async () => {
    const on = await post('/two-factor/enable', password ? { password } : {});
    password = '';
    const uri = String(on.totpURI);
    secret = new URL(uri).searchParams.get('secret') ?? '';
    qr = await QRCode.toDataURL(uri, { width: 192, margin: 1 });
    backupCodes = (on.backupCodes as string[] | undefined) ?? [];
    step = 'verify';
  });

const verify = () =>
  run(async () => {
    await post('/two-factor/verify-totp', { code: code.trim() });
    step = 'saved';
  });

const confirm = () =>
  run(async () => {
    await stepUp.token('session.confirm');
    await leave();
  });

const useBackupCode = () =>
  run(async () => {
    await post('/two-factor/verify-backup-code', { code: code.trim() });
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
        <p class="text-sm">{m['secondFactor.enroll']()}</p>
        {#if first === 'sign_in_again'}
          <p class="text-sm">{m['secondFactor.sign_in_again']()}</p>
        {:else}
          <form
            class="space-y-3"
            onsubmit={(e) => {
              e.preventDefault();
              void enable();
            }}
          >
            {#if first === 'password'}
              <label class="floating-label">
                <span>{m['auth.password']()}</span>
                <input
                  class="input w-full"
                  type="password"
                  autocomplete="current-password"
                  placeholder={m['auth.password']()}
                  bind:value={password}
                  required
                />
              </label>
            {/if}
            <button class="btn btn-primary w-full" disabled={busy}>{m['secondFactor.set_up']()}</button>
          </form>
        {/if}
      {:else if step === 'verify'}
        <p class="text-sm">{m['secondFactor.scan']()}</p>
        <img src={qr} alt={m['secondFactor.qr_alt']()} width="192" height="192" class="self-center" />
        <code class="select-all break-all text-sm">{secret}</code>
        <form
          class="space-y-3"
          onsubmit={(e) => {
            e.preventDefault();
            void verify();
          }}
        >
          <label class="floating-label">
            <span>{m['stepUp.codeLabel']()}</span>
            <input
              class="input w-full font-mono"
              inputmode="numeric"
              autocomplete="one-time-code"
              placeholder={m['stepUp.codeLabel']()}
              maxlength="6"
              bind:value={code}
              required
            />
          </label>
          <button class="btn btn-primary w-full" disabled={busy}>{m['stepUp.verifyCode']()}</button>
        </form>
      {:else if step === 'saved'}
        <p class="text-sm">{m['secondFactor.save_backup']()}</p>
        <ul class="grid grid-cols-2 gap-1 font-mono text-sm select-all">
          {#each backupCodes as c (c)}<li>{c}</li>{/each}
        </ul>
        <button class="btn btn-primary" onclick={leave}>{m['secondFactor.continue']()}</button>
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

      {#if step !== 'loading' && step !== 'saved'}
        <button class="btn btn-ghost btn-sm" onclick={() => auth.signOut()}>{m['app.sign_out']()}</button>
      {/if}
    </div>
  </div>
</div>

<StepUpDialog {stepUp} labels={stepUpLabels} />
