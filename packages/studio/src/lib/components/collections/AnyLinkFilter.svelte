<script lang="ts">
/** What a filter on an m2a field looks for: a collection, and one of its records when one is picked. */
import { collectionsApi } from '#lib/api.js';
import { i18n, m } from '#lib/i18n.svelte.js';
import ViewPicker from '@zveltio/ui/view/ViewPicker.svelte';
import { linkTargets, parseLinkText } from './any-links.js';
import { collectionLabel } from './field-helpers.js';
import type { CollectionField, CollectionSummary } from './types.js';

interface Props {
  id: string;
  field: CollectionField;
  /** `collection` or `collection:id`, as the data API reads it. */
  value: string;
  onchange: (value: string) => void;
}
const { id, field, value, onchange }: Props = $props();

let all = $state<CollectionSummary[]>([]);
$effect(() => {
  collectionsApi.list().then(
    (r) => (all = r.collections),
    () => {},
  );
});
const link = $derived(parseLinkText(value));
</script>

<div class="space-y-1">
  <select
    class="select select-sm w-full"
    aria-label={m['fields.targetCollection']()}
    value={link.collection}
    onchange={(e) => onchange(e.currentTarget.value)}
  >
    <option value="">{m['relations.chooseCollection']()}</option>
    {#each linkTargets(field, all) as c (c.name)}
      <option value={c.name}>{collectionLabel(c, i18n.locale)}</option>
    {/each}
  </select>
  {#if link.collection}
    {#key link.collection}
      <ViewPicker
        {id}
        collection={link.collection}
        value={link.id}
        onchange={(record) => onchange(record ? `${link.collection}:${record}` : link.collection)}
      />
    {/key}
  {/if}
</div>
