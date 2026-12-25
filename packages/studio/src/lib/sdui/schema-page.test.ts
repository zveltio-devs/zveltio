import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * A selection is made from the rows on screen. When the resource, the page or a
 * filter changes those rows are replaced, so the ids must not survive: a bulk
 * action taken afterwards posted the previous tab's ids to this resource's
 * endpoint.
 */
const rowsByTab: Record<string, { id: string; name: string }[]> = {
  invoices: [{ id: 'inv-1', name: 'Invoice 1' }],
  payments: [{ id: 'pay-1', name: 'Payment 1' }],
};

const patch = vi.fn(async (_url: string, _body: unknown) => ({}));
const get = vi.fn(async (url: string) =>
  url.includes('payments') ? rowsByTab.payments : rowsByTab.invoices,
);
vi.mock('#lib/api.js', () => ({
  api: {
    get: (url: string) => get(url),
    post: vi.fn(),
    patch: (url: string, body: unknown) => patch(url, body),
    put: vi.fn(),
    delete: vi.fn(),
    fetch: vi.fn(),
  },
}));

const schema = {
  title: 'Billing',
  resources: ['invoices', 'payments'].map((id) => ({
    id,
    label: id,
    dataSource: `/ext/billing/${id}`,
    selectable: true,
    bulkActions: [{ id: 'archive', label: 'archive', endpoint: `/ext/billing/${id}/archive` }],
    columns: [{ key: 'name', label: 'name', editable: { endpoint: `/ext/billing/${id}/{id}` } }],
  })),
};

afterEach(cleanup);

describe('SchemaPage inline edit', () => {
  it('saves on change, not on a blur that changed nothing', async () => {
    const { default: SchemaPage } = await import('./SchemaPage.svelte');
    const { container } = render(SchemaPage, { props: { schema, extName: 'billing' } });

    const cell = () => container.querySelector<HTMLInputElement>('tbody input.input-xs');
    await waitFor(() => expect(cell()).toBeTruthy());

    // Tabbing through the table must not PATCH every cell it passes.
    await fireEvent.blur(cell()!);
    expect(patch).not.toHaveBeenCalled();

    await fireEvent.input(cell()!, { target: { value: 'Invoice 2' } });
    await fireEvent.change(cell()!);
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
  }, 60_000);
});

describe('SchemaPage selection', () => {
  it('drops the selection when the active resource changes', async () => {
    const { default: SchemaPage } = await import('./SchemaPage.svelte');
    const { container, getByText } = render(SchemaPage, {
      props: { schema, extName: 'billing' },
    });

    const rowBox = () =>
      container.querySelectorAll<HTMLInputElement>('tbody input[type="checkbox"]')[0];
    await waitFor(() => expect(rowBox()).toBeTruthy());
    await fireEvent.click(rowBox());
    await waitFor(() => expect(container.textContent).toContain('1 selected'));

    await fireEvent.click(getByText('payments'));

    await waitFor(() => expect(container.textContent).not.toContain('1 selected'));
  }, 60_000);
});

