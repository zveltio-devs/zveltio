<script lang="ts">
/**
 * `chart` (ADR 0051): a collection's numbers by category or over time, from one
 * call of the aggregate route (ADR 0050), so they are what the caller's own rows
 * give. The order, the folding and the geometry are the SDK's, the same in every
 * front end; here are the colours, the words, the pointer and the table.
 */
import {
  type ChartAnswer,
  type ChartCategory,
  type ChartValue,
  type ChartView,
  chartData,
  chartLayout,
  chartNumber,
  chartPeriod,
  chartQuery,
  type SchemaField,
  type ViewScope,
} from '@zveltio/sdk/view';
import { dataApi, formatSettings, i18n, m } from './host.js';
import {
  choicesOf,
  listParams,
  readableCollections,
  recordLabels,
  relatedOf,
  type ReadableCollection,
  type ViewHost,
} from './engine.js';
import { cellText, collectionLabel, fieldLabel, type CollectionField } from './labels.js';

interface Props {
  view: ChartView;
  host: ViewHost;
  scope: ViewScope;
}
const { view, host, scope }: Props = $props();

let answer = $state.raw<ChartAnswer | null>(null);
let collection = $state.raw<ReadableCollection | undefined>();
let names = $state.raw(new Map<string, string>());
let error = $state<string | null>(null);
let loading = $state(false);
let width = $state(0);
let over = $state<number | null>(null);
let tableOpen = $state(false);

const query = $derived.by(() => {
  const q = listParams({ filter: view.filter }, scope, { page: 1, limit: 1 });
  if (!q) return null;
  const { fn, groupBy, bucket, limit } = chartQuery(view);
  return JSON.stringify({
    fn: fn.join(','),
    group_by: groupBy.join(','),
    ...(bucket ? { bucket } : {}),
    ...(q.filter ? { filter: q.filter } : {}),
    limit,
  });
});

let seq = 0;
$effect(() => {
  void host.version;
  const from = view.collection;
  const by = view.groupBy;
  if (!query) return;
  const mine = ++seq;
  loading = true;
  Promise.all([readableCollections(), dataApi.aggregate(from, JSON.parse(query))])
    .then(async ([all, got]) => {
      const c = all.get(from);
      const target = relatedOf(c?.fields.find((f) => f.name === by));
      const ids = target
        ? got.data.flatMap((d) => (d.group[by] == null ? [] : [String(d.group[by])]))
        : [];
      // A record the caller may not read stays its id, as in a list.
      const found =
        target && ids.length ? await recordLabels(target, ids).catch(() => new Map()) : new Map();
      if (mine !== seq) return;
      collection = c;
      names = found;
      answer = got;
      over = null;
      error = null;
    })
    .catch((e: Error) => {
      if (mine === seq) error = e.message || m['ext.loadFailed']();
    })
    .finally(() => {
      if (mine === seq) loading = false;
    });
});

const fieldOf = (name: string): SchemaField =>
  collection?.fields.find((f) => f.name === name) ?? { name, type: 'text' };
const by = $derived(fieldOf(view.groupBy));
const choices = $derived(choicesOf(by));
const data = $derived(
  answer &&
    chartData(view, answer, {
      type: by.type,
      choices: choices.map((c) => c.value),
      timezone: formatSettings().timezone,
    }),
);
const layout = $derived(data && width > 0 ? chartLayout(data, width) : null);

const locale = $derived(i18n.locale);
function categoryName(c: ChartCategory): string {
  if (c.rest !== undefined) return m['view.chart.other']({ count: c.rest });
  if (c.key === null) return m['view.none']();
  if (view.bucket) return chartPeriod(c.key, view.bucket, locale);
  return (
    names.get(String(c.key)) ??
    choices.find((x) => x.value === String(c.key))?.label ??
    (cellText(by, c.key, locale) || String(c.key))
  );
}
function seriesName(v: ChartValue): string {
  if (v.label) return host.t(v.label);
  const field = v.field ? fieldLabel(fieldOf(v.field) as CollectionField, locale) : '';
  if (v.aggregate === 'avg') return m['view.chart.avg']({ field });
  if (v.aggregate === 'min') return m['view.chart.min']({ field });
  if (v.aggregate === 'max') return m['view.chart.max']({ field });
  return field || collectionLabel(collection ?? { name: view.collection }, locale);
}
const numberText = (v: number | null, i: number, short = false) =>
  // A count is no money, whatever the chart's other numbers are.
  chartNumber(v, view.values[i]?.aggregate === 'count' ? 'number' : view.format, locale, short);
const percent = $derived(
  new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }),
);

