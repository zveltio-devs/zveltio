<script lang="ts">
import { scrollable } from '../scrollable.js';
/**
 * `report`: a table an action computes (`{ rows, totals? }`). It runs on open
 * once every required input has a value, and again when the reader asks for it
 * with other inputs; only if `GET /api/actions` lists the action for the caller,
 * and never because another action ran (as an action-sourced `stat`). Every
 * number is the action's own: nothing is added up here.
 */
import {
  type ReportAnswer,
  type ReportField,
  type ReportView,
  readReport,
  reportGroups,
  reportNumber,
  resolveInput,
  type SchemaField,
  type ViewScope,
} from '@zveltio/sdk/view';
import type { FormField } from '@zveltio/sdk/studio';
import SchemaForm from './SchemaForm.svelte';
import { cellText, isBlank } from './labels.js';
import { i18n, localToday, m, toast } from './host.js';
import {
  actionInputFields,
  actionInputLabel,
  findAction,
  formPayload,
  runAction,
  runnableActions,
  schemaOf,
  toFormField,
  type ViewHost,
  withChoiceLabels,
} from './engine.js';
import { reportSheets, saveWorkbook } from './report-file.js';
import ViewPicker from './ViewPicker.svelte';
import ViewValue from './ViewValue.svelte';

interface Props {
  view: ReportView;
  host: ViewHost;
  scope: ViewScope;
}
const { view, host, scope }: Props = $props();

const uid = $props.id();
let inputs = $state<FormField[]>([]);
let values = $state<Record<string, unknown>>({});
/** Whether the caller may run the action; `null` until the engine has said. */
let allowed = $state<boolean | null>(null);
/** The collection field a column stands for, by collection and name. */
let known = $state<Map<string, SchemaField>>(new Map());
let answer = $state<ReportAnswer | null>(null);
let error = $state<string | null>(null);
let running = $state(false);

const missing = $derived(inputs.some((f) => f.required && isBlank(values[f.name])));
const groups = $derived(answer ? reportGroups(answer.rows, view.groupBy) : []);
const head = $derived(view.columns.find((c) => c.field === view.groupBy));
const columns = $derived(view.columns.filter((c) => c.field !== view.groupBy));

const field = (c: ReportField) =>
  c.collection ? known.get(`${c.collection}.${c.field}`) : undefined;
const label = (c: ReportField) => host.t(c.label) || actionInputLabel({ name: c.field }, host.t);
const heading = (c: ReportField) => {
  const f = field(c);
  return c.label || !f ? label(c) : (toFormField(f).label ?? label(c));
};
const numeric = (c: ReportField) => c.format !== undefined && c.format !== 'date';

let seq = 0;
async function show(bound: Record<string, unknown>) {
  const mine = ++seq;
  running = true;
  try {
    const result = await runAction(host.ext, view.action, {
      ...bound,
      ...formPayload(values, inputs),
    });
    if (mine !== seq) return;
    answer = readReport(result);
    error = answer ? null : m['ext.loadFailed']();
  } catch (e) {
    if (mine !== seq) return;
    answer = null;
    error = (e as Error).message || m['ext.loadFailed']();
  } finally {
    if (mine === seq) running = false;
  }
}

/** As text, so a scope that moves without changing the input runs nothing again. */
const bound = $derived(JSON.stringify(resolveInput(view.input, scope)));

let ready = 0;
$effect(() => {
  const input = JSON.parse(bound) as Record<string, unknown> | null;
  const { ext, t } = host;
  const { action, prompt = [], pick, columns: cols, summary = [] } = view;
  const mine = ++ready;
  seq++; // an answer still on its way is for the input before
  answer = null;
  error = null;
  running = false;
  if (!input) return;
  (async () => {
    const collections = [...new Set([...cols, ...summary].flatMap((c) => c.collection ?? []))];
    const [actions, schemas] = await Promise.all([
      runnableActions(),
      Promise.all(collections.map(async (c) => [c, await schemaOf(c)] as const)),
    ]);
    const found = findAction(actions, ext, action);
    const declared = await withChoiceLabels(
      actionInputFields(found?.input).filter((f) => prompt.includes(f.name)),
    );
    if (mine !== ready) return;
    known = new Map(schemas.flatMap(([c, fs]) => fs.map((f) => [`${c}.${f.name}`, f] as const)));
    inputs = prompt.map((name) => {
      const f = declared.find((d) => d.name === name) ?? { name, type: 'text' };
      const to = pick && Object.hasOwn(pick, name) ? pick[name] : undefined;
      return toFormField(f, actionInputLabel(f, t), to);
    });
    allowed = found !== undefined;
    if (allowed && !missing) await show(input);
  })().catch((e: Error) => {
    if (mine === ready) error = e.message || m['ext.loadFailed']();
  });
});

