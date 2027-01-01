/**
 * `zveltio schema validate` and `extension validate` check an expression rule
 * with no engine (`packages/cli/src/lib/cel-expression.ts`): the CLI refuses
 * what the engine refuses, in the same words, and nothing else.
 */

import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { checkValidationExpression } from '../../lib/validation-engine.js';

// By path: the CLI's sources are outside this package's TypeScript root.
const { expressionRefusal } = (await import(
  join(import.meta.dir, '../../../../cli/src/lib/cel-expression.ts')
)) as { expressionRefusal: (expression: string, rule: string) => string | null };

const good = [
  'value > 0',
  "value in ['a', 'b'] || value == null",
  'value.all(x, x > 0 && value.exists(y, y == x))',
  "value.matches('^[a-z]+$') && size(value) < 10",
  '{"a": value}["a"] == value',
  `${'!'.repeat(40)}value`,
  'value{a: 1}',
];
const bad = [
  'value > ',
  'value and true',
  'other == 1',
  'record.total > value && other',
  'shout(value) == 1',
  'value.all(x, y > 0)',
  '{other: value} == value',
  "value.constructor == ''",
  '('.repeat(5) + 'value',
  `${'['.repeat(40)}value${']'.repeat(40)} == value`,
  `value == '${'x'.repeat(1100)}'`,
];
const PREVIOUS = "previous == 'draft' ? value in ['sent'] : value == previous";

describe('the CLI checks an expression as the engine does', () => {
  const engine = (e: string, rule: string) => {
    const verdict = checkValidationExpression(e, rule);
    return verdict.ok ? null : verdict.reason;
  };

  it.each([...good, ...bad, PREVIOUS])('%s', (e) => {
    for (const rule of ['custom', 'transition']) {
      expect(expressionRefusal(e, rule)).toBe(engine(e, rule));
    }
  });

  it('accepts every good one and refuses every bad one', () => {
    expect(good.map((e) => expressionRefusal(e, 'custom'))).toEqual(good.map(() => null));
    expect(bad.filter((e) => expressionRefusal(e, 'custom') === null)).toEqual([]);
    expect(expressionRefusal(PREVIOUS, 'transition')).toBeNull();
    expect(expressionRefusal(PREVIOUS, 'custom')).toContain('`previous`');
  });
});
