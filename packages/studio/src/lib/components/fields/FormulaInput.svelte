<script lang="ts">
/**
 * A computed field's formula (ADR 0089), and the kind of value it gives. The
 * kind is fixed when the field is made; `withResult` offers it.
 */
import { m } from '#lib/i18n.svelte.js';
import { FORMULA_EXAMPLES, FORMULA_RESULTS, MAX_FORMULA_LENGTH } from './formula.js';

let {
  id,
  expression = $bindable(''),
  result = $bindable('number'),
  withResult = true,
}: { id: string; expression?: string; result?: string; withResult?: boolean } = $props();

const RESULT_LABEL: Record<string, () => string> = {
  number: () => m['fields.formula.number'](),
  text: () => m['fields.formula.text'](),
  boolean: () => m['fields.formula.boolean'](),
  date: () => m['fields.formula.date'](),
  datetime: () => m['fields.formula.datetime'](),
};
</script>

<div class="w-full space-y-3">
  <div class="form-control">
    <label class="label py-1" for={id}>
      <span class="label-text text-xs font-medium">
        {m['fields.formula']()} <span class="text-error">*</span>
      </span>
    </label>
    <textarea
      {id}
      class="textarea textarea-sm w-full font-mono text-sm"
      rows="2"
      maxlength={MAX_FORMULA_LENGTH}
      placeholder={FORMULA_EXAMPLES[0]}
      spellcheck="false"
      aria-describedby="{id}_hint"
      bind:value={expression}
    ></textarea>
    <p id="{id}_hint" class="text-xs text-base-content/65 mt-1">
      {m['fields.formula.hint']()}
      {#each FORMULA_EXAMPLES.slice(1) as example, i (example)}
        {i > 0 ? ', ' : ''}<code class="font-mono">{example}</code>
      {/each}
    </p>
  </div>
  {#if withResult}
    <div class="form-control">
      <label class="label py-1" for="{id}_result">
        <span class="label-text text-xs font-medium">{m['fields.formula.result']()}</span>
      </label>
      <select id="{id}_result" class="select select-sm" bind:value={result}>
        {#each FORMULA_RESULTS as r (r)}
          <option value={r}>{RESULT_LABEL[r]?.() ?? r}</option>
        {/each}
      </select>
    </div>
  {/if}
</div>
