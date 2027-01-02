<script lang="ts">
/**
 * ADR 0073: a collection's labels per locale (display name, singular name,
 * description) or a field's (label, description, one label per choice of
 * `choices`). Sends the whole map (the engine replaces it; `{}` removes all).
 */
import Modal from '#lib/components/common/Modal.svelte';
import { m } from '#lib/i18n.svelte.js';
import { cleanTranslations } from './field-helpers.js';

interface Props {
  open: boolean;
  /** The collection's current `translations`. */
  translations?: Record<string, Record<string, unknown>>;
  /** A field's editor: the field name, and its `options.values` if it has them. */
  field?: { name: string; choices: string[] };
  onsave: (map: Record<string, Record<string, unknown>>) => Promise<void>;
}
let { open = $bindable(false), translations = {}, field, onsave }: Props = $props();

const KEYS = $derived(
  field
    ? (['label', 'description'] as const)
    : (['displayName', 'singularName', 'description'] as const),
);
const label = (k: string) =>
  k === 'displayName'
    ? m['col.translations.displayName']()
    : k === 'singularName'
      ? m['col.translations.singularName']()
      : k === 'label'
        ? m['col.translations.label']()
        : m['common.col.description']();

type Entry = Record<string, string | Record<string, string>>;
const blank = (): Entry => ({
  ...Object.fromEntries(KEYS.map((k) => [k, ''])),
  ...(field?.choices.length
    ? { values: Object.fromEntries(field.choices.map((c) => [c, ''])) }
    : {}),
});
const str = (v: unknown) => (typeof v === 'string' ? v : '');

let draft = $state<Record<string, Entry>>({});
let newLocale = $state('');
let saving = $state(false);
let error = $state('');

// Start from the saved map each time the dialog opens.
$effect(() => {
  if (!open) return;
  draft = Object.fromEntries(
    Object.entries(translations).map(([l, t]) => {
      const e = blank();
      for (const k of KEYS) e[k] = str(t[k]);
      if (e.values) {
        const saved = (t.values ?? {}) as Record<string, unknown>;
        for (const c of field?.choices ?? [])
          (e.values as Record<string, string>)[c] = str(saved[c]);
      }
      return [l, e];
    }),
  );
  newLocale = '';
  error = '';
});

function addLocale() {
  const l = newLocale.trim();
  if (!l || draft[l]) return;
  draft[l] = blank();
  newLocale = '';
}

async function save() {
  saving = true;
  error = '';
  try {
    await onsave(cleanTranslations(draft));
    open = false;
  } catch (e) {
    error = (e as Error).message || m['common.saveFailed']();
  } finally {
    saving = false;
  }
}
</script>

<Modal bind:open title={field ? m['col.translations.fieldTitle']({ name: field.name }) : m['col.translations.title']()} size="lg" onSubmit={save}>
  <div class="space-y-4">
    <p class="text-sm text-base-content/65">{m['col.translations.hint']()}</p>
    {#each Object.keys(draft) as locale (locale)}
      <fieldset class="border border-base-200 rounded-lg p-3 space-y-2">
        <legend class="px-1 font-mono text-sm">{locale}</legend>
        {#each KEYS as k (k)}
          <label class="block text-sm">
            <span class="label-text">{label(k)}</span>
            <input class="input input-bordered input-sm w-full" bind:value={draft[locale][k] as string} />
          </label>
        {/each}
        {#each field?.choices ?? [] as c (c)}
          <label class="block text-sm">
            <span class="label-text font-mono">{c}</span>
            <input
              class="input input-bordered input-sm w-full"
              bind:value={(draft[locale].values as Record<string, string>)[c]}
            />
          </label>
        {/each}
        <button type="button" class="btn btn-ghost btn-xs text-error" onclick={() => delete draft[locale]}>
          {m['common.remove']()}
        </button>
      </fieldset>
    {/each}
    <div class="flex gap-2 items-end">
      <label class="block text-sm flex-1">
        <span class="label-text">{m['col.translations.locale']()}</span>
        <input
          class="input input-bordered input-sm w-full font-mono"
          placeholder="ro, pt-BR"
          bind:value={newLocale}
          onkeydown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              addLocale();
            }
          }}
        />
      </label>
      <button type="button" class="btn btn-outline btn-sm" onclick={addLocale}>
        {m['col.translations.addLocale']()}
      </button>
    </div>
    {#if error}<div role="alert" class="alert alert-error text-sm">{error}</div>{/if}
    <div class="flex justify-end gap-2">
      <button type="button" class="btn btn-ghost btn-sm" onclick={() => (open = false)}>{m['common.cancel']()}</button>
      <button type="submit" class="btn btn-primary btn-sm" disabled={saving}>{m['common.save']()}</button>
    </div>
  </div>
</Modal>
