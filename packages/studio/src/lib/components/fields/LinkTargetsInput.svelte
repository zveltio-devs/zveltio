<script lang="ts">
/** The collections an m2a field links to (ADR 0090); none chosen allows any. */
import { linkTargets } from '#lib/components/collections/any-links.js';
import { collectionLabel } from '#lib/components/collections/field-helpers.js';
import type { CollectionSummary } from '#lib/components/collections/types.js';
import { i18n, m } from '#lib/i18n.svelte.js';

let {
  chosen = $bindable([]),
  allCollections,
}: { chosen?: string[]; allCollections: CollectionSummary[] } = $props();
</script>

<fieldset class="w-full">
  <legend class="text-xs font-medium mb-1">{m['fields.linkTargets']()}</legend>
  <div class="flex flex-wrap gap-x-4 gap-y-1 max-h-40 overflow-y-auto">
    {#each linkTargets({}, allCollections) as c (c.name)}
      <label class="flex items-center gap-1.5 text-sm">
        <input type="checkbox" class="checkbox checkbox-xs" value={c.name} bind:group={chosen} />
        {collectionLabel(c, i18n.locale)}
      </label>
    {/each}
  </div>
  <p class="text-xs text-base-content/65 mt-1">{m['fields.linkTargets.hint']()}</p>
</fieldset>
