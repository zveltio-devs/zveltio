<script lang="ts">
import { refusalText } from '#lib/auth-post.js';
import { m } from '#lib/i18n.svelte.js';
import { useAuth } from '#lib/stores/auth.svelte.js';
import { Mail, Lock, User, LoaderCircle } from '@lucide/svelte';

const auth = useAuth();
let name = $state('');
let email = $state('');
let password = $state('');
let confirmPassword = $state('');
let error = $state<string | null>(null);
let loading = $state(false);

async function handleSubmit(e: Event) {
  e.preventDefault();
  error = null;

  if (password !== confirmPassword) {
    error = m['auth.password_mismatch']();
    return;
  }

  if (password.length < 12) {
    error = m['auth.password_hint']();
    return;
  }

  loading = true;
  try {
    const result = await auth.signUp({ email, password, name });
    if (result.error) {
      error = refusalText(result.error, result.error.status);
    }
  } catch (e) {
    error = e instanceof Error ? e.message : 'Sign up failed';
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

  <label class="input w-full">
    <User size={16} class="opacity-50" />
    <input type="text" placeholder={m['auth.full_name']()} bind:value={name} class="grow" required />
  </label>

  <label class="input w-full">
    <Mail size={16} class="opacity-50" />
    <input type="email" placeholder={m['auth.email']()} bind:value={email} class="grow" required />
  </label>

  <label class="input w-full">
    <Lock size={16} class="opacity-50" />
    <input type="password" placeholder={m['auth.password']()} bind:value={password} class="grow" required />
  </label>

  <label class="input w-full">
    <Lock size={16} class="opacity-50" />
    <input type="password" placeholder={m['auth.confirm_password']()} bind:value={confirmPassword} class="grow" required />
  </label>

  <button type="submit" disabled={loading || !email || !password || !name} class="btn btn-primary w-full">
    {#if loading}
      <LoaderCircle size={18} class="animate-spin" />
    {/if}
    {m['auth.sign_up']()}
  </button>
</form>