describe('SchemaPage create form', () => {
  it('ties every label to its field, of every type, and names the cells of repeated lines', async () => {
    get.mockImplementationOnce(async () => []);
    const createSchema = {
      title: 'Orders',
      newLabel: 'New order',
      resources: [
        {
          id: 'orders',
          label: 'orders',
          dataSource: '/api/orders',
          columns: [{ key: 'name', label: 'name' }],
          form: {
            endpoint: '/api/orders',
            fields: [
              { name: 'title', label: 'The title', required: true },
              { name: 'amount', label: 'The amount', type: 'number' as const },
              { name: 'notes', label: 'The notes', type: 'textarea' as const },
              { name: 'meta', label: 'The meta', type: 'json' as const },
              { name: 'urgent', label: 'The flag', type: 'boolean' as const },
              { name: 'scan', label: 'The scan', type: 'file' as const },
              { name: 'kind', label: 'The kind', type: 'select' as const, options: [] },
            ],
            repeatable: {
              name: 'lines',
              label: 'Lines',
              addLabel: 'Add line',
              columns: [{ name: 'qty', label: 'The quantity', type: 'number' as const }],
            },
          },
        },
      ],
    };
    const { default: SchemaPage } = await import('./SchemaPage.svelte');
    const { findByText, findByLabelText, getByLabelText } = render(SchemaPage, {
      props: { schema: createSchema, extName: 'orders' } as never,
    });
    await fireEvent.click(await findByText('New order'));
    expect((await findByLabelText('The title *')).tagName).toBe('INPUT');
    expect(getByLabelText('The amount')).toHaveProperty('type', 'number');
    expect(getByLabelText('The notes').tagName).toBe('TEXTAREA');
    expect(getByLabelText('The meta').tagName).toBe('TEXTAREA');
    expect(getByLabelText('The flag')).toHaveProperty('type', 'checkbox');
    expect(getByLabelText('The scan')).toHaveProperty('type', 'file');
    expect(getByLabelText('The kind').tagName).toBe('SELECT');
    expect(getByLabelText('The quantity')).toHaveProperty('type', 'number');
  }, 60_000);

  it('shows an object default of a json field as JSON, not [object Object]', async () => {
    get.mockImplementationOnce(async () => []);
    const createSchema = {
      title: 'Rules',
      newLabel: 'New rule',
      resources: [
        {
          id: 'rules',
          label: 'rules',
          dataSource: '/api/rules',
          columns: [{ key: 'name', label: 'name' }],
          form: {
            endpoint: '/api/rules',
            fields: [{ name: 'config', label: 'config', type: 'json' as const, default: { a: 1 } }],
          },
        },
      ],
    };
    const { default: SchemaPage } = await import('./SchemaPage.svelte');
    const { findByText } = render(SchemaPage, {
      props: { schema: createSchema, extName: 'rules' } as never,
    });
    await fireEvent.click(await findByText('New rule'));
    await waitFor(() => expect(document.querySelector('textarea')).toBeTruthy());
    expect(JSON.parse(document.querySelector('textarea')!.value)).toEqual({ a: 1 });
  }, 60_000);
});

/**
 * The edit form is filled from the LIST row. A field the list does not carry
 * (an edge function's `env_vars`, kept out of the list because it holds
 * secrets) got the blank default, and the PATCH sent it: editing the function
 * from this page replaced its env vars with `{}`. A json field the row does
 * carry arrived as an object, which the textarea showed as `[object Object]`
 * and the payload could not parse back.
 */
describe('SchemaPage edit form', () => {
  it('does not send a field the row did not carry; round-trips a json value it did', async () => {
    patch.mockClear();
    get.mockImplementation(async () => [{ id: 'fn-1', name: 'probe', tags: ['a', 'b'] }]);
    const editSchema = {
      title: 'Functions',
      resources: [
        {
          id: 'functions',
          label: 'functions',
          dataSource: '/ext/fns',
          columns: [{ key: 'name', label: 'name' }],
          rowActions: [{ id: 'edit', kind: 'edit' as const, label: 'edit' }],
          form: {
            endpoint: '/ext/fns',
            fields: [
              { name: 'name', label: 'name' },
              { name: 'tags', label: 'tags', type: 'json' as const },
              { name: 'env_vars', label: 'env', type: 'json' as const, default: '{}' },
            ],
          },
        },
      ],
    };
    const { default: SchemaPage } = await import('./SchemaPage.svelte');
    const { container } = render(SchemaPage, { props: { schema: editSchema, extName: 'fns' } });
    const edit = () => container.querySelector<HTMLButtonElement>('button[title="edit"]');
    await waitFor(() => expect(edit()).toBeTruthy());
    await fireEvent.click(edit()!);
    const form = await waitFor(() => {
      const f = document.querySelector('form');
      expect(f).toBeTruthy();
      return f!;
    });
    await fireEvent.submit(form);
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    const [url, body] = patch.mock.calls[0]!;
    expect(url).toBe('/ext/fns/fn-1');
    expect(body).toEqual({ name: 'probe', tags: ['a', 'b'] });

    // Changed, it is sent.
    await fireEvent.click(edit()!);
    const env = await waitFor(() => {
      const t = document.querySelectorAll<HTMLTextAreaElement>('form textarea')[1];
      expect(t).toBeTruthy();
      return t!;
    });
    await fireEvent.input(env, { target: { value: '{"A":"1"}' } });
    await fireEvent.submit(document.querySelector('form')!);
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    expect(patch.mock.calls[1]![1]).toEqual({
      name: 'probe',
      tags: ['a', 'b'],
      env_vars: { A: '1' },
    });
  }, 60_000);
});

