<!--
  Authenticator app (TOTP) section — enable, confirm, show backup codes, disable.

  A passkey is bound to the domain (rpID), so on an IP address or plain-http
  install the only second factor possible is an authenticator app. Talks to
  Better Auth's two-factor routes, which the engine gates with step-up
  (routes/step-up.ts): the first factor is confirmed with the password, or by a
  fresh OAuth sign-in on an account with none; later changes need a step-up.
  Status comes from `auth.user.twoFactorEnabled` (/api/me).
-->
<script lang="ts">
import { m } from '#lib/i18n.svelte.js';
import { Smartphone, Copy } from '@lucide/svelte';
import QRCode from 'qrcode';
import { api } from '#lib/api.js';
import { auth } from '#lib/auth.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { refusalText, stepUp, stepUpAborted, stepUpHeaders } from '#lib/step-up.svelte.js';

type Step = 'idle' | 'enable-password' | 'enable-verify' | 'backup' | 'disable-password';

let step = $state<Step>('idle');
let busy = $state(false);
let password = $state('');
let code = $state('');
let qr = $state('');
let secret = $state('');
let backupCodes = $state<string[]>([]);
/** null: the account has a factor to step up with (the password is then optional). */
let first = $state<'password' | 'recent_sign_in' | 'sign_in_again' | null>(null);

const enabled = $derived(auth.user?.twoFactorEnabled === true);

