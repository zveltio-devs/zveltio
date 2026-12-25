import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** The mail's link led to a page that only asked for the address again: no password could be set. */
const { goto, page, authClient } = vi.hoisted(() => ({
  goto: vi.fn(async () => {}),
  page: { url: new URL('http://localhost/') },
  authClient: { resetPassword: vi.fn(), requestPasswordReset: vi.fn() },
}));
vi.mock('$app/navigation', () => ({ goto }));
vi.mock('$app/state', () => ({ page }));
vi.mock('#lib/zveltio.js', () => ({ sync: {} }));
vi.mock('#lib/auth-client.js', () => ({ authClient, useSession: () => ({ get: () => ({}) }) }));

import Page from './+page.svelte';

const open = (query: string) => {
  page.url = new URL(`http://localhost/auth/reset-password${query}`);
  return render(Page);
};
const passwords = () => [...document.querySelectorAll<HTMLInputElement>('input[type=password]')];
async function submit(password: string, confirm = password) {
  await fireEvent.input(passwords()[0]!, { target: { value: password } });
  await fireEvent.input(passwords()[1]!, { target: { value: confirm } });
  await fireEvent.submit(document.querySelector('form')!);
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('reset password', () => {
  it('sets the new password with the token of the link', async () => {
    authClient.resetPassword.mockResolvedValue({ data: { status: true }, error: null });
    const { getByRole } = open('?token=t1');
    await submit('correct horse', 'other');
    expect(getByRole('alert').textContent).toMatch(/not the same/);
    expect(authClient.resetPassword).not.toHaveBeenCalled();
    await submit('correct horse');
    await waitFor(() => expect(goto).toHaveBeenCalledWith('/auth/login?reset=true'));
    expect(authClient.resetPassword).toHaveBeenCalledWith({
      token: 't1',
      newPassword: 'correct horse',
    });
  });

  it('asks for a new link when this one no longer works', async () => {
    authClient.resetPassword.mockResolvedValue({ error: { code: 'INVALID_TOKEN' } });
    const { getByText } = open('?token=t1');
    await submit('correct horse');
    await waitFor(() => getByText(/already used or has expired/));
    expect(document.querySelector('input[type=email]')).toBeTruthy();
  });

  it('says when the instance cannot send mail', async () => {
    authClient.requestPasswordReset.mockResolvedValue({ error: { code: 'email_not_configured' } });
    const { getByText } = open('');
    await fireEvent.input(document.querySelector('input[type=email]')!, {
      target: { value: 'a@b.co' },
    });
    await fireEvent.submit(document.querySelector('form')!);
    await waitFor(() => getByText(/cannot send mail/));
  });

  it('asks for the address without a token, and says when the link failed', () => {
    const { queryByRole } = open('');
    expect(passwords()).toHaveLength(0);
    expect(queryByRole('alert')).toBeNull();
    cleanup();
    expect(open('?error=INVALID_TOKEN').getByRole('alert')).toBeTruthy();
  });
});
