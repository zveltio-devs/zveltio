<script lang="ts">
import CollectionList from '@zveltio/ui/CollectionList.svelte';
import { localized } from '@zveltio/ui/fields';
import { i18n, m } from '#lib/i18n.svelte.js';
import type { PageData } from './$types';

let { data }: { data: PageData } = $props();
const collection = $derived(localized(data.collection, i18n.locale));

/** The columns this person chose for this collection, kept in this browser. */
const key = $derived(`zveltio-columns:${data.collection.name}`);
let chosen = $state<Record<string, string[]>>({});
const shown = $derived(chosen[key] ?? stored(key));

function stored(name: string): string[] | null {
  try {
    const names: unknown = JSON.parse(localStorage.getItem(name) ?? 'null');
    return Array.isArray(names) ? names : null;
  } catch {
    return null;
  }
}

function choose(names: string[]) {
  chosen[key] = names;
  try {
    localStorage.setItem(key, JSON.stringify(names));
  } catch {
    // Storage is off or full: the choice holds until the page is left.
  }
}
</script>

<svelte:head><title>{collection.display_name}</title></svelte:head>

<CollectionList
  {collection}
  records={data.records}
  pagination={data.pagination}
  search={data.search}
  sort={data.sort}
  filters={data.filters}
  base="/app/data/{encodeURIComponent(data.collection.name)}"
  locale={i18n.locale}
  dates={data.dates}
  {shown}
  onshown={choose}
  labels={{
    search: m['data.search'](),
    new: m['data.new'](),
    empty: m['data.no_records'](),
    columns: m['data.columns'](),
    previous: m['data.previous_page'](),
    next: m['data.next_page'](),
    filter: {
      add: m['data.filter_add'](),
      remove: m['data.filter_remove'](),
      field: m['data.filter_field'](),
      op: m['data.filter_op'](),
      value: m['data.filter_value'](),
      yes: m['data.yes'](),
      no: m['data.no'](),
      ops: {
        contains: m['data.op_contains'](),
        eq: m['data.op_eq'](),
        neq: m['data.op_neq'](),
        starts_with: m['data.op_starts_with'](),
        gt: m['data.op_gt'](),
        gte: m['data.op_gte'](),
        lt: m['data.op_lt'](),
        lte: m['data.op_lte'](),
        is_null: m['data.op_is_null'](),
        is_not_null: m['data.op_is_not_null'](),
      },
    },
  }}
/>
