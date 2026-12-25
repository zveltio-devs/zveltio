<script lang="ts">
/** Changes a computed field's formula: the engine works every record out again, as a job. */
import { untrack } from 'svelte';
import Modal from '#lib/components/common/Modal.svelte';
import { m } from '#lib/i18n.svelte.js';
import FormulaInput from './FormulaInput.svelte';

let {
  open = $bindable(false),
  field,
  current,
  onsave,
}: {
  open: boolean;
  field: string;
  current: string;
  /** Resolves once the new formula is in place; what it throws is shown here. */
  onsave: (expression: string) => Promise<void>;
} = $props();

let expression = $state(untrack(() => current));
let saving = $state(false);
let error = $state('');

$effect(() => {
  if (!open) return;
  expression = untrack(() => current);
  error = '';
});

async function save(event: SubmitEvent) {
  event.preventDefault();
  saving = true;
  error = '';
  try {
    await onsave(expression.trim());
    open = false;
  } catch (e) {
    error = (e as Error).message;
  } finally {
    saving = false;
  }
}
</script>

<Modal bind:open title={`${m['fields.formula']()}: ${field}`}>
  <form class="space-y-4" onsubmit={save}>
    <FormulaInput id="edit_formula" bind:expression withResult={false} />
    <p class="text-xs text-base-content/65">{m['fields.formula.recomputes']()}</p>
    {#if error}<div class="alert alert-error text-sm" role="alert">{error}</div>{/if}
    <div class="flex justify-end gap-2">
      <button type="button" class="btn btn-ghost btn-sm" onclick={() => (open = false)}>{m['common.cancel']()}</button>
      <button type="submit" class="btn btn-primary btn-sm" disabled={saving || !expression.trim()}>
        {#if saving}<span class="loading loading-spinner loading-xs"></span>{/if}
        {m['common.save']()}
      </button>
    </div>
  </form>
</Modal>
