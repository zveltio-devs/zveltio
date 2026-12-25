/**
 * validation-engine.ts — min/max only apply to numbers.
 */

import { describe, expect, test } from 'bun:test';
import { validateFieldValue, type ValidationRule } from '../../lib/validation-engine.js';

function rule(rule_type: string, cfg: Record<string, unknown>): ValidationRule {
  return { field_name: 'f', rule_type, rule_config: cfg, error_message: 'bad' };
}

describe('validateFieldValue — min/max type guard', () => {
  test('min does not flag non-number values', async () => {
    expect(await validateFieldValue('text', [rule('min', { value: 5 })])).toEqual([]);
    expect(await validateFieldValue(null, [rule('min', { value: 5 })])).toEqual([]);
  });

  test('max does not flag non-number values', async () => {
    expect(await validateFieldValue([], [rule('max', { value: 5 })])).toEqual([]);
    expect(await validateFieldValue(true, [rule('max', { value: 5 })])).toEqual([]);
  });

  test('a numeric field judges text, and text that is no number fails', async () => {
    const max = [rule('max', { value: 5 })];
    for (const type of ['number', 'integer', 'bigint', 'decimal', 'money']) {
      expect(await validateFieldValue('9007199254740993', max, type)).toEqual(['bad']);
      expect(await validateFieldValue('5', max, type)).toEqual([]);
      expect(await validateFieldValue('', max, type)).toEqual([]);
    }
    expect(await validateFieldValue('12,50 lei', max, 'money')).toEqual(['bad']);
    expect(await validateFieldValue('-$1,234.50', max, 'money')).toEqual([]);
    expect(await validateFieldValue('9', max, 'text')).toEqual([]);
  });

  test('an expression sees a money amount as a number', async () => {
    const cel = [rule('nlp', { expression: 'value > 10.0' })];
    expect(await validateFieldValue('$12.50', cel, 'money')).toEqual([]);
    expect(await validateFieldValue('9', cel, 'money')).toEqual(['bad']);
  });
});
