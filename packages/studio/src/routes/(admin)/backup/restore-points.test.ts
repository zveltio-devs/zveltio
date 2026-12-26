import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';

const { post, patch, del } = vi.hoisted(() => ({
  post: vi.fn(async (_path: string, _body: unknown) => ({
    target_time: '2026-12-24T10:00:00Z',
    instructions: ['1. Stop the engine.', '2. Unpack the base backup.'],
    warning: '',
  })),
  patch: vi.fn(async (_path: string, _body: unknown) => ({})),
  del: vi.fn(async (_path: string) => ({})),
}));
vi.mock('#lib/api.js', () => ({
  api: {
    get: vi.fn(async (path: string) =>
      path.endsWith('/config')
        ? { config: { wal_archive_path: null } }
        : {
            restore_points: [
              {
                id: 'p1',
                name: 'Before the import',
                description: 'Prices',
                recorded_at: '2026-12-24T10:00:00Z',
              },
            ],
          },
    ),
    post,
    patch,
    delete: del,
  },
}));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import RestorePoints from './RestorePoints.svelte';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('makes a point', async () => {
  const page = render(RestorePoints);
  await fireEvent.click(page.getByRole('button', { name: 'New restore point' }));
  await fireEvent.input(document.getElementById('rp-name')!, { target: { value: ' Today ' } });
  await fireEvent.click(page.getByRole('button', { name: 'Create' }));
  await waitFor(() =>
    expect(post).toHaveBeenCalledWith('/api/backup/pitr/restore-points', { name: 'Today' }),
  );
});

it('answers the steps back to a point, and keeps the archive folder typed for them', async () => {
  const page = render(RestorePoints);
  await fireEvent.click(await page.findByRole('button', { name: 'Go back: Before the import' }));
  await fireEvent.input(document.getElementById('rp-path')!, { target: { value: '/wal' } });
  await fireEvent.click(page.getByRole('button', { name: 'Show the steps' }));
  await waitFor(() => expect(document.body.textContent).toContain('2. Unpack the base backup.'));
  expect(patch).toHaveBeenCalledWith('/api/backup/pitr/config', { wal_archive_path: '/wal' });
  expect(post).toHaveBeenCalledWith('/api/backup/pitr/restore', { restore_point_id: 'p1' });
});
