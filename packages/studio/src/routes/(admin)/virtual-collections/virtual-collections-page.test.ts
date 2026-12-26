import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fieldsOf } from './source-fields.js';

/**
 * The connection test used to dial the source from the browser, credential
 * included, outside the engine's address checks. Creating sent one `uuid`
 * field named `id`, which the engine refuses, and nothing could be changed or
 * deleted afterwards.
 */
const { get, post, put, del, own, row } = vi.hoisted(() => {
  const row = {
    name: 'products',
    source_type: 'virtual',
    fields: [{ name: 'title', type: 'text', required: true }],
    virtual_config: {
      source_url: 'https://shop.example.com/api',
      auth_type: 'bearer',
      list_endpoint: '/products',
      list_path: '$.items',
      id_field: 'sku',
      field_mapping: { title: 'name' },
      max_page_size: 50,
    },
  };
  return {
    row,
    get: vi.fn(
      async (path: string): Promise<unknown> =>
        path.endsWith('field-types')
          ? { field_types: [{ type: 'text' }, { type: 'number' }, { type: 'm2o' }] }
          : { collections: [row, { name: 'orders', source_type: 'table' }] },
    ),
    post: vi.fn(
      async (_path: string, _body?: unknown): Promise<unknown> => ({
        ok: true,
        total: 3,
        sample: { id: 'A1', sku: 'A1', unitPrice: 12.5, tags: ['x'] },
      }),
    ),
    put: vi.fn(async (_path: string, _body?: unknown) => ({})),
    del: vi.fn(async (_name: string) => ({})),
    own: vi.fn(async (_path: string): Promise<unknown> => ({ collections: [] })),
  };
});

vi.mock('#lib/api.js', () => ({
  api: { get: own, post, put, delete: del },
  collectionsApi: {
    list: () => get('/api/collections'),
    fieldTypes: () => get('/api/collections/field-types'),
    delete: del,
  },
  invalidateCollectionsCache: vi.fn(),
}));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('$app/paths', () => ({
  resolve: (p: string) => `/admin/${p}`,
  asset: (p: string) => `/admin/${p}`,
}));
const page = vi.hoisted(() => ({ url: new URL('http://x/admin/virtual-collections') }));
vi.mock('$app/state', () => ({ page }));

import Page from './+page.svelte';

const type = (label: RegExp, value: string) =>
  fireEvent.input(screen.getByLabelText(label), { target: { value } });
const submit = () => fireEvent.submit(document.querySelector('form') as HTMLFormElement);

