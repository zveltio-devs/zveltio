import { cleanup, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** ADR 0080: a row of another unit, read through a share, carries a marker. */
vi.mock('#lib/api.js', () => ({
  dataApi: {
    list: async () => ({
      records: [
        { id: 'r1', title: 'Mine', tenant_id: 'u1' },
        { id: 'r2', title: 'Theirs', tenant_id: 'u2' },
        { id: 'r3', title: 'Unshared', tenant_id: 'u3' },
      ],
      pagination: { total: 3, page: 1, limit: 25, pages: 1 },
    }),
    delete: vi.fn(),
    bulkDelete: vi.fn(),
  },
  api: { get: vi.fn() },
}));
vi.mock('#lib/shares.js', () => ({
  loadSharesIn: async () => ({
    unitId: 'u1',
    shares: [
      { owner_tenant_id: 'u2', owner_tenant_name: 'Sales', collection: 'orders', access: 'read' },
      { owner_tenant_id: 'u3', owner_tenant_name: 'Other', collection: 'invoices', access: 'read' },
    ],
  }),
}));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('#lib/stores/realtime.svelte.js', () => ({ realtime: { onCollection: () => () => {} } }));
vi.mock('$app/navigation', () => ({ replaceState: vi.fn(), goto: vi.fn() }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/collections/orders') } }));

import CollectionDataTable from './CollectionDataTable.svelte';

afterEach(cleanup);

describe('CollectionDataTable shared marker', () => {
  it('marks only rows of a unit that shares this collection with the viewer', async () => {
    const fields = [{ name: 'title', type: 'text' }];
    render(CollectionDataTable, {
      props: {
        collectionName: 'orders',
        customFields: fields,
        tableColumns: fields,
        m2oTargetMap: {},
        filterFields: fields,
        fieldTypes: [],
        onCreate: vi.fn(),
        onEdit: vi.fn(),
      },
    });
    await waitFor(() =>
      expect(document.querySelectorAll('[data-testid="shared-row"]').length).toBe(1),
    );
    const row = document.querySelector('[data-testid="shared-row"]')!.closest('tr')!;
    expect(row.textContent).toContain('Theirs');
    expect(row.textContent).toContain('Sales');
  });
});
