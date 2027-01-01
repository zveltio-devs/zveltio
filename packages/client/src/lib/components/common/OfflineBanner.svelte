<script lang="ts">
import { m } from '#lib/i18n.svelte.js';
import { readWaiting, waiting } from '#lib/offline-writes.svelte.js';
import { sync } from '#lib/zveltio.js';
import type { WaitingWrite } from '@zveltio/sdk';
import { CircleAlert, RefreshCw, WifiOff } from '@lucide/svelte';

let isOnline = $state(true);
const refused = $derived(waiting.writes.filter((w) => w.error));
const sending = $derived(waiting.writes.length - refused.length);

$effect(() => {
  const update = () => {
    isOnline = navigator.onLine;
  };
  window.addEventListener('online', update);
  window.addEventListener('offline', update);
  update();
  const interval = setInterval(readWaiting, 3000);
  return () => {
    window.removeEventListener('online', update);
    window.removeEventListener('offline', update);
    clearInterval(interval);
  };
});

async function again(w: WaitingWrite) {
  await sync.retry(w.collection, w.id).catch(() => {});
  await readWaiting();
}
async function giveUp(w: WaitingWrite) {
  if (!confirm(m['offline.lose']({ count: 1 }))) return;
  await sync.discard(w.collection, w.id);
  await readWaiting();
}
</script>

<!-- What waits is said in the same words either way: a browser calls itself online when the engine cannot be reached. -->
{#if sending > 0 || !isOnline}
  <div role="status" class="alert alert-warning shadow-lg rounded-none text-sm">
    {#if isOnline}<RefreshCw size={16} class="animate-spin" />{:else}<WifiOff size={16} />{/if}
    <span>
      {#if !isOnline}{m['offline.title']()}{/if}
      {#if sending > 0}{m['offline.pending']({ count: sending })}{/if}
    </span>
  </div>
{/if}
{#each refused as w (`${w.collection}/${w.id}`)}
  <div role="alert" class="alert alert-error shadow-lg rounded-none text-sm">
    <CircleAlert size={16} />
    <span class="wrap-anywhere">{m['offline.refused']({ collection: w.collection, reason: w.error ?? '' })}</span>
    <div class="flex flex-wrap gap-2">
      {#if w.operation !== 'delete'}
        <a class="btn btn-sm" href="/app/data/{encodeURIComponent(w.collection)}/{encodeURIComponent(w.id)}">{m['offline.open']()}</a>
      {/if}
      <button class="btn btn-sm" onclick={() => again(w)}>{m['offline.retry']()}</button>
      <button class="btn btn-sm" onclick={() => giveUp(w)}>{m['offline.discard']()}</button>
    </div>
  </div>
{/each}
