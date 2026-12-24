import { cleanup, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Removing a function left the dialog open over the reloaded list, and a second
 * Confirm sent the DELETE again. A refused on/off change left the box ticked
 * the other way and gave no reason.
 */
const { del, patch, error } = vi.hoisted(() => ({
  del: vi.fn(async () => ({})),
  patch: vi.fn(async () => ({})),
  error: vi.fn(),
}));
vi.mock('#lib/api.js', () => ({
  api: {
    get: vi.fn(async (path: string) =>
      path === '/api/rpc'
        ? {
            functions: [
              {
                id: 'f1',
                function_name: 'close_month',
                description: null,
                required_role: 'manager',
                is_enabled: true,
                created_at: '2026-12-24T10:00:00Z',
              },
            ],
          }
        : { roles: [{ name: 'manager' }] },
    ),
    post: vi.fn(async () => ({})),
    patch,
    delete: del,
  },
}));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error, success: vi.fn() } }));

import Page from './+page.svelte';

afterEach(cleanup);

describe('rpc functions', () => {
  it('closes the dialog once the function is removed', async () => {
    const { container } = render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('close_month'));
    (container.querySelector('td button') as HTMLButtonElement).click();
    const confirm = await waitFor(() => {
      const el = document.querySelector('[role="dialog"] .modal-action .btn-error');
      expect(el).not.toBeNull();
      return el as HTMLButtonElement;
    });
    confirm.click();
    await waitFor(() => expect(del).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
  });

  it('puts the tick back and says why a change is refused', async () => {
    const { container } = render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('close_month'));
    patch.mockRejectedValueOnce(new Error('Forbidden'));
    const box = container.querySelector('td input[type="checkbox"]') as HTMLInputElement;
    box.click();
    await waitFor(() => expect(error).toHaveBeenCalledWith('Forbidden'));
    expect(box.checked).toBe(true);
  });
});
