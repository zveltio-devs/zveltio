<script lang="ts">
// The rows a query answers, worded as the collection's own table words them.
import { i18n, m } from '#lib/i18n.svelte.js';
import { cellText, fieldLabel } from '../collections/field-helpers.js';
import type { CollectionField } from '../collections/types.js';

interface Props {
  rows: Record<string, unknown>[];
  total: number;
  fields: CollectionField[];
}
const { rows, total, fields }: Props = $props();

// The engine answers the id with every row, asked for or not; no reader wants it.
const columns = $derived(
  Object.keys(rows[0] ?? {})
    .filter((name) => name !== 'id')
    .map((name) => {
      const field = fields.find((f) => f.name === name);
      return { name, field, label: field ? fieldLabel(field, i18n.locale) : name };
    }),
);
</script>

{#if rows.length === 0}
  <p class="p-3 text-sm text-base-content/65">{m['common.noResults']()}</p>
{:else}
  <div class="overflow-auto max-h-96 border border-base-300 rounded-lg">
    <table class="table table-sm">
      <thead>
        <tr>{#each columns as c (c.name)}<th class="whitespace-nowrap">{c.label}</th>{/each}</tr>
      </thead>
      <tbody>
        {#each rows as row, i (row.id ?? i)}
          <tr>
            {#each columns as c (c.name)}
              <td class="whitespace-nowrap">{cellText(c.field ?? {}, row[c.name], i18n.locale)}</td>
            {/each}
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
  <p class="mt-2 text-xs text-base-content/65">{m['savedQueries.totalLabel']()} {total}</p>
{/if}
