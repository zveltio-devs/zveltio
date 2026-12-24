<script lang="ts">
// Writes a new saved query, or changes one of the user's own.
import { Bookmark, Play, Plus, X } from '@lucide/svelte';
import { untrack } from 'svelte';
import { api } from '#lib/api.js';
import { i18n, m } from '#lib/i18n.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { collectionLabel, fieldLabel } from '../collections/field-helpers.js';
import { noFilter } from '../collections/record-filter.js';
import RecordFilterPanel from '../collections/RecordFilterPanel.svelte';
import type { CollectionField, CollectionSummary, FieldType } from '../collections/types.js';
import QueryResult from './QueryResult.svelte';
import { emptyDraft, type SavedQuery, toConfig, toDraft } from './saved-query.js';

interface Props {
  /** The query being changed; none for a new one. */
  query?: SavedQuery;
  collections: CollectionSummary[];
  fieldTypes: FieldType[];
  fieldsOf: (collection: string) => CollectionField[];
  onsaved: (id: string) => void;
  oncancel: () => void;
}
const { query, collections, fieldTypes, fieldsOf, onsaved, oncancel }: Props = $props();

// The form is mounted anew for each query, so it starts from that one and is its own after.
const start = untrack(() => query);
let collection = $state(start?.collection ?? '');
let name = $state(start?.name ?? '');
let description = $state(start?.description ?? '');
let shared = $state(start?.is_shared ?? false);
let draft = $state((start && toDraft(start.config)) || emptyDraft());

let saving = $state(false);
let testing = $state(false);
let error = $state('');
let result = $state<{ records: Record<string, unknown>[]; pagination: { total: number } } | null>(
  null,
);
let preview = $state<{ api_url: string; api_url_omits: string[] } | null>(null);

const fields = $derived(fieldsOf(collection));

/** Another collection has other fields, so nothing chosen of the last one stays. */
function setCollection(next: string) {
  collection = next;
  draft = { ...emptyDraft(), limit: draft.limit };
  result = null;
}

function toggleColumn(column: string) {
  draft.columns = draft.columns.includes(column)
    ? draft.columns.filter((c) => c !== column)
    : [...draft.columns, column];
}

// The address follows the form. An answer for a form since changed is dropped.
$effect(() => {
  const body = { collection, config: toConfig(draft) };
  if (!collection) {
    preview = null;
    return;
  }
  let stale = false;
  const timer = setTimeout(async () => {
    const answer = await api
      .post<{ api_url: string; api_url_omits: string[] }>('/api/saved-queries/preview-url', body)
      // The address is a convenience; without it the form still works.
      .catch(() => null);
    if (!stale) preview = answer;
  }, 300);
  return () => {
    stale = true;
    clearTimeout(timer);
  };
});

async function test() {
  testing = true;
  error = '';
  result = null;
  try {
    result = await api.post('/api/saved-queries/execute', { collection, config: toConfig(draft) });
  } catch (err) {
    error = err instanceof Error ? err.message : m['common.loadFailed']();
  } finally {
    testing = false;
  }
}

async function save(e: SubmitEvent) {
  e.preventDefault();
  saving = true;
  const body = { name, description, config: toConfig(draft), is_shared: shared };
  try {
    let id = query?.id;
    if (id) await api.put(`/api/saved-queries/${id}`, body);
    else id = (await api.post<{ id: string }>('/api/saved-queries', { ...body, collection })).id;
    toast.success(m['savedQueries.saved']());
    onsaved(id);
  } catch (err) {
    // The form stays as typed: a refused save must not look like a good one.
    toast.error(err instanceof Error ? err.message : m['common.saveFailed']());
  } finally {
    saving = false;
  }
}
</script>

