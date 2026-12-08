<script lang="ts">
/**
 * ADR 0073: a collection's labels per locale — display name, singular name,
 * description. Sends the whole map (the engine replaces it; `{}` removes all).
 */
import Modal from '#lib/components/common/Modal.svelte';
import { m } from '#lib/i18n.svelte.js';
import { cleanTranslations } from './field-helpers.js';

interface Props {
  open: boolean;
  /** The collection's current `translations`. */
  translations?: Record<string, Record<string, unknown>>;
  onsave: (map: Record<string, Record<string, string>>) => Promise<void>;
}
let { open = $bindable(false), translations = {}, onsave }: Props = $props();

const KEYS = ['displayName', 'singularName', 'description'] as const;
const label = (k: (typeof KEYS)[number]) =>
  k === 'displayName'
    ? m['col.translations.displayName']()
    : k === 'singularName'
      ? m['col.translations.singularName']()
      : m['common.col.description']();

let draft = $state<Record<string, Record<string, string>>>({});
let newLocale = $state('');
let saving = $state(false);
let error = $state('');

// Start from the saved map each time the dialog opens.
$effect(() => {
  if (!open) return;
  draft = Object.fromEntries(
    Object.entries(translations).map(([l, t]) => [
      l,
      Object.fromEntries(KEYS.map((k) => [k, typeof t[k] === 'string' ? (t[k] as string) : ''])),
    ]),
  );
  newLocale = '';
  error = '';
});

function addLocale() {
  const l = newLocale.trim();
  if (!l || draft[l]) return;
  draft[l] = Object.fromEntries(KEYS.map((k) => [k, '']));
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

<Modal bind:open title={m['col.translations.title']()} size="lg" onSubmit={save}>
  <div class="space-y-4">
    <p class="text-sm text-base-content/65">{m['col.translations.hint']()}</p>
    {#each Object.keys(draft) as locale (locale)}
      <fieldset class="border border-base-200 rounded-lg p-3 space-y-2">
        <legend class="px-1 font-mono text-sm">{locale}</legend>
        {#each KEYS as k (k)}
          <label class="block text-sm">
            <span class="label-text">{label(k)}</span>
            <input class="input input-bordered input-sm w-full" bind:value={draft[locale][k]} />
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
    {#if error}<div class="alert alert-error text-sm">{error}</div>{/if}
    <div class="flex justify-end gap-2">
      <button type="button" class="btn btn-ghost btn-sm" onclick={() => (open = false)}>{m['common.cancel']()}</button>
      <button type="submit" class="btn btn-primary btn-sm" disabled={saving}>{m['common.save']()}</button>
    </div>
  </div>
</Modal>
