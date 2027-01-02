/**
 * What every front end does the same way to draw a `chart` (ADR 0051): the one
 * aggregate call it makes, the order and the number of its categories, and the
 * geometry of its marks. Plain numbers and SVG paths: a renderer adds colours,
 * words and events.
 */
import type { ChartValue, ChartView } from './types.generated.js';

/** The aggregate route's answer (ADR 0050). */
export interface ChartAnswer {
  data: { group: Record<string, unknown>; values: Record<string, number | string | null> }[];
  truncated: boolean;
}

/** The most categories drawn apart: past it, bars and slices stop being read one by one. */
const MOST = { bar: 12, pie: 6 } as const;
/** The aggregate route's largest answer. */
const GROUPS = 500;

/** The aggregate route's name of a value: `count`, `sum:amount`. */
export const chartFn = (v: ChartValue): string =>
  v.field ? `${v.aggregate}:${v.field}` : v.aggregate;

/** The one aggregate call of a chart; the renderer adds its `filter`. */
export function chartQuery(view: ChartView): {
  fn: string[];
  groupBy: string[];
  bucket?: string;
  limit: number;
} {
  return {
    fn: view.values.map(chartFn),
    groupBy: [view.groupBy],
    ...(view.bucket ? { bucket: `${view.groupBy}:${view.bucket}` } : {}),
    limit: GROUPS,
  };
}

export interface ChartCategory {
  /** The group's value; on a time axis the first day of the period, `YYYY-MM-DD`. */
  key: unknown;
  /** One number per `values` entry, in order; `null` is no number, not zero. */
  values: (number | null)[];
  /** The categories this one adds up, when it stands for the small ones. */
  rest?: number;
  /** Its place among the eight colours of a palette; `null` is the neutral one. */
  color: number | null;
}

export interface ChartData {
  /** What it is drawn as: a pie of parts that make no whole is drawn as bars. */
  present: ChartView['present'];
  /** The categories drawn, in order. */
  drawn: ChartCategory[];
  /** Every category answered, for the table. */
  rows: ChartCategory[];
  /** Categories in `rows` that no mark stands for. */
  hidden: number;
  /** The engine had more groups than it answers. */
  truncated: boolean;
}

export interface ChartReading {
  /** The type of the `groupBy` field: a `date` is its own day in every zone. */
  type?: string;
  /** The declared choices of the `groupBy` field: their order, and a colour each. */
  choices?: readonly unknown[];
  /** The organization's zone: the engine cuts instants in it. */
  timezone?: string;
}

/** The day a period starts on, `YYYY-MM-DD`; `null` for no date. */
function periodDay(value: unknown, { type, timezone }: ChartReading): string | null {
  if (value === null || value === undefined) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return String(value);
  const at = new Date(String(value));
  if (Number.isNaN(at.getTime())) return null;
  if (type === 'date') return at.toISOString().slice(0, 10);
  const write = (timeZone?: string) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(at);
  try {
    return write(timezone || undefined);
  } catch {
    return write();
  }
}

/** The first day of the period after the one that starts on `day`. */
function nextPeriod(day: string, unit: NonNullable<ChartView['bucket']>): string {
  const d = new Date(`${day}T00:00:00Z`);
  if (unit === 'day') d.setUTCDate(d.getUTCDate() + 1);
  else if (unit === 'week') d.setUTCDate(d.getUTCDate() + 7);
  else if (unit === 'month') d.setUTCMonth(d.getUTCMonth() + 1);
  else d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d.toISOString().slice(0, 10);
}

const adds = (v: ChartValue) => v.aggregate === 'count' || v.aggregate === 'sum';

/** Every period between the first and the last, the empty ones too: a gap is part of the story. */
function withGaps(rows: ChartCategory[], view: ChartView): ChartCategory[] {
  const out: ChartCategory[] = [];
  for (const row of rows) {
    const last = out.at(-1);
    let day = last && nextPeriod(String(last.key), view.bucket ?? 'day');
    while (day && day < String(row.key)) {
      // A gap of years cut by day is left as it is, rather than drawn as thousands of zeros.
      if (out.length >= GROUPS * 2) return rows;
      // Nothing happened: none counted, nothing added up, but no average.
      out.push({ key: day, values: view.values.map((v) => (adds(v) ? 0 : null)), color: 0 });
      day = nextPeriod(day, view.bucket ?? 'day');
    }
    out.push(row);
  }
  return out;
}

