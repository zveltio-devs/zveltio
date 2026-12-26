import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FormSchema } from '@zveltio/sdk/extension';

vi.mock('#lib/extension-api.svelte.js', () => ({
  studioApi: { applyFormAlters: (_id: string, schema: FormSchema) => schema },
}));

import '#lib/view/host.js';
import SchemaForm from '@zveltio/ui/view/SchemaForm.svelte';

/**
 * `validateAll()` is the host's submit gate — the users page refuses to send an
 * invite when it returns false. It ran only the field's own `validators` array,
 * and the invite schema declares `required: true` with no validators, so an
 * empty email passed. The native `required` attribute covered it there only
 * because that host happens to wrap the form in Modal's <form>; the component's
 * documented standalone usage had no check at all.
 */
const schema: FormSchema = {
  id: 'test:form',
  fields: [
    { name: 'email', type: 'email', label: 'Email', required: true },
    { name: 'note', type: 'text', label: 'Note' },
  ],
};

afterEach(cleanup);

describe('SchemaForm inputs', () => {
  it("shows a field's explanation under its input, and nothing for a field without one", () => {
    const fields = [{ ...schema.fields[0]!, help: 'Where the invite goes.' }, schema.fields[1]!];
    const { container } = render(SchemaForm, {
      formId: 'help',
      schema: { id: 'help', fields },
      values: {},
    });
    expect([...container.querySelectorAll('p')].map((p) => p.textContent)).toEqual([
      'Where the invite goes.',
    ]);
  });

  it('shows a stored day, instant, amount and list, and hands back what the API takes', async () => {
    const values = {
      day: '2026-12-23T00:00:00.000Z',
      at: '2026-12-23T10:20:30.000Z',
      price: '$1,234.50',
      tags: ['x', 'y'],
    };
    const { container } = render(SchemaForm, {
      formId: 't',
      schema: {
        id: 't',
        fields: [
          { name: 'day', type: 'date' },
          { name: 'at', type: 'datetime-local' },
          { name: 'price', type: 'number', fieldType: 'money' },
          { name: 'tags', type: 'text', fieldType: 'tags' },
        ],
      },
      values,
    });
    const input = (n: string) => container.querySelector(`#field-t-${n}`) as HTMLInputElement;
    expect(input('day').value).toBe('2026-12-23');
    expect(new Date(input('at').value).toISOString()).toBe(values.at);
    expect(input('price').value).toBe('1234.50');
    expect(input('tags').value).toBe('x, y');
    await fireEvent.input(input('at'), { target: { value: '2026-12-24T08:00' } });
    // What was typed stays as typed; the input is not rewritten under the cursor.
    expect(input('at').value).toMatch(/^2026-12-24T08:00/);
    await fireEvent.input(input('at'), { target: { value: '' } });
    expect(input('at').value).toBe('');
  });
});

describe('SchemaForm.validateAll', () => {
  it('fails a required field left empty', () => {
    const { component } = render(SchemaForm, {
      props: { formId: 'test:form', schema, values: { email: '', note: 'x' } },
    });
    expect((component as unknown as { validateAll: () => boolean }).validateAll()).toBe(false);
  });

  it('passes once the required field has a value', () => {
    const { component } = render(SchemaForm, {
      props: { formId: 'test:form', schema, values: { email: 'a@b.c', note: '' } },
    });
    expect((component as unknown as { validateAll: () => boolean }).validateAll()).toBe(true);
  });
});