let saving = $state(false);
async function save(shown: ReportAnswer) {
  saving = true;
  try {
    const named = (cs: readonly ReportField[]) =>
      cs.map((column) => ({ column, title: heading(column), field: field(column) }));
    const title = host.t(view.title) || m['view.report']();
    const names = { report: title, totals: m['view.reportTotals']() };
    const sheets = reportSheets(
      shown,
      named(view.columns),
      named(view.summary ?? []),
      names,
      i18n.locale,
    );
    await saveWorkbook(sheets, title, localToday());
  } catch (e) {
    toast.error((e as Error).message || m['common.failed']());
  } finally {
    saving = false;
  }
}

function submit(e: SubmitEvent) {
  e.preventDefault();
  const input = JSON.parse(bound) as Record<string, unknown> | null;
  if (input && !missing) void show(input);
}
</script>

{#snippet value(c: ReportField, v: unknown)}
  {const n = $derived(reportNumber(v, c.format, i18n.locale))}
  {#if n !== null}{n}
  {:else if c.format === 'date' && !isBlank(v)}{cellText({ type: 'date' }, v, i18n.locale)}
  {:else}<ViewValue value={v} hint={null} type={field(c)?.type} field={field(c)} />{/if}
{/snippet}

<div data-testid="view-report">
  {#if allowed === false}
    <p class="text-sm text-base-content/60">{m['view.reportDenied']()}</p>
  {:else}
    {#if inputs.length}
      <form class="flex flex-wrap items-end gap-3 mb-4" onsubmit={submit}>
        {#each inputs as f (f.name)}
          {#if f.pick}
            <div class="form-control">
              <label class="label" for={`${uid}:${f.name}`}><span class="label-text">{f.label}</span></label>
              <ViewPicker id={`${uid}:${f.name}`} collection={String(f.pick)} value={values[f.name]} among={view.among?.[f.name]} {scope} onchange={(v) => (values[f.name] = v)} />
            </div>
          {:else}
            <!-- One form per input, so they stand in a row. -->
            <SchemaForm formId={`${uid}:report`} schema={{ id: `${uid}:report`, fields: [f] }} bind:values />
          {/if}
        {/each}
        <button type="submit" class="btn btn-primary btn-sm" disabled={missing || running}>{m['view.showReport']()}</button>
      </form>
    {/if}

    {#if error}
      <div class="alert alert-error text-sm" role="alert">{error}</div>
    {:else if running && !answer}
      <span class="loading loading-spinner loading-sm" aria-label={m['common.loading']()}></span>
    {:else if answer}
      {#if view.summary?.length}
        <dl class="flex flex-wrap gap-x-8 gap-y-2 mb-4" data-testid="view-report-summary">
          {#each view.summary as c (c.field)}
            <div>
              <dt class="text-xs text-base-content/60">{heading(c)}</dt>
              <dd class="font-semibold tabular-nums">{@render value(c, answer.totals[c.field])}</dd>
            </div>
          {/each}
        </dl>
      {/if}
      {#if answer.rows.length === 0}
        <p class="text-sm text-base-content/60">{m['common.noResults']()}</p>
      {:else}
        {const shown = $derived(answer)}
        <div class="flex justify-end mb-2">
          <button type="button" class="btn btn-ghost btn-sm" disabled={saving || running} onclick={() => save(shown)}>{m['view.saveExcel']()}</button>
        </div>
        <div class="overflow-x-auto" {@attach scrollable}>
          <table class="table table-sm">
            <thead>
              <tr>
                {#each columns as c (c.field)}<th scope="col" class={{ 'text-right': numeric(c) }}>{heading(c)}</th>{/each}
              </tr>
            </thead>
            {#each groups as g, i (i)}
              <tbody>
                {#if head}
                  <tr class="bg-base-200">
                    <th scope="rowgroup" colspan={columns.length}>{@render value(head, g.value)}</th>
                  </tr>
                {/if}
                {#each g.rows as row, r (r)}
                  <tr>
                    {#each columns as c (c.field)}
                      <td class={{ 'text-right tabular-nums': numeric(c) }}>{@render value(c, row[c.field])}</td>
                    {/each}
                  </tr>
                {/each}
              </tbody>
            {/each}
          </table>
        </div>
      {/if}
    {/if}
  {/if}
</div>
