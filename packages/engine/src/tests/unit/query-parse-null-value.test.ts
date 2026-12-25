/**
 * A filter that compares with null: SQL answers it with no row, and no error,
 * so finance extensions read "no rule for all accounts" where there was one.
 */
import { describe, expect, it } from 'bun:test';
import { parseFilters } from '../../lib/data/query-parse.js';

const cols = new Set(['parent', 'qty', 'emb']);
const parse = (filter: unknown, query: Record<string, string> = {}) =>
  parseFilters(
    query,
    filter === undefined ? undefined : JSON.stringify(filter),
    cols,
    new Set(),
    new Set(['tags']),
    new Map([['emb', 3]]),
  );

describe('parseFilters and null', () => {
  it('refuses a comparison with null, naming the operators that ask for it', () => {
    for (const f of [
      { parent: null },
      { parent: { eq: null } },
      { parent: { neq: null } },
      { qty: { gt: null } },
      { _or: [{ qty: 1 }, { parent: null }] },
    ]) {
      const r = parse(f);
      expect([f, r.ok]).toEqual([f, false]);
      expect((r as { error: string }).error).toContain('{"null": true}');
    }
    for (const f of [{ qty: { in: [1, null] } }, { qty: { not_in: [1, null] } }, { tags: null }]) {
      expect([f, parse(f).ok]).toEqual([f, false]);
    }
    expect(parse({ qty: { in: null } }).ok).toBe(false);
  });

  it('refuses `null: false`, which returned the empty rows', () => {
    for (const f of [
      { parent: { null: false } },
      { parent: { not_null: false } },
      { tags: { null: false } },
      { emb: { null: false } },
    ]) {
      expect([f, parse(f).ok]).toEqual([f, false]);
    }
    expect(parse(undefined, { 'parent[null]': 'false' }).ok).toBe(false);
  });

  it('takes the two operators, and a value that is false, 0 or empty text', () => {
    for (const f of [
      { parent: { null: true } },
      { parent: { is_not_null: true } },
      { parent: false },
      { qty: 0 },
      { parent: '' },
      { qty: { in: [] } },
      { qty: { not_in: 1 } },
    ]) {
      expect([f, parse(f).ok]).toEqual([f, true]);
    }
    expect(parse(undefined, { 'parent[is_null]': '' }).ok).toBe(true);
  });
});
