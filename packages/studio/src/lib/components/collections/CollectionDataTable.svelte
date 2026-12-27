<script lang="ts">
import { page } from '$app/state';
import { replaceState } from '$app/navigation';
import { i18n, m } from '#lib/i18n.svelte.js';
import { deferWithUndo } from '#lib/stores/deferred.svelte.js';
import { fmtDate } from '#lib/stores/format.svelte.js';
// The Data tab of the collections detail page: record browsing (search, sort,
// selection, pagination), realtime live-sync, row delete, and bulk delete.
// Extracted from collections/[name]/+page.svelte (H-07 studio split). It owns
// its own record data; the parent passes the collection's derived field lists
// and wires create/edit to the RecordDrawer via the onCreate/onEdit callbacks.
// `reload()` is exported so the parent can refresh after a drawer save.
import { onDestroy, onMount, untrack } from 'svelte';
import { resolve } from '$app/paths';
import { Plus, Trash2, RefreshCw, Database, ArrowRight, Filter, Settings } from '@lucide/svelte';
import { dataApi } from '#lib/api.js';
import { loadSharesIn, type ShareIn } from '#lib/shares.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { withOptimistic } from '#lib/stores/optimistic.svelte.js';
import { realtime } from '#lib/stores/realtime.svelte.js';
import LoadingSkeleton from '#lib/components/common/LoadingSkeleton.svelte';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import { recordLabel, valueType } from '@zveltio/sdk/view';
import { cellText, fieldLabel, isBlank } from './field-helpers.js';
import {
  activeRows,
  fromFilterParam,
  noFilter,
  type RecordFilter,
  toFilterParam,
} from './record-filter.js';
import RecordFilterPanel from './RecordFilterPanel.svelte';
import type { CollectionField, CollectionRecord, FieldType } from './types.js';

interface Props {
  collectionName: string;
  customFields: CollectionField[];
  tableColumns: CollectionField[];
  m2oTargetMap: Record<string, string>;
  /** The fields a condition can name, relations with their target collection. */
  filterFields: CollectionField[];
  /** The registry's types: each declares the operators its fields take. */
  fieldTypes: FieldType[];
  /** Served by an external source (a virtual collection): no engine columns, one write at a time. */
  external?: boolean;
  onCreate: () => void;
  onEdit: (record: CollectionRecord) => void;
}
const {
  collectionName,
  customFields,
  tableColumns,
  m2oTargetMap,
  filterFields,
  fieldTypes,
  external = false,
  onCreate,
  onEdit,
}: Props = $props();

let records = $state<CollectionRecord[]>([]);

/** The linked records the reader may read, in link order: a hidden one has no name to show. */
const linked = (record: CollectionRecord, col: CollectionField) =>
  col.type === 'm2m'
    ? ((record[`${col.name}_expanded`] ?? []) as { id: string; _label?: unknown }[])
    : col.type === 'm2a'
      ? (
          (record[`${col.name}_expanded`] ?? []) as { record: { id: string; _label?: unknown } }[]
        ).map((l) => l.record)
      : [];
/** How many linked names a cell shows before it only counts the rest. */
const LINKS_SHOWN = 2;

const relationLabel = (record: CollectionRecord, col: CollectionField) =>
  String((record[`${col.name}_expanded`] as { _label?: unknown } | undefined)?._label ?? '');

// A row of another unit, read through a share (ADR 0080): marked by its own
// `tenant_id` against this unit and the shares received for this collection.
let sharesIn = $state<ShareIn[]>([]);
let myUnit = $state('');
onMount(async () => {
  const got = await loadSharesIn();
  if (!got) return;
  myUnit = got.unitId;
  sharesIn = got.shares;
});
const shareOf = (r: CollectionRecord) => {
  const t = r.tenant_id as string | undefined;
  return t && myUnit && t !== myUnit
    ? sharesIn.find((s) => s.collection === collectionName && s.owner_tenant_id === t)
    : undefined;
};
let pagination = $state<{ total: number; page: number; limit: number; pages?: number }>({
  total: 0,
  page: 1,
  limit: 25,
});
let loading = $state(true);
let searchText = $state('');
let sortField = $state('');
let sortDir = $state<'asc' | 'desc'>('desc');
let selectedIds = $state(new Set<string>());
let filter = $state<RecordFilter>(noFilter());
let filterOpen = $state(false);
/** What the rows on screen were read with; a row still being filled in changes nothing. */
const filterParam = $derived(toFilterParam(filter));

