<!--
  Setting up an authenticator app: confirm it is the account's owner, scan, type
  the code, keep the backup codes. On the account page, and on the page a
  session without the second factor the instance demands ends up at (ADR 0087).
-->
<script lang="ts">
import ConfirmAddress from '@zveltio/ui/ConfirmAddress.svelte';
import type { FirstFactor } from '@zveltio/ui/step-up';
import QRCode from 'qrcode';
import type { Snippet } from 'svelte';
import { authClient } from '#lib/auth-client.js';
import { authPost, type Refusal, refusalText } from '#lib/auth-post.js';
import { useAuth } from '#lib/stores/auth.svelte.js';
import { m } from '#lib/i18n.svelte.js';
import { stepUp, StepUpCancelled } from '#lib/step-up.svelte.js';
import BackupCodes from './BackupCodes.svelte';

let {
  first,
  hasPassword,
  phase = $bindable('start'),
  intro,
  ondone,
}: {
  /** What confirms the first factor; null when the account has another to step up with. */
  first: FirstFactor | null;
  hasPassword: boolean;
  phase?: 'start' | 'verify' | 'saved';
  intro?: Snippet;
  ondone: () => void;
} = $props();

const auth = useAuth();
const email = $derived(auth.user?.email ?? '');

let password = $state('');
let code = $state('');
let secret = $state('');
let qr = $state('');
let backupCodes = $state<string[]>([]);
let problem = $state<string | null>(null);
let busy = $state(false);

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

async function askForLink() {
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

const enable = () =>
  run(async () => {
    const on = await authPost(
      '/two-factor/enable',
      password ? { password } : {},
      first === null ? await stepUp.headers('factor.totp.add') : {},
    );
    password = '';
    const uri = String(on.totpURI);
    secret = new URL(uri).searchParams.get('secret') ?? '';
    qr = await QRCode.toDataURL(uri, { width: 192, margin: 1 });
    backupCodes = (on.backupCodes as string[] | undefined) ?? [];
    phase = 'verify';
  });

const verify = () =>
  run(async () => {
    await authPost('/two-factor/verify-totp', { code: code.trim() });
    phase = 'saved';
  });
</script>

{#if problem}<div role="alert" class="alert alert-error text-sm">{problem}</div>{/if}

{#if phase === 'start' && first === 'confirm_address'}
  <ConfirmAddress
    send={askForLink}
    labels={{
      intro: m['confirmAddress.intro']({ email }),
      send: m['confirmAddress.send'](),
      sent: m['confirmAddress.sent']({ email }),
    }}
  />
{:else if phase === 'start'}
  {@render intro?.()}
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
      {#if hasPassword}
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
{:else if phase === 'verify'}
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
{:else}
  <BackupCodes codes={backupCodes} {ondone} />
{/if}
