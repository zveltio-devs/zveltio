<script lang="ts">
/** Every load that fails lands here: a missing page, an engine that refuses, maintenance. */
import { page } from '$app/state';
import { m } from '#lib/i18n.svelte.js';

const maintenance = $derived(page.status === 503 && page.error?.message === 'maintenance');
const title = $derived(
  maintenance
    ? m['error.maintenance']()
    : page.status === 404
      ? m['error.not_found']()
      : m['error.title'](),
);
</script>

<svelte:head><title>{title}</title></svelte:head>

<div class="flex min-h-[70vh] items-center justify-center p-6">
  <div class="max-w-md text-center space-y-4">
    <h1 class="text-2xl font-bold">
      {title}
    </h1>
    {#if maintenance}
      <p class="text-base-content/70">{m['error.maintenance_hint']()}</p>
    {:else if page.status !== 404 && page.error?.message}
      <p class="text-base-content/70">{page.error.message}</p>
    {/if}
    <div class="flex justify-center gap-2">
      <button type="button" class="btn btn-primary btn-sm" onclick={() => location.reload()}>{m['error.retry']()}</button>
      <a href="/" class="btn btn-ghost btn-sm">{m['error.back_home']()}</a>
    </div>
  </div>
</div>
