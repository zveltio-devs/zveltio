import { describe, expect, it } from 'bun:test';
import {
  type ChartAnswer,
  type ChartView,
  chartData,
  chartLayout,
  chartNumber,
  chartPeriod,
  chartQuery,
  validateView,
  view,
  viewNameIssues,
} from '../view/index.js';

const byMonth = view.chart({
  collection: 'invoices',
  present: 'line',
  groupBy: 'issued_on',
  bucket: 'month',
  values: [
    { aggregate: 'sum', field: 'total' },
    { aggregate: 'avg', field: 'total' },
  ],
});
const byState = view.chart({
  collection: 'invoices',
  present: 'bar',
  groupBy: 'state',
  values: [{ aggregate: 'count' }],
});
const answer = (key: string, fn: string, rows: [unknown, unknown][]): ChartAnswer => ({
  data: rows.map(([k, v]) => ({ group: { [key]: k }, values: { [fn]: v as number } })),
  truncated: false,
});
const issues = (v: ChartView) => {
  const r = validateView(view.document(v));
  return r.ok ? [] : r.issues.map((i) => i.path);
};

describe('chart (view/2)', () => {
  it('is checked: a field for what is added up, one value in a pie, eight at most', () => {
    expect(issues(byMonth)).toEqual([]);
    expect(issues({ ...byState, values: [] })).toEqual(['/values']);
    expect(issues({ ...byState, values: [{ aggregate: 'sum' }] })).toEqual(['/values/0']);
    expect(
      issues({ ...byState, values: [{ aggregate: 'count' }, { aggregate: 'count' }] }),
    ).toEqual(['/values/1']);
    expect(issues({ ...byMonth, present: 'pie' })).toEqual(['/bucket', '/values/1']);
    const nine = 'abcdefghi'.split('').map((field) => ({ aggregate: 'max' as const, field }));
    expect(issues({ ...byState, values: nine })).toEqual(['/values/8']);
    expect(issues({ ...byState, url: '/x' } as never)).toEqual(['/url']);
  });

  it('names only fields its collection has', () => {
    const names = {
      collections: ['invoices'],
      actions: [],
      fields: new Map([['invoices', ['state', 'total']]]),
    };
    expect(viewNameIssues(byMonth, names).map((i) => i.path)).toEqual(['/groupBy']);
    const wrong = { ...byState, values: [{ aggregate: 'sum' as const, field: 'nope' }] };
    expect(viewNameIssues(wrong, names).map((i) => i.path)).toEqual(['/values/0/field']);
  });

  it('asks one aggregate call', () => {
    expect(chartQuery(byMonth)).toEqual({
      fn: ['sum:total', 'avg:total'],
      groupBy: ['issued_on'],
      bucket: 'issued_on:month',
      limit: 500,
    });
    expect(chartQuery(byState)).toEqual({ fn: ['count'], groupBy: ['state'], limit: 500 });
  });

  it('fills the empty periods: zero added up, no average; what has no date is told, not drawn', () => {
    const data = chartData(
      byMonth,
      {
        truncated: false,
        data: [
          // Midnight in Bucharest: the previous day in UTC.
          {
            group: { issued_on: '2026-09-30T21:00:00.000Z' },
            values: { 'sum:total': '10.5', 'avg:total': 5 },
          },
          {
            group: { issued_on: '2026-12-31T22:00:00.000Z' },
            values: { 'sum:total': 4, 'avg:total': 4 },
          },
          { group: { issued_on: null }, values: { 'sum:total': 1, 'avg:total': 1 } },
        ],
      },
      { type: 'datetime', timezone: 'Europe/Bucharest' },
    );
    expect(data.drawn.map((c) => [c.key, ...c.values])).toEqual([
      ['2026-10-01', 10.5, 5],
      ['2026-11-01', 0, null],
      ['2026-12-01', 0, null],
      ['2027-01-01', 4, 4],
    ]);
    expect(data.hidden).toBe(1);
    expect(data.rows).toHaveLength(5);
    // The missing average breaks the second line in two.
    const lines = chartLayout(data, 600).lines;
    expect(lines.map((l) => l.d.split('M').length - 1)).toEqual([1, 2]);
  });

  it('orders by the declared choices, each keeping its colour; else by size', () => {
    const got = answer('state', 'count', [
      ['paid', 9],
      ['draft', 2],
      ['odd', 5],
    ]);
    const choices = ['draft', 'sent', 'paid'];
    const data = chartData(byState, got, { choices });
    expect(data.drawn.map((c) => [c.key, c.color])).toEqual([
      ['draft', 0],
      ['paid', 2],
      ['odd', 3],
    ]);
    expect(chartData(byState, got).drawn.map((c) => c.key)).toEqual(['paid', 'odd', 'draft']);
  });

  it('adds the small ones up when they can be, and says how many are left out when not', () => {
    const many = Array.from({ length: 20 }, (_, i) => [`c${i}`, 20 - i] as [string, number]);
    const counts = chartData(byState, answer('state', 'count', many));
    expect(counts.drawn).toHaveLength(12);
    expect(counts.drawn.at(-1)).toMatchObject({ rest: 9, values: [45], color: null });
    expect(counts.hidden).toBe(0);
    const avg: ChartView = { ...byState, values: [{ aggregate: 'avg', field: 'total' }] };
    const means = chartData(avg, answer('state', 'avg:total', many));
    expect(means.drawn).toHaveLength(11);
    expect(means.hidden).toBe(9);
  });

  it('draws a pie only of parts that make a whole', () => {
    const pie: ChartView = { ...byState, present: 'pie' };
    const whole = chartData(
      pie,
      answer('state', 'count', [
        ['a', 3],
        ['b', 1],
      ]),
    );
    expect(whole.present).toBe('pie');
    expect(chartLayout(whole, 400).slices.map((s) => s.share)).toEqual([0.75, 0.25]);
    const sum: ChartView = { ...pie, values: [{ aggregate: 'sum', field: 'total' }] };
    expect(
      chartData(
        sum,
        answer('state', 'sum:total', [
          ['a', 3],
          ['b', -1],
        ]),
      ).present,
    ).toBe('bar');
    // One part is the whole circle.
    const one = chartLayout(chartData(pie, answer('state', 'count', [['a', 3]])), 400);
    expect(one.slices[0]?.d).not.toContain('NaN');
  });

  it('keeps every mark inside the box, at any width and with nothing to draw', () => {
    const rows: [string, number][] = [
      ['a', -40],
      ['b', 120],
      ['c', 0],
    ];
    const sum: ChartView = { ...byState, values: [{ aggregate: 'sum', field: 'total' }] };
    for (const width of [240, 900]) {
      const l = chartLayout(chartData(sum, answer('state', 'sum:total', rows)), width);
      expect(l.sideways).toBe(true);
      expect(l.bars).toHaveLength(3);
      for (const n of l.bars.flatMap((b) => b.d.match(/-?\d+(\.\d+)?/g) ?? []).map(Number)) {
        expect(n).toBeGreaterThanOrEqual(0);
        expect(n).toBeLessThanOrEqual(Math.max(width, l.height));
      }
    }
    for (const present of ['bar', 'line', 'area', 'pie'] as const) {
      const empty = chartLayout(
        chartData({ ...byState, present }, answer('state', 'count', [])),
        300,
      );
      expect(JSON.stringify(empty)).not.toContain('null');
    }
  });

  it('writes numbers and periods in the reader language', () => {
    expect(chartNumber(1234.5, 'money', 'ro')).toBe('1.234,50');
    expect(chartNumber(20_000, undefined, 'en', true)).toBe('20K');
    expect(chartNumber(null, undefined)).toBe('—');
    expect(chartPeriod('2026-12-01', 'month', 'en')).toBe('Dec 2026');
    expect(chartPeriod('2026-12-01', 'year', 'en')).toBe('2026');
  });
});
