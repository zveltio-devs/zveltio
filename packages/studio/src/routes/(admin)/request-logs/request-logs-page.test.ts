import { cleanup, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';

const ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('#lib/api.js', () => ({ api: { get } }));
vi.mock('$app/state', () => ({
  page: {
    url: new URL('https://x.test/admin/request-logs?request=4bf92f3577b34da6a3ce929d0e0e4736'),
  },
}));

import Page from './+page.svelte';

afterEach(cleanup);

it('shows the request an id names, with the functions it ran', async () => {
  get.mockImplementation(async (path: string) =>
    path.includes('/function-runs')
      ? {
          function_runs: [
            {
              id: 'r',
              function: 'order-total',
              status: 500,
              duration_ms: 12,
              error: 'boom',
              created_at: '',
            },
          ],
        }
      : {
          total: 1,
          logs: [
            {
              id: 1,
              method: 'POST',
              path: '/api/fn/order-total',
              status: 500,
              duration_ms: 20,
              user_id: null,
              ip: null,
              user_agent: null,
              created_at: '2026-12-27T00:00:00Z',
              request_id: ID,
            },
          ],
        },
  );
  const { getByText, getByLabelText } = render(Page);
  await waitFor(() => getByText('order-total'));
  getByText('boom');
  getByText('4bf92f35…');
  expect((getByLabelText('Request id') as HTMLInputElement).value).toBe(ID);
  expect(get.mock.calls.map(([p]) => p).every((p) => p.includes(`request_id=${ID}`))).toBe(true);
});
