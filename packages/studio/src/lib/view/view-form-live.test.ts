import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { lineWrites } from './engine.js';

/**
 * The `view/2` form and list keys ADR 0042 slice 2 left as a notice: a
 * collection form's `lines` (records of another collection pointing at the
 * record), `recalc`, `autosave`, and a list's `realtime`, against a mocked
 * engine.
 */
type Row = Record<string, unknown>;
let tables: Record<string, Row[]> = {};
const get = vi.fn(async (c: string, id: string) => {
  const r = tables[c]?.find((x) => x.id === id);
  if (!r) throw Object.assign(new Error('gone'), { status: 404 });
  return { ...r };
});
const list = vi.fn(async (c: string, p: Record<string, unknown> = {}) => {
  let records = [...(tables[c] ?? [])];
  const filter = JSON.parse(String(p.filter ?? '{}')) as Record<string, { eq?: unknown }>;
  for (const [f, ops] of Object.entries(filter)) records = records.filter((r) => r[f] === ops.eq);
  if (p.sort) records.sort((a, b) => Number(a[String(p.sort)]) - Number(b[String(p.sort)]));
  return { records, pagination: { total: records.length } };
});
const create = vi.fn(async (_c: string, d: Row) => ({ ...d, id: 'new1' }));
const update = vi.fn(async (_c: string, id: string, d: Row) => ({ id, ...d }));
const bulkCreate = vi.fn(async (_c: string, rs: Row[]) => ({
  created: rs.length,
  records: rs.map((_, i) => ({ id: `l-new${i}` })),
}));
const bulkUpdate = vi.fn(async (_c: string, rs: Row[]) => ({ updated: rs.length }));
const bulkDelete = vi.fn(async (_c: string, ids: string[]) => ({ deleted: ids.length }));
const post = vi.fn(async (_url: string, _body: unknown): Promise<unknown> => ({ result: null }));

vi.mock('#lib/api.js', () => ({
  api: {
    get: async (url: string) => {
      if (url === '/api/data') {
        return {
          collections: [
            {
              name: 'invoices',
              fields: [
                { name: 'client', type: 'text' },
                { name: 'total', type: 'number', readonly: true },
              ],
            },
            {
              name: 'rates',
              fields: [
                { name: 'title', type: 'text', required: true },
                { name: 'percent', type: 'decimal', required: true, defaultValue: 2.25 },
                { name: 'active', type: 'boolean', defaultValue: true },
                { name: 'note', type: 'text', defaultValue: 'none' },
                { name: 'extra', type: 'json', defaultValue: { a: 1 } },
              ],
            },
            {
              name: 'accounts',
              fields: [{ name: 'user', type: 'text' }],
              write_only_fields: [
                { name: 'api_key', type: 'secret', required: true },
                { name: 'webhook_secret', type: 'secret' },
              ],
            },
            {
              name: 'invoice_lines',
              display_name: 'Invoice lines',
              fields: [
                { name: 'invoice_id', type: 'm2o', options: { related_collection: 'invoices' } },
                { name: 'description', type: 'text', required: true },
                { name: 'quantity', type: 'integer' },
                { name: 'pos', type: 'integer' },
              ],
            },
          ],
        };
      }
      if (url === '/api/actions')
        return { actions: [{ extension: 'inv', name: 'totals', input: {} }] };
      throw new Error(`unexpected ${url}`);
    },
    post: (url: string, body: unknown) => post(url, body),
  },
  dataApi: {
    get: (c: string, id: string) => get(c, id),
    list: (c: string, p: Record<string, unknown>) => list(c, p),
    create: (c: string, d: Row) => create(c, d),
    update: (c: string, id: string, d: Row) => update(c, id, d),
    bulkCreate: (c: string, rs: Row[]) => bulkCreate(c, rs),
    bulkUpdate: (c: string, rs: Row[]) => bulkUpdate(c, rs),
    bulkDelete: (c: string, ids: string[]) => bulkDelete(c, ids),
  },
}));

/** The realtime store: a test fires the listener a list subscribed with. */
const listeners = new Map<string, Set<() => void>>();
vi.mock('#lib/stores/realtime.svelte.js', () => ({
  realtime: {
    onCollection: (c: string, fn: () => void) => {
      if (!listeners.has(c)) listeners.set(c, new Set());
      listeners.get(c)!.add(fn);
      return () => listeners.get(c)!.delete(fn);
    },
  },
}));

