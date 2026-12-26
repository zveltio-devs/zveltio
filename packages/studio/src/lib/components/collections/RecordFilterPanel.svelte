<script lang="ts">
// The record table's filter: one row per condition, all or any of which must
// hold. The table owns the filter and reads through it; this only edits it.
import { Plus, X } from '@lucide/svelte';
import { facetOptions, valueType } from '@zveltio/sdk/view';
import { fromInput, inputKind, toInput } from '@zveltio/ui/fields';
import { i18n, m } from '#lib/i18n.svelte.js';
import { formatSettings } from '#lib/stores/format.svelte.js';
import ViewPicker from '@zveltio/ui/view/ViewPicker.svelte';
import AnyLinkFilter from './AnyLinkFilter.svelte';
import { choiceLabel, fieldLabel } from './field-helpers.js';
import { opLabel } from './op-label.js';
import {
  type FilterRow,
  MAX_ROWS,
  type RecordFilter,
  type RowOp,
  needsValue,
  noFilter,
  rowOps,
} from './record-filter.js';
import type { CollectionField, FieldType } from './types.js';

interface Props {
  fields: CollectionField[];
  fieldTypes: FieldType[];
  filter: RecordFilter;
  onchange: (filter: RecordFilter) => void;
}
const { fields, fieldTypes, filter, onchange }: Props = $props();
/** An instant is typed in the zone the table shows it in. */
const zone = $derived(formatSettings().timezone);

const usable = $derived(fields.filter((f) => rowOps(f, fieldTypes).length > 0));

const setRow = (i: number, row: FilterRow) =>
  onchange({ ...filter, rows: filter.rows.map((r, j) => (j === i ? row : r)) });

/** Another field starts over: its operators and its values are its own. */
function setField(i: number, name: string) {
  const field = usable.find((f) => f.name === name);
  if (field) setRow(i, { field: name, op: rowOps(field, fieldTypes)[0], value: '' });
}

function add() {
  const [field] = usable;
  const row = { field: field.name, op: rowOps(field, fieldTypes)[0], value: '' };
  onchange({ ...filter, rows: [...filter.rows, row] });
}

function remove(i: number) {
  onchange({ ...filter, rows: filter.rows.filter((_, j) => j !== i) });
}

/** The fixed values a field takes, worded for the reader; none for a free one. */
function choices(field: CollectionField): { value: string; label: string }[] {
  if (valueType(field) === 'boolean') {
    return [
      { value: 'true', label: m['common.yes']() },
      { value: 'false', label: m['common.no']() },
    ];
  }
  return facetOptions(field).map((c) => ({
    value: String(c.value),
    label: choiceLabel(field, c.value, i18n.locale, c.label),
  }));
}

/** The input a field is compared through; a checkbox and JSON have no place here. */
function kindOf(field: CollectionField) {
  const kind = inputKind(valueType(field));
  return ['number', 'date', 'datetime-local', 'time'].includes(kind) ? kind : 'text';
}
</script>

<div class="rounded-xl border border-base-200 bg-base-100 p-3 mb-3 space-y-2" data-testid="record-filter">
  {#if filter.rows.length > 1}
    <select
      class="select select-sm w-auto"
      aria-label={m['data.filterMatch']()}
      value={filter.any ? 'any' : 'all'}
      onchange={(e) => onchange({ ...filter, any: e.currentTarget.value === 'any' })}
    >
      <option value="all">{m['data.filterAll']()}</option>
      <option value="any">{m['data.filterAny']()}</option>
    </select>
  {/if}

  {#each filter.rows as row, i (i)}
    {const field = $derived(usable.find((f) => f.name === row.field))}
    <!-- On a phone the field and its remove button share the first line. -->
    <div class="flex flex-wrap items-start gap-2" data-testid="record-filter-row">
      <select
        class="select select-sm w-[calc(100%-2.5rem)] sm:w-48"
        aria-label={m['common.col.field']()}
        value={row.field}
        onchange={(e) => setField(i, e.currentTarget.value)}
      >
        {#if !field}<option value={row.field}>{row.field}</option>{/if}
        {#each usable as f (f.name)}
          <option value={f.name}>{fieldLabel(f, i18n.locale)}</option>
        {/each}
      </select>

      <select
        class="select select-sm w-36 order-2 sm:order-none"
        aria-label={m['rls.operator']()}
        value={row.op}
        onchange={(e) => {
          const op = e.currentTarget.value as RowOp;
          setRow(i, { ...row, op, value: needsValue(op) ? row.value : '' });
        }}
      >
        {#each field ? rowOps(field, fieldTypes) : [row.op] as op (op)}
          <option value={op}>{opLabel(op)}</option>
        {/each}
      </select>

      <div class="flex-1 min-w-40 order-2 sm:order-none">
        {#if !field || !needsValue(row.op)}
          <!-- Nothing to type: the operator says it all, or the field is not here. -->
        {:else if field.options?.related_collection}
          <label class="sr-only" for="record-filter-{i}">{m['common.col.value']()}</label>
          <ViewPicker
            id="record-filter-{i}"
            collection={field.options.related_collection}
            value={row.value}
            onchange={(id) => setRow(i, { ...row, value: id })}
          />
        {:else if field.type === 'm2a'}
          {#key row.field}
            <AnyLinkFilter
              id="filter-value-{i}"
              {field}
              value={row.value}
              onchange={(value) => setRow(i, { ...row, value })}
            />
          {/key}
        {:else if choices(field).length > 0}
          <select
            class="select select-sm w-full"
            aria-label={m['common.col.value']()}
            value={row.value}
            onchange={(e) => setRow(i, { ...row, value: e.currentTarget.value })}
          >
            <option value="">{m['common.selectPlaceholder']()}</option>
            {#each choices(field) as c (c.value)}
              <option value={c.value}>{c.label}</option>
            {/each}
          </select>
        {:else}
          {const kind = $derived(kindOf(field))}
          <input
            class="input input-sm w-full"
            type={kind}
            step={kind === 'number' ? 'any' : kind === 'datetime-local' ? '1' : undefined}
            aria-label={m['common.col.value']()}
            value={kind === 'datetime-local' ? toInput(kind, row.value, zone) : row.value}
            oninput={(e) => {
              const typed = e.currentTarget.value;
              // An instant is stored, not the wall clock; a number stays
              // as typed, or a long decimal would lose its last digits.
              const value =
                kind === 'datetime-local' ? String(fromInput(kind, typed, row.field, zone) ?? '') : typed;
              setRow(i, { ...row, value });
            }}
          />
        {/if}
      </div>

      <button
        type="button"
        class="btn btn-ghost btn-sm btn-square"
        aria-label={m['common.remove']()}
        onclick={() => remove(i)}
      >
        <X size={14} />
      </button>
    </div>
  {/each}

  <div class="flex gap-2">
    <button
      type="button"
      class="btn btn-ghost btn-sm gap-1"
      disabled={usable.length === 0 || filter.rows.length >= MAX_ROWS}
      onclick={add}
    >
      <Plus size={14} /> {m['data.filterAdd']()}
    </button>
    {#if filter.rows.length > 0}
      <button type="button" class="btn btn-ghost btn-sm" onclick={() => onchange(noFilter())}>
        {m['data.filterClear']()}
      </button>
    {/if}
  </div>
</div>