beforeEach(() => {
  page.url = new URL('http://x/admin/virtual-collections');
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('virtual collections', () => {
  it('tests through the engine and takes the fields of the answer', async () => {
    const fromBrowser = vi.spyOn(globalThis, 'fetch');
    render(Page);
    await screen.findByText('products');
    await fireEvent.click(screen.getByText('New virtual collection'));
    await type(/Collection name/, 'goods');
    await type(/Source URL/, 'https://shop.example.com/api');
    await type(/ID field/, 'sku');
    await fireEvent.click(screen.getByText('Test connection'));
    await screen.findByText('Take the fields from the source');
    // The wrong field first: its records could be listed, not opened.
    await type(/ID field/, 'code');
    await screen.findByText(/The first record has no "code"/);
    await type(/ID field/, 'sku');
    expect(screen.queryByText(/The first record has no/)).toBeNull();
    await fireEvent.click(await screen.findByText('Take the fields from the source'));
    expect(post.mock.calls[0]).toMatchObject([
      '/api/collections/virtual-test',
      { source_url: 'https://shop.example.com/api', id_field: 'sku' },
    ]);
    expect(fromBrowser).not.toHaveBeenCalled();

    await submit();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1]).toMatchObject([
      '/api/collections',
      {
        name: 'goods',
        source_type: 'virtual',
        fields: [
          { name: 'unit_price', type: 'number' },
          { name: 'tags', type: 'json' },
        ],
        virtual_config: { field_mapping: { unit_price: 'unitPrice' } },
      },
    ]);
  });

  it('changes one without the credential it cannot show, and keeps what the form does not', async () => {
    page.url = new URL('http://x/admin/virtual-collections?edit=products');
    render(Page);
    await screen.findByText(/Leave it empty to keep it/);
    await type(/Path of the list/, '/goods');
    await submit();
    await waitFor(() => expect(put).toHaveBeenCalledOnce());
    const [path, body] = put.mock.calls[0]!;
    expect(path).toBe('/api/collections/products/virtual');
    expect(JSON.parse(JSON.stringify(body))).toEqual({
      fields: row.fields,
      virtual_config: { ...row.virtual_config, list_endpoint: '/goods' },
    });
  });

  it('asks for the credential again when the source moves to another server', async () => {
    page.url = new URL('http://x/admin/virtual-collections?edit=products');
    render(Page);
    await screen.findByText(/Leave it empty to keep it/);
    const credential = screen.getByLabelText(/Auth value/) as HTMLInputElement;
    await type(/Source URL/, 'https://shop.example.com/v2');
    expect(credential.required).toBe(false);
    await type(/Source URL/, 'https://other.example.com/api');
    expect(credential.required).toBe(true);
    expect(screen.queryByText(/Leave it empty to keep it/)).toBeNull();
  });

  it('deletes one after asking', async () => {
    render(Page);
    await fireEvent.click(await screen.findByLabelText('Delete: products'));
    expect(del).not.toHaveBeenCalled();
    await fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(del).toHaveBeenCalledWith('products'));
  });

  it('leaves the source to the tenants where each has its own', async () => {
    const virtual_config = { source: 'tenant', list_endpoint: '/orders', field_mapping: {} };
    get.mockImplementation(async (path) =>
      path.endsWith('field-types')
        ? { field_types: [{ type: 'text' }] }
        : { collections: [{ ...row, virtual_config }] },
    );
    page.url = new URL('http://x/admin/virtual-collections?edit=products');
    render(Page);
    await screen.findByLabelText(/Path of the list/);
    await type(/Path of the list/, '/o');
    expect(screen.queryByLabelText(/Source URL|Auth/)).toBeNull();
    expect(screen.queryByText('Test connection')).toBeNull();
    expect(document.body.textContent).not.toContain('undefined');
    await submit();
    await waitFor(() => expect(put).toHaveBeenCalledOnce());
    expect(JSON.parse(JSON.stringify(put.mock.calls[0]![1])).virtual_config).toEqual({
      ...virtual_config,
      list_endpoint: '/o',
      list_path: '$.data',
      id_field: 'id',
    });
  });
});

