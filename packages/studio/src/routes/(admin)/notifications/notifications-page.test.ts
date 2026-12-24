import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The inbox stopped at fifty rows without saying so, counted "unread" on the
 * rows it held, never showed the link a flow puts in a notification, and could
 * not delete one.
 */
const { api, rows } = vi.hoisted(() => {
  const row = (id: string, action_url: string | null, is_read = false) => ({
    id,
    type: 'info',
    title: `title ${id}`,
    message: 'text',
    action_url,
    is_read,
    created_at: '2026-12-24T10:00:00Z',
  });
  const rows = [
    row('a', '/admin/collections/orders'),
    row('b', 'https://example.test/x'),
    row('c', null, true),
  ];
  return {
    rows,
    api: {
      get: vi.fn(async (_path: string) => ({
        notifications: rows,
        stats: { total: 45, unread: 31 },
      })),
      patch: vi.fn(async () => ({})),
      post: vi.fn(async () => ({})),
      delete: vi.fn(async (_path: string) => ({})),
    },
  };
});
vi.mock('#lib/api.js', () => ({ api }));

import Page from './+page.svelte';

afterEach(cleanup);

describe('notifications page', () => {
  it('counts the whole inbox and turns its pages', async () => {
    const { getByText } = render(Page);
    await waitFor(() => getByText('title a'));
    getByText('31 unread notification(s)');
    await fireEvent.click(getByText('3'));
    await waitFor(() =>
      expect(api.get).toHaveBeenLastCalledWith('/api/notifications?limit=20&page=3'),
    );
  });

  it('links to where a notification points; another site opens in a new tab', async () => {
    const { getAllByText, getByText } = render(Page);
    await waitFor(() => getByText('title a'));
    const [here, away] = getAllByText('Open') as HTMLAnchorElement[];
    expect(getAllByText('Open')).toHaveLength(2);
    expect(here.getAttribute('href')).toBe('/admin/collections/orders');
    expect(here.target).toBe('');
    expect(away.target).toBe('_blank');
  });

  it('deletes one, and the read ones after a question', async () => {
    const { getAllByLabelText, getByText, getAllByText } = render(Page);
    await waitFor(() => getByText('title a'));
    await fireEvent.click(getAllByLabelText('Delete')[0]);
    await waitFor(() =>
      expect(api.delete).toHaveBeenLastCalledWith(`/api/notifications/${rows[0].id}`),
    );
    await waitFor(() =>
      expect((getByText('Delete read') as HTMLButtonElement).disabled).toBe(false),
    );
    await fireEvent.click(getByText('Delete read'));
    getByText('Delete all read notifications (14)? This cannot be undone.');
    await fireEvent.click(getAllByText('Delete').at(-1) as HTMLElement);
    await waitFor(() =>
      expect(api.delete).toHaveBeenLastCalledWith('/api/notifications/clear-all'),
    );
  });
});
