import { expect, test } from 'bun:test';
import { matchesRlsFilters } from '../../lib/tenancy/index.js';
import { numericText } from '../../lib/tenancy/rule-operators.js';

test('one spelling of a number, and no other text changed', () => {
  for (const [value, want] of [
    ['5', '5'],
    ['5.0', '5'],
    ['005.10', '5.1'],
    ['-0.00', '0'],
    ['-5.50', '-5.5'],
    ['100', '100'],
    [1e-7, '0.0000001'],
    [1.5e21, '1500000000000000000000'],
    ['12e-1', '1.2'],
    ['9007199254740993', '9007199254740993'],
    ['5.', '5.'],
    ['', ''],
    ['abc', 'abc'],
  ] as const)
    expect([value, numericText(value)]).toEqual([value, want]);
});

test('a number with no field type (the id of a virtual record) compares as one; a text does not', () => {
  const rule = [{ field: 'id', condition: { op: 'neq' as const, value: '5.0' } }];
  expect(matchesRlsFilters({ id: 5 }, rule)).toBe(false);
  expect(matchesRlsFilters({ id: 6 }, rule)).toBe(true);
  expect(matchesRlsFilters({ id: '5' }, rule)).toBe(true);
});
