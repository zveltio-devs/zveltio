import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sent: [string, string, unknown][] = [];
const rule = (id: string, over: object = {}) => ({
  id,
  collection: 'orders',
  field_name: 'total',
  rule_type: 'min',
  rule_config: { value: 1 },
  error_message: 'Too small',
  is_active: true,
  scope: 'instance',
  ...over,
});
const answers: Record<string, unknown> = {
  '/api/validation/rules': {
    data: [
      rule('r1'),
      rule('r2', { rule_type: 'range', rule_config: { min: 5, max: 9 } }),
      rule('r3', { scope: 'tenant' }),
      // As an extension writes one.
      rule('r4', {
        field_name: 'tax',
        rule_type: 'custom',
        rule_config: { expression: 'value > 1' },
      }),
    ],
  },
  '/api/validation/groups': { groups: [] },
  '/api/validation/rules/r1/test-cases': {
    test_cases: [
      {
        id: 't1',
        input_value: '0',
        previous_value: null,
        expected_result: false,
        last_run_result: true,
      },
    ],
  },
};
const write = (method: string) => async (path: string, body: unknown) => {
  sent.push([method, path, body]);
  if (path.endsWith('/import'))
    return {
      imported: 1,
      errors: [{ pointer: '/rules/1', detail: "Collection 'orders' has no field 'gone'." }],
    };
  return path.endsWith('/run') ? { passed: 0, total: 1 } : {};
};
vi.mock('#lib/api.js', () => ({
  api: {
    get: async (path: string) => answers[path],
    post: (p: string, b: unknown) => write('POST')(p, b),
    patch: (p: string, b: unknown) => write('PATCH')(p, b),
    delete: (p: string) => write('DELETE')(p, undefined),
  },
  collectionsApi: {
    list: async () => ({
      collections: [
        {
          name: 'orders',
          fields: [
            { name: 'total', type: 'number' },
            { name: 'due', type: 'computed' },
          ],
        },
      ],
    }),
  },
}));

const { default: Page } = await import('./+page.svelte');

beforeEach(() => {
  sent.length = 0;
});
afterEach(cleanup);

const pick = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });

describe('validation rules', () => {
  it('asks for a rule’s own values, never JSON, on a field that is written', async () => {
    const ui = render(Page);
    await fireEvent.click(await ui.findByRole('button', { name: 'New rule' }));
    const dialog = await ui.findByRole('dialog');
    const [collection, field, type] = [...dialog.querySelectorAll('select')];
    await pick(collection, 'orders');
    expect([...field.options].map((o) => o.value)).toEqual(['', 'total']);
    await pick(field, 'total');
    await pick(type, 'range');
    const [from, to] = [...dialog.querySelectorAll<HTMLInputElement>('input[type=number]')];
    await fireEvent.input(from, { target: { value: '0' } });
    await fireEvent.input(to, { target: { value: '2.5' } });
    await fireEvent.input(dialog.querySelector('input:not([type])')!, {
      target: { value: 'Between 0 and 2.5' },
    });
    await fireEvent.submit(dialog.querySelector('form')!);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual([
      'POST',
      '/api/validation/rules',
      {
        collection: 'orders',
        field_name: 'total',
        rule_type: 'range',
        rule_config: { min: 0, max: 2.5 },
        error_message: 'Between 0 and 2.5',
      },
    ]);
  });

  it('makes a group of the instance’s rules of one field', async () => {
    const ui = render(Page);
    await fireEvent.click(await ui.findByRole('button', { name: 'New group' }));
    const dialog = await ui.findByRole('dialog');
    const [collection, field] = [...dialog.querySelectorAll('select')];
    await pick(collection, 'orders');
    await pick(field, 'total');
    const boxes = [...dialog.querySelectorAll<HTMLInputElement>('input[type=checkbox]')];
    expect(boxes.map((b) => b.value)).toEqual(['r1', 'r2']);
    for (const b of boxes) await fireEvent.click(b);
    await fireEvent.input(dialog.querySelector('input:not([type])')!, {
      target: { value: 'either' },
    });
    await fireEvent.submit(dialog.querySelector('form')!);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0][2]).toMatchObject({ name: 'either', logic: 'OR', rule_ids: ['r1', 'r2'] });
  });

  it('tries a rule on values and says how it went', async () => {
    const ui = render(Page);
    await fireEvent.click((await ui.findAllByRole('button', { name: 'Tests' }))[0]);
    await fireEvent.click(await ui.findByRole('button', { name: 'Run the tests' }));
    expect(await ui.findByText('0 of 1 as expected')).toBeTruthy();
    expect(sent[0].slice(0, 2)).toEqual(['POST', '/api/validation/rules/r1/test-cases/run']);
  });

  it('imports a file it exported, leaves out what is there and says why the rest was refused', async () => {
    let file: Blob | undefined;
    URL.createObjectURL = (b) => {
      file = b as Blob;
      return 'blob:x';
    };
    URL.revokeObjectURL = () => {};
    const ui = render(Page);
    const exported = (await ui.findByRole('button', { name: 'Export' })) as HTMLButtonElement;
    await waitFor(() => expect(exported.disabled).toBe(false));
    await fireEvent.click(exported);
    const { rules } = JSON.parse(await (file as Blob).text());
    // The tenant's rule and the instance's check the same; `custom` cannot be created.
    expect(rules).toHaveLength(4);
    expect(rules[3]).toEqual({
      collection: 'orders',
      field_name: 'tax',
      rule_type: 'nlp',
      rule_config: { expression: 'value > 1' },
      error_message: 'Too small',
    });

    await fireEvent.click(ui.getByRole('button', { name: 'Import' }));
    const input = await waitFor(
      () => document.querySelector<HTMLInputElement>('input[type=file]')!,
    );
    const added = (field_name: string) => ({
      collection: 'orders',
      field_name,
      rule_type: 'max',
      rule_config: { value: 7 },
      error_message: 'Too big',
    });
    const text = JSON.stringify({ rules: [...rules, added('total'), added('gone')] });
    await fireEvent.change(input, { target: { files: [{ text: async () => text }] } });
    await fireEvent.click(await ui.findByRole('button', { name: 'Add the rules' }));
    expect(await ui.findByText('Added: 1')).toBeTruthy();
    expect(ui.getByText('Already there, left out: 4')).toBeTruthy();
    expect(ui.getByText(/gone: Collection 'orders' has no field/)).toBeTruthy();
    expect(sent[0][1]).toBe('/api/validation/rules/import');
    expect(sent[0][2]).toMatchObject({
      collection: 'orders',
      rules: [{ field_name: 'total' }, { field_name: 'gone' }],
    });
  });

  it('says so when a file holds no rules', async () => {
    const ui = render(Page);
    const open = (await ui.findByRole('button', { name: 'Import' })) as HTMLButtonElement;
    await waitFor(() => expect(open.disabled).toBe(false));
    await fireEvent.click(open);
    const input = await waitFor(
      () => document.querySelector<HTMLInputElement>('input[type=file]')!,
    );
    await fireEvent.change(input, { target: { files: [{ text: async () => '{"a":1}' }] } });
    expect((await ui.findByRole('alert')).textContent).toContain('no validation rules');
  });
});