const number = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** The answer as a chart reads it. */
export function chartData(
  view: ChartView,
  answer: ChartAnswer,
  reading: ChartReading = {},
): ChartData {
  const all: ChartCategory[] = answer.data.map((d) => ({
    key: view.bucket ? periodDay(d.group[view.groupBy], reading) : (d.group[view.groupBy] ?? null),
    values: view.values.map((v) => number(d.values[chartFn(v)])),
    color: 0,
  }));
  const { truncated } = answer;
  if (view.bucket) {
    const dated = withGaps(
      all.filter((r) => r.key !== null),
      view,
    );
    const undated = all.filter((r) => r.key === null);
    return {
      present: view.present,
      drawn: dated,
      rows: [...dated, ...undated],
      hidden: undated.length,
      truncated,
    };
  }

  const size = (r: ChartCategory) => r.values[0] ?? Number.NEGATIVE_INFINITY;
  const place = new Map((reading.choices ?? []).map((c, i) => [String(c), i]));
  const at = (r: ChartCategory) =>
    r.key === null ? Number.POSITIVE_INFINITY : (place.get(String(r.key)) ?? place.size);
  const ranked = view.present === 'bar' || view.present === 'pie';
  const order = (a: ChartCategory, b: ChartCategory) =>
    (place.size ? at(a) - at(b) : 0) || (ranked ? size(b) - size(a) : 0);
  const rows = [...all].sort(order);

  const whole = rows.every((r) => (r.values[0] ?? 0) >= 0) && rows.some((r) => size(r) > 0);
  const present =
    view.present === 'pie' && !(whole && view.values.every(adds)) ? 'bar' : view.present;
  const most = present === 'bar' || present === 'pie' ? MOST[present] : GROUPS;
  let drawn = rows;
  let hidden = 0;
  if (rows.length > most) {
    const largest = new Set([...rows].sort((a, b) => size(b) - size(a)).slice(0, most - 1));
    drawn = rows.filter((r) => largest.has(r));
    const small = rows.filter((r) => !largest.has(r));
    // Counts and sums add up to one more; an average of averages would be a wrong number.
    if (view.values.every(adds)) {
      drawn.push({
        key: null,
        values: view.values.map((_, i) => small.reduce((n, r) => n + (r.values[i] ?? 0), 0)),
        rest: small.length,
        color: null,
      });
    } else hidden = small.length;
  }
  // A choice keeps its colour when the others change; without choices, the order gives it.
  let undeclared = place.size;
  drawn = drawn.map((r, i) => {
    if (r.rest !== undefined || r.key === null) return { ...r, color: null };
    const color = place.size ? (place.get(String(r.key)) ?? undeclared++) : i;
    return { ...r, color: color < 8 ? color : null };
  });
  return { present, drawn, rows, hidden, truncated };
}

/** A period's name on the axis, in the reader's language. */
export function chartPeriod(
  day: unknown,
  bucket: NonNullable<ChartView['bucket']>,
  locale?: string,
): string {
  const at = new Date(`${String(day)}T00:00:00Z`);
  if (Number.isNaN(at.getTime())) return String(day ?? '');
  const parts: Intl.DateTimeFormatOptions =
    bucket === 'year'
      ? { year: 'numeric' }
      : bucket === 'month'
        ? { year: 'numeric', month: 'short' }
        : { year: 'numeric', month: 'short', day: 'numeric' };
  return new Intl.DateTimeFormat(locale, { ...parts, timeZone: 'UTC' }).format(at);
}

/** A chart's number as text; `short` for an axis (`20K`). */
export function chartNumber(
  value: number | null,
  format: ChartView['format'],
  locale?: string,
  short = false,
): string {
  if (value === null) return '—';
  const options: Intl.NumberFormatOptions =
    short && Math.abs(value) >= 10_000
      ? { notation: 'compact', maximumFractionDigits: 1 }
      : format === 'money' && !short
        ? { minimumFractionDigits: 2, maximumFractionDigits: 2 }
        : { maximumFractionDigits: 2 };
  return new Intl.NumberFormat(locale, options).format(value);
}

// ─── Geometry ───────────────────────────────────────────────────────────────