/** What fits before the bars; the whole name is in the tooltip and the table. */
const fit = (text: string, room: number) => {
  const most = Math.max(4, Math.floor(room / 6.5));
  return text.length > most ? `${text.slice(0, most - 1)}…` : text;
};
const ink = (slot: number | null) =>
  slot === null ? 'var(--zv-chart-rest)' : `var(--zv-chart-${(slot % 8) + 1})`;
const summary = $derived(
  `${view.title ? `${host.t(view.title)}: ` : ''}${view.values.map(seriesName).join(', ')}`,
);
const hint = $derived.by(() => {
  const c = over === null ? undefined : data?.drawn[over];
  const at = over === null ? undefined : layout?.bands.find((b) => b.category === over);
  if (!c || !at) return null;
  // On the side of the category that has room.
  const x = at.x + at.width / 2;
  return layout?.sideways
    ? { c, style: `top:${at.y + at.height}px;left:${layout.plot.x0}px` }
    : x > width / 2
      ? { c, style: `top:0;right:${Math.max(0, width - x + 12)}px` }
      : { c, style: `top:0;left:${x + 12}px` };
});
</script>

<div
  class={['zv-chart bg-base-100 border border-base-200 rounded-box p-4', { 'opacity-60': loading && answer }]}
  data-testid="view-chart"
  data-present={data?.present}
  aria-busy={loading}