beforeEach(() => {
  tables = {
    invoices: [{ id: 'i1', client: 'ACME', total: 10 }],
    invoice_lines: [
      { id: 'l1', invoice_id: 'i1', description: 'Work', quantity: 2, pos: 1 },
      { id: 'l2', invoice_id: 'i1', description: 'Travel', quantity: 1, pos: 2 },
      { id: 'l9', invoice_id: 'other', description: 'Not ours', quantity: 1, pos: 1 },
    ],
  };
  for (const f of [get, list, create, update, bulkCreate, bulkUpdate, bulkDelete, post]) {
    f.mockClear();
  }
  listeners.clear();
});
afterEach(cleanup);
// Compiling the page and all it draws takes longer than one test may.
beforeAll(() => import('./ViewPage.svelte'), 60_000);

const LINES = { collection: 'invoice_lines', fk: 'invoice_id', order: 'pos' };

async function page(view: Record<string, unknown>, params: Record<string, string> = {}) {
  const { default: ViewPage } = await import('./ViewPage.svelte');
  return render(ViewPage, { props: { ext: 'inv', params, view } as never });
}

describe('a field no one is shown (`secret`)', () => {
  const VIEW = {
    type: 'form',
    collection: 'accounts',
    record: 'singleton',
    fields: ['user', 'api_key'],
    submit: [{ save: true, label: 'Save' }],
  };

  it('is asked for as a password, and sent once typed', async () => {
    tables.accounts = [];
    const { container, getByText } = await page(VIEW);
    const input = () => container.querySelector<HTMLInputElement>('input[type="password"]')!;
    await waitFor(() => expect(input()).toBeTruthy());
    expect(input().required).toBe(true);
    await fireEvent.input(input(), { target: { value: 'k1' } });
    await fireEvent.click(getByText('Save'));
    await waitFor(() => expect(create).toHaveBeenCalledWith('accounts', { api_key: 'k1' }));
  });

  it('is kept when left empty on a stored record, also after it was typed and taken back', async () => {
    tables.accounts = [{ id: 'a1', user: 'u' }];
    const { container, getByText } = await page(VIEW);
    const input = () => container.querySelector<HTMLInputElement>('input[type="password"]')!;
    await waitFor(() => expect(input()).toBeTruthy());
    expect(input().required).toBe(false);
    await fireEvent.input(input(), { target: { value: 'k' } });
    await fireEvent.input(input(), { target: { value: '' } });
    await fireEvent.click(getByText('Save'));
    await waitFor(() => expect(update).toHaveBeenCalledWith('accounts', 'a1', { user: 'u' }));
  });

  it('is removed with "Clear" on a stored record, unless it is required', async () => {
    tables.accounts = [{ id: 'a1', user: 'u' }];
    const { getByText, getAllByRole } = await page({
      ...VIEW,
      fields: ['user', 'api_key', 'webhook_secret'],
    });
    const clear = () => getAllByRole('button', { name: /^Clear: / });
    await waitFor(() => expect(clear()).toHaveLength(1));
    await fireEvent.click(clear()[0]!);
    expect(clear()[0]!.getAttribute('aria-pressed')).toBe('true');
    await fireEvent.click(getByText('Save'));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith('accounts', 'a1', { user: 'u', webhook_secret: null }),
    );
  });
});

