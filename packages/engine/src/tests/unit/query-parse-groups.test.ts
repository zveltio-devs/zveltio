import { describe, expect, test } from 'bun:test';
import { parseFilters } from '../../lib/data/query-parse.js';

// ADR 0085: `_or` and `_and` in the JSON filter.
describe('parseFilters: groups', () => {
  const cols = new Set(['a', 'b', 'v']);
  const parse = (filter: unknown, params: Record<string, string> = {}) =>
    parseFilters(params, JSON.stringify(filter), cols, undefined, undefined, new Map([['v', 2]]));
  const eq = (field: string, value: unknown) => ({
    filters: { [field]: { op: 'eq' as const, value } },
    links: {},
  });

  test('a group stands beside the other conditions, and nests', () => {
    const r = parse({ a: 1, _or: [{ b: 2 }, { _and: [{ a: 3 }, { b: 4 }] }] });
    expect(r).toEqual({
      ok: true,
      ...eq('a', 1),
      any: [eq('b', 2), { filters: {}, links: {}, all: [eq('a', 3), eq('b', 4)] }],
    });
  });

  test('a field inside a group does not replace the bracket condition on it', () => {
    const r = parse({ _or: [{ a: 2 }, { b: 3 }] }, { 'a[gt]': '1' });
    expect(r.ok && r.filters).toEqual({ a: { op: 'gt', value: 1 } });
    expect(r.ok && r.any).toEqual([eq('a', 2), eq('b', 3)]);
  });

  // Every one of these would otherwise match more rows than were asked for.
  test.each([
    { _or: [] },
    { _and: [] },
    { _or: {} },
    { _or: null },
    { _or: 'a' },
    { _or: [1] },
    { _or: [[{ a: 1 }]] },
    { _or: [{ a: 1 }, {}] },
    { _or: [{ a: 1 }, { b: {} }] },
    { _or: [{ a: 1 }, { _and: [{}] }] },
    { _or: [{ a: 1 }, { hidden: 1 }] },
    { _or: [{ a: 1 }, { b: { nope: 1 } }] },
    { _or: [{ a: 1 }, { v: { near: { vector: [1, 2] } } }] },
    { _and: [{ v: { near: { vector: [1, 2] } } }] },
    { _nor: [{ a: 1 }] },
  ])('refuses %j', (filter) => {
    expect(parse(filter).ok).toBe(false);
  });

  test('the bracket form has no groups', () => {
    expect(parseFilters({ '_or[eq]': 'x' }, undefined, cols).ok).toBe(false);
  });

  test('at most 3 deep and 50 conditions', () => {
    const nest = (n: number): object => (n === 0 ? { a: 1 } : { _or: [nest(n - 1)] });
    expect(parse(nest(3)).ok).toBe(true);
    expect(parse(nest(4)).ok).toBe(false);
    const many = (n: number) => ({ _or: Array.from({ length: n }, (_, a) => ({ a })) });
    expect(parse(many(50)).ok).toBe(true);
    expect(parse(many(51)).ok).toBe(false);
    expect(parse({ b: 1, ...many(50) }).ok).toBe(false);
  });
});
