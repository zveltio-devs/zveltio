import { describe, expect, it } from 'bun:test';
import { renameInStep } from '../../lib/flows/step-tokens.js';

const both = { ofTrigger: true, ofStep: true };
const condition = (expression: string) =>
  renameInStep('condition', { expression }, 'total', 'sum', both).expression;

describe('a step after a field of its record is renamed', () => {
  it.each([
    ['trigger.record.total > 1.0', 'trigger.record.sum > 1.0'],
    ['has(trigger.record.total)', 'has(trigger.record.sum)'],
    ['trigger.record["total"] == 1', 'trigger.record["sum"] == 1'],
    ["trigger . record['total'] == 1", "trigger . record['sum'] == 1"],
    ['trigger.record.total.size() > 1', 'trigger.record.sum.size() > 1'],
  ])('%s', (before, after) => {
    expect(condition(before)).toBe(after);
  });

  it.each([
    'trigger.record.totals > 1',
    'trigger.record.buyer.total > 1',
    'output.total > 1',
    'output.trigger.record.total > 1',
    'trigger.record.name == "trigger.record.total"',
    "'it\\'s trigger.record.total' == output",
  ])('leaves %s', (expression) => {
    expect(condition(expression)).toBe(expression);
  });

  it('follows paths only where a step reads them', () => {
    const config = {
      url: 'https://93.184.216.34/{{ trigger.record.total }}',
      body: { total: '{{trigger.record.total.0.total}}', other: ['{{output.total}}'] },
      body_template: '{{trigger.record.total}}',
    };
    expect(renameInStep('webhook', config, 'total', 'sum', both)).toEqual({
      url: 'https://93.184.216.34/{{ trigger.record.sum }}',
      body: { total: '{{trigger.record.sum.0.total}}', other: ['{{output.total}}'] },
      body_template: '{{trigger.record.total}}',
    });
  });

  it('renames the field a step writes, and only in the collection it writes', () => {
    const config = {
      collection: 'orders',
      data: { total: '{{trigger.record.total}}', note: 'total' },
    };
    expect(renameInStep('create_record', config, 'total', 'sum', both).data).toEqual({
      sum: '{{trigger.record.sum}}',
      note: 'total',
    });
    const other = { ofTrigger: false, ofStep: false };
    expect(renameInStep('create_record', config, 'total', 'sum', other)).toEqual(config);
  });
});
