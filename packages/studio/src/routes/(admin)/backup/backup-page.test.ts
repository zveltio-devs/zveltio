import { cleanup, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';

/** The list has no `error` column, so a failed backup said "Failed" and nothing else. */
vi.mock('#lib/api.js', () => ({
  api: {
    get: vi.fn(async (path: string) =>
      path === '/api/backup'
        ? {
            backups: [
              {
                id: 'b1',
                filename: 'backup.sql.gz',
                size_human: null,
                status: 'failed',
                notes: null,
                created_at: '2026-12-24T10:00:00Z',
              },
            ],
          }
        : path === '/api/backup/schedules'
          ? { schedules: [] }
          : { status: 'failed', error: 'pg_dump: server version mismatch' },
    ),
  },
}));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import Page from './+page.svelte';

afterEach(cleanup);

it('shows why a backup failed', async () => {
  render(Page);
  await waitFor(() => expect(document.body.textContent).toContain('server version mismatch'));
});
