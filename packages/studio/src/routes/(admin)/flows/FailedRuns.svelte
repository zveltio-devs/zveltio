<script lang="ts">
/** The runs that failed for good (`GET /api/flows/dlq`), each to be run again. */
import { onMount } from 'svelte';
import { LoaderCircle, RotateCcw } from '@lucide/svelte';
import { resolve } from '$app/paths';
import { api } from '#lib/api.js';
import { m } from '#lib/i18n.svelte.js';
import { fmtDateTime } from '#lib/stores/format.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';

interface FailedRun {
  id: string;
  flow_id: string;
  error: string | null;
  created_at: string;
}

let entries = $state<FailedRun[]>([]);
// The list screen holds one page of flows; an entry may belong to any of them.
let names = $state<Record<string, string>>({});
let retrying = $state<string | null>(null);

export async function load() {
  try {
    entries = (await api.get<{ entries: FailedRun[] }>('/api/flows/dlq')).entries;
    if (entries.length === 0) return;
    const { flows } = await api.get<{ flows: { id: string; name: string }[] }>(
      '/api/flows?limit=200',
    );
    names = Object.fromEntries(flows.map((f) => [f.id, f.name]));
  } catch (e) {
    toast.error(e instanceof Error ? e.message : m['common.loadFailed']());
  }
}
onMount(load);

async function retry(id: string) {
  retrying = id;
  try {
    await api.post(`/api/flows/dlq/${id}/retry`, {});
    toast.success(m['flows.started']());
  } catch (e) {
    toast.error(e instanceof Error ? e.message : m['common.failed']());
  } finally {
    retrying = null;
    await load();
  }
}
</script>

{#if entries.length > 0}
  <details class="card bg-base-100 border border-warning">
    <summary class="px-4 py-3 text-sm font-medium cursor-pointer">
      {m['flows.failedRuns']({ count: entries.length })}
    </summary>
    <div class="px-4 pb-3">
      <p class="text-xs text-base-content/65 mb-2">{m['flows.failedHint']()}</p>
      <ul class="divide-y divide-base-300 max-h-80 overflow-y-auto">
        {#each entries as entry (entry.id)}
          <li class="flex items-start gap-3 py-2">
            <div class="flex-1 min-w-0">
              <a class="link link-hover text-sm font-medium" href={resolve(`flows/${entry.flow_id}`)}>
                {names[entry.flow_id] ?? entry.flow_id}
              </a>
              <span class="text-xs text-base-content/65 ml-2">{fmtDateTime(entry.created_at)}</span>
              {#if entry.error}<p class="text-xs text-error break-words">{entry.error}</p>{/if}
            </div>
            <button type="button" class="btn btn-ghost btn-xs shrink-0" onclick={() => retry(entry.id)} disabled={retrying !== null}>
              {#if retrying === entry.id}<LoaderCircle size={13} class="animate-spin" />{:else}<RotateCcw size={13} />{/if}
              {m['flows.runAgain']()}
            </button>
          </li>
        {/each}
      </ul>
    </div>
  </details>
{/if}
