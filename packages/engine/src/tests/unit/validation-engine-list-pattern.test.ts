/**
 * A `custom` rule that applies one pattern to every item of a list: the pattern
 * is compiled once, not once per item, so a long list stays inside the rule's
 * time limit.
 */

import { expect, test } from 'bun:test';
import { validateFieldValue } from '../../lib/validation-engine.js';

const TAGS =
  '^([^<]|</?([abipsu]|[bh]r|h[1-6]|span|div|strong|em|mark|small|su[bp]|del|ins|[uo]l|li|blockquote|code|pre|img|table|caption)( (title|alt|width|height)="[^"<>]*")*>)*$';

const rule = {
  id: 'r1',
  field_name: 'items',
  rule_type: 'custom',
  rule_config: { expression: `value.all(v, v.matches(r'${TAGS}'))` },
  error_message: 'refused',
};

test('a rule with a pattern judges every item of a long list', async () => {
  const items = Array.from({ length: 500 }, (_, i) => `<p>item ${i}</p>`);
  expect(await validateFieldValue(items, [rule])).toEqual([]);
  expect(await validateFieldValue([...items, '<script>x</script>'], [rule])).toEqual(['refused']);
});