// The engine stamps these on every row of its own, so no collection declares them.
const allFilterFields = $derived<CollectionField[]>([
  ...filterFields,
  ...(external
    ? []
    : [
        { name: 'created_at', type: 'datetime', label: m['common.col.created']() },
        { name: 'updated_at', type: 'datetime', label: m['data.updated']() },
      ]),
]);

// ── The view lives in the URL ────────────────────────────
//
// Search, filter, sort and page were component state and nothing else, so "the overdue
// invoices for Cluj, newest first" could not be reloaded, bookmarked, or sent to
// a colleague. A list you cannot link to is a list you have to describe.
//
// `replaceState`, not `pushState`: typing four characters into the search box
// should not put four entries in the back button.
function readViewFromUrl() {
  const q = page.url.searchParams;
  searchText = q.get('q') ?? '';
  filter = fromFilterParam(q.get('filter'));
  filterOpen = filter.rows.length > 0;
  sortField = q.get('sort') ?? '';
  sortDir = q.get('dir') === 'asc' ? 'asc' : 'desc';
  const p = Number(q.get('p'));
  if (Number.isFinite(p) && p > 0) pagination.page = p;
  const n = Number(q.get('n'));
  if (Number.isFinite(n) && n > 0) pagination.limit = n;
}

function writeViewToUrl() {
  if (typeof window === 'undefined') return;
  const url = new URL(page.url.href);
  const set = (k: string, v: string | number | null) => {
    if (v === null || v === '' || v === undefined) url.searchParams.delete(k);
    else url.searchParams.set(k, String(v));
  };
  set('q', searchText || null);
  set('filter', filterParam || null);
  set('sort', sortField || null);
  // Only when a sort field is chosen: a direction on its own says nothing and
  // would sit in every link for no reason.
  set('dir', sortField ? sortDir : null);
  set('p', pagination.page > 1 ? pagination.page : null);
  set('n', pagination.limit !== 25 ? pagination.limit : null);
  if (url.href !== page.url.href) replaceState(url, {});
}

/** Build URL params for the data list — includes ?expand= for every relation field
 *  so the table can render link chips instead of raw UUIDs. */
function buildDataParams(p: { page?: number; limit?: number } = {}) {
  const params: Record<string, string> = {
    page: String(p.page ?? pagination.page ?? 1),
    limit: String(p.limit ?? pagination.limit ?? 25),
  };
  if (sortField) {
    params.sort = sortField;
    params.order = sortDir;
  }
  if (searchText.trim()) params.search = searchText.trim();
  if (filterParam) params.filter = filterParam;
  const relationFields = customFields
    .filter(
      (f: CollectionField) =>
        f.type === 'm2a' ||
        (['m2o', 'reference', 'm2m'].includes(f.type) && f.options?.related_collection),
    )
    .map((f: CollectionField) => f.name);
  if (relationFields.length > 0) params.expand = relationFields.join(',');
  return params;
}

readViewFromUrl();

async function reloadData(p: { page?: number; limit?: number } = {}) {
  // Written here rather than in each handler: paging, sorting and searching all
  // funnel through this one call, so this is the single place the URL can be
  // kept honest without four separate reminders to do it.
  queueMicrotask(writeViewToUrl);
  try {
    const res = await dataApi.list(collectionName, buildDataParams(p));
    records = res.records;
    pagination = res.pagination;
    // Drop selection on data refresh — surviving ids may have been deleted
    selectedIds.clear();
    selectedIds = new Set(selectedIds);
  } catch (e) {
    toast.error((e as Error).message || m['data.reloadFailed']());
  }
}

/** Public: refresh after an external mutation (e.g. RecordDrawer save). */
export async function reload() {
  await reloadData();
}

