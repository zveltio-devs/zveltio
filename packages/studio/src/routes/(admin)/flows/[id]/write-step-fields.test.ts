import { cleanup, render, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('#lib/api.js', () => ({
  api: {
    get: vi.fn(async () => ({
      actions: [
        {
          extension: 'crm',
          name: 'close',
          input: {
            type: 'object',
            properties: { id: { type: 'string' }, days: { type: 'integer' } },
            required: ['id'],
          },
        },
      ],
    })),
  },
}));

import WriteStepFields from './WriteStepFields.svelte';
import { inputFields, typedValue, valueText } from './step-values.js';

afterEach(cleanup);

const collections = [
  {
    name: 'orders',
    fields: [
      { name: 'title', type: 'text', required: true },
      { name: 'total', type: 'number' },
      { name: 'doubled', type: 'number', computed: true },
    ],
  },
  { name: 'user', is_system: true },
];

/** The component with the config it reports fed back, as the editor does. */
function open(type: string) {
  let config: Record<string, unknown> = {};
  const onedit = (next: Record<string, unknown>) => {
    config = next;
    void view.rerender({ config });
  };
  const view = render(WriteStepFields, { type, config, collections, onedit });
  const input = (label: string) => view.getByLabelText(new RegExp(`^${label}`));
  const set = async (el: HTMLElement, value: string, event = 'input') => {
    (el as HTMLInputElement).value = value;
    el.dispatchEvent(new Event(event, { bubbles: true }));
    await tick();
  };
  return { ...view, input, set, config: () => JSON.parse(JSON.stringify(config)) };
}

describe('the fields of a step that writes', () => {
  it('a new record: the required fields are there, the others are added and removed', async () => {
    const v = open('create_record');
    const collection = v.input('Collection') as HTMLSelectElement;
    expect([...collection.options].map((o) => o.value)).toEqual(['', 'orders']);
    await v.set(collection, 'orders', 'change');
    expect(v.config()).toEqual({ collection: 'orders', data: {} });

    await v.set(v.input('Title'), 'Order {{trigger.record.number}}');
    const add = v.input('Add a field') as HTMLSelectElement;
    expect([...add.options].map((o) => o.value)).toEqual(['', 'total']);
    await v.set(add, 'total', 'change');
    await v.set(v.input('Total'), '12.5');
    expect(v.config().data).toEqual({ title: 'Order {{trigger.record.number}}', total: 12.5 });

    v.getByRole('button', { name: /Remove: Total/ }).click();
    await tick();
    expect(v.config().data).toEqual({ title: 'Order {{trigger.record.number}}' });
  });

  it('a change starts from the record that started the flow; a deletion has no fields', async () => {
    const change = open('update_record');
    await change.set(change.input('Collection'), 'orders', 'change');
    expect(change.config()).toEqual({
      collection: 'orders',
      id: '{{trigger.record.id}}',
      data: {},
    });
    cleanup();
    const del = open('delete_record');
    await del.set(del.input('Collection'), 'orders', 'change');
    expect(del.config()).toEqual({ collection: 'orders', id: '{{trigger.record.id}}' });
    expect(del.queryByLabelText(/Add a field/)).toBeNull();
  });

  it('an action shows the inputs it declares, and an empty one is not sent', async () => {
    const v = open('run_action');
    await waitFor(() => expect(v.getByText('crm: close')).toBeTruthy());
    await v.set(v.input('Action'), 'crm.close', 'change');
    await v.set(v.input('id'), '{{trigger.record.id}}');
    await v.set(v.input('days'), '30');
    expect(v.config()).toEqual({
      extension: 'crm',
      action: 'close',
      input: { id: '{{trigger.record.id}}', days: 30 },
    });
    await v.set(v.input('days'), '');
    expect(v.config().input).toEqual({ id: '{{trigger.record.id}}' });
  });
});

describe('the value stored for a typed text', () => {
  it('takes the type of the field only when the text is exactly that', () => {
    expect(typedValue('12', 'integer')).toBe(12);
    expect(typedValue('1.0', 'number')).toBe('1.0');
    expect(typedValue('{{output.total}}', 'number')).toBe('{{output.total}}');
    expect(typedValue('true', 'boolean')).toBe(true);
    expect(typedValue('true', 'text')).toBe('true');
    expect(typedValue('["a"]', 'tags')).toEqual(['a']);
    expect(typedValue('[a', 'json')).toBe('[a');
    expect(valueText({ a: 1 })).toBe('{"a":1}');
  });

  it('reads an input schema with no properties as no fields', () => {
    expect(inputFields({ type: 'object' })).toEqual([]);
    expect(inputFields(undefined)).toEqual([]);
  });
});
