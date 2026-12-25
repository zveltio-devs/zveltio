<script lang="ts">
/** Says that maintenance is on, to the administrators who still get in and to everyone at sign-in. */
import { Wrench } from '@lucide/svelte';
import { m } from '#lib/i18n.svelte.js';
import { formatSettings } from '#lib/stores/format.svelte.js';
</script>

{#if formatSettings().maintenance}
  <div role="status" class="bg-warning text-warning-content px-4 py-2 flex items-center gap-3 text-sm">
    <Wrench size={16} class="shrink-0" />
    <span>{m['maintenance.notice']()}</span>
  </div>
{/if}
