/** Password, second factor and deleting the account on /app/account. */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  accounts: [{ providerId: 'credential' }] as { providerId: string }[],
  first: null as string | null,
  post: vi.fn(),
  headers: vi.fn(async (action: string) => ({ 'X-Zveltio-Step-Up': `token:${action}` })),
  forget: vi.fn(),
}));
vi.mock('#lib/zveltio.js', () => ({
  client: { auth: { apiKeys: { list: async () => ({ api_keys: [] }) } } },
}));
vi.mock('#lib/auth-client.js', () => ({
  authClient: {
    listSessions: async () => ({ data: [] }),
    listAccounts: async () => ({ data: h.accounts }),
    getSession: async () => ({ data: null }),
    $fetch: h.post,
  },
}));
vi.mock('#lib/stores/auth.svelte.js', () => ({ useAuth: () => ({ forget: h.forget }) }));
vi.mock('#lib/step-up.svelte.js', () => {
  class StepUpCancelled extends Error {}
  class StepUpEnrollmentRequired extends Error {}
  return {
    StepUpCancelled,
    StepUpEnrollmentRequired,
    stepUp: { firstFactor: async () => h.first, headers: h.headers },
  };
});
vi.mock('$app/navigation', () => ({ invalidateAll: vi.fn() }));
vi.mock('qrcode', () => ({ default: { toDataURL: async () => 'data:image/png;base64,' } }));

const { default: Page } = await import('./+page.svelte');

const open = (user: Record<string, unknown> = {}) =>
  render(Page, {
    props: {
      data: {
        user: { id: 'u1', email: 'ana@x.test', name: 'Ana', ...user },
        collections: [],
        engineUrl: 'https://x.test',
      },
    } as never,
  });
const type = (label: string | RegExp, value: string) =>
  fireEvent.input(screen.getByLabelText(label), { target: { value } });
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  h.accounts = [{ providerId: 'credential' }];
  h.first = 'password';
  h.post.mockReset().mockResolvedValue({ data: {} });
  h.headers.mockClear();
  h.forget.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the password', () => {
  it('is changed, and every other session ends', async () => {
    open();
    await screen.findByLabelText('Current password');
    await type('Current password', 'old-password');
    await type('New password', 'new-password');
    await type('New password again', 'other-password');
    await press('Change password');
    expect(await screen.findByText('The two passwords are not the same.')).toBeTruthy();
    expect(h.post).not.toHaveBeenCalled();

    await type('New password again', 'new-password');
    await press('Change password');
    expect(await screen.findByText('Password changed')).toBeTruthy();
    expect(h.post.mock.calls[0]).toEqual([
      '/change-password',
      expect.objectContaining({
        body: {
          currentPassword: 'old-password',
          newPassword: 'new-password',
          revokeOtherSessions: true,
        },
      }),
    ]);
  });

  it('says in the person’s language that the current one is wrong', async () => {
    h.post.mockResolvedValue({ error: { code: 'INVALID_PASSWORD', message: 'x', status: 400 } });
    open();
    await screen.findByLabelText('Current password');
    await type('Current password', 'nope-nope');
    await type('New password', 'new-password');
    await type('New password again', 'new-password');
    await press('Change password');
    expect(await screen.findByText('That password is not correct.')).toBeTruthy();
  });

  it('is not offered to an account that signs in without one', async () => {
    h.accounts = [{ providerId: 'google' }];
    open();
    await screen.findByRole('button', { name: 'Set up an authenticator app' });
    expect(screen.queryByLabelText('Current password')).toBeNull();
  });
});

describe('the second factor', () => {
  it('is set up with the password, a scan and a code, and shows the backup codes', async () => {
    h.post.mockImplementation(async (path: string) => ({
      data:
        path === '/two-factor/enable'
          ? { totpURI: 'otpauth://totp/x?secret=ABC234', backupCodes: ['aaaaa-bbbbb'] }
          : {},
    }));
    open();
    await fireEvent.click(
      await screen.findByRole('button', { name: 'Set up an authenticator app' }),
    );
    await type('Password', 'old-password');
    await press('Set up an authenticator app');
    expect(await screen.findByText('ABC234')).toBeTruthy();
    expect(h.headers).not.toHaveBeenCalled();
    await type('Code from your authenticator app', '123456');
    await press('Verify code');
    expect(await screen.findByText('aaaaa-bbbbb')).toBeTruthy();
    expect(h.post.mock.calls.map((c) => c[0])).toEqual([
      '/two-factor/enable',
      '/two-factor/verify-totp',
    ]);
  });

  it('is turned off with the password and a step-up', async () => {
    open({ twoFactorEnabled: true });
    await fireEvent.click(await screen.findByRole('button', { name: 'Turn off' }));
    await type('Password', 'old-password');
    await press('Turn off');
    await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
    expect(h.headers).toHaveBeenCalledWith('factor.totp.disable');
    expect(h.post.mock.calls[0]).toEqual([
      '/two-factor/disable',
      expect.objectContaining({
        body: { password: 'old-password' },
        headers: { 'X-Zveltio-Step-Up': 'token:factor.totp.disable' },
      }),
    ]);
  });
});

describe('deleting the account', () => {
  const answer = (status: number, body: unknown) => {
    const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json(body, { status }));
    vi.stubGlobal('fetch', send);
    return send;
  };

  it('asks for the address and the password', async () => {
    const send = answer(200, { success: true });
    open();
    await press('Delete account');
    const go = await screen.findByRole('button', { name: 'Delete my account' });
    await type('Password', 'old-password');
    expect((go as HTMLButtonElement).disabled).toBe(true);
    await type(/Type ana@x.test/, 'ANA@x.test');
    await fireEvent.click(go);
    await waitFor(() => expect(h.forget).toHaveBeenCalledOnce());
    const [url, init] = send.mock.calls[0]!;
    expect(url).toBe('https://x.test/api/me');
    expect(init).toMatchObject({ method: 'DELETE', body: '{"password":"old-password"}' });
  });

  it('steps up instead where the account has a second factor, and says why it is refused', async () => {
    h.first = null;
    const send = answer(409, { code: 'user_protected', detail: 'x' });
    open();
    await press('Delete account');
    await type(/Type ana@x.test/, 'ana@x.test');
    await press('Delete my account');
    expect(await screen.findByText(/This account owns the instance/)).toBeTruthy();
    expect(send.mock.calls[0]![1].headers).toMatchObject({
      'X-Zveltio-Step-Up': 'token:account.delete',
    });
    expect(send.mock.calls[0]![1].body).toBe('{}');
    expect(h.forget).not.toHaveBeenCalled();
  });
});
