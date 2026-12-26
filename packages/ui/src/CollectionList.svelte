<script lang="ts">
/**
 * A page of any collection (`@zveltio/ui`, ADR 0007 item 3): search, filters,
 * a table ordered through links, pagination. Navigation is plain links under
 * `base` (`?q=`, `?field[op]=`, `?sort=&order=`, `?page=`); the host loads the
 * page those name. The
 * kit has no catalogue: the host passes the words.
 */
import { Columns3, Plus, Search } from '@lucide/svelte';
import type {
  CollectionField,
  CollectionMeta,
  CollectionRecord,
  CollectionSort,
} from './collection.js';
import type { DateStyle } from './dates.js';
import {
  type CollectionFilter,
  type FilterLabels,
  fieldText,
  filterParam,
  isSortable,
} from './fields.js';
import Filters from './Filters.svelte';
import PageHeader from './PageHeader.svelte';
import Pagination from './Pagination.svelte';
import Table from './Table.svelte';

let {
  collection,
  records,
  pagination,
  search = '',
  sort = null,
  filters = [],
  base,
  locale,
  dates = {},
  shown = null,
  onshown,
  labels,
}: {
  collection: CollectionMeta;
  records: CollectionRecord[];
  pagination: { page: number; limit: number; pages?: number };
  search?: string;
  sort?: CollectionSort | null;
  filters?: CollectionFilter[];
  /** The list's own URL; a record is at `<base>/<id>`, a new one at `<base>/new`. */
  base: string;
  /** The reader's language: how dates and choices are written. */
  locale: string;
  /** The organization's zone and date format; the browser's without them. */
  dates?: Omit<DateStyle, 'locale'>;
  /** The fields to show as columns, by name; the first few without it. */
  shown?: readonly string[] | null;
  /** With this the reader chooses the columns; the host keeps the choice. */
  onshown?: (names: string[]) => void;
  labels: {
    search: string;
    new: string;
    empty: string;
    /** The button that opens the choice of columns; needed with `onshown`. */
    columns?: string;
    previous: string;
    next: string;
    filter: FilterLabels;
  };
} = $props();

const ID: CollectionField = { name: 'id', label: 'ID', type: 'uuid' };
const show = (r: CollectionRecord, key: string) =>
  fieldText(collection.fields.find((f) => f.name === key) ?? ID, r, {
    ...dates,
    locale,
    yes: labels.filter.yes,
    no: labels.filter.no,
  });

const params = (opts: { q?: boolean; sort?: string; order?: string; filters?: boolean }) => {
  const qs = new URLSearchParams();
  if (opts.q !== false && search) qs.set('q', search);
  if (opts.filters !== false) for (const f of filters) qs.append(filterParam(f), f.value);
  const key = opts.sort ?? sort?.key;
  if (key) {
    qs.set('sort', key);
    qs.set('order', opts.order ?? sort?.dir ?? 'desc');
  }
  return qs;
};
const link = (opts: { page?: number; sort?: string; order?: string }) => {
  const qs = params(opts);
  qs.set('page', String(opts.page ?? 1));
  return `${base}?${qs}`;
};

// The first fields are the list's columns until the reader chooses; the form
// shows all of them. A chosen field that is gone or no longer readable is left
// out, and with none left the first ones are back. A collection whose fields
// are all hidden from this user still lists its ids.
const visible = $derived.by(() => {
  const chosen = collection.fields.filter((f) => shown?.includes(f.name));
  return chosen.length > 0 ? chosen : collection.fields.slice(0, 6);
});
let menu = $state<HTMLDetailsElement>();
const isShown = (f: CollectionField) => visible.includes(f);
const toggle = (f: CollectionField) =>
  onshown?.(
    collection.fields.filter((x) => (x === f ? !isShown(x) : isShown(x))).map((x) => x.name),
  );

// A column's link orders by it, flipping the direction when it already does.
const columns = $derived(
  (visible.length > 0 ? visible : [ID]).map((f) => ({
    key: f.name,
    label: f.label ?? f.name,
    sortHref: isSortable(f)
      ? link({ sort: f.name, order: sort?.key === f.name && sort.dir === 'asc' ? 'desc' : 'asc' })
      : undefined,
  })),
);
// `pages` is absent (count skipped) or -1 (rows gated in memory) when the total
// is unknown: then a full page is the only sign another one follows.
const known = $derived((pagination.pages ?? -1) >= 0);
const hasNext = $derived(
  known ? pagination.page < (pagination.pages ?? 0) : records.length >= pagination.limit,
);
</script>

<!-- A `<details>` stays open until its button is pressed again. -->
<svelte:window
  onpointerdown={(e) => { if (menu?.open && !menu.contains(e.target as Node)) menu.open = false; }}
  onkeydown={(e) => { if (e.key === 'Escape' && menu) menu.open = false; }}
/>

<div class="space-y-4">
  <PageHeader title={collection.display_name ?? collection.name}>
    {#snippet actions()}
      {#if onshown && collection.fields.length > 1}
        <details class="dropdown dropdown-end" bind:this={menu}>
          <summary class="btn btn-sm gap-1"><Columns3 size={16} />{labels.columns}</summary>
          <ul class="menu dropdown-content z-10 max-h-80 w-64 flex-nowrap overflow-y-auto rounded-box bg-base-100 p-2 shadow-lg">
            {#each collection.fields as f (f.name)}
              <li>
                <label>
                  <!-- The last one stays: a list without columns shows nothing. -->
                  <input type="checkbox" class="checkbox checkbox-sm" checked={isShown(f)}
                    disabled={isShown(f) && visible.length === 1} onchange={() => toggle(f)} />
                  <span class="truncate">{f.label ?? f.name}</span>
                </label>
              </li>
            {/each}
          </ul>
        </details>
      {/if}
      <form method="GET" action={base} class="join">
        {#each params({ q: false }) as [k, v], i (k + i)}
          <input type="hidden" name={k} value={v} />
        {/each}
        <input name="q" value={search} placeholder={labels.search} class="input input-sm join-item" />
        <button class="btn btn-sm join-item" aria-label={labels.search}><Search size={16} /></button>
      </form>
      <a href="{base}/new" class="btn btn-primary btn-sm gap-1"><Plus size={16} />{labels.new}</a>
    {/snippet}
  </PageHeader>

  <Filters
    fields={collection.fields}
    {filters}
    action={base}
    keep={[...params({ filters: false })]}
    {locale}
    labels={labels.filter}
  />

  <Table {columns} rows={records} rowKey={(r: CollectionRecord) => r.id} {sort} empty={labels.empty}>
    {#snippet cell(r: CollectionRecord, c, i)}
      {#if i === 0}
        <a class="link link-hover" href="{base}/{encodeURIComponent(r.id)}">{show(r, c.key) || r.id}</a>
      {:else}
        {show(r, c.key)}
      {/if}
    {/snippet}
  </Table>

  <Pagination
    page={pagination.page}
    pages={known ? pagination.pages : null}
    {hasNext}
    href={(page) => link({ page })}
    previousLabel={labels.previous}
    nextLabel={labels.next}
  />
</div>
