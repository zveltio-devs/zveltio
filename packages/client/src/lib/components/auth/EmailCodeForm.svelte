<script lang="ts">
import { refusalText } from '#lib/auth-post.js';
import { m } from '#lib/i18n.svelte.js';
import { useAuth } from '#lib/stores/auth.svelte.js';
import { LoaderCircle, Mail } from '@lucide/svelte';

/** Signing in with a code sent to the address. The page offers it only where the engine does. */
const auth = useAuth();
let email = $state('');
let code = $state('');
let sent = $state(false);
let error = $state<string | null>(null);
let loading = $state(false);

async function handleSubmit(e: Event) {
  e.preventDefault();
  error = null;
  loading = true;
  try {
    const result = sent
      ? await auth.signInWithCode(email, code.trim())
      : await auth.sendSignInCode(email);
    if (result.error) error = refusalText(result.error, result.error.status);
    else sent = true;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  } finally {
    loading = false;
  }
}
</script>

<form onsubmit={handleSubmit} class="space-y-4">
  {#if error}<div role="alert" class="alert alert-error text-sm">{error}</div>{/if}

  {#if sent}
    <div class="form-control">
      <label class="label" for="email-code">{m['auth.email_code_label']()}</label>
      <input
        id="email-code"
        class="input w-full font-mono"
        inputmode="numeric"
        autocomplete="one-time-code"
        aria-describedby="email-code-hint"
        bind:value={code}
        required
      />
      <p id="email-code-hint" role="status" class="text-xs text-base-content/65 mt-1">
        {m['auth.email_code_sent']({ email })}
      </p>
    </div>
    <!-- Another address, or another code: a code lasts five minutes and three tries. -->
    <button
      type="button"
      class="btn btn-ghost btn-sm"
      onclick={() => {
        sent = false;
        code = '';
        error = null;
      }}>{m['auth.email_code_again']()}</button>
  {:else}
    <label class="input w-full">
      <Mail size={16} class="opacity-50" />
      <input
        type="email"
        placeholder={m['auth.email']()}
        aria-label={m['auth.email']()}
        autocomplete="email"
        bind:value={email}
        class="grow"
        required
      />
    </label>
  {/if}

  <button type="submit" disabled={loading || !email || (sent && !code)} class="btn btn-primary w-full">
    {#if loading}<LoaderCircle size={18} class="animate-spin" />{/if}
    {sent ? m['auth.sign_in']() : m['auth.email_code_send']()}
  </button>
</form>
