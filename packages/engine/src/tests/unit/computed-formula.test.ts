/** ADR 0089: what a computed field's formula becomes in SQL, and what is refused. */

import { describe, expect, it } from 'bun:test';
import {
  compileFormula,
  computedShapeRefusal,
  followRename,
  formulaReads,
} from '../../lib/data/computed.js';

const FIELDS = [
  { name: 'qty', type: 'integer' },
  { name: 'price', type: 'decimal' },
  { name: 'first', type: 'text' },
  { name: 'status', type: 'enum', options: { values: ['paid', 'sent'] } },
  { name: 'open', type: 'boolean' },
  { name: 'issued', type: 'date' },
  { name: 'due', type: 'date' },
  { name: 'from_at', type: 'datetime' },
  { name: 'to_at', type: 'datetime' },
  { name: 'pin', type: 'text', encrypted: true },
  { name: 'pass', type: 'password' },
  { name: 'other', type: 'computed', options: { expression: 'qty + 1' } },
];
const sql = (expression: string, result?: string) =>
  compileFormula({ name: 'c', type: 'computed', options: { expression, result } }, FIELDS);

describe('computed formulas', () => {
  it.each([
    ['qty * price', undefined, '(("qty"::numeric * "price"::numeric))::numeric'],
    ['qty / price', 'number', '(("qty"::numeric / NULLIF("price"::numeric, 0)))::numeric'],
    ['issued + 30', 'date', '(("issued"::date + trunc((30)::numeric)::integer))::date'],
    ['due - issued', 'number', '(("due"::date - "issued"::date)::numeric)::numeric'],
    ['first + "\'); --"', 'text', `(("first"::text || '''); --'::text))::text`],
    [
      'status in ["paid"] && !open',
      'boolean',
      `((("status"::text IN ('paid'::text)) AND (NOT "open"::boolean)))::boolean`,
    ],
    ['issued == null', 'boolean', '(("issued"::date IS NULL))::boolean'],
    ['round(price, 2)', 'number', '(round("price"::numeric, 2))::numeric'],
    ['first.startsWith("a")', 'boolean', `(starts_with("first"::text, 'a'::text))::boolean`],
  ])('%s', (formula, result, expected) => {
    expect(sql(formula, result)).toBe(expected);
  });

  it.each([
    ['qty *', undefined, /could not be read/],
    ['qty * missing', undefined, /"missing" is not a field/],
    ['c + 1', undefined, /its own field/],
    ['other + 1', undefined, /is computed too/],
    ['size(pin)', undefined, /"pin" cannot be used in a formula: it is encrypted/],
    ['size(pass)', undefined, /it is a password field/],
    ['first + qty', 'text', /string\(…\)/],
    ['first', undefined, /set its result to "text"/],
    ['pg_sleep(qty)', undefined, /not a function a formula knows/],
    ['constructor(qty)', undefined, /not a function a formula knows/],
    ['qty.abs()', undefined, /not a function a formula knows/],
    ['[1, 2].all(x, x > 0)', 'boolean', /holds something else/],
    ['string(issued)', 'text', /cannot write a date/],
    ['date("2026-02-30")', 'date', /is not a day/],
    ['null', undefined, /never has a value/],
    ['qty > "a"', 'boolean', /mixes a number with a text/],
    ['round(price, qty)', undefined, /how many decimals/],
    [`${'abs('.repeat(40)}qty${')'.repeat(40)}`, undefined, /deeper than/],
  ])('refuses %s', (formula, result, why) => {
    expect(() => sql(formula, result)).toThrow(why);
  });

  it('refuses a shape that cannot hold', () => {
    const of = (o: object) => computedShapeRefusal({ type: 'computed', ...o })?.[0].join('.');
    expect(of({})).toBe('options.expression');
    expect(of({ options: { expression: 'qty', result: 'json' } })).toBe('options.result');
    expect(of({ options: { expression: 'qty' }, required: true })).toBe('required');
    expect(of({ options: { expression: 'qty' }, defaultValue: 0 })).toBe('defaultValue');
    expect(of({ options: { expression: 'qty' } })).toBeUndefined();
  });

  it('follows a renamed field, but not a text or a function of the same name', () => {
    const f = {
      type: 'computed',
      options: { expression: 'round(round) + size("round \\" round") + rounded', result: 'number' },
    };
    expect(followRename(f, 'round', 'total').options.expression).toBe(
      'round(total) + size("round \\" round") + rounded',
    );
    expect(formulaReads(f, 'round')).toBe(true);
    expect(formulaReads(f, 'size')).toBe(false);
  });
});
