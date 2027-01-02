<script lang="ts">
import { onMount } from 'svelte';
import { Pencil, Play, Plus, Trash2 } from '@lucide/svelte';
import { api, collectionsApi } from '#lib/api.js';
import { i18n, m } from '#lib/i18n.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import PageHeader from '#lib/components/common/PageHeader.svelte';
import {
  collectionLabel,
  fieldLabel,
  servedCollections,
} from '#lib/components/collections/field-helpers.js';
import { needsValue } from '#lib/components/collections/record-filter.js';
import { opLabel } from '#lib/components/collections/op-label.js';
import type {
  CollectionField,
  CollectionSummary,
  FieldType,
} from '#lib/components/collections/types.js';
import QueryBuilder from '#lib/components/saved-queries/QueryBuilder.svelte';
import QueryResult from '#lib/components/saved-queries/QueryResult.svelte';
import { isStored, type SavedQuery, toDraft } from '#lib/components/saved-queries/saved-query.js';

let queries = $state<SavedQuery[]>([]);
let collections = $state<CollectionSummary[]>([]);
let fieldTypes = $state<FieldType[]>([]);
let loading = $state(true);
let loadError = $state('');

let ofCollection = $state('');
let whose = $state<'all' | 'mine' | 'shared'>('all');

let activeId = $state('');
/** The form: a new query, the active one, or closed. */
let form = $state<'new' | 'edit' | null>(null);
let deleting = $state(false);

let running = $state(false);
let result = $state<{ records: Record<string, unknown>[]; pagination: { total: number } } | null>(
  null,
);

const active = $derived(queries.find((q) => q.id === activeId));
const draft = $derived(active ? toDraft(active.config) : null);
const activeFields = $derived(active ? fieldsOf(active.collection) : []);
const listed = $derived(
  queries.filter(
    (q) =>
      (!ofCollection || q.collection === ofCollection) &&
      (whose === 'all' || (whose === 'mine' ? q.is_owner : q.is_shared)),
  ),
);

onMount(async () => {
  try {
    const [list, types] = await Promise.all([collectionsApi.list(), collectionsApi.fieldTypes()]);
    collections = servedCollections(list.collections);
    fieldTypes = types.field_types ?? [];
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['common.loadFailed']());
  }
  await load();
});

async function load() {
  loading = true;
  try {
    queries = (await api.get<{ queries: SavedQuery[] }>('/api/saved-queries')).queries;
    loadError = '';
  } catch (err) {
    loadError = err instanceof Error ? err.message : m['common.loadFailed']();
  } finally {
    loading = false;
  }
}

/** A collection's stored fields, and the two the engine stamps on every row. */
function fieldsOf(name: string): CollectionField[] {
  const raw = collections.find((c) => c.name === name)?.fields ?? [];
  const declared: CollectionField[] = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return [
    ...declared.filter(isStored),
    { name: 'created_at', type: 'datetime', label: m['common.col.created']() },
    { name: 'updated_at', type: 'datetime', label: m['data.updated']() },
  ];
}

const nameOf = (collection: string) =>
  collectionLabel(
    collections.find((c) => c.name === collection) ?? { name: collection },
    i18n.locale,
  );

const labelOf = (name: string) => {
  const field = activeFields.find((f) => f.name === name);
  return field ? fieldLabel(field, i18n.locale) : name;
};

function select(id: string) {
  activeId = id;
  form = null;
  result = null;
}

async function saved(id: string) {
  select(id);
  await load();
}

async function run(query: SavedQuery) {
  running = true;
  result = null;
  try {
    const answer = await api.post<NonNullable<typeof result>>(`/api/saved-queries/${query.id}/run`);
    // Another query was opened while this one ran: its rows are not that one's.
    if (activeId === query.id) result = answer;
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['common.loadFailed']());
  } finally {
    running = false;
  }
}

async function remove() {
  deleting = false;
  try {
    await api.delete(`/api/saved-queries/${activeId}`);
    select('');
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['common.deleteFailed']());
  }
  await load();
}
</script>

