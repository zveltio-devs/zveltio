import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A failed load used to arm the Save button with the form's own defaults.
 *
 * `onMount` had a `try`/`finally` and no `catch`: when `settingsApi.getAll()`
 * rejected — a 403, a restarting engine — the fields kept their declared
 * defaults (`app_name: 'Zveltio'`, registration off, a 24-hour session, empty
 * locale and timezone) and nothing on the screen said the load had failed. The
 * next click on Save wrote all of that over the instance's real configuration.
 */
const { get, patch, post, getAll, updateBulk } = vi.hoisted(() => ({
  get: vi.fn(),
  patch: vi.fn(async (_path: string, _body: unknown) => ({})),
  post: vi.fn(async (_path: string, _body: unknown): Promise<unknown> => ({})),
  getAll: vi.fn(async (): Promise<unknown> => ({})),
  // Typed: an untyped `vi.fn()` infers its arguments as the empty tuple, and
  // `mock.calls[0][0]` below then fails typecheck with TS2493.
  updateBulk: vi.fn(async (_settings: Record<string, unknown>) => ({})),
}));

vi.mock('#lib/api.js', () => ({
  api: { get, post, patch },
  settingsApi: { getAll, updateBulk },
}));
vi.mock('#lib/stores/toast.svelte.js', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));
vi.mock('#lib/auth.svelte.js', () => ({ auth: { user: { id: 'u1', role: 'god' } } }));

import Page from './+page.svelte';

beforeEach(() => {
  get.mockImplementation(async (path: string): Promise<unknown> => {
    if (path === '/api/settings/email') return { source: 'environment' };
    if (path === '/api/settings/account-mails') return { mails: [] };
    return {
      rate_limits: [{ key_prefix: 'api', window_ms: 30000, max_requests: 100, is_active: true }],
    };
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function saveButton(container: HTMLElement): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find((b) => /save/i.test(b.textContent ?? '')) as
    | HTMLButtonElement
    | undefined;
}

describe('settings — a load that failed', () => {
  it('disables Save and never writes the defaults', async () => {
    getAll.mockRejectedValueOnce(new Error('Admin access required'));
    const { container } = render(Page);

    await waitFor(() => expect(document.body.textContent).toContain('Admin access required'));

    const save = saveButton(container);
    expect(save?.disabled).toBe(true);
    save?.click();
    await Promise.resolve();
    expect(updateBulk).not.toHaveBeenCalled();
  });

  it("gives a unit's administrator the unit's own settings, and no Save for the instance's", async () => {
    getAll.mockRejectedValueOnce(
      Object.assign(new Error('Admin access required'), { status: 403 }),
    );
    get.mockImplementation(async (path: string) => {
      if (path === '/api/tenants/current/timezone')
        return { timezone: null, effective: 'Europe/Bucharest' };
      if (path === '/api/tenants/current/rate-limits') return { enabled: false, limits: [] };
      throw Object.assign(new Error('Admin access required'), { status: 403 });
    });
    const { findByLabelText, queryByLabelText, queryByText } = render(Page);
    await findByLabelText(/Organization time zone/);
    expect(queryByLabelText('Application Name')).toBeNull();
    expect(queryByText('SMTP')).toBeNull();
    expect(queryByText(/Save settings/)).toBeNull();
    expect(document.body.textContent).not.toContain('Admin access required');
  });

  it('sends only what was changed, never a default nobody chose', async () => {
    getAll.mockResolvedValueOnce({ app_name: 'Primăria', smtp_pass: '********' });
    const { container, getByLabelText } = render(Page);

    await waitFor(() => expect(saveButton(container)?.disabled).toBe(false));
    await fireEvent.input(getByLabelText('Application Name'), { target: { value: 'Orașul' } });
    saveButton(container)?.click();

    await waitFor(() => expect(updateBulk).toHaveBeenCalledTimes(1));
    expect(updateBulk.mock.calls[0][0]).toEqual({ app_name: 'Orașul' });
  });

  it('saves `ro_RO` as `ro-RO`, and refuses what is no language or zone', async () => {
    getAll.mockResolvedValueOnce({});
    const { container, getByLabelText, findByText } = render(Page);
    await waitFor(() => expect(saveButton(container)?.disabled).toBe(false));
    const zone = getByLabelText(/^Time ?zone/i);
    await fireEvent.input(zone, { target: { value: 'Bucharest' } });
    await findByText(/"Bucharest" is not a time zone/);
    saveButton(container)?.click();
    await fireEvent.input(zone, { target: { value: 'Europe/Bucharest' } });
    const language = container.querySelector('#setting-language') as HTMLInputElement;
    await fireEvent.input(language, { target: { value: 'english!' } });
    await findByText(/"english!" is not a language code/);
    saveButton(container)?.click();
    expect(updateBulk).not.toHaveBeenCalled();

    await fireEvent.input(language, { target: { value: 'ro_RO' } });
    saveButton(container)?.click();
    await waitFor(() => expect(updateBulk).toHaveBeenCalledTimes(1));
    expect(updateBulk.mock.calls[0][0]).toEqual({
      language: 'ro-RO',
      timezone: 'Europe/Bucharest',
    });
  });
});

describe('settings that another store holds', () => {
  it("reads and writes the API limit as the 'api' tier, per minute", async () => {
    getAll.mockResolvedValueOnce({});
    const { container, getByText, findByLabelText } = render(Page);
    await waitFor(() => expect(saveButton(container)?.disabled).toBe(false));
    await fireEvent.click(getByText('Security'));
    const limit = (await findByLabelText(/API Rate Limit/)) as HTMLInputElement;
    expect(limit.value).toBe('200');

    await fireEvent.change(limit, { target: { value: '500' } });
    saveButton(container)?.click();
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith('/api/admin/rate-limits/api', {
        window_ms: 60000,
        max_requests: 500,
      }),
    );
    expect(updateBulk).not.toHaveBeenCalled();
  });

  it("says when the environment's mail server is used instead of the saved one", async () => {
    getAll.mockResolvedValueOnce({});
    const { container, getByText, findByText } = render(Page);
    await waitFor(() => expect(saveButton(container)?.disabled).toBe(false));
    await fireEvent.click(getByText('SMTP'));
    await findByText(/SMTP_HOST/);
  });
});

describe('settings — a test message', () => {
  it('goes through the saved server, and shows what that server answered', async () => {
    getAll.mockResolvedValueOnce({ smtp_host: 'mail.example.com' });
    const { container, getByRole, getByText, getByLabelText, findByRole } = render(Page);
    await waitFor(() => expect(saveButton(container)?.disabled).toBe(false));
    await fireEvent.click(getByText('SMTP'));
    const send = getByRole('button', { name: 'Send a test message' }) as HTMLButtonElement;

    post.mockRejectedValueOnce(new Error('535 wrong password'));
    await fireEvent.click(send);
    expect(post).toHaveBeenCalledWith('/api/settings/email/test', {});
    expect((await findByRole('alert')).textContent).toContain('535 wrong password');

    post.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'email_not_configured' }));
    await fireEvent.click(send);
    await waitFor(() => expect(getByRole('alert').textContent).toContain('No mail server is set'));

    post.mockResolvedValueOnce({ sent_to: 'ana@example.com', source: 'settings' });
    await fireEvent.click(send);
    await waitFor(() => expect(container.textContent).toContain('Sent to ana@example.com'));

    await fireEvent.input(getByLabelText('Host'), { target: { value: 'other.example.com' } });
    expect(send.disabled).toBe(true);
    saveButton(container)?.click();
    await waitFor(() => expect(send.disabled).toBe(false));
  });
});
