import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The record table's filter: rows of field, operator and value become the data
 * API's `filter`, all or any of them (ADR 0085), and the same JSON is the link.
 */
const { list, url, replaceState } = vi.hoisted(() => ({
  list: vi.fn(async (_c: string, _p?: Record<string, string>) => ({
    records: [] as { id: string }[],
    pagination: { total: 0, page: 1, limit: 25, pages: 0 },
  })),
  url: { current: new URL('http://localhost/collections/orders') },
  replaceState: vi.fn(),
}));
vi.mock('#lib/api.js', () => ({
  dataApi: { list, delete: vi.fn(), bulkDelete: vi.fn() },
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('#lib/stores/realtime.svelte.js', () => ({ realtime: { onCollection: () => () => {} } }));
vi.mock('$app/navigation', () => ({ replaceState, goto: vi.fn() }));
vi.mock('$app/state', () => ({
  page: {
    get url() {
      return url.current;
    },
  },
}));

import CollectionDataTable from './CollectionDataTable.svelte';
import { fromFilterParam, rowOps, toFilterParam } from './record-filter.js';
import type { CollectionField, FieldType } from './types.js';

const TYPES: FieldType[] = [
  { type: 'text', filterOperators: ['eq', 'neq', 'contains', 'is_null'] },
  { type: 'number', filterOperators: ['eq', 'gt', 'in', 'is_null'] },
  { type: 'boolean', filterOperators: ['eq'] },
  { type: 'enum', filterOperators: ['eq', 'in', 'is_null'] },
  { type: 'datetime', filterOperators: ['eq', 'gte'] },
  { type: 'secret', filterOperators: [] },
];
const FIELDS: CollectionField[] = [
  { name: 'title', type: 'text' },
  { name: 'total', type: 'number' },
  { name: 'paid', type: 'boolean' },
  { name: 'state', type: 'enum', options: { values: ['open', 'closed'] } },
  { name: 'token', type: 'secret' },
];

function mount() {
  return render(CollectionDataTable, {
    props: {
      collectionName: 'orders',
      customFields: FIELDS,
      tableColumns: FIELDS,
      m2oTargetMap: {},
      filterFields: FIELDS,
      fieldTypes: TYPES,
      onCreate: vi.fn(),
      onEdit: vi.fn(),
    },
  });
}
type View = ReturnType<typeof mount>;
const sent = () => JSON.parse(list.mock.calls.at(-1)?.[1]?.filter ?? 'null');
const pick = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
const type = (el: HTMLElement, value: string) => fireEvent.input(el, { target: { value } });

async function open(view: View) {
  await waitFor(() => expect(list).toHaveBeenCalled());
  await fireEvent.click(view.getByRole('button', { name: /^Filter/ }));
}
const addRow = (view: View) => fireEvent.click(view.getByRole('button', { name: /Add condition/ }));

beforeEach(() => {
  list.mockClear();
  replaceState.mockClear();
  url.current = new URL('http://localhost/collections/orders');
});
afterEach(cleanup);

describe('rowOps', () => {
  const ops = (f: Partial<CollectionField>) =>
    rowOps({ name: 'x', type: 'text', ...f } as CollectionField, TYPES);

  it("offers a type's declared operators, less the ones a row cannot hold", () => {
    expect(ops({ type: 'number' })).toEqual(['eq', 'gt', 'is_null']);
  });

  it('offers none for a type without operators, an unknown one or an encrypted field', () => {
    expect(ops({ type: 'secret' })).toEqual([]);
    expect(ops({ type: 'nope' })).toEqual([]);
    expect(ops({ encrypted: true })).toEqual([]);
  });

  it('asks only whether a field that stores a list is empty', () => {
    expect(ops({ type: 'enum', options: { multiple: true } })).toEqual(['is_null']);
  });
});

describe('the filter parameter', () => {
  it('reads back what it wrote, the same field twice included', () => {
    const filter = {
      any: true,
      rows: [
        { field: 'title', op: 'contains' as const, value: 'a"b' },
        { field: 'title', op: 'is_null' as const, value: '' },
      ],
    };
    const param = toFilterParam(filter);
    expect(JSON.parse(param)).toEqual({
      _or: [{ title: { contains: 'a"b' } }, { title: { is_null: true } }],
    });
    expect(fromFilterParam(param)).toEqual(filter);
  });

  it('leaves out a row that still waits for its value', () => {
    const rows = [{ field: 'title', op: 'eq' as const, value: ' ' }];
    expect(toFilterParam({ any: false, rows })).toBe('');
  });

  it.each([
    null,
    '',
    '{',
    '[]',
    '{"title":{"eq":1}}',
    '{"_and":[{"title":{"near":"1"}}]}',
    '{"_and":[{}]}',
  ])('holds no rows for %s', (param) => expect(fromFilterParam(param).rows).toEqual([]));
});

describe('the table filtered', () => {
  it('sends all of the conditions, then any of them, and links to it', async () => {
    const view = mount();
    await open(view);
    await addRow(view);
    await type(view.getByLabelText('Value'), 'cluj');
    await addRow(view);
    await pick(view.getAllByLabelText('Field')[1], 'total');
    await pick(view.getAllByLabelText('Operator')[1], 'gt');
    await type(view.getAllByLabelText('Value')[1], '10');
    const conditions = [{ title: { contains: 'cluj' } }, { total: { gt: '10' } }];
    await waitFor(() => expect(sent()).toEqual({ _and: conditions }));

    await pick(view.getByLabelText('How conditions combine'), 'any');
    await waitFor(() => expect(sent()).toEqual({ _or: conditions }));
    expect(list.mock.calls.at(-1)?.[1]?.page).toBe('1');
    const link = replaceState.mock.calls.at(-1)?.[0] as URL;
    expect(JSON.parse(link.searchParams.get('filter') ?? '')).toEqual({ _or: conditions });
  });

  it('offers declared choices, and no field that cannot be filtered', async () => {
    const view = mount();
    await open(view);
    await addRow(view);
    const field = view.getByLabelText('Field') as HTMLSelectElement;
    expect([...field.options].map((o) => o.value)).toEqual([
      'title',
      'total',
      'paid',
      'state',
      'created_at',
      'updated_at',
    ]);
    await pick(field, 'state');
    const value = view.getByLabelText('Value') as HTMLSelectElement;
    expect([...value.options].map((o) => o.value)).toEqual(['', 'open', 'closed']);
    await pick(value, 'open');
    await waitFor(() => expect(sent()).toEqual({ _and: [{ state: { eq: 'open' } }] }));
  });

  it('sends a date and time as the instant it names', async () => {
    const view = mount();
    await open(view);
    await addRow(view);
    await pick(view.getByLabelText('Field'), 'created_at');
    await type(view.getByLabelText('Value'), '2026-01-02T03:04:05');
    const at = new Date('2026-01-02T03:04:05').toISOString();
    await waitFor(() => expect(sent()).toEqual({ _and: [{ created_at: { eq: at } }] }));
  });

  it('opens a link filtered, and says that nothing matches rather than that nothing is there', async () => {
    const filter = '{"_and":[{"title":{"contains":"cluj"}}]}';
    url.current = new URL(
      `http://localhost/collections/orders?filter=${encodeURIComponent(filter)}`,
    );
    const view = mount();
    await waitFor(() => expect(list.mock.calls[0]?.[1]?.filter).toBe(filter));
    expect((view.getByLabelText('Value') as HTMLInputElement).value).toBe('cluj');
    await view.findByText('No records match the filter');
    expect(view.queryByText('Add first record')).toBeNull();

    await fireEvent.click(view.getByRole('button', { name: 'Clear filter' }));
    await waitFor(() => expect(list.mock.calls.at(-1)?.[1]?.filter).toBeUndefined());
  });

  it('drops the filter when the collection changes', async () => {
    const filter = '{"_and":[{"title":{"contains":"cluj"}}]}';
    url.current = new URL(
      `http://localhost/collections/orders?filter=${encodeURIComponent(filter)}`,
    );
    const view = mount();
    await waitFor(() => expect(list).toHaveBeenCalled());
    await view.rerender({ collectionName: 'invoices' });
    await waitFor(() => expect(list).toHaveBeenCalledWith('invoices', expect.anything()));
    expect(list.mock.calls.at(-1)?.[1]?.filter).toBeUndefined();
  });
});