<div class="space-y-6">
  <PageHeader title={m['nav.savedQueries']()} subtitle={m['savedQueries.subtitle']()}>
    <button class="btn btn-primary btn-sm gap-2" onclick={() => (form = 'new')}>
      <Plus size={16} />
      {m['savedQueries.newQuery']()}
    </button>
  </PageHeader>

  {#if form}
    {#key form}
      <QueryBuilder
        query={form === 'edit' ? active : undefined}
        {collections}
        {fieldTypes}
        {fieldsOf}
        onsaved={saved}
        oncancel={() => (form = null)}
      />
    {/key}
  {:else if loading}
    <div class="flex justify-center py-12"><span class="loading loading-spinner"></span></div>
  {:else if loadError}
    <div role="alert" class="alert alert-error">
      <span>{loadError}</span>
      <button class="btn btn-sm btn-ghost" onclick={load}>{m['common.retry']()}</button>
    </div>
  {:else}
    <div class="flex flex-wrap gap-3 items-center">
      <select class="select select-sm w-56" aria-label={m['common.col.collection']()} bind:value={ofCollection}>
        <option value="">{m['savedQueries.allCollections']()}</option>
        {#each collections as c (c.name)}<option value={c.name}>{collectionLabel(c, i18n.locale)}</option>{/each}
      </select>
      <div class="join">
        {#each (['all', 'mine', 'shared'] as const) as o (o)}
          <button class={['join-item btn btn-sm', { 'btn-active': whose === o }]} aria-pressed={whose === o} onclick={() => (whose = o)}>
            {o === 'all' ? m['common.filter.all']() : o === 'mine' ? m['savedQueries.mine']() : m['savedQueries.shared']()}
          </button>
        {/each}
      </div>
    </div>

    <div class="flex flex-col md:flex-row gap-4 items-start">
      <ul class="w-full md:w-64 shrink-0 rounded-lg border border-base-300 bg-base-100 divide-y divide-base-200 overflow-hidden">
        {#each listed as q (q.id)}
          <li>
            <button
              class={['w-full text-left px-3 py-2.5 hover:bg-base-200 transition-colors', { 'bg-primary/10': q.id === activeId }]}
              aria-current={q.id === activeId}
              onclick={() => select(q.id)}
            >
              <div class="text-sm font-medium truncate">{q.name}</div>
              <div class="text-xs text-base-content/65 truncate mt-0.5">{nameOf(q.collection)}</div>
            </button>
          </li>
        {:else}
          <li class="text-sm text-base-content/65 text-center py-8">{m['savedQueries.noQueries']()}</li>
        {/each}
      </ul>

      <div class="flex-1 min-w-0 w-full">
        {#if active}
          <div class="card bg-base-100 border border-base-300">
            <div class="card-body space-y-3">
              <div class="flex flex-wrap items-center gap-2">
                <h2 class="font-semibold text-lg flex-1 min-w-0 truncate">{active.name}</h2>
                <button class="btn btn-primary btn-sm gap-1" onclick={() => run(active)} disabled={running}>
                  {#if running}<span class="loading loading-spinner loading-xs"></span>{:else}<Play size={14} />{/if}
                  {m['savedQueries.run']()}
                </button>
                {#if active.is_owner}
                  {#if draft}
                    <button class="btn btn-ghost btn-sm gap-1" onclick={() => (form = 'edit')}>
                      <Pencil size={14} /> {m['common.edit']()}
                    </button>
                  {/if}
                  <button class="btn btn-ghost btn-sm btn-square text-error" aria-label={m['common.delete']()} onclick={() => (deleting = true)}>
                    <Trash2 size={14} />
                  </button>
                {/if}
              </div>
              {#if active.description}<p class="text-sm text-base-content/70">{active.description}</p>{/if}

              {#if draft}
                <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                  <dt class="text-base-content/65">{m['common.col.collection']()}</dt>
                  <dd>{nameOf(active.collection)}</dd>
                  {#if draft.filter.rows.length}
                    <dt class="text-base-content/65">{m['savedQueries.filters']()}</dt>
                    <dd>
                      {#if draft.filter.rows.length > 1}
                        <div>{draft.filter.any ? m['data.filterAny']() : m['data.filterAll']()}</div>
                      {/if}
                      {#each draft.filter.rows as r, i (i)}
                        <div>{labelOf(r.field)} {opLabel(r.op)} {#if needsValue(r.op)}<span class="font-medium">{r.value}</span>{/if}</div>
                      {/each}
                    </dd>
                  {/if}
                  {#if draft.columns.length}
                    <dt class="text-base-content/65">{m['savedQueries.columns']()}</dt>
                    <dd>{draft.columns.map(labelOf).join(', ')}</dd>
                  {/if}
                  {#if draft.sorts.length}
                    <dt class="text-base-content/65">{m['savedQueries.sort']()}</dt>
                    <dd>
                      {#each draft.sorts as s, i (i)}
                        <div>{labelOf(s.field)}, {s.direction === 'desc' ? m['savedQueries.desc']() : m['savedQueries.asc']()}</div>
                      {/each}
                    </dd>
                  {/if}
                  <dt class="text-base-content/65">{m['savedQueries.limit']()}</dt>
                  <dd>{draft.limit}</dd>
                </dl>
              {:else}
                <!-- Written through the API with a shape the form has no row for. -->
                <pre class="text-xs font-mono bg-base-200 rounded p-3 overflow-auto">{JSON.stringify(active.config, null, 2)}</pre>
              {/if}

              {#if result}<QueryResult rows={result.records} total={result.pagination.total} fields={activeFields} />{/if}
            </div>
          </div>
        {:else}
          <p class="py-16 text-center text-sm text-base-content/65">{m['savedQueries.selectOrCreate']()}</p>
        {/if}
      </div>
    </div>
  {/if}
</div>

<ConfirmModal
  open={deleting}
  title={m['savedQueries.deleteTitle']()}
  message={m['savedQueries.deleteMsg']()}
  confirmLabel={m['common.delete']()}
  onconfirm={remove}
  oncancel={() => (deleting = false)}
/>
