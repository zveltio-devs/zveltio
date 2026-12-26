import { cleanup, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';

/** The list has no `error` column, so a failed backup said "Failed" and nothing else. */
vi.mock('#lib/api.js', () => ({
  api: {
    post: vi.fn(async () => ({ is_valid: false, error: 'Backup file not found on disk' })),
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
              {
                id: 'b2',
                filename: 'good.sql.gz',
                size_human: '1 MB',
                status: 'completed',
                notes: null,
                created_at: '2026-12-23T10:00:00Z',
              },
            ],
          }
        : path === '/api/backup/schedules'
          ? { schedules: [] }
          : path.endsWith('/restore-points')
            ? { restore_points: [] }
            : path.endsWith('/pitr/config')
              ? { config: { wal_archive_path: null } }
              : path.endsWith('/download?check=1')
                ? Promise.reject(new Error('Confirmation needed'))
                : { status: 'failed', error: 'pg_dump: server version mismatch' },
    ),
  },
}));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { toast } from '#lib/stores/toast.svelte.js';
import Page from './+page.svelte';

afterEach(cleanup);

it('shows why a backup failed', async () => {
  render(Page);
  await waitFor(() => expect(document.body.textContent).toContain('server version mismatch'));
});

it("checks a backup's file and says what is wrong with it", async () => {
  const page = render(Page);
  (await page.findByRole('button', { name: 'Check the file: good.sql.gz' })).click();
  await waitFor(() => expect(document.body.textContent).toContain('not found on disk'));
});

it('says why a download is refused, instead of opening the refusal', async () => {
  const page = render(Page);
  (await page.findByRole('button', { name: 'Download: good.sql.gz' })).click();
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Confirmation needed'));
});