// Initial + on-collection-change load (shows the skeleton).
//
// `untrack` is load-bearing, not tidiness. `reloadData` calls `buildDataParams`
// SYNCHRONOUSLY, which reads `pagination.page` and `pagination.limit`, so those
// reads are tracked as dependencies of this effect. It then assigns
// `pagination = res.pagination` — a new object — which invalidates the very
// dependency it just registered, and the effect runs again.
//
// Measured on a fresh install: opening one collection fired 189 requests to
// `/api/data/<name>` in a single page view. It stopped only because the API
// rate limit (200/min) started answering 429 — at which point `reloadData`
// threw, `pagination` was left unassigned, and the loop finally broke. By then
// the whole minute's budget was gone, so `/api/me` answered 429 too and the
// Studio decided the user was signed out and showed the login screen. That is
// what "I create a collection and cannot open it" looks like from outside.
//
// Only `collectionName` should re-trigger a reload here. Paging, sorting and
// searching call `reloadData` directly from their handlers.
// The view describes the collection it was typed for. This component is not
// remounted when the route parameter changes — the sidebar swaps the name under
// it — so a sort on `title` follows the user into a collection that has no
// `title` column, and page 4 of the last collection greets them as "No records
// yet". The first run is the one that must NOT reset: it carries the view that
// `readViewFromUrl()` just restored from the link the user opened.
let loadedFor: string | null = null;

$effect(() => {
  const name = collectionName;
  if (!name) return;
  loading = true;
  untrack(() => {
    if (loadedFor !== null && loadedFor !== name) {
      searchText = '';
      filter = noFilter();
      filterOpen = false;
      sortField = '';
      sortDir = 'desc';
      pagination = { ...pagination, page: 1 };
      selectedIds = new Set();
    }
    loadedFor = name;
    return reloadData();
  }).finally(() => {
    loading = false;
  });
});

// ── Realtime live sync ───────────────────────────────────────────────────
let reloadDebounce: ReturnType<typeof setTimeout> | null = null;
let realtimeTeardown: (() => void) | null = null;

$effect(() => {
  const name = collectionName;
  if (!name) return;
  realtimeTeardown?.();
  realtimeTeardown = realtime.onCollection(name, () => {
    if (reloadDebounce) clearTimeout(reloadDebounce);
    reloadDebounce = setTimeout(() => {
      // Skip the loading flicker for live sync — the user didn't ask for a
      // reload, so we shouldn't break their scroll position.
      reloadData().catch(() => {
        /* network blip — next event retries */
      });
    }, 250);
  });
  return () => {
    if (reloadDebounce) {
      clearTimeout(reloadDebounce);
      reloadDebounce = null;
    }
    realtimeTeardown?.();
    realtimeTeardown = null;
  };
});

onDestroy(() => {
  if (reloadDebounce) clearTimeout(reloadDebounce);
  realtimeTeardown?.();
});

// ── List controls (search, sort, selection) ─────────────────────────
function toggleSort(name: string) {
  if (sortField === name) {
    sortDir = sortDir === 'asc' ? 'desc' : 'asc';
  } else {
    sortField = name;
    sortDir = 'asc';
  }
  reloadData({ page: 1 });
}

let searchTimer: ReturnType<typeof setTimeout>;
function onSearchInput() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => reloadData({ page: 1 }), 250);
}

function setFilter(next: RecordFilter) {
  const before = filterParam;
  filter = next;
  if (filterParam !== before) onSearchInput();
}

function toggleSelectAll() {
  if (selectedIds.size === records.length) {
    selectedIds = new Set();
  } else {
    selectedIds = new Set(records.map((r) => r.id));
  }
}

function toggleSelect(id: string) {
  if (selectedIds.has(id)) selectedIds.delete(id);
  else selectedIds.add(id);
  selectedIds = new Set(selectedIds);
}

async function bulkDeleteSelected() {
  if (selectedIds.size === 0) return;
  confirmState = {
    open: true,
    title: m['data.deleteSelected.title'](),
    message: m['data.deleteSelected.message']({ count: selectedIds.size }),
    confirmLabel: m['common.delete'](),
    onconfirm: async () => {
      confirmState.open = false;
      try {
        await dataApi.bulkDelete(collectionName, [...selectedIds]);
        selectedIds = new Set();
        await reloadData();
        toast.success(m['data.recordsDeleted']());
      } catch (e) {
        toast.error((e as Error).message || m['data.bulkDeleteFailed']());
      }
    },
  };
}

function goToPage(p: number) {
  if (p < 1 || (pagination.pages && p > pagination.pages)) return;
  reloadData({ page: p });
}

