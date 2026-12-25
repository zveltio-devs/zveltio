/**
 * The `pattern` rule's test, `safeRegexTest`, in its real worker threads.
 */

import { describe, expect, it } from 'bun:test';
import { safeRegexTest, validateFieldValue } from '../../lib/validation-engine.js';

/** Backtracks for longer than anyone waits. */
const ENDLESS = ['^(a|a)*$', `${'a'.repeat(40)}b`] as const;

describe('safeRegexTest', () => {
  it('answers whether the value matches', async () => {
    expect(await safeRegexTest('^yes$', 'yes')).toBe(true);
    expect(await safeRegexTest('^yes$', 'nope')).toBe(false);
  });

  it('answers false for a pattern that is not one', async () => {
    expect(await safeRegexTest('(', 'x')).toBe(false);
  });

  it('accepts every valid value when a thousand are written at once', async () => {
    const answers = await Promise.all(
      Array.from({ length: 1000 }, (_, i) => safeRegexTest('^v\\d+$', `v${i}`)),
    );
    expect(answers.filter((ok) => !ok)).toEqual([]);
  });

  it('accepts a valid value though the engine was busy past the limit', async () => {
    const answer = safeRegexTest('^a$', 'a');
    await Bun.sleep(0);
    Bun.sleepSync(300);
    expect(await answer).toBe(true);
  });

  it('gives up on an endless pattern, and the tests waiting behind it still pass', async () => {
    const endless = Array.from({ length: 5 }, () => safeRegexTest(...ENDLESS, 50));
    const valid = Array.from({ length: 5 }, () => safeRegexTest('^a$', 'a'));
    expect(await Promise.all(endless)).toEqual(Array(5).fill(false));
    expect(await Promise.all(valid)).toEqual(Array(5).fill(true));
  });
});

describe('a pattern rule', () => {
  it('refuses what does not match, with its message', async () => {
    const rule = {
      field_name: 'f',
      rule_type: 'pattern' as const,
      rule_config: { pattern: '^\\d+$' },
      error_message: 'digits only',
    };
    expect(await validateFieldValue('12', [rule])).toEqual([]);
    expect(await validateFieldValue('1a', [rule])).toEqual(['digits only']);
  });
});
