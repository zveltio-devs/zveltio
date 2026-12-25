import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** A run that failed for good waited in `/api/flows/dlq`, which no screen read. */
const { get, post } = vi.hoisted(() => {
  let entries = [
    { id: 'd1', flow_id: 'f1', error: 'HTTP 500 from the CRM', created_at: '2026-12-24T10:00:00Z' },
  ];
  return {
    get: vi.fn(async (path: string) =>
      path === '/api/flows/dlq' ? { entries } : { flows: [{ id: 'f1', name: 'Welcome' }] },
    ),
    post: vi.fn(async () => {
      entries = [];
      return {};
    }),
  };
});
vi.mock('$app/paths', () => ({ resolve: (p: string) => `/${p}` }));
vi.mock('#lib/api.js', () => ({ api: { get, post } }));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import FailedRuns from './FailedRuns.svelte';

afterEach(cleanup);

describe('failed flow runs', () => {
  it('names the flow, says why it failed and runs it again', async () => {
    const { getByText, queryByText } = render(FailedRuns);
    const link = await waitFor(() => getByText('Welcome'));
    expect(link.getAttribute('href')).toBe('/flows/f1');
    getByText('HTTP 500 from the CRM');
    await fireEvent.click(getByText('Run again'));
    expect(post).toHaveBeenCalledWith('/api/flows/dlq/d1/retry', {});
    await waitFor(() => expect(queryByText('Welcome')).toBeNull());
  });
});
