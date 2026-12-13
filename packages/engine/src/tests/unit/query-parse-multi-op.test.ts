import { describe, expect, test } from 'bun:test';
import { parseFilters } from '../../lib/data/query-parse.js';

// Several operators on one field are ANDed. The parser once kept only the
// first, so `{"price":{"gt":1,"lt":9}}` returned every row above 1 with a 200.
describe('parseFilters — several operators on one field', () => {
  const cols = new Set(['price']);

  test('JSON keeps every operator', () => {
    const r = parseFilters({}, '{"price":{"gt":1,"lt":9}}', cols);
    expect(r).toEqual({
      ok: true,
      links: {},
      filters: {
        price: [
          { op: 'gt', value: 1 },
          { op: 'lt', value: 9 },
        ],
      },
    });
  });

  test('bracket keeps every operator', () => {
    const r = parseFilters({ 'price[gte]': '1', 'price[lte]': '9' }, undefined, cols);
    expect(r).toEqual({
      ok: true,
      links: {},
      filters: {
        price: [
          { op: 'gte', value: 1 },
          { op: 'lte', value: 9 },
        ],
      },
    });
  });

  test('JSON replaces the bracket set; an empty operator object leaves it', () => {
    const q = { 'price[gte]': '1', 'price[lte]': '9' };
    expect(parseFilters(q, '{"price":{"eq":5}}', cols)).toEqual({
      ok: true,
      links: {},
      filters: { price: { op: 'eq', value: 5 } },
    });
    const kept = parseFilters(q, '{"price":{}}', cols);
    expect(kept.ok && Array.isArray(kept.filters.price)).toBe(true);
  });
});

// A field may be named `constructor`: its first bracket operator read the
// function `{}` inherits as an earlier condition, and the list answered 500.
test('bracket on a field named `constructor` is one condition', () => {
  const r = parseFilters({ 'constructor[eq]': 'x' }, undefined, new Set(['constructor']));
  expect(r).toEqual({
    ok: true,
    links: {},
    filters: { constructor: { op: 'eq' as const, value: 'x' } },
  });
});