describe('one source per tenant', () => {
  const URLS = '/api/tenants/current/virtual-sources';
  const mine = (source: unknown) =>
    own.mockImplementation(async (path) =>
      path === URLS
        ? {
            collections: [
              { name: 'orders', display_name: 'Orders', has_source: source !== null },
              { name: 'stock', display_name: null, has_source: false },
            ],
          }
        : { source },
    );
  const sent = (call: unknown[]) => JSON.parse(JSON.stringify(call));

  it('says which have no source, and sets one', async () => {
    mine(null);
    render(Page);
    expect((await screen.findAllByText('No source yet')).length).toBe(2);
    await fireEvent.click(screen.getByLabelText('Source of "Orders"'));
    await screen.findByLabelText(/Source URL/);
    await type(/Source URL/, 'https://a.example.com/api');
    await fireEvent.change(screen.getByLabelText('Auth type'), { target: { value: 'bearer' } });
    expect((screen.getByLabelText('Auth value') as HTMLInputElement).required).toBe(true);
    await type(/Auth value/, 'token-of-a');
    await submit();
    await waitFor(() => expect(put).toHaveBeenCalledOnce());
    expect(sent(put.mock.calls[0]!)).toEqual([
      `${URLS}/orders`,
      { source_url: 'https://a.example.com/api', auth_type: 'bearer', auth_value: 'token-of-a' },
    ]);
  });

  it('keeps the credential on the same server and asks for it on another', async () => {
    mine({ source_url: 'https://a.example.com/api', auth_type: 'bearer' });
    render(Page);
    await fireEvent.click(await screen.findByLabelText('Source of "Orders"'));
    await screen.findByText(/Leave it empty to keep it/);
    const credential = screen.getByLabelText('Auth value') as HTMLInputElement;
    expect(credential.value).toBe('');
    await type(/Source URL/, 'https://b.example.com/api');
    expect(credential.required).toBe(true);
    await type(/Source URL/, 'https://a.example.com/v2');
    expect(credential.required).toBe(false);
    await submit();
    await waitFor(() => expect(put).toHaveBeenCalledOnce());
    expect(sent(put.mock.calls[0]!)[1]).toEqual({
      source_url: 'https://a.example.com/v2',
      auth_type: 'bearer',
    });
  });

  it('tests one before it is saved', async () => {
    mine({ source_url: 'https://a.example.com/api', auth_type: 'bearer' });
    render(Page);
    await fireEvent.click(await screen.findByLabelText('Source of "Orders"'));
    await screen.findByText(/Leave it empty to keep it/);
    post.mockResolvedValueOnce({ ok: true, total: 3 });
    await fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    await screen.findByText(/the source returned 3 rows/);
    expect(sent(post.mock.calls[0]!)).toEqual([
      `${URLS}/orders/test`,
      { source_url: 'https://a.example.com/api', auth_type: 'bearer' },
    ]);
    post.mockResolvedValueOnce({ ok: false, error: 'Virtual source returned 401: no' });
    await fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    await screen.findByText('Virtual source returned 401: no');
    expect(put).not.toHaveBeenCalled();
  });

  it('removes one after asking', async () => {
    mine({ source_url: 'https://a.example.com/api', auth_type: 'none' });
    render(Page);
    await fireEvent.click(await screen.findByLabelText('Remove the source: Orders'));
    expect(del).not.toHaveBeenCalled();
    await fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(del).toHaveBeenCalledWith(`${URLS}/orders`));
  });

  it('is all the administrator of a tenant sees', async () => {
    mine(null);
    get.mockRejectedValue(Object.assign(new Error('Admin access required'), { status: 403 }));
    render(Page);
    await screen.findByText('Sources of your tenant');
    await waitFor(() => expect(screen.queryByText('New virtual collection')).toBeNull());
    expect(screen.queryByText('Admin access required')).toBeNull();
    expect(screen.queryByText('No virtual collections yet.')).toBeNull();
  });

  it('is not shown to who is not the administrator of the tenant', async () => {
    get.mockResolvedValue({ collections: [], field_types: [] });
    own.mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 }));
    render(Page);
    await screen.findByText('New virtual collection');
    await waitFor(() => expect(own).toHaveBeenCalled());
    expect(screen.queryByText('Sources of your tenant')).toBeNull();
    expect(screen.queryByText('Forbidden')).toBeNull();
  });

  it('is a choice of the instance administrator, sent with no address and no credential', async () => {
    own.mockResolvedValue({ collections: [] });
    get.mockImplementation(async (path) =>
      path.endsWith('field-types') ? { field_types: [{ type: 'text' }] } : { collections: [row] },
    );
    page.url = new URL('http://x/admin/virtual-collections?edit=products');
    render(Page);
    await fireEvent.click(await screen.findByLabelText('Each tenant has its own source'));
    expect(screen.queryByLabelText(/Source URL|Auth/)).toBeNull();
    await submit();
    await waitFor(() => expect(put).toHaveBeenCalledOnce());
    const { source_url: _, auth_type: __, ...shape } = row.virtual_config;
    expect(sent(put.mock.calls[0]!)[1].virtual_config).toEqual({ ...shape, source: 'tenant' });
  });
});

describe('fieldsOf', () => {
  it('gives names the engine takes', () => {
    const sample = { id: 1, createdAt: '2026-12-25T08:00:00Z', 'E-mail': 'a@b.test', '2fa': true };
    expect(fieldsOf(sample, 'id')).toEqual([
      { name: 'source_created_at', type: 'datetime', source: 'createdAt' },
      { name: 'e_mail', type: 'text', source: 'E-mail' },
      { name: 'source_2fa', type: 'boolean', source: '2fa' },
    ]);
  });
});
