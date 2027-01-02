<script lang="ts">
/** The new password, for the `token` the reset mail's link carries. */
import { refusalText } from '#lib/auth-post.js';
import { m } from '#lib/i18n.svelte.js';
import { useAuth } from '#lib/stores/auth.svelte.js';
import { LoaderCircle } from '@lucide/svelte';

let { token, onexpired }: { token: string; onexpired: () => void } = $props();

const auth = useAuth();
const id = $props.id();
let password = $state('');
let confirm = $state('');
let error = $state('');
let loading = $state(false);

async function submit(e: SubmitEvent) {
  e.preventDefault();
  error = '';
  if (password !== confirm) {
    error = m['auth.password_mismatch']();
    return;
  }
  loading = true;
  try {
    const result = await auth.setNewPassword(token, password);
    // Used or expired: no other password will make this link work.
    if (result.error?.code === 'INVALID_TOKEN') onexpired();
    else if (result.error) error = refusalText(result.error, result.error.status);
  } catch {
    error = m['auth.reset_failed']();
  } finally {
    loading = false;
  }
}
</script>

<form onsubmit={submit} class="space-y-3">
  <div>
    <label class="label text-sm" for="{id}-password">{m['auth.new_password']()}</label>
    <!-- No maxlength: it would cut a pasted password without a word; the engine refuses one that is too long. -->
    <input id="{id}-password" type="password" class="input input-bordered w-full" bind:value={password} required minlength="12" autocomplete="new-password" aria-describedby="{id}-hint" />
    <p id="{id}-hint" class="text-xs text-base-content/70 mt-1">{m['auth.password_hint']()}</p>
  </div>
  <div>
    <label class="label text-sm" for="{id}-confirm">{m['auth.confirm_password']()}</label>
    <input id="{id}-confirm" type="password" class="input input-bordered w-full" bind:value={confirm} required autocomplete="new-password" />
  </div>
  {#if error}<p class="text-sm text-error" role="alert">{error}</p>{/if}
  <button type="submit" class="btn btn-primary w-full" disabled={loading}>
    {#if loading}<LoaderCircle size={18} class="animate-spin" />{/if}
    {m['auth.save_password']()}
  </button>
</form>