describe('the lines of a collection form', () => {
  it("draws the record's own lines in order and writes what changed after the record", async () => {
    const { container, getByLabelText, getByText } = await page(
      { type: 'form', collection: 'invoices', record: { $param: 'id' }, lines: LINES },
      { id: 'i1' },
    );
    await waitFor(() =>
      expect(container.querySelector('[data-testid="view-lines-invoice_lines"]')).toBeTruthy(),
    );
    // Only the lines pointing at i1, in `pos`; neither `fk` nor `order` is a column.
    expect(list).toHaveBeenCalledWith('invoice_lines', expect.objectContaining({ sort: 'pos' }));
    expect(container.querySelectorAll('tbody tr')).toHaveLength(2);
    expect((getByLabelText('Description 1') as HTMLInputElement).value).toBe('Work');
    expect(container.querySelector('[aria-label^="Pos "], [aria-label^="Invoice"]')).toBeNull();
    expect(container.textContent).not.toContain('Not ours');
    expect(container.textContent).toContain('Invoice lines');
    expect(container.textContent).not.toMatch(/not drawn|notDrawn/i);

    await fireEvent.input(getByLabelText('Quantity 1'), { target: { value: '3' } });
    await fireEvent.click(getByLabelText(/2$/, { selector: 'button' }));
    await fireEvent.click(getByText(/\+/));
    await fireEvent.input(getByLabelText('Description 2'), { target: { value: 'Extra' } });
    await fireEvent.click(getByText(/save/i, { selector: 'button' }));

    await waitFor(() => expect(bulkCreate).toHaveBeenCalled());
    expect(update).toHaveBeenCalledWith('invoices', 'i1', expect.anything());
    expect(bulkDelete).toHaveBeenCalledWith('invoice_lines', ['l2']);
    expect(bulkUpdate).toHaveBeenCalledWith('invoice_lines', [{ id: 'l1', quantity: 3 }]);
    // A new line points at the record and comes after the last `pos`.
    expect(bulkCreate).toHaveBeenCalledWith('invoice_lines', [
      { description: 'Extra', invoice_id: 'i1', pos: 3 },
    ]);
  }, 60_000);

  it('creates the record first, then its lines pointing at the new id', async () => {
    const { container, getByLabelText, getByText } = await page({
      type: 'form',
      collection: 'invoices',
      lines: LINES,
    });
    await waitFor(() =>
      expect(container.querySelector('[data-testid="view-lines-invoice_lines"]')).toBeTruthy(),
    );
    // One empty line to start; a required cell left empty refuses the save.
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
    await fireEvent.input(getByLabelText('Quantity 1'), { target: { value: '4' } });
    await fireEvent.click(getByText(/save/i, { selector: 'button' }));
    expect(create).not.toHaveBeenCalled();
    await fireEvent.input(getByLabelText('Description 1'), { target: { value: 'Work' } });
    await fireEvent.click(getByText(/save/i, { selector: 'button' }));
    await waitFor(() => expect(bulkCreate).toHaveBeenCalled());
    expect(create).toHaveBeenCalledWith('invoices', {});
    expect(bulkCreate).toHaveBeenCalledWith('invoice_lines', [
      { description: 'Work', quantity: 4, invoice_id: 'new1', pos: 0 },
    ]);
    expect(bulkDelete).not.toHaveBeenCalled();
    expect(bulkUpdate).not.toHaveBeenCalled();
  }, 60_000);
});

describe('lineWrites', () => {
  it('sends nothing for lines unchanged, clears an emptied cell, skips an empty new line', () => {
    const loaded = [{ id: 'a', description: 'x', quantity: 2, pos: 4 }];
    expect(
      lineWrites(LINES, 'p', loaded, [{ ...loaded[0] }, {}], ['description', 'quantity']),
    ).toEqual({ create: [], update: [], remove: [] });
    expect(
      lineWrites(LINES, 'p', loaded, [{ id: 'a', description: 'x' }], ['description', 'quantity']),
    ).toEqual({ create: [], update: [{ id: 'a', quantity: null }], remove: [] });
  });
});

describe('recalc', () => {
  it('runs its action on the values as they change and merges what it returns', async () => {
    post.mockResolvedValue({ result: { total: 42 } });
    const { container, getByLabelText } = await page(
      {
        type: 'form',
        collection: 'invoices',
        record: { $param: 'id' },
        fields: ['client', 'total'],
        recalc: { action: 'totals', input: { client: { $record: 'client' } } },
      },
      { id: 'i1' },
    );
    await waitFor(() => expect(container.textContent).toContain('10'));
    // The values as read are the stored ones: nothing is recalculated for them.
    await new Promise((r) => setTimeout(r, 600));
    expect(post).not.toHaveBeenCalled();
    await fireEvent.input(getByLabelText(/client/i), { target: { value: 'Globex' } });
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/ext/inv/actions/totals', { client: 'Globex' }),
    );
    // `total` is read-only, shown as text: the merged value is drawn.
    await waitFor(() => expect(container.textContent).toContain('42'));
    expect(post).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toMatch(/recalc/);
  }, 60_000);
});

