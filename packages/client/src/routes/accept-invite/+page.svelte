<script lang="ts">
/**
 * Where the link of an invitation leads (`POST /api/users/invite` →
 * `<SITE_URL>/accept-invite?token=…`): the invited person sets a password, and
 * the engine creates the account in the tenant that invited them.
 */
import { onMount } from 'svelte';
import { goto } from '$app/navigation';
import { page } from '$app/state';
import { LoaderCircle } from '@lucide/svelte';
import { refusalText } from '#lib/auth-post.js';
import { engineFetch, problemText } from '#lib/engine-fetch.js';
import { m } from '#lib/i18n.svelte.js';

const token = page.url.searchParams.get('token') ?? '';
const id = $props.id();

let step = $state<'loading' | 'form' | 'invalid' | 'taken'>('loading');
let email = $state('');
let name = $state('');
let password = $state('');
let confirm = $state('');
let error = $state('');
let saving = $state(false);

async function load() {
  step = 'loading';
  error = '';
  if (!token) {
    step = 'invalid';
    return;
  }
  try {
    const res = await engineFetch(fetch)(`/api/invitations/${encodeURIComponent(token)}`);
    // 404 unknown, 410 used or expired. Anything else is not the link's fault.
    if (res.status === 404 || res.status === 410) {
      step = 'invalid';
      return;
    }
    if (!res.ok) throw new Error(await problemText(res));
    const invite = (await res.json()) as { email: string; name: string | null };
    email = invite.email;
    name = invite.name ?? '';
    step = 'form';
  } catch (e) {
    error = (e instanceof Error && e.message) || m['invite.failed']();
  }
}
onMount(load);

async function accept(e: SubmitEvent) {
  e.preventDefault();
  error = '';
  if (password !== confirm) {
    error = m['auth.password_mismatch']();
    return;
  }
  saving = true;
  try {
    const res = await engineFetch(fetch)('/api/invitations/accept', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, password, name: name.trim() }),
    });
    if (res.ok) await goto('/auth/login?registered=true');
    else if (res.status === 404 || res.status === 410) step = 'invalid';
    else if (res.status === 409) step = 'taken';
    else error = refusalText(await res.json().catch(() => ({})), res.status);
  } catch {
    error = m['invite.failed']();
  } finally {
    saving = false;
  }
}
</script>

<div class="min-h-screen flex items-center justify-center bg-base-200 p-4">
  <div class="card w-full max-w-sm bg-base-100 shadow-xl">
    <div class="card-body">
      <h1 class="card-title text-2xl justify-center mb-2">{m['invite.title']()}</h1>

      {#if step === 'invalid' || step === 'taken'}
        <p class="text-sm">{step === 'taken' ? m['invite.taken']({ email }) : m['invite.invalid']()}</p>
        <a href="/auth/login" class="btn btn-primary mt-2">{m['auth.sign_in']()}</a>
      {:else if step === 'loading'}
        {#if error}
          <p class="text-sm text-error" role="alert">{error}</p>
          <button type="button" class="btn btn-primary" onclick={load}>{m['invite.retry']()}</button>
        {:else}
          <LoaderCircle size={28} class="animate-spin mx-auto" />
        {/if}
      {:else}
        <p class="text-sm text-base-content/70 text-center">{m['invite.intro']()}</p>
        <form onsubmit={accept} class="space-y-3">
          <div>
            <label class="label text-sm" for="{id}-email">{m['auth.email']()}</label>
            <input id="{id}-email" type="email" class="input input-bordered w-full" value={email} readonly autocomplete="username" />
          </div>
          <div>
            <label class="label text-sm" for="{id}-name">{m['auth.full_name']()}</label>
            <input id="{id}-name" type="text" class="input input-bordered w-full" bind:value={name} required maxlength="200" autocomplete="name" />
          </div>
          <div>
            <label class="label text-sm" for="{id}-password">{m['auth.password']()}</label>
            <!-- No maxlength: it would cut a pasted password without a word; the engine refuses one that is too long. -->
            <input id="{id}-password" type="password" class="input input-bordered w-full" bind:value={password} required minlength="12" autocomplete="new-password" aria-describedby="{id}-hint" />
            <p id="{id}-hint" class="text-xs text-base-content/70 mt-1">{m['auth.password_hint']()}</p>
          </div>
          <div>
            <label class="label text-sm" for="{id}-confirm">{m['auth.confirm_password']()}</label>
            <input id="{id}-confirm" type="password" class="input input-bordered w-full" bind:value={confirm} required autocomplete="new-password" />
          </div>
          {#if error}<p class="text-sm text-error" role="alert">{error}</p>{/if}
          <button type="submit" class="btn btn-primary w-full" disabled={saving}>
            {#if saving}<LoaderCircle size={18} class="animate-spin" />{/if}
            {m['auth.sign_up']()}
          </button>
        </form>
      {/if}
    </div>
  </div>
</div>
