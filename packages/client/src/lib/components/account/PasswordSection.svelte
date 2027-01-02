<script lang="ts">
import { authPost } from '#lib/auth-post.js';
import { m } from '#lib/i18n.svelte.js';

/** Changing the password. The engine ends every other session of the account with it. */
let { onchanged }: { onchanged: () => void } = $props();

let current = $state('');
let next = $state('');
let again = $state('');
let problem = $state<string | null>(null);
let changed = $state(false);
let busy = $state(false);

async function change(e: SubmitEvent) {
  e.preventDefault();
  problem = null;
  changed = false;
  if (next !== again) {
    problem = m['auth.password_mismatch']();
    return;
  }
  busy = true;
  try {
    await authPost('/change-password', {
      currentPassword: current,
      newPassword: next,
      revokeOtherSessions: true,
    });
    current = next = again = '';
    changed = true;
    onchanged();
  } catch (err) {
    problem = err instanceof Error ? err.message : String(err);
  } finally {
    busy = false;
  }
}
</script>

<form onsubmit={change} class="card bg-base-100 shadow">
  <div class="card-body gap-3">
    <h2 class="card-title">{m['auth.password']()}</h2>
    <p class="text-sm text-base-content/70">{m['account.password_intro']()}</p>
    {#if problem}<div role="alert" class="alert alert-error text-sm">{problem}</div>{/if}
    <label class="floating-label">
      <span>{m['account.current_password']()}</span>
      <input
        class="input w-full"
        type="password"
        autocomplete="current-password"
        placeholder={m['account.current_password']()}
        bind:value={current}
        required
      />
    </label>
    <label class="floating-label">
      <span>{m['account.new_password']()}</span>
      <input
        class="input w-full"
        type="password"
        autocomplete="new-password"
        placeholder={m['account.new_password']()}
        minlength="12"
        aria-describedby="new-password-hint"
        bind:value={next}
        required
      />
    </label>
    <label class="floating-label">
      <span>{m['account.new_password_again']()}</span>
      <input
        class="input w-full"
        type="password"
        autocomplete="new-password"
        placeholder={m['account.new_password_again']()}
        minlength="12"
        bind:value={again}
        required
      />
    </label>
    <p id="new-password-hint" class="text-xs text-base-content/65">{m['auth.password_hint']()}</p>
    <div class="card-actions justify-end items-center">
      {#if changed}<span role="status" class="text-sm text-success">{m['account.password_done']()}</span>{/if}
      <button class="btn btn-primary" disabled={busy}>{m['account.change_password']()}</button>
    </div>
  </div>
</form>