/**
 * A filter on a data API source: the data API filters on `field[eq]` and
 * ignores a bare `field=`, and the source already carries a query string, so
 * the filter joins it with `&` (it was appended after a second `?`, landing
 * inside the previous parameter's value).
 */
describe('SchemaPage filters', () => {
  it('sends a data API filter as field[eq], joined to the source query', async () => {
    get.mockReset();
    get.mockImplementation(async () => []);
    const filterSchema = {
      title: 'Requests',
      resources: [
        {
          id: 'requests',
          label: 'requests',
          dataSource: '/api/data/requests?sort=created_at',
          filters: [
            {
              param: 'status',
              options: [
                { value: '', label: 'all' },
                { value: 'pending', label: 'pending' },
              ],
            },
          ],
          columns: [{ key: 'name', label: 'name' }],
        },
      ],
    };
    const { default: SchemaPage } = await import('./SchemaPage.svelte');
    const { getByText } = render(SchemaPage, { props: { schema: filterSchema, extName: 'x' } });
    await waitFor(() => expect(get).toHaveBeenCalled());
    await fireEvent.click(getByText('pending'));
    await waitFor(() =>
      expect(get).toHaveBeenCalledWith('/api/data/requests?sort=created_at&status%5Beq%5D=pending'),
    );
  }, 60_000);
});

describe('SchemaPage field download', () => {
  it('reads the record through the data API and saves its field under the row-filled name', async () => {
    get.mockReset();
    get.mockImplementation((async (url: string) =>
      url.startsWith('/api/data/files')
        ? { records: [{ id: 'f-1', xml: '<a/>' }] }
        : [{ id: 'x-1', cui: '18547290', from: '2026-01-01T00:00:00.000Z' }]) as never);
    const saved: { name: string; blob: Blob }[] = [];
    URL.createObjectURL = vi.fn((b: Blob) => {
      saved.push({ name: '', blob: b });
      return 'blob:x';
    });
    URL.revokeObjectURL = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved[saved.length - 1].name = this.download;
    });
    const dlSchema = {
      title: 'Exports',
      resources: [
        {
          id: 'exports',
          label: 'exports',
          dataSource: '/api/data/exports',
          columns: [{ key: 'cui', label: 'cui' }],
          rowActions: [
            {
              id: 'dl',
              kind: 'download' as const,
              label: 'dl',
              endpoint: '/api/data/files?export_id[eq]={id}&limit=1',
              field: 'xml',
              filename: 'SAFT_{cui}_{from}.xml',
            },
          ],
        },
      ],
    };
    const { default: SchemaPage } = await import('./SchemaPage.svelte');
    const { findByTitle } = render(SchemaPage, {
      props: { schema: dlSchema, extName: 'x', collections: ['exports', 'files'] },
    });
    await fireEvent.click(await findByTitle('dl'));
    await waitFor(() => expect(saved[0]?.name).toBe('SAFT_18547290_2026-01-01.xml'));
    expect(get).toHaveBeenCalledWith('/api/data/files?export_id[eq]=x-1&limit=1');
    expect(await saved[0].blob.text()).toBe('<a/>');
    click.mockRestore();
  }, 60_000);
});

/** A select compares by value: `false` matched no `'false'` option, so the switch was blank. */
describe('SchemaPage inline select', () => {
  it('shows the choice a boolean column holds', async () => {
    get.mockResolvedValue([{ id: 'r-1', is_active: false }] as never);
    const options = ['true', 'false'].map((value) => ({ value, label: value }));
    const onOff = {
      title: 'Rules',
      resources: [
        {
          id: 'rules',
          label: 'rules',
          dataSource: '/api/validation/rules',
          columns: [{ key: 'is_active', label: 'on', editable: { endpoint: '/x', options } }],
        },
      ],
    };
    const { default: SchemaPage } = await import('./SchemaPage.svelte');
    const { container } = render(SchemaPage, { props: { schema: onOff, extName: 'x' } });
    const select = () => container.querySelector<HTMLSelectElement>('tbody select');
    await waitFor(() => expect(select()?.value).toBe('false'));
  }, 60_000);
});
