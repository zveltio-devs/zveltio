import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import type { AdvisorReport } from './checks.js';

const report = (accepted: boolean): AdvisorReport => ({
  ranAt: '2026-12-26T20:00:00Z',
  failed: [],
  findings: [
    {
      check: 'public_change',
      level: 'critical',
      open: accepted ? 0 : 1,
      total: 1,
      items: [{ id: 't:orders', label: 'orders', detail: { actions: ['delete'] }, accepted }],
    },
    {
      check: 'index_unused',
      level: 'info',
      open: 1,
      total: 150,
      items: [
        {
          id: 'zvd_orders.code',
          label: 'orders.code',
          detail: { collection: 'orders', field: 'code', bytes: 20971520 },
          accepted: false,
        },
      ],
    },
    {
      check: 'from_a_newer_engine',
      level: 'info',
      open: 1,
      total: 1,
      items: [{ id: 'x', label: 'x', accepted: false }],
    },
  ],
});
const { get, put, patch } = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), patch: vi.fn() }));
vi.mock('#lib/api.js', () => ({ api: { get, put, patch } }));
vi.mock('#lib/step-up.svelte.js', () => ({ stepUpAborted: () => false }));

import Page from './+page.svelte';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('names each finding with its repair, and one this Studio has no words for by its name', async () => {
  get.mockResolvedValue(report(false));
  const { findByText, getByText, getByRole } = render(Page);
  await findByText(/Visitors can change or delete records/);
  expect(getByRole('link', { name: 'Repair' }).getAttribute('href')).toMatch(/permissions$/);
  expect(getByText('delete')).toBeTruthy();
  expect(getByText('1 of 150 shown')).toBeTruthy();
  expect(getByText(/from_a_newer_engine/)).toBeTruthy();
});

it('accepts an item, and takes the index of a field away', async () => {
  get.mockResolvedValue(report(false));
  put.mockResolvedValue(report(true));
  patch.mockResolvedValue({});
  const { findAllByText, getByText, findByText } = render(Page);
  await fireEvent.click((await findAllByText('This is meant'))[0]!);
  expect(put).toHaveBeenCalledWith('/api/admin/advisor/accepted', {
    check: 'public_change',
    item: 't:orders',
    accepted: true,
  });
  await findByText('Meant');
  await fireEvent.click(getByText('Remove the index'));
  await waitFor(() =>
    expect(patch).toHaveBeenCalledWith('/api/collections/orders/fields/code', { indexed: false }),
  );
  expect(get).toHaveBeenLastCalledWith('/api/admin/advisor?fresh=1');
});

it('says so when nothing is left to repair, and when the engine does not answer', async () => {
  get.mockResolvedValueOnce({ ranAt: '2026-12-26T20:00:00Z', failed: [], findings: [] });
  const first = render(Page);
  await first.findByText('Nothing to repair');
  cleanup();
  get.mockRejectedValueOnce(new Error('HTTP 500'));
  await render(Page).findByText('HTTP 500');
});
