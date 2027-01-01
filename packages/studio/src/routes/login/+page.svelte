<script lang="ts">
import { goto } from '$app/navigation';
import { resolve } from '$app/paths';
import { basePath } from '#lib/paths.js';
import { page } from '$app/state';
import { onMount } from 'svelte';
import { auth } from '#lib/auth.svelte.js';
import { api } from '#lib/api.js';
import { safeRedirect } from '#lib/utils/safe-redirect.js';
import { Fingerprint, AlertCircle, Sparkles } from '@lucide/svelte';
import {
  createPasskeys,
  passkeyDismissed,
  PasskeyElsewhere,
  passkeysSupported,
} from '@zveltio/ui/passkeys';
import MaintenanceNotice from '#lib/components/common/MaintenanceNotice.svelte';
import { refreshFormat } from '#lib/stores/format.svelte.js';
import { m } from '#lib/i18n.svelte.js';
import { refusalText } from '#lib/step-up.svelte.js';

let email = $state('');
let password = $state('');
let error = $state('');
let loading = $state(false);
let passkeyLoading = $state(false);

// Demo-mode credentials surface to remove the "wait, what login?" friction
// for visitors arriving at a public demo. Engine returns these via
// /api/health when DEMO_MODE=true. Never enabled on real installs.
let demoCreds = $state<{ email: string; password: string } | null>(null);
// A production engine marks its session cookie Secure (ADR 0058), and a
// browser keeps no Secure cookie on plain http other than localhost: sign-in
// answers 200, /api/me answers 401, and the page loops back here in silence.
let insecureContext = $state(false);
onMount(async () => {
  insecureContext = !window.isSecureContext;
  refreshFormat();
  try {
    const r = await api.fetch(`/api/health`);
    const j = await r.json();
    if (j?.demo_mode && j?.demo_credentials) demoCreds = j.demo_credentials;
  } catch {
    /* engine unreachable — show normal login */
  }
});

function useDemoCreds() {
  if (!demoCreds) return;
  email = demoCreds.email;
  password = demoCreds.password;
}

// Layout redirects unauthenticated users here with ?reason= and ?redirect=
// — surface the reason so users understand why they were bounced, and
// preserve the deep link so we return them to it after sign-in.
const reason = $derived(page.url.searchParams.get('reason'));
// Validated, not trusted: `?redirect=` is attacker-supplied, and a login page
// that forwards off-site after a real sign-in is a convincing phishing step.
const redirectTo = $derived(safeRedirect(page.url.searchParams.get('redirect'), basePath));
const reasonMessage = $derived.by(() => {
  switch (reason) {
    case 'session_required':
      return m['auth.reason.session_required']();
    case 'session_expired':
      return m['auth.reason.session_expired']();
    case 'signed_out':
      return m['auth.reason.signed_out']();
    default:
      return null;
  }
});

// Set once the password is accepted on an account with TOTP: the form then asks
// for the authenticator (or backup) code instead of the password.
let secondFactor = $state(false);
let code = $state('');

async function login() {
  error = '';
  loading = true;
  try {
    if (secondFactor) await auth.verifySecondFactor(code);
    else if ((await auth.signIn(email, password)).twoFactor) {
      secondFactor = true;
      return;
    }
    goto(redirectTo);
  } catch (err) {
    error = err instanceof Error ? err.message : m['auth.signInFailed']();
  } finally {
    loading = false;
  }
}

const passkeyReady = passkeysSupported('get');

/** Sign in with a passkey; the engine sets the session cookie. */
async function signInWithPasskey() {
  error = '';
  passkeyLoading = true;
  try {
    await createPasskeys({
      fetch: (path, init) => api.fetch(path, init),
      refusalText,
    }).signIn();
    await auth.init();
    // The same deep link the password path honours. These two sign-in paths sat
    // fifty lines apart and only one of them read `?redirect=`, so a person
    // bounced off `/admin/users` and returning with a passkey landed on the
    // dashboard instead.
    goto(redirectTo);
  } catch (err) {
    // User cancellation isn't an error worth showing.
    if (passkeyDismissed(err)) return;
    error =
      err instanceof PasskeyElsewhere
        ? m['passkeys.elsewhere']({ address: err.address })
        : err instanceof Error
          ? err.message
          : String(err);
  } finally {
    passkeyLoading = false;
  }
}
</script>

<svelte:head><title>{m['auth.studioTitle']()}</title></svelte:head>