async function post(
  path: string,
  body: unknown,
  action?: string,
): Promise<Record<string, unknown>> {
  const res = await api.fetch(`/api/auth/two-factor/${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(action ? await stepUpHeaders(action) : {}),
    },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(refusalText(data, res.status));
  return data;
}

function reset(): void {
  step = 'idle';
  password = '';
  code = '';
  qr = '';
  secret = '';
}

async function startEnable(): Promise<void> {
  busy = true;
  try {
    first = await stepUp.firstFactor('factor.totp.add');
    if (first === 'sign_in_again') {
      toast.error(m['passkeys.signInAgain']());
      return;
    }
    if (first === 'recent_sign_in') await submitEnable();
    else step = 'enable-password';
  } catch (e) {
    if (!stepUpAborted(e)) toast.error(e instanceof Error ? e.message : String(e));
  } finally {
    busy = false;
  }
}

async function submitEnable(): Promise<void> {
  busy = true;
  try {
    const data = await post(
      'enable',
      password ? { password } : {},
      first === null ? 'factor.totp.add' : undefined,
    );
    const uri = String(data.totpURI);
    secret = new URL(uri).searchParams.get('secret') ?? '';
    qr = await QRCode.toDataURL(uri, { width: 192, margin: 1 });
    backupCodes = (data.backupCodes as string[] | undefined) ?? [];
    password = '';
    step = 'enable-verify';
  } catch (e) {
    if (!stepUpAborted(e)) toast.error(e instanceof Error ? e.message : String(e));
  } finally {
    busy = false;
  }
}

async function submitVerify(): Promise<void> {
  busy = true;
  try {
    await post('verify-totp', { code: code.trim() });
    await auth.init();
    toast.success(m['totp.enabled']());
    step = 'backup';
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  } finally {
    busy = false;
  }
}

async function submitDisable(): Promise<void> {
  busy = true;
  try {
    await post('disable', password ? { password } : {}, 'factor.totp.disable');
    await auth.init();
    toast.success(m['totp.disabled']());
    reset();
  } catch (e) {
    if (!stepUpAborted(e)) toast.error(e instanceof Error ? e.message : String(e));
  } finally {
    busy = false;
  }
}

async function copyCodes(): Promise<void> {
  try {
    await navigator.clipboard.writeText(backupCodes.join('\n'));
    toast.success(m['common.copied']());
  } catch {
    toast.error(m['common.copy']());
  }
}
</script>

<section class="card bg-base-100">
  <div class="card-body">
    <div class="flex items-start justify-between gap-4">
      <div class="flex items-start gap-3">
        <div class="p-2 bg-primary/10 rounded-lg shrink-0">
          <Smartphone size={20} class="text-primary" />
        </div>
        <div>
          <h2 class="card-title text-base">
            {m['totp.title']()}
            <span class="badge badge-sm {enabled ? 'badge-success' : 'badge-ghost'}">
              {enabled ? m['totp.statusOn']() : m['totp.statusOff']()}
            </span>
          </h2>
          <p class="text-sm text-base-content/65 mt-0.5">{m['totp.intro']()}</p>
        </div>
      </div>
      {#if step === 'idle'}
        {#if enabled}
          <button
            class="btn btn-ghost btn-sm text-error"
            onclick={() => (step = 'disable-password')}
          >
            {m['totp.disable']()}
          </button>
        {:else}
          <button class="btn btn-primary btn-sm" onclick={startEnable} disabled={busy}>
            {m['totp.enable']()}
          </button>
        {/if}
      {/if}
    </div>

    {#if step === 'enable-password' || step === 'disable-password'}
      <form
        class="mt-4 space-y-3"
        onsubmit={(e) => {
          e.preventDefault();
          void (step === 'enable-password' ? submitEnable() : submitDisable());
        }}
      >
        <div class="form-control">
          <label class="label" for="totp-password">
            <span class="label-text">{m['totp.passwordLabel']()}</span>
          </label>
          <input
            id="totp-password"
            type="password"
            class="input input-bordered w-full"
            autocomplete="current-password"
            required={step === 'enable-password' && first === 'password'}
            bind:value={password}
          />
        </div>
        <div class="flex justify-end gap-2">
          <button type="button" class="btn btn-ghost btn-sm" onclick={reset}>
            {m['common.cancel']()}
          </button>
          <button
            type="submit"
            class="btn btn-sm {step === 'enable-password' ? 'btn-primary' : 'btn-error'}"
            disabled={busy}
          >
            {step === 'enable-password' ? m['totp.enable']() : m['totp.disable']()}
          </button>
        </div>
      </form>
    {:else if step === 'enable-verify'}
      <form
        class="mt-4 space-y-3"
        onsubmit={(e) => {
          e.preventDefault();
          void submitVerify();
        }}
      >
        <p class="text-sm">{m['totp.scanIntro']()}</p>
        <img src={qr} alt={m['totp.qrAlt']()} width="192" height="192" class="bg-white rounded" />
        <p class="text-sm">
          {m['totp.secretLabel']()}
          <code class="select-all break-all">{secret}</code>
        </p>
        <div class="form-control">
          <label class="label" for="totp-code">
            <span class="label-text">{m['totp.codeLabel']()}</span>
          </label>
          <input
            id="totp-code"
            type="text"
            class="input input-bordered w-full max-w-xs tracking-widest"
            inputmode="numeric"
            autocomplete="one-time-code"
            maxlength="6"
            required
            bind:value={code}
          />
        </div>
        <div class="flex justify-end gap-2">
          <button type="button" class="btn btn-ghost btn-sm" onclick={reset}>
            {m['common.cancel']()}
          </button>
          <button type="submit" class="btn btn-primary btn-sm" disabled={busy}>
            {m['totp.confirm']()}
          </button>
        </div>
      </form>
    {:else if step === 'backup'}
      <div class="mt-4 space-y-3">
        <p class="text-sm">{m['totp.backupIntro']()}</p>
        <ul class="grid grid-cols-2 gap-1 font-mono text-sm" aria-label={m['totp.backupTitle']()}>
          {#each backupCodes as c (c)}<li>{c}</li>{/each}
        </ul>
        <div class="flex justify-end gap-2">
          <button type="button" class="btn btn-ghost btn-sm gap-1.5" onclick={copyCodes}>
            <Copy size={14} />
            {m['common.copy']()}
          </button>
          <button
            type="button"
            class="btn btn-primary btn-sm"
            onclick={() => {
              backupCodes = [];
              reset();
            }}
          >
            {m['common.done']()}
          </button>
        </div>
      </div>
    {/if}
  </div>
</section>
