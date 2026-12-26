<script lang="ts">
/** Validation rules from a file: which ones went in, which were there, and why each other was refused. */
import { m } from '#lib/i18n.svelte.js';
import { type FileRule, type Imported, importRules, readRules } from './rules-file.js';

interface Props {
  existing: readonly FileRule[];
  collections: readonly { name: string; label: string }[];
  /** After rules went in, for the page to read its list again. */
  onadded: () => void;
}
const { existing, collections, onadded }: Props = $props();

let rules = $state.raw<FileRule[] | null>(null);
let unread = $state(false);
/** The collection they all go to; empty for the one each names. */
let into = $state('');
let busy = $state(false);
let done = $state.raw<Imported | null>(null);

const homeless = $derived(rules?.some((r) => !r.collection) ?? false);
const from = $derived([...new Set(rules?.flatMap((r) => r.collection ?? []) ?? [])]);
const named = (name?: string) => collections.find((c) => c.name === name)?.label ?? name ?? '';

async function read(file?: File) {
  done = null;
  rules = file ? readRules(await file.text()) : null;
  unread = !!file && !rules;
}

async function add() {
  if (!rules) return;
  busy = true;
  done = await importRules(into ? rules.map((r) => ({ ...r, collection: into })) : rules, existing);
  busy = false;
  if (done.added) onadded();
}
</script>

<div class="space-y-3 text-sm">
  <label class="block">
    <span class="mb-1 block">{m['developer.validation.import.file']()}</span>
    <input
      type="file"
      accept=".json,application/json"
      class="file-input file-input-bordered w-full"
      onchange={(e) => read(e.currentTarget.files?.[0])}
    />
    <span class="mt-1 block text-xs text-base-content/65">{m['developer.validation.import.hint']()}</span>
  </label>
  {#if unread}<p role="alert" class="text-error">{m['developer.validation.import.unread']()}</p>{/if}

  {#if rules && !done}
    <p>{m['developer.validation.import.found']({ count: rules.length })}</p>
    <label class="block">
      <span class="mb-1 block">{m['common.col.collection']()}</span>
      <select class="select select-bordered w-full" bind:value={into}>
        <option value="" disabled={homeless}>
          {homeless ? '' : m['developer.validation.import.asWritten']({ names: from.map(named).join(', ') })}
        </option>
        {#each collections as c (c.name)}<option value={c.name}>{c.label}</option>{/each}
      </select>
    </label>
    <div class="flex justify-end">
      <button type="button" class="btn btn-primary btn-sm" disabled={busy || (homeless && !into)} onclick={add}>
        {m['developer.validation.import.do']()}
      </button>
    </div>
  {/if}

  {#if done}
    <div role="status" class="space-y-2">
      <p>{m['developer.validation.import.added']({ count: done.added })}</p>
      {#if done.known}<p>{m['developer.validation.import.known']({ count: done.known })}</p>{/if}
      {#if done.refused.length}
        <p class="text-error">{m['developer.validation.import.refused']({ count: done.refused.length })}</p>
        <ul class="list-disc pl-5">
          {#each done.refused as r, i (i)}
            <li>{named(r.rule.collection)}, {r.rule.field_name}: {r.why}</li>
          {/each}
        </ul>
      {/if}
    </div>
  {/if}
</div>
