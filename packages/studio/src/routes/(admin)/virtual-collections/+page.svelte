<script lang="ts">
import { onMount } from 'svelte';
import { ExternalLink, Pencil, Plug, Plus, RefreshCw, Trash2 } from '@lucide/svelte';
import { resolve } from '$app/paths';
import { page } from '$app/state';
import { collectionsApi } from '#lib/api.js';
import { collectionLabel } from '#lib/components/collections/field-helpers.js';
import type { FieldType } from '#lib/components/collections/types.js';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import PageHeader from '#lib/components/common/PageHeader.svelte';
import PageSpinner from '#lib/components/common/PageSpinner.svelte';
import { i18n, m } from '#lib/i18n.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import TenantSources from './TenantSources.svelte';
import type { VirtualCollection } from './types.js';
import VirtualCollectionForm from './VirtualCollectionForm.svelte';

let collections = $state<VirtualCollection[]>([]);
let fieldTypes = $state<FieldType[]>([]);
let loading = $state(true);
let error = $state('');
let open = $state(false);
let editing = $state<VirtualCollection | null>(null);
let own = $state<TenantSources>();
let ownCount = $state(0);
// The collections are the instance administrator's: 403 to a tenant's, who has only the sources above.
let refused = $state(false);
let deleting = $state<VirtualCollection | null>(null);

const reason = (e: unknown) => (e instanceof Error ? e.message : m['common.failed']());

async function load() {
  own?.load();
  loading = true;
  error = '';
  refused = false;
  try {
    const [all, types] = await Promise.all([collectionsApi.list(), collectionsApi.fieldTypes()]);
    collections = all.collections
      .filter((c) => c.source_type === 'virtual')
      .map((c) => ({
        ...c,
        fields: typeof c.fields === 'string' ? JSON.parse(c.fields) : (c.fields ?? []),
      }));
    fieldTypes = types.field_types;
  } catch (e) {
    error = reason(e);
    refused = (e as { status?: number }).status === 403;
  } finally {
    loading = false;
  }
}
onMount(async () => {
  await load();
  // A collection's own screen links here to change its source.
  const wanted = page.url.searchParams.get('edit');
  const found = collections.find((c) => c.name === wanted);
  if (found) edit(found);
});

function edit(c: VirtualCollection | null) {
  editing = c;
  open = true;
}

async function remove() {
  const c = deleting;
  deleting = null;
  if (!c) return;
  try {
    await collectionsApi.delete(c.name);
  } catch (e) {
    toast.error(reason(e));
  }
  await load();
}
</script>

<div class="space-y-6">
  <PageHeader title={m['nav.virtualCollections']()} subtitle={m['virtualCollections.subtitle']()}>
    <div class="flex gap-2">
      <button class="btn btn-ghost btn-sm" onclick={load} aria-label={m['common.refresh']()}>
        <RefreshCw size={14} class={loading ? 'animate-spin' : ''} />
      </button>
      {#if !refused}
        <button class="btn btn-primary btn-sm" onclick={() => edit(null)}>
          <Plus size={14} /> {m['virtualCollections.newVC']()}
        </button>
      {/if}
    </div>
  </PageHeader>

  <TenantSources bind:this={own} bind:count={ownCount} />

  {#if error && !refused}
    <div role="alert" class="alert alert-error">{error}</div>
  {/if}

  {#if loading && collections.length === 0}
    <PageSpinner py={20} />
  {:else if collections.length === 0}
    {#if refused ? ownCount === 0 : !error}
      <div class="card bg-base-100 text-center py-16">
        <Plug size={40} class="mx-auto mb-4 text-base-content/55" />
        <p class="text-base-content/65 text-lg">{m['virtualCollections.noVC']()}</p>
        <p class="text-base-content/65 text-sm mt-1">{m['virtualCollections.connectDesc']()}</p>
      </div>
    {/if}
  {:else}
    <ul class="grid gap-4">
      {#each collections as c (c.name)}
        <li class="card bg-base-100 p-4 flex-row items-center justify-between gap-4">
          <div class="min-w-0">
            <div class="font-semibold text-lg">{collectionLabel(c, i18n.locale)}</div>
            <div class="text-sm text-base-content/65 font-mono truncate">{c.virtual_config.source_url ?? ''}{c.virtual_config.list_endpoint ?? ''}</div>
            {#if c.virtual_config.source === 'tenant'}<div class="text-xs text-base-content/65">{m['virtualCollections.perTenant']()}</div>{/if}
          </div>
          <div class="flex gap-1">
            <a href={resolve(`collections/${c.name}`)} class="btn btn-ghost btn-sm" title={m['virtualCollections.browseData']()} aria-label="{m['virtualCollections.browseData']()}: {c.name}">
              <ExternalLink size={14} />
            </a>
            <button class="btn btn-ghost btn-sm" onclick={() => edit(c)} title={m['common.edit']()} aria-label="{m['common.edit']()}: {c.name}">
              <Pencil size={14} />
            </button>
            <button class="btn btn-ghost btn-sm text-error" onclick={() => (deleting = c)} title={m['common.delete']()} aria-label="{m['common.delete']()}: {c.name}">
              <Trash2 size={14} />
            </button>
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</div>

{#if open}
  <VirtualCollectionForm bind:open {editing} {fieldTypes} onsaved={load} />
{/if}

<ConfirmModal
  open={deleting !== null}
  title={m['virtualCollections.deleteTitle']()}
  message={m['virtualCollections.deleteMsg']({ name: deleting?.name ?? '' })}
  confirmLabel={m['common.delete']()}
  onconfirm={remove}
  oncancel={() => (deleting = null)}
/>
