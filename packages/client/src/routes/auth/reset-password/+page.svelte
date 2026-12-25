<script lang="ts">
import { m } from '#lib/i18n.svelte.js';
import ResetPassword from '#lib/components/auth/ResetPassword.svelte';
</script>

<div class="min-h-screen flex items-center justify-center bg-base-200 p-4">
  <div class="card w-full max-w-sm bg-base-100 shadow-xl">
    <div class="card-body">
      <h2 class="card-title text-2xl justify-center mb-2">{m['auth.reset_password']()}</h2>
      <ResetPassword />
      <a href="/auth/login" class="link link-primary text-sm text-center mt-4">
        {m['auth.back_to_sign_in']()}
      </a>
    </div>
  </div>
</div>
