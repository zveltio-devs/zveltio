import { cleanup, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * `ConfirmModal` leaves `open` to its caller. This page never cleared it, so
 * after deleting a policy the dialog stayed up over the reloaded table and a
 * second Confirm re-sent the DELETE for a row that no longer existed.
 */
const { del, patch } = vi.hoisted(() => ({
  del: vi.fn(async () => ({})),
  patch: vi.fn(async (_path: string, _body: Record<string, unknown>) => ({})),
}));
vi.mock('#lib/api.js', () => ({
  api: {
    get: vi.fn(async (path: string) => {
      if (path === '/api/admin/rls') {
        return {
          policies: [
            {
              id: 'p1',
              collection: 'invoices',
              role: '*',
              filter_field: 'created_by',
              filter_op: 'eq',
              filter_value_source: 'user_id',
              is_enabled: true,
              description: 'own records',
            },
          ],
        };
      }
      if (path === '/api/collections')
        return {
          collections: [
            {
              name: 'invoices',
              display_name: 'Invoices',
              fields: [{ name: 'status', type: 'text', label: 'State' }],
            },
            { name: 'session', display_name: 'Sessions', is_system: true, fields: [] },
          ],
        };
      return { roles: [] };
    }),
    post: vi.fn(async () => ({})),
    patch,
    delete: del,
  },
}));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import Page from './+page.svelte';

afterEach(cleanup);

describe('rls — delete confirmation', () => {
  it('closes the dialog once the policy is deleted', async () => {
    const { container } = render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('Invoices'));

    const buttons = [...container.querySelectorAll('button')];
    (buttons[buttons.length - 1] as HTMLButtonElement).click();
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());

    const confirm = document.querySelector('[role="dialog"] .modal-action .btn-error');
    (confirm as HTMLButtonElement).click();

    await waitFor(() => expect(del).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
  });
});

describe('rls: the form', () => {
  const change = (el: HTMLSelectElement, value: string) => {
    el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };

  /** Typing the value left the select blank, and a refusal said only "failed". */
  it('keeps the fixed-value choice while it is typed, and says why a rule is refused', async () => {
    const { container } = render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('Invoices'));
    (container.querySelector('button[aria-label="Edit policy"]') as HTMLButtonElement).click();
    const source = await waitFor(() => {
      const el = container.querySelector('#rls-value-source') as HTMLSelectElement;
      expect(el).toBeTruthy();
      return el;
    });
    change(container.querySelector('#rls-filter-field') as HTMLSelectElement, 'status');
    change(source, 'static:');
    const save = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Update'),
    ) as HTMLButtonElement;
    const value = await waitFor(() => {
      const el = container.querySelector('input[aria-label="literal value"]') as HTMLInputElement;
      expect(el).toBeTruthy();
      return el;
    });
    expect(save.disabled).toBe(true);
    value.value = 'open';
    value.dispatchEvent(new Event('input', { bubbles: true }));
    await waitFor(() => expect(save.disabled).toBe(false));
    expect(source.value).toBe('static:');

    patch.mockRejectedValueOnce(new Error('column status is jsonb'));
    save.click();
    await waitFor(() =>
      expect(container.querySelector('[role="alert"]')?.textContent).toBe('column status is jsonb'),
    );
    expect(patch.mock.calls[0]![1]).toMatchObject({
      filter_field: 'status',
      filter_value_source: 'static:open',
    });
  });

  it('puts the tick back when the engine refuses the change', async () => {
    const { container } = render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('Invoices'));
    patch.mockRejectedValueOnce(new Error('no'));
    const box = container.querySelector('td input[type="checkbox"]') as HTMLInputElement;
    box.click();
    await waitFor(() => expect(box.checked).toBe(true));
  });
});

describe('rls — collections offered', () => {
  it('offers no sign-in table, where a rule would never apply', async () => {
    const { container } = render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('Invoices'));
    const add = [...container.querySelectorAll('button')].find((b) =>
      b.className.includes('btn-primary'),
    );
    add?.click();
    await waitFor(() => expect(document.querySelector('option[value="invoices"]')).not.toBeNull());
    expect(document.querySelector('option[value="session"]')).toBeNull();
  });
});
