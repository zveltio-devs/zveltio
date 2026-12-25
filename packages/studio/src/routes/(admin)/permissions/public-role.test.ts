/**
 * Visitors without a session read as the tenant's `public` role (ADR 0017), a
 * role an administrator creates by that name. The screen says so and offers it.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ roles: [] as { id: string; name: string }[], post: vi.fn() }));
vi.mock('#lib/api.js', () => ({
  api: {
    get: async (path: string) => {
      if (path === '/api/admin/roles') return { roles: h.roles };
      if (path === '/api/admin/resources')
        return {
          resources: [
            { name: 'pages', display_name: 'pages', type: 'collection', actions: ['read'] },
          ],
        };
      return { permissions: [], version: '1', hierarchy: [] };
    },
    post: h.post,
  },
}));

const { default: Page } = await import('./+page.svelte');

afterEach(() => {
  cleanup();
  h.post.mockReset();
});

describe('the public role', () => {
  it('is offered while it does not exist, and created by one click', async () => {
    h.roles = [{ id: 'r1', name: 'editor' }];
    h.post.mockImplementation(async () => {
      h.roles = [...h.roles, { id: 'r2', name: 'public' }];
    });
    render(Page);
    await fireEvent.click(await screen.findByText('Roles (1)'));
    await fireEvent.click(await screen.findByRole('button', { name: 'Create the role public' }));
    expect(h.post).toHaveBeenCalledWith('/api/admin/roles', { name: 'public', description: '' });
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Create the role public' })).toBeNull(),
    );
  });

  it('warns in the matrix, for that role alone', async () => {
    h.roles = [
      { id: 'r1', name: 'editor' },
      { id: 'r2', name: 'public' },
    ];
    render(Page);
    await fireEvent.click(await screen.findByRole('button', { name: 'public' }));
    expect(screen.getByRole('note').textContent).toContain('anyone on the internet');
    await fireEvent.click(screen.getByRole('button', { name: 'editor' }));
    expect(screen.queryByRole('note')).toBeNull();
  });
});