<form class="card bg-base-100 border border-base-300" onsubmit={save}>
  <div class="card-body space-y-3">
    <h2 class="font-semibold text-lg">{m['savedQueries.builder']()}</h2>

    <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
      <label class="form-control">
        <span class="label-text text-xs">{m['common.collectionRequired']()}</span>
        <select
          class="select select-sm w-full"
          required
          disabled={!!query}
          value={collection}
          onchange={(e) => setCollection(e.currentTarget.value)}
        >
          <option value="">{m['common.selectCollection']()}</option>
          {#each collections as c (c.name)}
            <option value={c.name}>{collectionLabel(c, i18n.locale)}</option>
          {/each}
        </select>
      </label>
      <label class="form-control">
        <span class="label-text text-xs">{m['savedQueries.queryName']()}</span>
        <input class="input input-sm w-full" required maxlength="200" placeholder={m['savedQueries.egActiveOrders']()} bind:value={name} />
      </label>
      <label class="form-control">
        <span class="label-text text-xs">{m['common.col.description']()}</span>
        <input class="input input-sm w-full" maxlength="1000" placeholder={m['common.optional']()} bind:value={description} />
      </label>
    </div>

    {#if collection}
      <div>
        <div class="text-sm font-medium mb-1">{m['savedQueries.filters']()}</div>
        <RecordFilterPanel
          {fields}
          {fieldTypes}
          filter={draft.filter}
          onchange={(next) => (draft.filter = next.rows.length ? next : noFilter())}
        />
      </div>

      <fieldset>
        <legend class="text-sm font-medium mb-1">{m['savedQueries.columnsLabel']()}</legend>
        <div class="flex flex-wrap gap-x-4 gap-y-1">
          {#each fields as f (f.name)}
            <label class="flex items-center gap-1.5 text-sm cursor-pointer">
              <input
                type="checkbox"
                class="checkbox checkbox-xs"
                checked={draft.columns.includes(f.name)}
                onchange={() => toggleColumn(f.name)}
              />
              {fieldLabel(f, i18n.locale)}
            </label>
          {/each}
        </div>
      </fieldset>

      <div class="space-y-2">
        <div class="text-sm font-medium">{m['savedQueries.sort']()}</div>
        {#each draft.sorts as sort, i (i)}
          <div class="flex gap-2 items-center">
            <select class="select select-sm w-48" aria-label={m['common.col.field']()} bind:value={sort.field}>
              {#each fields as f (f.name)}<option value={f.name}>{fieldLabel(f, i18n.locale)}</option>{/each}
            </select>
            <select class="select select-sm w-40" aria-label={m['savedQueries.sort']()} bind:value={sort.direction}>
              <option value="asc">{m['savedQueries.asc']()}</option>
              <option value="desc">{m['savedQueries.desc']()}</option>
            </select>
            <button
              type="button"
              class="btn btn-ghost btn-sm btn-square"
              aria-label={m['common.remove']()}
              onclick={() => draft.sorts.splice(i, 1)}
            ><X size={14} /></button>
          </div>
        {/each}
        <button
          type="button"
          class="btn btn-ghost btn-sm gap-1"
          onclick={() => draft.sorts.push({ field: fields[0].name, direction: 'asc' })}
        ><Plus size={14} /> {m['savedQueries.addSort']()}</button>
      </div>

      <label class="form-control w-32">
        <span class="label-text text-xs">{m['savedQueries.limit']()}</span>
        <input class="input input-sm w-full" type="number" min="1" max="1000" required bind:value={draft.limit} />
      </label>

      {#if preview}
        <div class="bg-base-200 rounded px-3 py-2 text-xs font-mono break-all">{preview.api_url}</div>
        {#if preview.api_url_omits.length}
          <p class="text-xs text-warning">{m['savedQueries.urlOmits']({ filters: preview.api_url_omits.join(', ') })}</p>
        {/if}
      {/if}
      {#if result}<QueryResult rows={result.records} total={result.pagination.total} {fields} />{/if}
      {#if error}<p class="text-error text-sm" role="alert">{error}</p>{/if}
    {/if}

    <label class="flex items-center gap-2 cursor-pointer text-sm">
      <input type="checkbox" class="checkbox checkbox-sm" bind:checked={shared} />
      {m['savedQueries.shareAll']()}
    </label>

    <div class="flex gap-2 justify-end">
      <button type="button" class="btn btn-ghost btn-sm" onclick={oncancel}>{m['common.cancel']()}</button>
      <button type="button" class="btn btn-outline btn-sm gap-1" onclick={test} disabled={!collection || testing}>
        {#if testing}<span class="loading loading-spinner loading-xs"></span>{:else}<Play size={14} />{/if}
        {m['savedQueries.test']()}
      </button>
      <button type="submit" class="btn btn-primary btn-sm gap-1" disabled={saving}>
        {#if saving}<span class="loading loading-spinner loading-xs"></span>{:else}<Bookmark size={14} />{/if}
        {m['common.save']()}
      </button>
    </div>
  </div>
</form>
