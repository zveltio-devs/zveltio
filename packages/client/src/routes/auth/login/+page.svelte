<script lang="ts">
import { m } from '#lib/i18n.svelte.js';
import EmailCodeForm from '#lib/components/auth/EmailCodeForm.svelte';
import LoginForm from '#lib/components/auth/LoginForm.svelte';
import PasskeySignIn from '#lib/components/auth/PasskeySignIn.svelte';
import SsoSignIn from '#lib/components/auth/SsoSignIn.svelte';
// `$app/state`, not the deprecated `$app/stores`: every other route in this
// repository reads the rune, and the store form is on its way out in
// SvelteKit 2.
import { page } from '$app/state';

let { data } = $props();
let byCode = $state(false);
const sso = $derived(page.url.searchParams.get('sso'));
</script>

<svelte:head><title>{m['auth.sign_in']()}</title></svelte:head>

<div class="min-h-screen flex items-center justify-center bg-base-200 p-4">
  <div class="card w-full max-w-sm bg-base-100 shadow-xl">
    <div class="card-body">
      <h1 class="card-title text-2xl justify-center mb-2">{m['auth.sign_in']()}</h1>

      {#if page.url.searchParams.has('registered') || page.url.searchParams.has('reset')}
        <div class="alert alert-success text-sm mb-2">
          {page.url.searchParams.has('reset') ? m['auth.password_changed']() : m['auth.account_created']()}
        </div>
      {/if}

      {#if page.url.searchParams.has('deleted')}
        <div role="status" class="alert alert-success text-sm mb-2">{m['auth.account_deleted']()}</div>
      {/if}
      {#if sso}<SsoSignIn providerId={sso} />{/if}
      {#if byCode}<EmailCodeForm />{:else}<LoginForm />{/if}
      {#if data.emailCode}
        <button type="button" class="btn btn-ghost btn-sm" onclick={() => (byCode = !byCode)}>
          {byCode ? m['auth.email_code_password']() : m['auth.email_code']()}
        </button>
      {/if}

      <PasskeySignIn />

      <div class="divider text-sm">{m['auth.or']()}</div>
      {#if data.registrationEnabled}
        <a href="/auth/signup" class="btn btn-ghost btn-sm">{m['auth.sign_up']()}</a>
      {/if}
      <a href="/auth/reset-password" class="link link-primary text-sm text-center">
        {m['auth.forgot_password']()}
      </a>
    </div>
  </div>
</div>
