import { cleanup, render } from '@testing-library/svelte';
import { afterEach, expect, it } from 'vitest';
import QueryResult from './QueryResult.svelte';

afterEach(cleanup);

it('shows the collection own columns first and leaves out the engine bookkeeping', () => {
  const { container } = render(QueryResult, {
    rows: [{ id: '1', created_at: '2026-01-02', created_by: 'u', tenant_id: 't', city: 'Cluj' }],
    total: 1,
    fields: [
      { name: 'city', type: 'text', label: 'City' },
      { name: 'created_at', type: 'datetime', label: 'Added' },
    ] as never,
  });
  expect([...container.querySelectorAll('th')].map((th) => th.textContent)).toEqual([
    'City',
    'Added',
  ]);
});
