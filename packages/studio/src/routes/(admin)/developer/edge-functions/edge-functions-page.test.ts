import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The page ran the function as saved while the editor held newer code, and
 * opening another function threw the edits away without a word.
 */
const { api } = vi.hoisted(() => {
  const fn = (id: string) => ({
    id,
    name: id,
    path: `/api/fn/${id}`,
    code: 'old',
    http_method: 'GET',
    timeout_ms: 5000,
    egress: null,
    is_active: true,
  });
  return {
    api: {
      get: vi.fn(async (path: string) => {
        if (path.endsWith('/logs')) return { logs: [] };
        const id = path.split('/')[3];
        return id ? { function: fn(id) } : { functions: [fn('one'), fn('two')] };
      }),
      patch: vi.fn(async (_path: string, _body: Record<string, unknown>) => ({})),
      post: vi.fn(async () => ({
        result: { ok: true, response: { status: 200, body: { hi: 1 } }, duration_ms: 3 },
      })),
      delete: vi.fn(),
    },
  };
});
vi.mock('#lib/api.js', () => ({ api }));
vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn() }));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import Page from './+page.svelte';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('edge functions', () => {
  it('runs only what is saved, and asks before dropping edits', async () => {
    const { getByText, getByLabelText } = render(Page);
    await waitFor(() => getByText('one'));
    await fireEvent.click(getByText('one'));
    const code = await waitFor(() => getByLabelText('Function code') as HTMLTextAreaElement);
    const run = getByText('Test invoke').closest('button') as HTMLButtonElement;
    expect(run.disabled).toBe(false);

    await fireEvent.input(code, { target: { value: 'new' } });
    expect(run.disabled).toBe(true);

    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await fireEvent.click(getByText('two'));
    expect(ask).toHaveBeenCalledOnce();
    expect(code.value).toBe('new');

    await fireEvent.click(getByText('Save'));
    await waitFor(() => expect(run.disabled).toBe(false));
    expect(api.patch.mock.calls[0]![1]).toEqual({
      code: 'new',
      is_active: true,
      http_method: 'GET',
      timeout_ms: 5000,
      egress: null,
    });
    await fireEvent.click(run);
    await waitFor(() => expect(document.body.textContent).toContain('"hi": 1'));
  });
});
