<!--
  Changing the signed-in person's password. The engine ends every other session
  of the account with it. Drawn only for an account that signs in with one.
-->
<script lang="ts">
import { Lock } from '@lucide/svelte';
import { onMount } from 'svelte';
import { api } from '#lib/api.js';
import { m } from '#lib/i18n.svelte.js';
import { refusalText } from '#lib/step-up.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';

let shown = $state(false);
let current = $state('');
let next = $state('');
let busy = $state(false);

onMount(async () => {
  const res = await api.fetch('/api/auth/list-accounts').catch(() => null);
  const accounts = (await res?.json().catch(() => null)) as { providerId?: string }[] | null;
  shown = Array.isArray(accounts) && accounts.some((a) => a.providerId === 'credential');
});

async function change(e: SubmitEvent): Promise<void> {
  e.preventDefault();
  busy = true;
  try {
    const res = await api.fetch('/api/auth/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: current, newPassword: next }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      throw new Error(
        body.code === 'INVALID_PASSWORD'
          ? m['acct.wrongPassword']()
          : refusalText(body, res.status),
      );
    }
    current = next = '';
    toast.success(m['portal.passwordChanged']());
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err));
  } finally {
    busy = false;
  }
}
</script>

{#if shown}
  <form class="card bg-base-100" onsubmit={change}>
    <div class="card-body">
      <div class="flex items-start gap-3">
        <div class="p-2 bg-primary/10 rounded-lg shrink-0">
          <Lock size={20} class="text-primary" />
        </div>
        <div>
          <h2 class="card-title text-base">{m['portal.changePassword']()}</h2>
          <p class="text-sm text-base-content/65 mt-0.5">{m['acct.passwordIntro']()}</p>
        </div>
      </div>
      <div class="space-y-3 mt-4">
        <div class="form-control">
          <label class="label" for="pw-old"><span class="label-text">{m['portal.currentPassword']()}</span></label>
          <input
            id="pw-old"
            type="password"
            class="input input-bordered w-full"
            autocomplete="current-password"
            required
            bind:value={current}
          />
        </div>
        <div class="form-control">
          <label class="label" for="pw-new"><span class="label-text">{m['portal.newPassword']()}</span></label>
          <input
            id="pw-new"
            type="password"
            class="input input-bordered w-full"
            autocomplete="new-password"
            aria-describedby="pw-new-hint"
            minlength="12"
            required
            bind:value={next}
          />
          <p id="pw-new-hint" class="text-xs text-base-content/65 mt-1">{m['portal.passwordMin']()}</p>
        </div>
        <div class="flex justify-end">
          <button class="btn btn-primary btn-sm" disabled={busy}>{m['portal.changePassword']()}</button>
        </div>
      </div>
    </div>
  </form>
{/if}
