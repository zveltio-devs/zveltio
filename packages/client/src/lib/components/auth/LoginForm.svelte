<script lang="ts">
import { refusalText } from '#lib/auth-post.js';
import { m } from '#lib/i18n.svelte.js';
import { useAuth } from '#lib/stores/auth.svelte.js';
import { Mail, Lock, LoaderCircle } from '@lucide/svelte';

const auth = useAuth();
let email = $state('');
let password = $state('');
let error = $state<string | null>(null);
let loading = $state(false);
/** The password is accepted and the account has TOTP: the form asks for the code instead. */
let secondFactor = $state(false);
let code = $state('');

/**
 * A `<form>` with a submit handler, not a bare button: the inputs carry
 * `required`, which the browser only enforces on form submission, and Enter in
 * a password field did nothing at all here.
 */
async function handleSubmit(e: Event) {
  e.preventDefault();
  error = null;
  loading = true;
  try {
    const result = secondFactor
      ? await auth.verifySecondFactor(code)
      : await auth.signIn(email, password);
    if (result.error) {
      error = refusalText(result.error, result.error.status);
    } else secondFactor = result.secondFactor;
  } catch (e) {
    error = e instanceof Error ? e.message : 'Sign in failed';
  } finally {
    loading = false;
  }
}
</script>

<form onsubmit={handleSubmit} class="space-y-4">
  {#if error}
    <div role="alert" class="alert alert-error text-sm">
      <span>{error}</span>
    </div>
  {/if}

  {#if secondFactor}
  <div class="form-control">
    <label class="label" for="login-code">{m['stepUp.codeLabel']()}</label>
    <input
      id="login-code"
      class="input w-full font-mono"
      autocomplete="one-time-code"
      aria-describedby="login-code-hint"
      bind:value={code}
      required
    />
    <p id="login-code-hint" class="text-xs text-base-content/65 mt-1">{m['secondFactor.code_hint']()}</p>
  </div>
  <!-- The way out when the step can no longer finish (its cookie lasts ten minutes). -->
  <button
    type="button"
    class="btn btn-ghost btn-sm"
    onclick={() => {
      secondFactor = false;
      code = '';
      error = null;
    }}>{m['common.cancel']()}</button>
  {:else}
  <label class="input w-full">
    <Mail size={16} class="opacity-50" />
    <input type="email" placeholder={m['auth.email']()} bind:value={email} class="grow" required />
  </label>

  <label class="input w-full">
    <Lock size={16} class="opacity-50" />
    <input type="password" placeholder={m['auth.password']()} bind:value={password} class="grow" required />
  </label>
  {/if}

  <button type="submit" disabled={loading || !email || !password} class="btn btn-primary w-full">
    {#if loading}
      <LoaderCircle size={18} class="animate-spin" />
    {/if}
    {secondFactor ? m['stepUp.verifyCode']() : m['auth.sign_in']()}
  </button>
</form>