describe('autosave', () => {
  it('saves a stored record a moment after it changes, with no save button', async () => {
    const { container, getByLabelText, queryByText } = await page(
      { type: 'form', collection: 'invoices', record: { $param: 'id' }, autosave: true },
      { id: 'i1' },
    );
    await waitFor(() => expect(getByLabelText(/client/i)).toBeTruthy());
    expect(queryByText(/^save$/i, { selector: 'button' })).toBeNull();
    await fireEvent.input(getByLabelText(/client/i), { target: { value: 'Globex' } });
    expect(update).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        'invoices',
        'i1',
        expect.objectContaining({ client: 'Globex' }),
      ),
    );
    await waitFor(() => expect(container.querySelector('[role="status"]')).toBeTruthy());
    expect(update).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('waits for the first save of a record not stored yet', async () => {
    const { getByLabelText, getByText } = await page({
      type: 'form',
      collection: 'invoices',
      autosave: true,
    });
    await waitFor(() => expect(getByLabelText(/client/i)).toBeTruthy());
    await fireEvent.input(getByLabelText(/client/i), { target: { value: 'Globex' } });
    await new Promise((r) => setTimeout(r, 1200));
    expect(create).not.toHaveBeenCalled();
    expect(getByText(/save/i, { selector: 'button' })).toBeTruthy();
  }, 60_000);
});

describe('a realtime list', () => {
  it('reads its rows again after a change to its collection, and only when realtime', async () => {
    const { container } = await page({ type: 'list', collection: 'invoices', realtime: true });
    await waitFor(() => expect(container.textContent).toContain('ACME'));
    const reads = list.mock.calls.length;
    tables.invoices.push({ id: 'i2', client: 'Initech', total: 1 });
    for (const fn of listeners.get('invoices') ?? []) fn();
    await waitFor(() => expect(container.textContent).toContain('Initech'));
    expect(list.mock.calls.length).toBe(reads + 1);
    cleanup();
    expect(listeners.get('invoices')?.size ?? 0).toBe(0);

    await page({ type: 'list', collection: 'invoices' });
    expect(listeners.get('invoices')?.size ?? 0).toBe(0);
  }, 60_000);
});

describe('a new record starts from the default values of its collection', () => {
  const view = { spec: 'zveltio.view/2', type: 'form', collection: 'rates' };

  it('shows them, and sends only those the user changed', async () => {
    const { getByRole, getByLabelText } = await page(view);
    await waitFor(() =>
      expect((getByLabelText(/percent/i) as HTMLInputElement).value).toBe('2.25'),
    );
    expect((getByLabelText(/active/i) as HTMLInputElement).checked).toBe(true);
    await fireEvent.input(getByLabelText(/title/i), { target: { value: '2026' } });
    await fireEvent.input(getByLabelText(/note/i), { target: { value: '' } });
    await fireEvent.click(getByLabelText(/active/i));
    await fireEvent.click(getByRole('button', { name: /save/i }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    // An untouched default is the engine's to fill in; the emptied one is sent as empty.
    expect(create.mock.calls[0]?.[1]).toEqual({ title: '2026', active: false, note: null });
  });

  it('the form a list opens uses the labels of the list', async () => {
    const { getByRole, getByLabelText } = await page({
      spec: 'zveltio.view/2',
      type: 'list',
      collection: 'rates',
      fields: [{ field: 'percent', label: 'Rate in percent' }],
      create: true,
    });
    await waitFor(() => getByRole('button', { name: /new/i }));
    await fireEvent.click(getByRole('button', { name: /new/i }));
    await waitFor(() =>
      expect((getByLabelText(/Rate in percent/) as HTMLInputElement).value).toBe('2.25'),
    );
    expect(getByLabelText(/title/i)).toBeTruthy();
  });

  it('a stored record keeps its own values', async () => {
    tables.rates = [{ id: 'r1', title: 'Old', percent: null, active: false }];
    const { getByLabelText } = await page({ ...view, record: { $param: 'id' } }, { id: 'r1' });
    await waitFor(() => expect((getByLabelText(/title/i) as HTMLInputElement).value).toBe('Old'));
    expect((getByLabelText(/percent/i) as HTMLInputElement).value).toBe('');
    expect((getByLabelText(/active/i) as HTMLInputElement).checked).toBe(false);
  });
});
