import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The instance limits (ADR 0067): shown as the engine reports them, written
 * only where changed, and never outside the range the engine gave.
 */
const { get, getAll, updateBulk } = vi.hoisted(() => ({
  get: vi.fn(),
  getAll: vi.fn(async () => ({ allowed_file_types: ['pdf', 'jpg'] })),
  updateBulk: vi.fn(async (_data: Record<string, unknown>) => ({})),
}));
vi.mock('#lib/api.js', () => ({ api: { get }, settingsApi: { getAll, updateBulk } }));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { toast } from '#lib/stores/toast.svelte.js';
import LimitsPanel from './LimitsPanel.svelte';

const limit = (key: string, value: number, extra = {}) => ({
  key,
  value,
  default: 50,
  min: 1,
  max: 10240,
  integer: true,
  ...extra,
});
const answer = () => ({
  settings: [
    limit('max_upload_size_mb', 50),
    limit('request_log_sample_rate', 1, { default: 1, min: 0, max: 1, integer: false }),
    limit('a_later_setting', 7),
  ],
});
const field = (label: RegExp) => screen.findByLabelText<HTMLInputElement>(label);
const save = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('LimitsPanel', () => {
  it('writes only the changed limit', async () => {
    get.mockImplementation(async () => answer());
    render(LimitsPanel);
    const upload = await field(/Largest uploaded file/);
    expect(upload.value).toBe('50');
    expect(save().disabled).toBe(true);

    await fireEvent.input(upload, { target: { value: '500' } });
    await fireEvent.click(save());
    await waitFor(() => expect(updateBulk).toHaveBeenCalledWith({ max_upload_size_mb: 500 }));
    expect(toast.success).toHaveBeenCalled();
  });

  it('writes the file types as a list the engine takes', async () => {
    get.mockImplementation(async () => answer());
    render(LimitsPanel);
    const types = await field(/File types people may upload/);
    expect(types.value).toBe('pdf, jpg');
    await fireEvent.input(types, { target: { value: 'PDF, tar.gz' } });
    expect(save().disabled).toBe(true);

    await fireEvent.input(types, { target: { value: 'PDF; .Png' } });
    await fireEvent.click(save());
    await waitFor(() =>
      expect(updateBulk).toHaveBeenCalledWith({ allowed_file_types: ['pdf', 'png'] }),
    );
  });

  it('holds Save on an empty, fractional or out-of-range value', async () => {
    get.mockImplementation(async () => answer());
    render(LimitsPanel);
    const upload = await field(/Largest uploaded file/);
    for (const value of ['', '0', '1.5', '10241']) {
      await fireEvent.input(upload, { target: { value } });
      expect(upload.getAttribute('aria-invalid')).toBe('true');
      expect(save().disabled).toBe(true);
    }
    await fireEvent.input(upload, { target: { value: '50' } });
    await fireEvent.input(await field(/successful requests/), { target: { value: '0.25' } });
    expect(save().disabled).toBe(false);
  });

  it('shows a setting it has no text for by its key', async () => {
    get.mockImplementation(async () => answer());
    render(LimitsPanel);
    expect((await field(/a_later_setting/)).value).toBe('7');
  });

  it('shows a failed load and no form', async () => {
    get.mockRejectedValueOnce(new Error('Admin access required'));
    render(LimitsPanel);
    await waitFor(() => expect(document.body.textContent).toContain('Admin access required'));
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });
});
