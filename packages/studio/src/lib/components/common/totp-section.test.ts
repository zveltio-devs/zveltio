import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

const apiFetch = vi.fn(async (_p: string, _i?: RequestInit) => new Response('{}', { status: 200 }));
vi.mock('#lib/api.js', () => ({
  api: { fetch: (p: string, i?: RequestInit) => apiFetch(p, i) },
}));
const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
}));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast }));
const authState = vi.hoisted(() => ({ user: { twoFactorEnabled: false } as unknown }));
vi.mock('#lib/auth.svelte.js', () => ({
  auth: {
    get user() {
      return authState.user;
    },
    init: vi.fn(async () => {
      authState.user = { twoFactorEnabled: true };
    }),
  },
}));

import { auth } from '#lib/auth.svelte.js';
import TotpSection from './TotpSection.svelte';

// The step-up dialog is mounted in the admin layout, not here: answer it directly.
vi.mock('#lib/step-up.svelte.js', async (orig) => ({
  ...(await orig<typeof import('#lib/step-up.svelte.js')>()),
  stepUpHeaders: async () => ({ 'x-zveltio-step-up': 't' }),
}));

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });

afterEach(() => {
  cleanup();
  apiFetch.mockReset();
  authState.user = { twoFactorEnabled: false };
});

describe('TotpSection', () => {
  it('enables with a password, confirms a code, then shows backup codes once', async () => {
    apiFetch.mockImplementation(async (path: string) => {
      if (path === '/api/auth/step-up/options')
        return json(
          { code: 'step_up_enrollment_required', errors: { first_factor: 'password' } },
          403,
        );
      if (path === '/api/auth/two-factor/enable')
        return json({
          totpURI: 'otpauth://totp/Zveltio:a@b.c?secret=JBSWY3DPEHPK3PXP&issuer=Zveltio',
          backupCodes: ['aaaaa-bbbbb', 'ccccc-ddddd'],
        });
      return json({ status: true });
    });
    const v = render(TotpSection);
    await fireEvent.click(v.getByRole('button', { name: 'Enable' }));
    await fireEvent.input(await v.findByLabelText('Your password'), { target: { value: 'pw' } });
    await fireEvent.click(v.getByRole('button', { name: 'Enable' }));

    const code = await v.findByLabelText('Six-digit code');
    expect(code.getAttribute('autocomplete')).toBe('one-time-code');
    expect(code.getAttribute('inputmode')).toBe('numeric');
    expect(v.getByText('JBSWY3DPEHPK3PXP')).toBeTruthy();
    expect(v.getByAltText('QR code for your authenticator app')).toBeTruthy();
    const enable = apiFetch.mock.calls.find((c) => c[0] === '/api/auth/two-factor/enable')!;
    expect(JSON.parse(enable[1]!.body as string)).toEqual({ password: 'pw' });

    await fireEvent.input(code, { target: { value: '123456' } });
    await fireEvent.click(v.getByRole('button', { name: 'Confirm' }));
    expect(await v.findByText('aaaaa-bbbbb')).toBeTruthy();
    const verify = apiFetch.mock.calls.find((c) => c[0] === '/api/auth/two-factor/verify-totp')!;
    expect(JSON.parse(verify[1]!.body as string)).toEqual({ code: '123456' });

    await fireEvent.click(v.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(v.queryByText('aaaaa-bbbbb')).toBeNull());
    expect(auth.init).toHaveBeenCalled();
  });

  it('needs no password after a fresh OAuth sign-in', async () => {
    apiFetch.mockImplementation(async (path: string) => {
      if (path === '/api/auth/step-up/options')
        return json(
          { code: 'step_up_enrollment_required', errors: { first_factor: 'recent_sign_in' } },
          403,
        );
      return json({ totpURI: 'otpauth://totp/x?secret=ABC', backupCodes: [] });
    });
    const v = render(TotpSection);
    await fireEvent.click(v.getByRole('button', { name: 'Enable' }));
    expect(await v.findByLabelText('Six-digit code')).toBeTruthy();
    expect(v.queryByLabelText('Your password')).toBeNull();
  });

  it('disables with the password', async () => {
    authState.user = { twoFactorEnabled: true };
    apiFetch.mockImplementation(async (path: string) =>
      path === '/api/auth/step-up/options'
        ? json({ token: 't', method: 'totp' })
        : json({ status: true }),
    );
    const v = render(TotpSection);
    await fireEvent.click(v.getByRole('button', { name: 'Disable' }));
    await fireEvent.input(await v.findByLabelText('Your password'), { target: { value: 'pw' } });
    await fireEvent.click(v.getAllByRole('button', { name: 'Disable' }).at(-1)!);
    await waitFor(() =>
      expect(apiFetch.mock.calls.some((c) => c[0] === '/api/auth/two-factor/disable')).toBe(true),
    );
  });
});
