import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The search filtered the twenty rows the browser held, so a user on page two
 * was "not found". An invitation the engine could not mail was reported by
 * nothing at all, and its link, which the engine shows once, was dropped.
 */
const { usersApi } = vi.hoisted(() => {
  const user = (n: number) => ({
    id: `u${n}`,
    email: `u${n}@test.invalid`,
    name: `User ${n}`,
    emailVerified: n !== 2,
  });
  return {
    usersApi: {
      list: vi.fn(async (q: { search?: string }) =>
        q.search === 'nobody'
          ? { users: [], total: 0 }
          : q.search
            ? { users: [user(30)], total: 1 }
            : { users: [user(1), user(2)], total: 42 },
      ),
      invite: vi.fn(async () => ({
        email_sent: false,
        invite_url: 'https://app.test/accept-invite?token=abc',
        expires_at: '2026-12-26T10:00:00Z',
      })),
      delete: vi.fn(),
      get: vi.fn(async () => ({
        user: {
          holds: {
            password: true,
            passkeys: 2,
            totp: false,
            api_keys: 1,
            external_accounts: ['google'],
          },
        },
      })),
      update: vi.fn(),
    },
  };
});
vi.mock('#lib/api.js', () => ({ api: { fetch: vi.fn() }, usersApi }));
vi.mock('#lib/auth.svelte.js', () => ({ auth: { user: { id: 'u1' } } }));
vi.mock('$app/navigation', () => ({ replaceState: vi.fn(), goto: vi.fn() }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/admin/users') } }));

import Page from './+page.svelte';

afterEach(cleanup);

describe('users page', () => {
  it('asks the engine for the search, and keeps the box when nothing matches', async () => {
    const { getByPlaceholderText, getByText, queryByText } = render(Page);
    await waitFor(() => getByText('u2@test.invalid'));
    const box = () => getByPlaceholderText('Search users…') as HTMLInputElement;

    await fireEvent.input(box(), { target: { value: 'thirty' } });
    await waitFor(() => getByText('u30@test.invalid'));
    expect(usersApi.list).toHaveBeenLastCalledWith({ limit: 20, page: 1, search: 'thirty' });

    await fireEvent.input(box(), { target: { value: 'nobody' } });
    await waitFor(() => getByText('No users match “nobody”'));
    expect(queryByText('Bring your team in')).toBeNull();
    expect(box().value).toBe('nobody');
  });

  it('shows the invitation link when no email left', async () => {
    const { getAllByText, getByLabelText, getByText } = render(Page);
    await waitFor(() => getByText('u2@test.invalid'));
    await fireEvent.click(getAllByText('Invite user')[0]);
    await fireEvent.input(getByLabelText(/Email/), { target: { value: 'ana@test.invalid' } });
    await fireEvent.submit(document.querySelector('form') as HTMLFormElement);
    const link = await waitFor(() => getByLabelText('Invitation link') as HTMLInputElement);
    expect(link.value).toBe('https://app.test/accept-invite?token=abc');
    getByText('No email was sent to ana@test.invalid. Send them this link yourself.');
  });

  it('shows what an account holds before its address is confirmed by hand', async () => {
    const { getByText, getByLabelText, queryByLabelText } = render(Page);
    await waitFor(() => getByText('u2@test.invalid'));
    expect(queryByLabelText('Confirm the address u1@test.invalid')).toBeNull();
    await fireEvent.click(getByLabelText('Confirm the address u2@test.invalid'));
    await waitFor(() =>
      getByText(/The account holds: Password, Passkeys \(2\), API Keys \(1\), google\./),
    );
  });

  it('offers no delete for your own account, which the engine refuses', async () => {
    const { getByText, queryByLabelText, getByLabelText } = render(Page);
    await waitFor(() => getByText('u2@test.invalid'));
    getByLabelText('Remove u2@test.invalid');
    expect(queryByLabelText('Remove u1@test.invalid')).toBeNull();
    expect(queryByLabelText('Select u1@test.invalid')).toBeNull();
  });
});
