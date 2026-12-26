<script lang="ts">
/** Changes the collections an m2a field links to; the links it holds stay. */
import { untrack } from 'svelte';
import type { CollectionSummary } from '#lib/components/collections/types.js';
import Modal from '#lib/components/common/Modal.svelte';
import { m } from '#lib/i18n.svelte.js';
import LinkTargetsInput from './LinkTargetsInput.svelte';

let {
  open = $bindable(false),
  field,
  current,
  allCollections,
  onsave,
}: {
  open: boolean;
  field: string;
  current: string[];
  allCollections: CollectionSummary[];
  /** What it throws is shown here. */
  onsave: (chosen: string[]) => Promise<void>;
} = $props();

let chosen = $state<string[]>(untrack(() => [...current]));
let saving = $state(false);
let error = $state('');

$effect(() => {
  if (!open) return;
  chosen = untrack(() => [...current]);
  error = '';
});

async function save(event: SubmitEvent) {
  event.preventDefault();
  saving = true;
  error = '';
  try {
    await onsave(chosen);
    open = false;
  } catch (e) {
    error = (e as Error).message;
  } finally {
    saving = false;
  }
}
</script>

<Modal bind:open title={field}>
  <form class="space-y-4" onsubmit={save}>
    <LinkTargetsInput bind:chosen {allCollections} />
    {#if error}<div class="alert alert-error text-sm" role="alert">{error}</div>{/if}
    <div class="flex justify-end gap-2">
      <button type="button" class="btn btn-ghost btn-sm" onclick={() => (open = false)}>{m['common.cancel']()}</button>
      <button type="submit" class="btn btn-primary btn-sm" disabled={saving}>{m['common.save']()}</button>
    </div>
  </form>
</Modal>