<main class="min-h-screen flex items-center justify-center bg-base-200 p-4">
 <div class="w-full max-w-sm">
  <!-- Logo centered -->
  <div class="text-center mb-8">
   <div class="w-12 h-12 rounded-2xl mx-auto mb-4 flex items-center justify-center"
        style="background: linear-gradient(135deg, #6366f1, #8b5cf6)">
    <span class="text-white font-bold text-xl">Z</span>
   </div>
   <h1 class="text-2xl font-semibold">{m['auth.studioTitle']()}</h1>
   <p class="text-base-content/65 text-sm mt-1">{m['auth.studioSubtitle']()}</p>
  </div>

  {#if insecureContext}
   <div role="alert" class="alert alert-warning py-2 mb-4 text-sm">
    <AlertCircle size={16} />
    <span>{m['auth.insecureContext']()}</span>
   </div>
  {/if}

  <div class="mb-4 rounded-box overflow-hidden empty:hidden"><MaintenanceNotice /></div>

  {#if reasonMessage}
   <div role="status" class="alert alert-info py-2 mb-4 text-sm">
    <AlertCircle size={16} />
    <span>{reasonMessage}</span>
   </div>
  {/if}

  {#if demoCreds}
   <div class="alert alert-warning py-3 mb-4 text-sm flex-col items-start gap-2">
    <div class="flex items-center gap-2 font-semibold w-full">
     <Sparkles size={14} /> {m['auth.demoInstance']()}
    </div>
    <p class="text-xs opacity-90">
     {m['auth.demoHint']()}
    </p>
    <div class="text-xs font-mono bg-base-100 text-base-content p-2 rounded w-full">
     {demoCreds.email} / {demoCreds.password}
    </div>
    <button type="button" class="btn btn-xs btn-warning self-end" onclick={useDemoCreds}>
     {m['auth.demoFillIn']()}
    </button>
   </div>
  {/if}

  <!-- Card -->
  <div class="card bg-base-100 shadow-lg">
   <!-- A real <form>, not a div with buttons.
        Without one, Enter submitted only from the password field — the handler
        was bound there and nowhere else — and password managers, which find
        credentials by looking for a form containing an email and a password
        input, had nothing to find. The autocomplete tokens are the other half
        of that contract: `username` and `current-password` are what browsers
        and managers actually look for. -->
  <form class="card-body gap-4" onsubmit={(e) => { e.preventDefault(); login(); }}>
   {#if secondFactor}
    <div class="form-control">
     <label class="label py-1" for="login-code"><span class="label-text text-sm">{m['stepUp.codeLabel']()}</span></label>
     <!-- svelte-ignore a11y_autofocus -->
     <input id="login-code" name="code" autocomplete="one-time-code" required autofocus
            class="input font-mono" bind:value={code} aria-describedby="login-code-hint" />
     <p id="login-code-hint" class="text-xs text-base-content/65 mt-1">{m['auth.secondFactorHint']()}</p>
    </div>
    <!-- The way out when the code step can no longer finish (its cookie lasts ten minutes). -->
    <button type="button" class="btn btn-ghost btn-sm self-start"
            onclick={() => { secondFactor = false; code = ''; error = ''; }}>
     {m['common.cancel']()}
    </button>
   {:else}
    <div class="form-control">
     <label class="label py-1" for="login-email"><span class="label-text text-sm">{m['auth.email']()}</span></label>
     <input id="login-email" name="email" type="email" autocomplete="username" required
            class="input" placeholder="admin@example.com" bind:value={email} />
    </div>
    <div class="form-control">
     <label class="label py-1" for="login-password">
      <span class="label-text text-sm">{m['auth.password']()}</span>
     </label>
     <input id="login-password" name="password" type="password" autocomplete="current-password"
            required class="input" bind:value={password} />
    </div>
   {/if}
    {#if error}
     <div role="alert" class="alert alert-error py-2 text-sm">{error}</div>
    {/if}
    <button type="submit" class="btn btn-primary w-full" disabled={loading}>
     {#if loading}<span class="loading loading-spinner loading-sm"></span>{/if}
     {secondFactor ? m['stepUp.verifyCode']() : m['auth.signIn']()}
    </button>

    {#if passkeyReady && !secondFactor}
     <div class="divider text-xs text-base-content/65 my-1">{m['auth.orDivider']()}</div>
     <button
      type="button"
      class="btn btn-outline w-full gap-2"
      onclick={signInWithPasskey}
      disabled={passkeyLoading}
     >
      {#if passkeyLoading}
       <span class="loading loading-spinner loading-sm"></span>
      {:else}
       <Fingerprint size={16} />
      {/if}
      {m['auth.signInWithPasskey']()}
     </button>
    {/if}
   </form>
  </div>
 </div>
</main>
