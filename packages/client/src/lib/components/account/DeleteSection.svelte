<script lang="ts">
import type { FirstFactor } from '@zveltio/ui/step-up';
import { refusalText } from '#lib/auth-post.js';
import { m } from '#lib/i18n.svelte.js';
import { stepUp, StepUpCancelled } from '#lib/step-up.svelte.js';
import { workspaceFetch } from '#lib/tenant.js';
import { useAuth } from '#lib/stores/auth.svelte.js';

/**
 * Erasing one's own account (`DELETE /api/me`, ADR 0046). The person types the
 * account's address, then proves it is them: a second factor where the account
 * has one, else the password, else a sign-in just made.
 */
let { email, engineUrl }: { email: string; engineUrl: string } = $props();
const auth = useAuth();

let open = $state(false);
let first = $state<FirstFactor | null>(null);
let typed = $state('');
let password = $state('');
let problem = $state<string | null>(null);
let busy = $state(false);

const same = $derived(typed.trim().toLowerCase() === email.toLowerCase());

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

const start = () =>
  run(async () => {
    first = await stepUp.firstFactor('account.delete');
    open = true;
  });

function close() {
  open = false;
  typed = '';
  password = '';
  problem = null;
}

const erase = () =>
  run(async () => {
    const res = await workspaceFetch(fetch)(`${engineUrl}/api/me`, {
      method: 'DELETE',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...(first === null ? await stepUp.headers('account.delete') : {}),
      },
      body: JSON.stringify(first === 'password' ? { password } : {}),
    });
    if (!res.ok) throw new Error(refusalText(await res.json().catch(() => ({})), res.status));
    await auth.forget();
  });
</script>

<div class="card bg-base-100 shadow">
  <div class="card-body gap-3">
    <h2 class="card-title">{m['account.delete']()}</h2>
    <p class="text-sm text-base-content/70">{m['account.delete_intro']()}</p>
    {#if problem}<div role="alert" class="alert alert-error text-sm">{problem}</div>{/if}
    {#if !open}
      <div class="flex justify-end">
        <button class="btn btn-ghost text-error" onclick={start} disabled={busy}>{m['account.delete']()}</button>
      </div>
    {:else if first === 'sign_in_again'}
      <p class="text-sm">{m['account.sign_in_again']()}</p>
      <button class="btn btn-ghost btn-sm self-end" onclick={close}>{m['common.cancel']()}</button>
    {:else}
      <form
        class="space-y-3"
        onsubmit={(e) => {
          e.preventDefault();
          void erase();
        }}
      >
        <label class="block space-y-1 text-sm">
          <span>{m['account.delete_type']({ email })}</span>
          <input class="input w-full" autocomplete="off" bind:value={typed} required />
        </label>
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
        <div class="flex justify-end gap-2">
          <button type="button" class="btn btn-ghost" onclick={close}>{m['common.cancel']()}</button>
          <button class="btn btn-error" disabled={busy || !same}>{m['account.delete_confirm']()}</button>
        </div>
      </form>
    {/if}
  </div>
</div>
