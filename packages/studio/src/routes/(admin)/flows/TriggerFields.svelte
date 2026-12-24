<script lang="ts" module>
import { m } from '#lib/i18n.svelte.js';

/** The trigger as `POST/PATCH /api/flows` takes it. */
export interface Trigger {
  type: string;
  collection?: string;
  cron?: string;
}

const DATA_TRIGGERS = ['on_create', 'on_update', 'on_delete'];

export const TRIGGER_LABELS: Record<string, () => string> = {
  manual: m['flows.manual'],
  on_create: m['flows.onCreate'],
  on_update: m['flows.onUpdate'],
  on_delete: m['flows.onDelete'],
  cron: m['flows.schedule'],
};

/** A data trigger matches one collection by name; with none it never fires. */
export const triggerReady = (t: Trigger): boolean =>
  DATA_TRIGGERS.includes(t.type) ? !!t.collection : t.type !== 'cron' || !!t.cron?.trim();

/** Only what the chosen type uses: a leftover collection on a schedule says something false. */
export const triggerBody = (t: Trigger): Trigger => ({
  type: t.type,
  ...(DATA_TRIGGERS.includes(t.type) ? { collection: t.collection } : {}),
  ...(t.type === 'cron' ? { cron: t.cron?.trim() } : {}),
});
</script>

<script lang="ts">
import { collectionLabel } from '#lib/components/collections/field-helpers.js';
import { i18n } from '#lib/i18n.svelte.js';

let {
  trigger = $bindable(),
  collections,
  onedit,
}: {
  trigger: Trigger;
  collections: Array<{ name: string }>;
  onedit?: () => void;
} = $props();

const id = $props.id();

function edit(patch: Partial<Trigger>) {
  trigger = { ...trigger, ...patch };
  onedit?.();
}
</script>

<div class="space-y-3">
  <div class="form-control">
    <label class="label" for="{id}-type"><span class="label-text">{m['flows.trigger']()}</span></label>
    <select
      id="{id}-type"
      class="select select-sm w-full"
      value={trigger.type}
      onchange={(e) => edit({ type: e.currentTarget.value })}
    >
      {#each Object.entries(TRIGGER_LABELS) as [value, label] (value)}
        <option {value}>{label()}</option>
      {/each}
    </select>
  </div>

  {#if DATA_TRIGGERS.includes(trigger.type)}
    <div class="form-control">
      <label class="label" for="{id}-collection"><span class="label-text">{m['common.col.collection']()} *</span></label>
      <select
        id="{id}-collection"
        class="select select-sm w-full"
        value={trigger.collection ?? ''}
        onchange={(e) => edit({ collection: e.currentTarget.value })}
      >
        <option value="" disabled>{m['common.selectCollection']()}</option>
        {#if trigger.collection && !collections.some((c) => c.name === trigger.collection)}
          <option value={trigger.collection}>{trigger.collection}</option>
        {/if}
        {#each collections as c (c.name)}
          <option value={c.name}>{collectionLabel(c, i18n.locale)}</option>
        {/each}
      </select>
    </div>
  {:else if trigger.type === 'cron'}
    <div class="form-control">
      <label class="label" for="{id}-cron"><span class="label-text">{m['flows.cronExpression']()} *</span></label>
      <input
        id="{id}-cron"
        class="input input-sm w-full font-mono"
        value={trigger.cron ?? ''}
        placeholder="0 * * * *"
        oninput={(e) => edit({ cron: e.currentTarget.value })}
      />
      <p class="text-xs text-base-content/65 mt-1">{m['flows.cronHint']()}</p>
    </div>
  {/if}
</div>
