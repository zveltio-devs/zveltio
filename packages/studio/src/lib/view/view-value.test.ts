import { cleanup, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** A relation in a view is the linked record's name, read once for all the cells drawn. */
const list = vi.fn(async (_c: string, p: Record<string, unknown>) => {
  const wanted = JSON.parse(String(p.filter)).id.in as string[];
  const all = [
    { id: 'l1', name: 'Annual leave' },
    { id: 'l2', name: 'Sick leave' },
  ];
  return { records: all.filter((r) => wanted.includes(r.id)), pagination: {} };
});
vi.mock('#lib/api.js', () => ({
  api: {},
  dataApi: { list: (c: string, p: Record<string, unknown>) => list(c, p) },
}));

import './host.js';
import ViewValue from '@zveltio/ui/view/ViewValue.svelte';

afterEach(() => {
  cleanup();
  list.mockClear();
});

const field = (type: string) => ({
  name: 'type',
  type,
  options: { related_collection: 'leave_types' },
});

describe('a relation in a view', () => {
  it('shows the names, in one query for the cells drawn together', async () => {
    const one = render(ViewValue, { value: 'l1', hint: null, field: field('m2o') });
    const two = render(ViewValue, { value: 'l2', hint: null, field: field('reference') });
    const both = render(ViewValue, { value: ['l2', 'l1'], hint: null, field: field('m2m') });
    await waitFor(() => expect(one.container.textContent?.trim()).toBe('Annual leave'));
    expect(two.container.textContent?.trim()).toBe('Sick leave');
    expect(both.container.textContent?.trim()).toBe('Sick leave, Annual leave');
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('shows the id of a record the reader may not read, and no names for an empty field', async () => {
    const hidden = render(ViewValue, { value: 'l9', hint: null, field: field('m2o') });
    await waitFor(() => expect(hidden.container.textContent?.trim()).toBe('l9'));
    const empty = render(ViewValue, { value: null, hint: null, field: field('m2o') });
    expect(empty.container.textContent?.trim()).toBe('—');
  });

  it('shows the id when the names cannot be read', async () => {
    list.mockRejectedValueOnce(new Error('403'));
    const { container } = render(ViewValue, { value: 'l1', hint: null, field: field('m2o') });
    await waitFor(() => expect(container.textContent?.trim()).toBe('l1'));
  });
});
