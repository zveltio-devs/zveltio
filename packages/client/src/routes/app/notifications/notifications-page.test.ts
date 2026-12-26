import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  list: vi.fn(),
  markRead: vi.fn(async () => ({})),
  markAllRead: vi.fn(async () => ({})),
  delete: vi.fn(async () => ({})),
}));
const nav = vi.hoisted(() => ({ goto: vi.fn(), invalidate: vi.fn() }));
vi.mock('#lib/zveltio.js', () => ({ client: { notifications: api } }));
vi.mock('$app/navigation', () => nav);

const { default: Page } = await import('./+page.svelte');
const { load } = await import('./+page');
const { inbox } = await import('#lib/stores/inbox.svelte.js');

const row = (id: string, more = {}) => ({
  id,
  title: `Title ${id}`,
  message: 'Text',
  type: 'info',
  action_url: null,
  is_read: false,
  created_at: '2026-12-26T10:00:00Z',
  ...more,
});
const show = (data: object) =>
  render(Page, {
    props: {
      data: { unreadOnly: false, page: 1, limit: 20, stats: { total: 1, unread: 1 }, ...data },
    } as never,
  });

beforeEach(() => {
  vi.clearAllMocks();
});

describe('/app/notifications', () => {
  it('reads the page and the filter the address names', async () => {
    api.list.mockResolvedValue({ notifications: [], stats: { total: 0, unread: 0 } });
    const at = (search: string) =>
      load({ url: new URL(`http://x/app/notifications${search}`), depends: () => {} } as never);
    await at('?unread=1&page=3');
    await at('?page=nonsense');
    expect(api.list.mock.calls).toEqual([
      [{ unreadOnly: true, page: 3, limit: 20 }],
      [{ unreadOnly: false, page: 1, limit: 20 }],
    ]);
  });

  it('marks one read, all read, deletes one, and tells the menu the count', async () => {
    show({ notifications: [row('a')], stats: { total: 1, unread: 4 } });
    expect(inbox.unread).toBe(4);
    await fireEvent.click(screen.getByRole('button', { name: 'Mark as read' }));
    await waitFor(() => expect(nav.invalidate).toHaveBeenCalledTimes(1));
    expect(api.markRead).toHaveBeenCalledWith('a');
    await fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
    await waitFor(() => expect(nav.invalidate).toHaveBeenCalledTimes(2));
    await fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith('a'));
  });

  it('opens an address of the site here and any other in a new tab', () => {
    show({
      notifications: [
        row('a', { action_url: '/app/data/orders/1' }),
        row('b', { action_url: 'https://example.com/x', is_read: true }),
      ],
    });
    const [here, away] = screen.getAllByRole('link', { name: 'Open' });
    expect(here!.getAttribute('target')).toBeNull();
    expect(away!.getAttribute('target')).toBe('_blank');
    expect(away!.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('goes to the last page there is when its own is empty', async () => {
    show({ notifications: [], page: 3, stats: { total: 25, unread: 0 } });
    await waitFor(() =>
      expect(nav.goto).toHaveBeenCalledWith('/app/notifications?page=2', { replace: true }),
    );
  });
});