// ── Delete record: undo, not "are you sure" ──────────────
//
// A confirm dialog interrupts every delete to prevent the rare mistake. It is
// paid on the common path — the one where the person meant it — and buys little,
// because a dialog answered a hundred times is answered without reading.
//
// The row leaves the table at once and the request is held for five seconds. If
// they take it back, nothing was ever sent: `DELETE` here is a hard delete with
// no `deleted_at` on any route, so an undo firing afterwards would have nothing
// to restore.
//
// Deleting a whole COLLECTION keeps its dialog. That takes the data with it, and
// five seconds of grace is not the right protection for it.
function deleteRecord(id: string) {
  const snapshot = records;
  records = records.filter((r) => r.id !== id);
  deferWithUndo(
    async () => {
      try {
        await dataApi.delete(collectionName, id);
      } catch (e) {
        // The window closed and the delete failed: put the row back, because the
        // table is now showing something that is not true.
        records = snapshot;
        toast.error((e as Error).message || m['common.deleteFailed']());
      }
    },
    {
      message: m['data.recordDeleted'](),
      undoLabel: m['common.undo'](),
      onUndo: () => {
        records = snapshot;
      },
    },
  );
}

// ── Confirm modal ─────────────────────────────────────────────────────────
let confirmState = $state<{
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  onconfirm: () => void;
}>({ open: false, title: '', message: '', onconfirm: () => {} });
</script>