export interface ChartLayout {
  width: number;
  height: number;
  /** Bars that grow to the right, a category per line: names of any length are read. */
  sideways: boolean;
  plot: { x0: number; y0: number; x1: number; y1: number };
  /** Where zero is on the axis of the values. */
  zero: number;
  ticks: { value: number; at: number }[];
  bars: { category: number; series: number; d: string; end: number; middle: number }[];
  lines: {
    series: number;
    d: string;
    /** The wash under an `area`. */
    fill?: string;
    points: { category: number; x: number; y: number }[];
  }[];
  slices: { category: number; share: number; d: string }[];
  /** The categories named on the axis: those with room. */
  names: { category: number; x: number; y: number }[];
  /** The whole strip of each category: what a pointer hits. */
  bands: { category: number; x: number; y: number; width: number; height: number }[];
}

/** Round steps from the smallest to the largest value, zero always among them. */
function scale(values: number[], steps: number): { min: number; max: number; ticks: number[] } {
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  const span = high - low || 1;
  const raw = span / steps;
  const ten = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 5, 10].find((k) => k * ten >= raw) ?? 10) * ten;
  const first = Math.floor(low / step + 1e-9);
  const last = Math.max(Math.ceil(high / step - 1e-9), first + 1);
  const ticks = Array.from({ length: last - first + 1 }, (_, i) =>
    Number(((first + i) * step).toPrecision(12)),
  );
  return { min: ticks[0] as number, max: ticks.at(-1) as number, ticks };
}

const r1 = (n: number) => Math.round(n * 10) / 10;

/** A bar square on the baseline and rounded at the value. */
function bar(from: number, to: number, side: number, thick: number, sideways: boolean): string {
  const long = Math.abs(to - from);
  const r = Math.min(4, long, thick / 2);
  const dir = to >= from ? 1 : -1;
  // `a` runs along the value, `b` across it.
  const p = (a: number, b: number) => (sideways ? `${r1(a)} ${r1(b)}` : `${r1(b)} ${r1(a)}`);
  const far = side + thick;
  return [
    `M${p(from, side)}`,
    `L${p(to - dir * r, side)}`,
    `Q${p(to, side)} ${p(to, side + r)}`,
    `L${p(to, far - r)}`,
    `Q${p(to, far)} ${p(to - dir * r, far)}`,
    `L${p(from, far)}Z`,
  ].join('');
}

const BAR = 18;
const GAP = 2;
/** What a name takes on the axis under the plot. */
const NAME = 76;