>
  {#if error}
    <p class="text-error text-sm" role="alert">{error}</p>
  {:else if !data}
    <div class="skeleton h-48 w-full" aria-label={m['common.loading']()}></div>
  {:else if data.rows.length === 0}
    <p class="text-sm text-base-content/65 py-8 text-center">{m['common.noResults']()}</p>
  {:else}
    {#if view.values.length > 1}
      <ul class="flex flex-wrap gap-x-4 gap-y-1 mb-3 text-xs text-base-content/70">
        {#each view.values as v, i (i)}
          <li class="flex items-center gap-1.5">
            <span class="size-2.5 rounded-sm" style={`background:${ink(i)}`}></span>{seriesName(v)}
          </li>
        {/each}
      </ul>
    {/if}

    <div class={{ 'flex flex-wrap items-center gap-6': data.present === 'pie' }}>
      <div
        class={['relative', data.present === 'pie' ? 'w-44 shrink-0' : 'w-full']}
        bind:clientWidth={width}
        onpointerleave={() => (over = null)}
        role="presentation"
      >
        {#if layout}
          <svg width={layout.width} height={layout.height} role="img" aria-label={summary} class="block">
            {#each layout.ticks as t (t.value)}
              {#if layout.sideways}
                <line class="grid-line" x1={t.at} x2={t.at} y1={layout.plot.y0} y2={layout.plot.y1} />
                <text class="tick" x={t.at} y={layout.plot.y1 + 16} text-anchor="middle">{numberText(t.value, 0, true)}</text>
              {:else}
                <line class="grid-line" x1={layout.plot.x0} x2={layout.plot.x1} y1={t.at} y2={t.at} />
                <text class="tick" x={layout.plot.x0 - 8} y={t.at + 4} text-anchor="end">{numberText(t.value, 0, true)}</text>
              {/if}
            {/each}

            {#each layout.bars as b (`${b.category}-${b.series}`)}
              <path d={b.d} fill={ink(b.series)} opacity={over === null || over === b.category ? 1 : 0.55} />
              {#if layout.sideways && view.values.length === 1}
                <text class="value" x={b.end + 6} y={b.middle + 4}>{numberText(data.drawn[b.category].values[0], 0, true)}</text>
              {/if}
            {/each}
            {#if layout.bars.length}
              {#if layout.sideways}
                <line class="axis" x1={layout.zero} x2={layout.zero} y1={layout.plot.y0} y2={layout.plot.y1} />
              {:else}
                <line class="axis" x1={layout.plot.x0} x2={layout.plot.x1} y1={layout.zero} y2={layout.zero} />
              {/if}
            {/if}

            {#each layout.lines as l (l.series)}
              {const end = $derived(l.points.at(-1))}
              {#if l.fill}<path d={l.fill} fill={ink(l.series)} opacity="0.12" />{/if}
              <path d={l.d} fill="none" stroke={ink(l.series)} stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
              {#each l.points as p (p.category)}
                {#if p.category === over || p === end}
                  <circle class="dot" cx={p.x} cy={p.y} r="5" fill={ink(l.series)} />
                {/if}
              {/each}
            {/each}
            {#if over !== null && layout.lines.length}
              {const at = $derived(layout.bands[over])}
              <line class="axis" x1={at.x + at.width / 2} x2={at.x + at.width / 2} y1={layout.plot.y0} y2={layout.plot.y1} />
            {/if}

            {#each layout.slices as s (s.category)}
              <path
                class="slice"
                d={s.d}
                fill={ink(data.drawn[s.category].color)}
                opacity={over === null || over === s.category ? 1 : 0.55}
                onpointerenter={() => (over = s.category)}
                role="presentation"
              />
            {/each}

            {#each layout.names as n (n.category)}
              {const name = $derived(categoryName(data.drawn[n.category]))}
              {#if layout.sideways}
                <text class="name" x={n.x} y={n.y + 4} text-anchor="end">{fit(name, n.x)}</text>
              {:else}
                <text class="tick" x={n.x} y={n.y} text-anchor="middle">{fit(name, 90)}</text>
              {/if}
            {/each}

            {#each layout.bands as b (b.category)}
              <rect
                x={b.x}
                y={b.y}
                width={b.width}
                height={b.height}
                fill="transparent"
                onpointerenter={() => (over = b.category)}
                role="presentation"
              />
            {/each}
          </svg>
          {#if hint}
            <div class="hint bg-base-100 border border-base-300 rounded-box shadow-md" style={hint.style} data-testid="view-chart-hint">
              <p class="font-medium">{categoryName(hint.c)}</p>
              {#each view.values as v, i (i)}
                <p class="flex items-center gap-1.5">
                  <span class="size-2 rounded-sm" style={`background:${ink(i)}`}></span>
                  <span class="text-base-content/70">{seriesName(v)}</span>
                  <span class="ml-auto pl-3 tabular-nums">{numberText(hint.c.values[i], i)}</span>
                </p>
              {/each}
            </div>
          {/if}
        {/if}
      </div>

      {#if data.present === 'pie' && layout}
        <ul class="text-sm space-y-1 min-w-0">
          {#each data.drawn as c, i (i)}
            <li class={['flex items-center gap-2', { 'font-medium': over === i }]}>
              <span class="size-2.5 rounded-sm shrink-0" style={`background:${ink(c.color)}`}></span>
              <span class="truncate">{categoryName(c)}</span>
              <span class="ml-auto pl-3 tabular-nums text-base-content/70">
                {percent.format(layout.slices.find((s) => s.category === i)?.share ?? 0)}
              </span>
            </li>
          {/each}
        </ul>
      {/if}
    </div>

    {#if data.hidden}
      <p class="text-xs text-base-content/65 mt-2">{m['view.chart.hidden']({ count: data.hidden })}</p>
    {/if}
    {#if data.truncated}
      <p class="text-xs text-warning mt-2" role="note">{m['view.chart.truncated']({ count: answer?.data.length ?? 0 })}</p>
    {/if}

    <details class="mt-2 text-sm" bind:open={tableOpen}>
      <summary class="cursor-pointer text-xs text-base-content/65">{m['view.chart.table']()}</summary>
      {#if tableOpen}
        <div class="overflow-auto max-h-72 mt-2">
          <table class="table table-xs">
            <thead>
              <tr>
                <th>{fieldLabel(by as CollectionField, locale)}</th>
                {#each view.values as v, i (i)}<th class="text-right">{seriesName(v)}</th>{/each}
              </tr>
            </thead>
            <tbody>
              {#each data.rows as c, i (i)}
                <tr>
                  <td>{categoryName(c)}</td>
                  {#each c.values as v, s (s)}<td class="text-right tabular-nums">{numberText(v, s)}</td>{/each}
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </details>
  {/if}
</div>

<style>
/* Eight colours told apart by colour-blind readers in this order, a step for each mode. */
.zv-chart {
  --zv-chart-1: light-dark(#257de0, #338ced);
  --zv-chart-2: light-dark(#f47230, #e76624);
  --zv-chart-3: light-dark(#00b894, #00a888);
  --zv-chart-4: light-dark(#f2a600, #d28e05);
  --zv-chart-5: light-dark(#ee7fac, #e24d8b);
  --zv-chart-6: light-dark(#008a17, #0aac23);
  --zv-chart-7: light-dark(#6a4ce2, #9887ef);
  --zv-chart-8: light-dark(#ec4647, #eb6263);
  --zv-chart-rest: color-mix(in oklab, var(--color-base-content) 40%, var(--color-base-100));
}
.grid-line {
  stroke: color-mix(in oklab, var(--color-base-content) 10%, transparent);
}
.axis {
  stroke: color-mix(in oklab, var(--color-base-content) 30%, transparent);
}
text {
  font-size: 12px;
  fill: color-mix(in oklab, var(--color-base-content) 70%, transparent);
}
.tick {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.name,
.value {
  fill: var(--color-base-content);
}
.dot,
.slice {
  stroke: var(--color-base-100);
  stroke-width: 2;
}
.hint {
  position: absolute;
  z-index: 10;
  pointer-events: none;
  padding: 0.5rem 0.75rem;
  font-size: 0.75rem;
  min-width: 10rem;
  max-width: 20rem;
}
</style>
