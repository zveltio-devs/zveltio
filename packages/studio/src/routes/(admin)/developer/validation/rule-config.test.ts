import { describe, expect, it } from 'vitest';
import { configText, RULE_TYPES, ruleConfig, uses } from './rule-config.js';

const draft = { value: '3', from: '1', to: '10', text: '^RO' };

describe('a rule’s config', () => {
  it('holds what its type needs, numbers as numbers', () => {
    expect(ruleConfig('minLength', draft)).toEqual({ value: 3 });
    expect(ruleConfig('range', draft)).toEqual({ min: 1, max: 10 });
    expect(ruleConfig('pattern', draft)).toEqual({ pattern: '^RO' });
    expect(ruleConfig('transition', draft)).toEqual({ expression: '^RO' });
    expect(RULE_TYPES.filter((t) => uses(t) === 'none')).toEqual(['required', 'email', 'url']);
    expect(ruleConfig('required', draft)).toEqual({});
  });

  it('is shown beside the type', () => {
    expect(configText('range', { min: 1, max: 10 })).toBe('1 – 10');
    expect(configText('min', '{"value":0}')).toBe('0');
    expect(configText('email', null)).toBe('');
  });
});
