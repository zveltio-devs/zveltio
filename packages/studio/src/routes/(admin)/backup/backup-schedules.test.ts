import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cronOf, whenOf } from './schedule-cron.js';

/** The engine runs schedules by itself; Studio said "Schedule them" and had no form for one. */
const { get, post } = vi.hoisted(() => {
  const rows: Record<string, unknown>[] = [];
  return {
    get: vi.fn(async () => ({ schedules: rows })),
    post: vi.fn(async (_path: string, body: Record<string, unknown>) => {
      rows.push({
        id: 's1',
        ...body,
        s3_prefix: null,
        last_run_at: null,
        last_run_status: null,
        next_run_at: body.cron_expression === 'nonsense' ? null : '2026-12-25T03:00:00Z',
      });
      return { schedule_id: 's1' };
    }),
  };
});
vi.mock('#lib/api.js', () => ({ api: { get, post, patch: vi.fn(), delete: vi.fn() } }));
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

  it('says when a saved schedule will never run', async () => {
    const { getByText, getByLabelText, getByRole } = render(BackupSchedules, { onran: vi.fn() });
    await fireEvent.click(getByText('New schedule'));
    await fireEvent.input(getByLabelText('Name *'), { target: { value: 'nightly' } });
    await fireEvent.change(getByLabelText('Repeats'), { target: { value: 'custom' } });
    await fireEvent.input(getByLabelText('Cron expression *'), { target: { value: 'nonsense' } });
    await fireEvent.submit(document.querySelector('form') as HTMLFormElement);
    await waitFor(() => expect(getByRole('alert').textContent).toMatch(/never run/));
    expect(post).toHaveBeenCalledWith('/api/backup/schedules', {
      name: 'nightly',
      cron_expression: 'nonsense',
      retention_count: 7,
      storage_destination: 'local',
      is_active: true,
    });
  });
});
