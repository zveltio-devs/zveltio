/**
 * Studio's mount of `@zveltio/page-builder`: the editor imports nothing of
 * Studio, so what this holds is the hand-over. The view's `:id` is the page it
 * loads, Save goes through Studio's API client and toasts, and Back is the
 * Studio pages list under the base path.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, test, vi } from 'vitest';

const { get, patch, post, success, error } = vi.hoisted(() => ({
  get: vi.fn(),
  patch: vi.fn(),
  post: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));
vi.mock('#lib/api.js', () => ({ api: { get, patch, post } }));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { success, error } }));

const { default: PagesBuilderScreen } = await import('./PagesBuilderScreen.svelte');

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const page = {
  id: 'p1',
  title: 'About us',
  slug: 'about',
  blocks: [{ id: 'b1', type: 'spacer', content: { height: 8 } }],
};

describe('PagesBuilderScreen', () => {
  test('loads the view’s page and saves it through Studio’s client and toasts', async () => {
    get.mockImplementation(async (path: string) => (path === '/api/data/pages/p1' ? page : {}));
    patch.mockResolvedValue({});
    const { container } = render(PagesBuilderScreen, { params: { id: 'p1' } });

    await screen.findByText('About us');
    expect(get).toHaveBeenCalledWith('/api/data/pages/p1');
    expect(container.querySelector('a[aria-label="Back"]')?.getAttribute('href')).toBe(
      '/admin/pages',
    );

    const save = container.querySelector<HTMLButtonElement>('button.btn-primary');
    expect(save).not.toBeNull();
    await fireEvent.click(save as HTMLButtonElement);
    await waitFor(() => expect(success).toHaveBeenCalledTimes(1));
    expect(patch).toHaveBeenCalledWith('/api/data/pages/p1', { blocks: page.blocks });
    expect(post).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  test('a failed load is a Studio error toast', async () => {
    get.mockImplementation(async (path: string) => {
      if (path === '/api/data/pages/p1') throw new Error('Not found');
      return {};
    });
    render(PagesBuilderScreen, { params: { id: 'p1' } });
    await waitFor(() => expect(error).toHaveBeenCalledWith('Not found'));
  });
});
