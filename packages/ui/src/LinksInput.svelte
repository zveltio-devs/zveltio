<script lang="ts">
/**
 * The links of an `m2a` field (`@zveltio/ui`, ADR 0090): records of several
 * collections, each by its label with a button that removes it, and a collection
 * and a search that add one. A link whose record the reader may not see, or that
 * is gone, stays and says so: dropping it is the person's choice, not the form's.
 */
import type { RelationOption } from './collection.js';
import { type AnyLink, type LinkHost, type LinkLabels, linkKey, linksOf } from './fields.js';

let {
  value,
  onchange,
  named = [],
  targets,
  id,
  describedby,
  host,
  labels,
}: {
  value: unknown;
  /** Editable with this; shown only without it. */
  onchange?: (links: AnyLink[]) => void;
  /** The labels already known: those of the record's `<field>_expanded`. */
  named?: (AnyLink & { label: string })[];
  /** The collections a link may go to. */
  targets: { name: string; label: string }[];
  id?: string;
  describedby?: string;
  host: LinkHost;
  labels: LinkLabels;
} = $props();

const links = $derived(linksOf(value));
/** The label of a link added here, until the record is read again. */
let added = $state<Record<string, string>>({});
const names = $derived({
  ...Object.fromEntries(named.map((l) => [linkKey(l), l.label])),
  ...added,
});
const nameOf = (l: AnyLink) => names[linkKey(l)] ?? labels.unnamed;
const collectionOf = (name: string) => targets.find((t) => t.name === name)?.label ?? name;

const uid = $props.id();
let chosen = $state('');
/** The only one there is needs no choosing. */
const target = $derived(targets.length === 1 ? (targets[0]?.name ?? '') : chosen);
let query = $state('');
let open = $state(false);
let found = $state<RelationOption[]>([]);
let problem = $state('');
let seq = 0;

async function search(text: string) {
  query = text;
  open = true;
  problem = '';
  const mine = ++seq;
  try {
    const list = await host.search(target, text.trim());
    if (mine === seq) found = list;
  } catch (err) {
    if (mine !== seq) return;
    found = [];
    problem = err instanceof Error ? err.message : String(err);
  }
}

function close() {
  seq++;
  open = false;
  query = '';
  found = [];
}

function add(r: RelationOption) {
  const link = { collection: target, id: r.id };
  added[linkKey(link)] = r.label;
  close();
  onchange?.([...links, link]);
}

const has = (recordId: string) =>
  links.some((l) => linkKey(l) === linkKey({ collection: target, id: recordId }));
</script>

<div class="space-y-2" data-testid="links-input">
  {#if links.length > 0}
    <ul class="flex flex-wrap gap-2">
      {#each links as l (linkKey(l))}
        <li class="badge badge-outline h-auto max-w-full gap-1">
          <span class="text-base-content/65">{collectionOf(l.collection)}:</span>
          <span class="truncate">{nameOf(l)}</span>
          {#if onchange}
            <button type="button" class="opacity-60 hover:opacity-100" aria-label="{labels.remove}: {nameOf(l)}"
              onclick={() => onchange(links.filter((x) => linkKey(x) !== linkKey(l)))}>×</button>
          {/if}
        </li>
      {/each}
    </ul>
  {:else if !onchange}
    <span class="text-base-content/40">—</span>
  {/if}
  {#if onchange}
    {#if targets.length !== 1}
      <select id={target ? undefined : id} aria-describedby={describedby} class="select w-full" aria-label={labels.collection} bind:value={chosen} onchange={close}>
        <option value="">{labels.collection}</option>
        {#each targets as t (t.name)}<option value={t.name}>{t.label}</option>{/each}
      </select>
    {/if}
    {#if target}
      <input {id} class="input w-full" aria-describedby={describedby} placeholder={labels.search} aria-label={labels.search} autocomplete="off"
        aria-controls="{uid}-found" value={query}
        onfocus={() => search(query)} oninput={(e) => search(e.currentTarget.value)}
        onkeydown={(e) => {
          // Enter here is not the form's: nothing was chosen yet.
          if (e.key === 'Enter') e.preventDefault();
          if (e.key === 'Escape') close();
        }} />
      {#if open}
        <ul id="{uid}-found" class="menu max-h-60 w-full flex-nowrap overflow-auto rounded-box border border-base-300">
          {#each found as r (r.id)}
            <li class={{ 'menu-disabled': has(r.id) }}><button type="button" disabled={has(r.id)} onclick={() => add(r)}>{r.label}</button></li>
          {:else}
            <li class="p-2 text-sm text-base-content/65">{problem || labels.none}</li>
          {/each}
        </ul>
      {/if}
    {/if}
  {/if}
</div>
