<script lang="ts">
/** The links of an m2a field: those it holds, each removable, and a collection and a search to add one. */
import { ArrowRight, X } from '@lucide/svelte';
import { SvelteMap } from 'svelte/reactivity';
import { collectionsApi } from '#lib/api.js';
import { i18n, m } from '#lib/i18n.svelte.js';
import { recordLabels } from '#lib/view/engine.js';
import ViewPicker from '@zveltio/ui/view/ViewPicker.svelte';
import { type AnyLink, linkKey, linkTargets } from './any-links.js';
import { collectionLabel } from './field-helpers.js';
import type { CollectionField, CollectionSummary } from './types.js';

interface Props {
  id: string;
  field: CollectionField;
  value: AnyLink[];
  onchange: (links: AnyLink[]) => void;
}
const { id, field, value, onchange }: Props = $props();

let all = $state<CollectionSummary[]>([]);
let failed = $state('');
let chosen = $state('');
const targets = $derived(linkTargets(field, all));
/** The only one there is needs no choosing. */
const target = $derived(targets.length === 1 ? targets[0].name : chosen);
const nameOf = (name: string) => {
  const c = all.find((x) => x.name === name);
  return c ? collectionLabel(c, i18n.locale) : name;
};

$effect(() => {
  collectionsApi.list().then(
    (r) => (all = r.collections),
    (e: Error) => (failed = e.message),
  );
});

/** Labels by link; one the reader may not see, or that is gone, keeps its id. */
const labels = new SvelteMap<string, string>();
const asked = new Set<string>();
$effect(() => {
  const wanted = new Map<string, string[]>();
  for (const l of value) {
    if (asked.has(linkKey(l))) continue;
    asked.add(linkKey(l));
    wanted.set(l.collection, [...(wanted.get(l.collection) ?? []), l.id]);
  }
  for (const [collection, ids] of wanted) {
    recordLabels(collection, ids).then(
      (found) => {
        for (const [recordId, label] of found) labels.set(`${collection}:${recordId}`, label);
      },
      () => {},
    );
  }
});

function add(recordId: string) {
  const link = { collection: target, id: recordId };
  if (recordId && !value.some((l) => linkKey(l) === linkKey(link))) onchange([...value, link]);
}
</script>

<div class="space-y-2" data-testid="any-links">
  {#if value.length > 0}
    <ul class="flex flex-wrap gap-1">
      {#each value as l (linkKey(l))}
        <li class="badge badge-ghost gap-1 max-w-full font-normal">
          <span class="text-base-content/65">{nameOf(l.collection)}</span>
          <ArrowRight size={10} class="shrink-0" />
          <span class="truncate">{labels.get(linkKey(l)) ?? `${l.id.slice(0, 8)}…`}</span>
          <button
            type="button"
            class="btn btn-ghost btn-xs btn-circle"
            aria-label={`${m['common.remove']()} ${labels.get(linkKey(l)) ?? l.id}`}
            onclick={() => onchange(value.filter((x) => linkKey(x) !== linkKey(l)))}
          >
            <X size={12} />
          </button>
        </li>
      {/each}
    </ul>
  {/if}
  {#if targets.length !== 1}
    <select
      id={target ? undefined : id}
      class="select select-bordered w-full"
      aria-label={m['fields.targetCollection']()}
      bind:value={chosen}
    >
      <option value="">{m['relations.chooseCollection']()}</option>
      {#each targets as c (c.name)}
        <option value={c.name}>{collectionLabel(c, i18n.locale)}</option>
      {/each}
    </select>
  {/if}
  {#if target}
    {#key target}
      <ViewPicker {id} collection={target} value="" onchange={add} />
    {/key}
  {/if}
  {#if failed}<p class="text-error text-xs">{failed}</p>{/if}
</div>