/** Where every mark of the chart goes in a box `width` pixels wide; the height follows. */
export function chartLayout(data: ChartData, width: number): ChartLayout {
  const { drawn, present } = data;
  const series = drawn[0]?.values.length ?? 0;
  const numbers = drawn.flatMap((c) => c.values.filter((v): v is number => v !== null));
  const base = { bars: [], lines: [], slices: [], names: [], bands: [] } as Pick<
    ChartLayout,
    'bars' | 'lines' | 'slices' | 'names' | 'bands'
  >;

  if (present === 'pie') {
    const side = Math.min(200, width);
    const c = side / 2;
    const total = drawn.reduce((n, x) => n + (x.values[0] ?? 0), 0);
    const on = (turn: number, r: number) => {
      const a = turn * 2 * Math.PI - Math.PI / 2;
      return `${r1(c + r * Math.cos(a))} ${r1(c + r * Math.sin(a))}`;
    };
    let turn = 0;
    drawn.forEach((x, category) => {
      const share = total ? (x.values[0] ?? 0) / total : 0;
      if (share <= 0) return;
      const [a, b, mid] = [turn, turn + share, turn + share / 2];
      turn = b;
      // Two arcs each way: one arc cannot be a whole circle.
      const arc = (r: number, stops: number[], sweep: number) =>
        stops.map((s) => `A${r1(r)} ${r1(r)} 0 0 ${sweep} ${on(s, r)}`).join('');
      const inner = c * 0.6;
      const d = `M${on(a, c)}${arc(c, [mid, b], 1)}L${on(b, inner)}${arc(inner, [mid, a], 0)}Z`;
      base.slices.push({ category, share, d });
    });
    const plot = { x0: 0, y0: 0, x1: side, y1: side };
    return { ...base, width: side, height: side, sideways: false, plot, zero: 0, ticks: [] };
  }

  // Time runs to the right; named categories are listed down.
  const time = drawn.length > 0 && drawn.every((c) => /^\d{4}-\d{2}-\d{2}$/.test(String(c.key)));
  const sideways = present === 'bar' && !time;
  // One series of bars has its number at the end of each, so it needs no axis and no round one.
  const alone = sideways && series === 1;
  const steps = scale(numbers, sideways ? Math.max(2, Math.floor(width / 140)) : 4);
  const { ticks } = steps;
  const min = alone ? Math.min(0, ...numbers) : steps.min;
  const max = alone ? Math.max(0, ...numbers) || 1 : steps.max;

  if (sideways) {
    const x0 = Math.min(180, Math.round(width * 0.35));
    const x1 = Math.max(x0 + 40, width - (alone ? 84 : 24));
    const row = series * (BAR + GAP) + 10;
    const y1 = drawn.length * row;
    const x = (v: number) => x0 + ((v - min) / (max - min)) * (x1 - x0);
    drawn.forEach((c, category) => {
      const top = category * row;
      base.bands.push({ category, x: 0, y: top, width, height: row });
      base.names.push({ category, x: x0 - 8, y: top + row / 2 });
      c.values.forEach((v, s) => {
        if (v === null) return;
        const side = top + 5 + s * (BAR + GAP);
        const d = bar(x(0), x(v), side, BAR, true);
        base.bars.push({ category, series: s, d, end: x(Math.max(v, 0)), middle: side + BAR / 2 });
      });
    });
    return {
      ...base,
      width,
      height: y1 + (alone ? 0 : 24),
      sideways,
      plot: { x0, y0: 0, x1, y1 },
      zero: x(0),
      ticks: alone ? [] : ticks.map((value) => ({ value, at: x(value) })),
    };
  }

  const height = 240;
  const plot = { x0: 52, y0: 10, x1: Math.max(92, width - 16), y1: height - 28 };
  const y = (v: number) => plot.y1 - ((v - min) / (max - min)) * (plot.y1 - plot.y0);
  const band = (plot.x1 - plot.x0) / Math.max(1, drawn.length);
  const mid = (i: number) => plot.x0 + band * (i + 0.5);
  const every = Math.max(1, Math.ceil(NAME / band));
  drawn.forEach((_, category) => {
    base.bands.push({
      category,
      x: plot.x0 + band * category,
      y: 0,
      width: band,
      height: plot.y1,
    });
    // Counted from the last: the newest period always has its name.
    if ((drawn.length - 1 - category) % every === 0) {
      const edge = Math.min(NAME / 2, (plot.x1 - plot.x0) / 2);
      const x = Math.min(Math.max(mid(category), edge), width - edge);
      base.names.push({ category, x, y: plot.y1 + 18 });
    }
  });
  if (present === 'bar') {
    const gap = band > 8 * series ? GAP : 0;
    const thick = Math.max(1, Math.min(24, (band * 0.75) / series - gap));
    const group = series * (thick + gap) - gap;
    drawn.forEach((c, category) =>
      c.values.forEach((v, s) => {
        if (v === null) return;
        const side = mid(category) - group / 2 + s * (thick + gap);
        const d = bar(y(0), y(v), side, thick, false);
        base.bars.push({ category, series: s, d, end: y(v), middle: side + thick / 2 });
      }),
    );
  } else {
    for (let s = 0; s < series; s++) {
      // A missing number breaks the line: it is not a zero, and nothing is guessed across it.
      const runs: { category: number; x: number; y: number }[][] = [[]];
      drawn.forEach((c, category) => {
        const v = c.values[s];
        if (v === null || v === undefined) runs.push([]);
        else runs.at(-1)?.push({ category, x: r1(mid(category)), y: r1(y(v)) });
      });
      const drawnRuns = runs.filter((r) => r.length > 0);
      const path = (r: { x: number; y: number }[]) =>
        `M${r.map((p) => `${p.x} ${p.y}`).join('L')}${r.length === 1 ? 'h0' : ''}`;
      base.lines.push({
        series: s,
        d: drawnRuns.map(path).join(''),
        ...(present === 'area'
          ? {
              fill: drawnRuns
                .map((r) => `${path(r)}L${r.at(-1)?.x} ${r1(y(0))}L${r[0]?.x} ${r1(y(0))}Z`)
                .join(''),
            }
          : {}),
        points: drawnRuns.flat(),
      });
    }
  }
  return {
    ...base,
    width,
    height,
    sideways,
    plot,
    zero: y(0),
    ticks: ticks.map((value) => ({ value, at: y(value) })),
  };
}
