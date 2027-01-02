<script lang="ts">
import { m } from '#lib/i18n.svelte.js';
import NewPassword from '#lib/components/auth/NewPassword.svelte';
import ResetPassword from '#lib/components/auth/ResetPassword.svelte';
import { page } from '$app/state';

// The mail's link passes through the engine, which comes back here with
// `?token=`, or with `?error=INVALID_TOKEN` when the link no longer works.
const token = page.url.searchParams.get('token') ?? '';
let expired = $state(page.url.searchParams.has('error'));
</script>

<svelte:head><title>{m['auth.reset_password']()}</title></svelte:head>

<div class="min-h-screen flex items-center justify-center bg-base-200 p-4">
  <div class="card w-full max-w-sm bg-base-100 shadow-xl">
    <div class="card-body">
      <h1 class="card-title text-2xl justify-center mb-2">{m['auth.reset_password']()}</h1>
      {#if token && !expired}
        <NewPassword {token} onexpired={() => (expired = true)} />
      {:else}
        {#if expired}<p class="alert alert-warning text-sm mb-2" role="alert">{m['auth.link_expired']()}</p>{/if}
        <ResetPassword />
      {/if}
      <a href="/auth/login" class="link link-primary text-sm text-center mt-4">
        {m['auth.back_to_sign_in']()}
      </a>
    </div>
  </div>
</div>
