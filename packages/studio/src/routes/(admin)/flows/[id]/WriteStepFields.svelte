<script lang="ts" module>
/** The steps that change something (ADR 0094). */
export const WRITE_STEPS = ['create_record', 'update_record', 'delete_record', 'run_action'];
</script>

<script lang="ts">
import { onMount } from 'svelte';
import { X } from '@lucide/svelte';
import { api } from '#lib/api.js';
import { collectionLabel, fieldLabel, servedCollections } from '#lib/components/collections/field-helpers.js';
import type { CollectionField, CollectionSummary } from '#lib/components/collections/types.js';
import { i18n, m } from '#lib/i18n.svelte.js';
import { inputFields, typedValue, type ValueField, valueText } from './step-values.js';

let {
  type,
  config,
  collections,
  onedit,
}: {
  type: string;
  config: Record<string, unknown>;
  collections: CollectionSummary[];
  onedit: (config: Record<string, unknown>) => void;
} = $props();

const id = $props.id();
const RECORD = '{{trigger.record.id}}';

interface Runnable {
  extension: string;
  name: string;
  input: unknown;
}
let actions = $state<Runnable[]>([]);

onMount(async () => {
  if (type !== 'run_action') return;
  try {
    actions = (await api.get<{ actions: Runnable[] }>('/api/actions')).actions ?? [];
  } catch {
    actions = [];
  }
});

const isAction = $derived(type === 'run_action');
const chosenAction = $derived(config.action ? `${config.extension}.${config.action}` : '');
const slot = $derived(isAction ? 'input' : 'data');
const values = $derived((config[slot] ?? {}) as Record<string, unknown>);

const fields = $derived.by((): ValueField[] => {
  if (isAction) {
    return inputFields(actions.find((a) => `${a.extension}.${a.name}` === chosenAction)?.input);
  }
  const raw = collections.find((c) => c.name === config.collection)?.fields ?? [];
  const list = (typeof raw === 'string' ? JSON.parse(raw) : raw) as CollectionField[];
  return list
    .filter((f) => !f.is_system && !f.computed)
    .map((f) => ({
      name: f.name,
      label: fieldLabel(f, i18n.locale),
      type: f.type,
      required: f.required && type === 'create_record',
    }));
});

/** What an action or a new record must have is shown from the start; the rest once added. */
const shown = $derived([
  ...fields.filter((f) => isAction || f.required || f.name in values),
  // A value for a field no longer there is shown, so it can be removed.
  ...Object.keys(values)
    .filter((name) => !fields.some((f) => f.name === name))
    .map((name): ValueField => ({ name, label: name, type: 'string' })),
]);
const addable = $derived(fields.filter((f) => !shown.some((s) => s.name === f.name)));

function setValue(field: ValueField, text: string) {
  const next = { ...values };
  // An input left empty is not sent; a record's field can be emptied.
  if (text === '' && isAction) delete next[field.name];
  else next[field.name] = typedValue(text, field.type);
  onedit({ ...config, [slot]: next });
}

function removeValue(name: string) {
  const { [name]: _, ...rest } = values;
  onedit({ ...config, [slot]: rest });
}

function chooseAction(key: string) {
  const a = actions.find((x) => `${x.extension}.${x.name}` === key);
  if (a) onedit({ extension: a.extension, action: a.name, input: {} });
}

function chooseCollection(collection: string) {
  onedit({
    collection,
    ...(type === 'create_record' ? {} : { id: config.id ?? RECORD }),
    ...(type === 'delete_record' ? {} : { data: {} }),
  });
}
</script>

<p class="text-xs text-base-content/65">{m['flowEdit.runsAsRole']()}</p>

{#if isAction}
  <div class="form-control">
    <label class="label py-0" for="{id}-action"><span class="label-text text-xs">{m['flowEdit.action']()} *</span></label>
    <select
      id="{id}-action"
      class="select select-sm w-full"
      value={chosenAction}
      onchange={(e) => chooseAction(e.currentTarget.value)}
    >
      <option value="" disabled>{m['flowEdit.chooseAction']()}</option>
      {#if chosenAction && !actions.some((a) => `${a.extension}.${a.name}` === chosenAction)}
        <option value={chosenAction}>{chosenAction}</option>
      {/if}
      {#each actions as a (`${a.extension}.${a.name}`)}
        <option value="{a.extension}.{a.name}">{a.extension}: {a.name}</option>
      {/each}
    </select>
  </div>
{:else}
  <div class="form-control">
    <label class="label py-0" for="{id}-collection"><span class="label-text text-xs">{m['common.col.collection']()} *</span></label>
    <select
      id="{id}-collection"
      class="select select-sm w-full"
      value={config.collection ?? ''}
      onchange={(e) => chooseCollection(e.currentTarget.value)}
    >
      <option value="" disabled>{m['common.selectCollection']()}</option>
      {#each servedCollections(collections) as c (c.name)}
        <option value={c.name}>{collectionLabel(c, i18n.locale)}</option>
      {/each}
    </select>
  </div>
  {#if type !== 'create_record'}
    <div class="form-control">
      <label class="label py-0" for="{id}-record"><span class="label-text text-xs">{m['flowEdit.recordId']()} *</span></label>
      <input
        id="{id}-record"
        class="input input-sm w-full font-mono"
        placeholder={RECORD}
        aria-describedby="{id}-record-hint"
        value={valueText(config.id)}
        oninput={(e) => onedit({ ...config, id: e.currentTarget.value })}
      />
      <p id="{id}-record-hint" class="text-xs text-base-content/65 mt-1">{m['flowEdit.recordIdHint']({ token: RECORD })}</p>
    </div>
  {/if}
{/if}

{#if type !== 'delete_record' && (isAction ? shown.length > 0 : config.collection)}
  <fieldset class="space-y-2">
    <legend class="text-xs font-semibold">{m['common.fields']()}</legend>
    {#each shown as field (field.name)}
      <div class="form-control">
        <label class="label py-0" for="{id}-v-{field.name}">
          <span class="label-text text-xs truncate">{field.label}{field.required ? ' *' : ''}</span>
        </label>
        <div class="flex gap-1">
          <input
            id="{id}-v-{field.name}"
            class="input input-sm w-full"
            aria-describedby="{id}-values-hint"
            value={valueText(values[field.name])}
            oninput={(e) => setValue(field, e.currentTarget.value)}
          />
          {#if field.name in values && !field.required}
            <button
              type="button"
              class="btn btn-ghost btn-sm btn-square"
              aria-label="{m['common.remove']()}: {field.label}"
              onclick={() => removeValue(field.name)}
            ><X size={14} /></button>
          {/if}
        </div>
      </div>
    {/each}
    {#if addable.length > 0}
      <select
        class="select select-sm w-full"
        aria-label={m['flowEdit.addField']()}
        value=""
        onchange={(e) => {
          const name = e.currentTarget.value;
          e.currentTarget.value = '';
          onedit({ ...config, [slot]: { ...values, [name]: '' } });
        }}
      >
        <option value="" disabled>{m['flowEdit.addField']()}</option>
        {#each addable as f (f.name)}<option value={f.name}>{f.label}</option>{/each}
      </select>
    {/if}
    <p id="{id}-values-hint" class="text-xs text-base-content/65">{m['flowEdit.valuesHint']({ token: '{{trigger.record.name}}' })}</p>
  </fieldset>
{/if}
