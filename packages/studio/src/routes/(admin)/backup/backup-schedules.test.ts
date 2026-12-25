import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cronOf, whenOf } from './schedule-cron.js';

/** The engine runs schedules by itself; Studio said "Schedule them" and had no form for one. */
const { get, post, patch } = vi.hoisted(() => {
  const row = {
    id: 's1',
    name: 'weekly',
    cron_expression: '0 3 * * 1',
    retention_count: 4,
    storage_destination: 'local',
    s3_prefix: null,
    notify_on_failure: true,
    notify_emails: ['ops@example.com', 'it@example.com'],
    is_active: true,
    last_run_at: null,
    last_run_status: null,
    next_run_at: '2026-12-28T03:00:00Z',
  };
  return {
    get: vi.fn(async () => ({ schedules: [row] })),
    post: vi.fn(async (_path: string, _body: Record<string, unknown>) => ({ schedule_id: 's2' })),
    patch: vi.fn(async (_path: string, _body: Record<string, unknown>) => ({ success: true })),
  };
});
vi.mock('#lib/api.js', () => ({ api: { get, post, patch, delete: vi.fn() } }));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import BackupSchedules from './BackupSchedules.svelte';

afterEach(cleanup);

describe('backup schedules', () => {
  it('reads back the cron it writes, and leaves any other expression alone', () => {
    for (const cron of ['0 3 * * *', '30 14 * * 0', '5 0 * * 6']) {
      expect(cronOf(whenOf(cron))).toBe(cron);
      expect(whenOf(cron).every).not.toBe('custom');
    }
    for (const cron of ['0 */6 * * *', '0 25 * * *', '0 3 1 * *']) {
      expect(whenOf(cron)).toMatchObject({ every: 'custom', cron });
      expect(cronOf(whenOf(cron))).toBe(cron);
    }
  });

  const submit = () => fireEvent.submit(document.querySelector('form') as HTMLFormElement);

  it('says in words that the engine refused the cron expression, and keeps the form', async () => {
    post.mockRejectedValueOnce(new Error('cron_expression: must be a 5-field cron expression'));
    const { getByText, getByLabelText, getByRole } = render(BackupSchedules, { onran: vi.fn() });
    await fireEvent.click(getByText('New schedule'));
    await fireEvent.input(getByLabelText('Name *'), { target: { value: 'nightly' } });
    await fireEvent.change(getByLabelText('Repeats'), { target: { value: 'custom' } });
    await fireEvent.input(getByLabelText('Cron expression *'), { target: { value: 'nonsense' } });
    await submit();
    await waitFor(() => expect(getByRole('alert').textContent).toMatch(/^Not saved: the engine/));
    expect(post).toHaveBeenCalledWith('/api/backup/schedules', {
      name: 'nightly',
      cron_expression: 'nonsense',
      retention_count: 7,
      storage_destination: 'local',
      notify_on_failure: false,
      is_active: true,
    });
  });

  it('asks who is mailed when a backup fails', async () => {
    const { getByText, getByLabelText, queryByLabelText } = render(BackupSchedules, {
      onran: vi.fn(),
    });
    await fireEvent.click(getByText('New schedule'));
    await fireEvent.input(getByLabelText('Name *'), { target: { value: 'nightly' } });
    expect(queryByLabelText('Email addresses *')).toBeNull();
    await fireEvent.click(getByLabelText('Send an email when a backup fails'));
    await fireEvent.input(getByLabelText('Email addresses *'), {
      target: { value: 'ops@example.com, it@example.com' },
    });
    await submit();
    await waitFor(() =>
      expect(post).toHaveBeenLastCalledWith(
        '/api/backup/schedules',
        expect.objectContaining({
          notify_on_failure: true,
          notify_emails: ['ops@example.com', 'it@example.com'],
        }),
      ),
    );
  });

  it('stops the mails of a schedule without forgetting its addresses', async () => {
    const { findByLabelText, getByLabelText } = render(BackupSchedules, { onran: vi.fn() });
    await fireEvent.click(await findByLabelText('Edit: weekly'));
    expect((getByLabelText('Email addresses *') as HTMLInputElement).value).toBe(
      'ops@example.com,it@example.com',
    );
    await fireEvent.click(getByLabelText('Send an email when a backup fails'));
    await submit();
    await waitFor(() => expect(patch).toHaveBeenCalledOnce());
    const body = patch.mock.calls[0]![1];
    expect(body.notify_on_failure).toBe(false);
    expect(body).not.toHaveProperty('notify_emails');
  });
});
