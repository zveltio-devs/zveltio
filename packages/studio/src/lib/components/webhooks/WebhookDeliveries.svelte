<script lang="ts">
/**
 * What a webhook sent, and what became of it. One row per event: the engine
 * writes each retry over the same row.
 */
import { onMount } from 'svelte';
import { RefreshCw } from '@lucide/svelte';
import { webhooksApi, type WebhookDelivery } from '#lib/api.js';
import Modal from '#lib/components/common/Modal.svelte';
import { m } from '#lib/i18n.svelte.js';
import { fmtDateTime } from '#lib/stores/format.svelte.js';

let {
  webhook,
  eventLabel,
  open = $bindable(true),
}: {
  webhook: { id: string; name: string; run_as_role?: string | null };
  eventLabel: (event: string) => string;
  open?: boolean;
} = $props();

let rows = $state<WebhookDelivery[]>([]);
let loading = $state(true);
let error = $state('');

async function load() {
  loading = true;
  error = '';
  try {
    rows = await webhooksApi.deliveries(webhook.id);
  } catch (e) {
    error = e instanceof Error ? e.message : m['common.loadFailed']();
  } finally {
    loading = false;
  }
}
onMount(load);

const outcome = (d: WebhookDelivery) =>
  d.delivered_at ? 'delivered' : d.attempt > d.max_attempts ? 'abandoned' : 'retrying';
const LABEL = {
  delivered: m['wh.delivered'],
  retrying: m['wh.retrying'],
  abandoned: m['wh.abandoned'],
};
const BADGE = { delivered: 'badge-success', retrying: 'badge-warning', abandoned: 'badge-error' };
</script>

<Modal bind:open title={m['wh.deliveriesOf']({ name: webhook.name })} size="lg">
  <div class="flex items-center justify-between gap-3 mb-3">
    <p class="text-xs text-base-content/65">{m['wh.deliveriesHint']()}</p>
    <button type="button" class="btn btn-ghost btn-sm" onclick={load} disabled={loading} aria-label={m['common.refresh']()} title={m['common.refresh']()}>
      <RefreshCw size={14} class={loading ? 'animate-spin' : ''} />
    </button>
  </div>

  {#if error}
    <div role="alert" class="alert alert-error text-sm">{error}</div>
  {:else if rows.length === 0}
    <p class="text-sm text-base-content/65 text-center py-8">{loading ? m['common.loading']() : m['wh.noDeliveries']({ role: webhook.run_as_role ?? '—' })}</p>
  {:else}
    <ul class="divide-y divide-base-300 max-h-[60vh] overflow-y-auto">
      {#each rows as d (d.id)}
        <li class="py-2">
          <div class="flex flex-wrap items-center gap-2 text-sm">
            <span class="badge badge-sm {BADGE[outcome(d)]}">{LABEL[outcome(d)]()}</span>
            <span class="font-medium">{eventLabel(d.payload.event)}</span>
            <span class="font-mono text-xs">{d.payload.collection}</span>
            <span class="grow"></span>
            {#if d.status !== null}<span class="font-mono text-xs">HTTP {d.status}</span>{/if}
            <span class="text-xs text-base-content/65">{fmtDateTime(d.created_at)}</span>
          </div>
          {#if !d.delivered_at}
            <p class="text-xs text-base-content/65 mt-1">{m['wh.attempts']({ count: d.attempt })}</p>
          {/if}
          {#if d.error}<p class="text-xs text-error mt-1 break-words">{d.error}</p>{/if}
          {#if d.response_body}
            <details class="mt-1">
              <summary class="text-xs cursor-pointer">{m['wh.response']()}</summary>
              <pre class="text-xs bg-base-200 rounded p-2 mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words">{d.response_body}</pre>
            </details>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</Modal>
