import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * "Select all" over a filtered list must select what the list shows.
 *
 * The grid renders `filtered`; the select-all handler iterated the unfiltered
 * collection list. With a search active, one click selected every collection in
 * the instance — including the ones not on screen — and the bulk action next to
 * it is an irreversible drop of the table and its data.
 */
const create = vi.fn();
const del = vi.fn(async (_name: string) => ({}));
vi.mock('#lib/api.js', () => ({
  currentTenantSlug: () => 'hr',
  api: {
    get: vi.fn(async (path: string) => {
      if (path === '/api/tenants/me') {
        return {
          tenants: [
            { id: 'u1', name: 'Unit1', slug: 'hr' },
            { id: 'u2', name: 'Unit2', slug: 'sales' },
          ],
        };
      }
      return {
        shares: [
          {
            owner_tenant_id: 'u2',
            owner_tenant_name: 'Sales',
            collection: 'orders',
            access: 'read_write',
          },
        ],
      };
    }),
  },
  collectionsApi: {
    list: vi.fn(async () => ({
      collections: [
        { name: 'invoices', display_name: 'Invoices', fields: [] },
        { name: 'orders', display_name: 'Orders', fields: [] },
        { name: 'products', display_name: 'Products', fields: [] },
        { name: 'customers', display_name: 'Customers', fields: [] },
        { name: 'shipments', display_name: 'Shipments', fields: [] },
        { name: 'payments', display_name: 'Payments', fields: [] },
      ],
    })),
    fieldTypes: vi.fn(async () => ({ field_types: [] })),
    create: (body: unknown) => create(body),
    delete: (name: string) => del(name),
  },
}));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('$app/navigation', () => ({ replaceState: vi.fn(), goto: vi.fn() }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/admin/collections') } }));

import { m } from '#lib/i18n.svelte.js';
import Page from './+page.svelte';

beforeEach(() => {
  del.mockClear();
  create.mockReset();
});
afterEach(cleanup);

describe('collections list — bulk selection', () => {
  it('select-all covers only the collections the search leaves visible', async () => {
    const { getByPlaceholderText, getByLabelText } = render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('Invoices'));

    const search = getByPlaceholderText(/search/i) as HTMLInputElement;
    search.value = 'invoices';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await waitFor(() => expect(document.body.textContent).not.toContain('Orders'));

    (getByLabelText(/select all/i) as HTMLInputElement).click();
    await waitFor(() =>
      expect(document.querySelector('[role="region"]')?.textContent).toContain('1 selected'),
    );
  });

  it('matches a search term with a trailing space', async () => {
    const { getByPlaceholderText } = render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('Invoices'));

    const search = getByPlaceholderText(/search/i) as HTMLInputElement;
    search.value = 'invoices ';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await waitFor(() => expect(document.body.textContent).not.toContain('Orders'));

    expect(document.body.textContent).toContain('Invoices');
  });

  it("marks a collection the unit reads through another unit's share", async () => {
    render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('Shared by Sales'));
    expect(document.body.textContent).toContain('Shared by Sales (Read and write)');
    expect(document.body.textContent?.match(/Shared by/g)).toHaveLength(1);
  });
});

describe('creating a collection', () => {
  async function openForm() {
    const view = render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('Invoices'));
    await fireEvent.click(view.getAllByRole('button', { name: /new collection/i })[0]);
    await fireEvent.input(document.querySelector('#col-name') as HTMLInputElement, {
      target: { value: 'visits' },
    });
    return view;
  }
  const submit = () => document.querySelector('button[type="submit"]') as HTMLButtonElement;
  const fieldName = () => document.querySelector('[placeholder="field_name"]') as HTMLInputElement;

  it('a mistake in a field, once corrected, does not hold the button back', async () => {
    const { findByRole, queryByRole } = await openForm();
    await fireEvent.click(submit());
    await findByRole('alert');
    expect(create).not.toHaveBeenCalled();
    expect(submit().disabled).toBe(false);

    await fireEvent.input(fieldName(), { target: { value: 'day' } });
    create.mockResolvedValue({});
    await fireEvent.click(submit());
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    expect(queryByRole('alert')).toBeNull();
  });

  it("puts the engine's reason at the field it names", async () => {
    const { findByRole } = await openForm();
    await fireEvent.input(fieldName(), { target: { value: 'day' } });
    create.mockRejectedValue(
      Object.assign(new Error('Bad Request: fields/0: no such type'), {
        errors: [{ pointer: '/fields/0', detail: 'no such type' }],
      }),
    );
    await fireEvent.click(submit());
    expect((await findByRole('alert')).textContent).toBe('no such type');
    expect(submit().disabled).toBe(false);
  });

  it('sends the reach chosen in the form, and none when it stays as it is', async () => {
    const { getByLabelText } = await openForm();
    await fireEvent.input(fieldName(), { target: { value: 'day' } });
    create.mockRejectedValueOnce(new Error('later')).mockResolvedValue({});
    await fireEvent.click(submit());
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty('readReach');
    await fireEvent.change(getByLabelText(m['col.reach.read']()), { target: { value: 'tree' } });
    await fireEvent.click(submit());
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls[1]?.[0]).toMatchObject({ readReach: 'tree', writeReach: 'member' });
  });

  it('says a refusal that names no field under the form', async () => {
    const { findByRole } = await openForm();
    await fireEvent.input(fieldName(), { target: { value: 'day' } });
    create.mockRejectedValue(new Error('Forbidden'));
    await fireEvent.click(submit());
    expect((await findByRole('alert')).textContent).toBe('Forbidden');
  });
});

describe('collections list — the schema is not theirs to change', () => {
  it('opens the collections they may read, and offers no create or delete', async () => {
    const { collectionsApi } = await import('#lib/api.js');
    vi.mocked(collectionsApi.list).mockResolvedValueOnce({
      readOnly: true,
      collections: [{ name: 'orders', display_name: 'Orders', fields: [] }],
    });
    const list = render(Page);
    await list.findByText('Orders');
    expect(document.querySelector('a[href$="collections/orders"]')).not.toBeNull();
    expect(list.queryByRole('checkbox')).toBeNull();
    expect(list.queryByRole('button', { name: /collection|delete/i })).toBeNull();
  });
});