{#snippet links(record: CollectionRecord, col: CollectionField)}
  {const all = $derived(linked(record, col))}
  {const total = $derived((record[col.name] as unknown[]).length)}
  <span class="flex flex-wrap gap-1" title={all.map((l) => l._label).join(', ')} data-testid="linked-records">
    {#each all.slice(0, LINKS_SHOWN) as l (l.id)}
      <span class="badge badge-sm badge-ghost font-normal max-w-50"><span class="truncate">{l._label}</span></span>
    {/each}
    {#if total > Math.min(all.length, LINKS_SHOWN)}
      <span class="badge badge-sm badge-ghost font-normal">+{total - Math.min(all.length, LINKS_SHOWN)}</span>
    {/if}
  </span>
{/snippet}

<!-- Toolbar: search + count + selection actions -->
<div class="flex flex-wrap items-center gap-3 mb-3">
  <div class="flex-1 min-w-50 relative">
    <input
      type="text"
      bind:value={searchText}
      oninput={onSearchInput}
      placeholder={m['data.searchRecords']()}
      class="input input-sm w-full pl-8" />
    <svg class="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-base-content/55"
      fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="m21 21-4.35-4.35M11 19a8 8 0 1 1 0-16 8 8 0 0 1 0 16Z"/>
    </svg>
  </div>
  <button
    class="btn btn-sm gap-1.5 {filterParam ? 'btn-primary btn-outline' : 'btn-ghost'}"
    aria-expanded={filterOpen}
    onclick={() => (filterOpen = !filterOpen)}
  >
    <Filter size={14} /> {m['data.filter']()}
    {#if filterParam}<span class="badge badge-primary badge-xs">{activeRows(filter).length}</span>{/if}
  </button>
  <span class="text-xs text-base-content/65 whitespace-nowrap">
    {#if !loading}
      {m['data.totalCount']({ count: pagination.total ?? 0 })}
      {#if selectedIds.size > 0}· <span class="text-primary font-medium">{m['common.selectedCount']({ count: selectedIds.size })}</span>{/if}
    {/if}
  </span>
  {#if selectedIds.size > 0}
    <button onclick={bulkDeleteSelected} class="btn btn-error btn-sm gap-1">
      <Trash2 size={14} /> {m['data.deleteSelected']({ count: selectedIds.size })}
    </button>
  {/if}
  <button onclick={() => reloadData()} class="btn btn-ghost btn-sm btn-square" title={m['common.refresh']()} aria-label={m['common.refresh']()}>
    <RefreshCw size={14} />
  </button>
</div>

{#if filterOpen}
  <RecordFilterPanel fields={allFilterFields} {fieldTypes} {filter} onchange={setFilter} />
{/if}

{#if loading}
  <LoadingSkeleton type="table" rows={6} cols={5} />
{:else if records.length === 0}
  <div class="flex flex-col items-center justify-center py-24 gap-4 text-base-content/55">
    <Database size={44} strokeWidth={1.2} />
    <div class="text-center">
      <p class="text-base font-semibold text-base-content/65">
        {filterParam
          ? m['data.filterNoMatch']()
          : searchText
            ? m['data.noMatch']({ query: searchText })
            : m['data.noRecords']()}
      </p>
      <p class="text-sm mt-0.5">
        {filterParam
          ? m['data.filterTryDifferent']()
          : searchText
            ? m['data.tryDifferent']()
            : m['data.createFirst']()}
      </p>
    </div>
    {#if !searchText && !filterParam}
      <button onclick={() => onCreate()} class="btn btn-primary btn-sm gap-1.5 mt-1">
        <Plus size={14} /> {m['data.addFirst']()}
      </button>
    {/if}
  </div>
{:else}
  <!-- Desktop / wide table view -->
  <div class="overflow-x-auto rounded-xl border border-base-200 hidden md:block">
    <table class="table table-sm">
      <thead>
        <tr class="bg-base-200/60">
          {#if !external}
          <th class="w-10">
            <input type="checkbox"
              class="checkbox checkbox-xs"
              checked={selectedIds.size === records.length && records.length > 0}
              onchange={toggleSelectAll}
              aria-label={m['data.selectAll']()} />
          </th>
          {/if}
          {#each tableColumns as col}
            <th class="text-xs font-semibold text-base-content/65 uppercase tracking-wide whitespace-nowrap">
              <button class="inline-flex items-center gap-1 hover:text-base-content"
                onclick={() => toggleSort(col.name)}>
                {fieldLabel(col, i18n.locale)}
                {#if sortField === col.name}
                  <span class="text-primary">{sortDir === 'asc' ? '↑' : '↓'}</span>
                {/if}
              </button>
            </th>
          {/each}
          {#if !external}
          <th class="text-xs font-semibold text-base-content/65 uppercase tracking-wide w-28">
            <button class="inline-flex items-center gap-1 hover:text-base-content"
              onclick={() => toggleSort('created_at')}>
              {m['common.col.created']()}
              {#if sortField === 'created_at'}
                <span class="text-primary">{sortDir === 'asc' ? '↑' : '↓'}</span>
              {/if}
            </button>
          </th>
          {/if}
          <th class="w-20"></th>
        </tr>
      </thead>
      <tbody>
        <!-- A virtual collection whose `id_field` is wrong lists records without an id. -->
        {#each records as record (record.id ?? record)}
          <tr class="hover group {selectedIds.has(record.id) ? 'bg-primary/5' : ''}">
            {#if !external}
            <td>
              <input type="checkbox"
                class="checkbox checkbox-xs"
                checked={selectedIds.has(record.id)}
                onchange={() => toggleSelect(record.id)}
                aria-label={m['data.selectRow']()} />
            </td>
            {/if}
            {#each tableColumns as col}
              <td class="max-w-55">
                {#if isBlank(record[col.name])}
                  <span class="text-base-content/55">—</span>
                {:else if valueType(col) === 'boolean'}
                  <span class="badge badge-xs {record[col.name] ? 'badge-success' : 'badge-ghost'}">
                    {record[col.name] ? m['common.yes']() : m['common.no']()}
                  </span>
                {:else if (col.type === 'm2o' || col.type === 'reference') && record[`${col.name}_expanded`]}
                  <a href={resolve(`collections/${m2oTargetMap[col.name]}`)} title={relationLabel(record, col)} class="badge badge-sm badge-secondary hover:badge-primary gap-1 font-normal max-w-50">
                    <ArrowRight size={10} class="shrink-0" />
                    <span class="truncate">{relationLabel(record, col)}</span>
                  </a>
                {:else if linked(record, col).length > 0 || col.type === 'm2a'}
                  {@render links(record, col)}
                {:else if col.type === 'm2o' || col.type === 'reference'}
                  <span class="badge badge-xs badge-ghost font-mono opacity-60">{String(record[col.name]).slice(0,8)}…</span>
                {:else}
                  <span class="truncate block text-sm">{cellText(col, record[col.name], i18n.locale)}</span>
                {/if}
              </td>
            {/each}
            {#if !external}
            <td class="text-xs text-base-content/65 whitespace-nowrap">
              {fmtDate(record.created_at)}
              {#if shareOf(record)}
                {const sh = $derived(shareOf(record)!)}
                <span class="badge badge-accent badge-xs ml-1" data-testid="shared-row">{m['tenants.sharedBy']({
                  unit: sh.owner_tenant_name ?? sh.owner_tenant_id,
                  access: sh.access === 'read_write' ? m['tenants.accessReadWrite']() : m['tenants.accessRead'](),
                })}</span>
              {/if}
            </td>
            {/if}
            <td>
              <div class="flex gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                <button
                  onclick={() => onEdit(record)}
                  class="btn btn-ghost btn-xs"
                  title={m['data.editRecord']()}
                  aria-label={m['common.edit']()}
                >
                  <Settings size={12} />
                </button>
                <button
                  onclick={() => deleteRecord(record.id)}
                  class="btn btn-ghost btn-xs text-error"
                  title={m['data.deleteRecord']()}
                  aria-label={m['common.op.delete']()}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>

  <!-- Mobile / narrow card view -->
  <div class="md:hidden space-y-2">
    {#each records as record (record.id ?? record)}
      <div class="rounded-xl border border-base-200 bg-base-100 p-3
                  {selectedIds.has(record.id) ? 'ring-2 ring-primary' : ''}">
        <div class="flex items-start justify-between gap-2 mb-2">
          {#if !external}
          <input type="checkbox"
            class="checkbox checkbox-sm mt-1"
            checked={selectedIds.has(record.id)}
            onchange={() => toggleSelect(record.id)}
            aria-label={m['data.selectRow']()} />
          {/if}
          <div class="flex-1 min-w-0">
            <p class="font-semibold truncate">{recordLabel(record)}</p>
            <p class="text-xs text-base-content/65 font-mono mt-0.5">{record.id?.slice(0, 8)}…</p>
          </div>
          <div class="flex gap-1">
            <button onclick={() => onEdit(record)} class="btn btn-ghost btn-xs btn-square" aria-label={m['common.edit']()}>
              <Settings size={12} />
            </button>
            <button onclick={() => deleteRecord(record.id)} class="btn btn-ghost btn-xs btn-square text-error" aria-label={m['common.op.delete']()}>
              <Trash2 size={12} />
            </button>
          </div>
        </div>
        <dl class="space-y-1 text-sm">
          {#each tableColumns as col}
            <div class="flex justify-between gap-3 leading-tight">
              <dt class="text-base-content/65 text-xs uppercase tracking-wide pt-0.5">{fieldLabel(col, i18n.locale)}</dt>
              <dd class="text-right truncate max-w-[60%]">
                {#if isBlank(record[col.name])}
                  <span class="text-base-content/55">—</span>
                {:else if (col.type === 'm2o' || col.type === 'reference') && record[`${col.name}_expanded`]}
                  <a href={resolve(`collections/${m2oTargetMap[col.name]}`)} title={relationLabel(record, col)} class="badge badge-sm badge-secondary gap-1 max-w-full">
                    <span class="truncate">{relationLabel(record, col)}</span>
                  </a>
                {:else if linked(record, col).length > 0 || col.type === 'm2a'}
                  {@render links(record, col)}
                {:else}
                  {cellText(col, record[col.name], i18n.locale)}
                {/if}
              </dd>
            </div>
          {/each}
        </dl>
      </div>
    {/each}
  </div>

  <!-- Pagination footer -->
  {#if (pagination.pages ?? 0) > 1 || (pagination.total ?? 0) > (pagination.limit ?? 25)}
    <div class="flex items-center justify-between mt-4 text-sm">
      <span class="text-base-content/65">
        {m['common.pageOf']({ page: pagination.page ?? 1, total: pagination.pages ?? 1 })}
      </span>
      <div class="join">
        <button class="join-item btn btn-sm" disabled={(pagination.page ?? 1) <= 1}
          onclick={() => goToPage((pagination.page ?? 1) - 1)}>{m['common.prev']()}</button>
        <button class="join-item btn btn-sm" disabled={(pagination.page ?? 1) >= (pagination.pages ?? 1)}
          onclick={() => goToPage((pagination.page ?? 1) + 1)}>{m['common.next']()}</button>
      </div>
    </div>
  {/if}
{/if}

<ConfirmModal
  open={confirmState.open}
  title={confirmState.title}
  message={confirmState.message}
  confirmLabel={confirmState.confirmLabel ?? m['common.confirm']()}
  onconfirm={confirmState.onconfirm}
  oncancel={() => (confirmState.open = false)}
/>
