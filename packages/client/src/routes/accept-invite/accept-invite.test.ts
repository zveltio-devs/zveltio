import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The link of every invitation led to a 404: no page served `/accept-invite`. */
const { goto, page, auth } = vi.hoisted(() => ({
  goto: vi.fn(async () => {}),
  auth: {
    user: null as { email: string } | null,
    isPending: false,
    signOut: vi.fn(async () => {}),
  },
  page: { url: new URL('http://localhost/accept-invite?token=abc') },
}));
vi.mock('$app/navigation', () => ({ goto }));
vi.mock('$app/state', () => ({ page }));
vi.mock('#lib/stores/auth.svelte.js', () => ({ useAuth: () => auth }));

import Page from './+page.svelte';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockResolvedValueOnce(json({ email: 'ana@test.invalid', name: 'Ana', role: 'member' }));
});
afterEach(() => {
  cleanup();
  goto.mockClear();
  auth.user = null;
  vi.unstubAllGlobals();
});

async function fill(password: string, confirm = password) {
  const r = render(Page);
  await waitFor(() => r.getByDisplayValue('ana@test.invalid'));
  const [first, second] = document.querySelectorAll<HTMLInputElement>('input[type=password]');
  await fireEvent.input(first!, { target: { value: password } });
  await fireEvent.input(second!, { target: { value: confirm } });
  await fireEvent.submit(document.querySelector('form')!);
  return r;
}

describe('accept an invitation', () => {
  it('creates the account and leads to the sign-in page', async () => {
    fetchMock.mockResolvedValueOnce(json({ success: true }, 201));
    await fill('correct horse');
    await waitFor(() => expect(goto).toHaveBeenCalledWith('/auth/login?registered=true'));
    const [url, init] = fetchMock.mock.calls[1]!;
    expect(url).toMatch(/\/api\/invitations\/accept$/);
    expect(JSON.parse(String(init?.body))).toEqual({
      token: 'abc',
      password: 'correct horse',
      name: 'Ana',
    });
  });

  it('sends nothing when the two passwords differ', async () => {
    const { getByRole } = await fill('correct horse', 'correct house');
    await waitFor(() => expect(getByRole('alert').textContent).toMatch(/not the same/));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('says when the address already has an account', async () => {
    fetchMock.mockResolvedValueOnce(json({ detail: 'exists' }, 409));
    const { getByText } = await fill('correct horse');
    await waitFor(() => getByText('ana@test.invalid already has an account. Sign in with it.'));
  });

  const LOGIN = '/auth/login?returnTo=%2Faccept-invite%3Ftoken%3Dabc';
  const known = () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      json({ email: 'ana@test.invalid', name: 'Ana', unit: 'Acme', has_account: true }),
    );
    return render(Page);
  };

  it('sends a person with an account to sign in, and back here', async () => {
    const { getByRole, getByText } = known();
    await waitFor(() => getByText('You are invited to join Acme.'));
    expect(getByRole('link').getAttribute('href')).toBe(LOGIN);
    expect(document.querySelector('form')).toBeNull();
  });

  it('accepts with the token alone for the account signed in', async () => {
    auth.user = { email: 'Ana@test.invalid' };
    const { getByRole } = known();
    const button = await waitFor(() => getByRole('button', { name: 'Accept the invitation' }));
    fetchMock.mockResolvedValueOnce(json({ success: true }, 201));
    await fireEvent.click(button);
    await waitFor(() => expect(goto).toHaveBeenCalledWith('/app'));
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toEqual({ token: 'abc' });
  });

  it('does not accept for another account: it signs out and leads to the sign-in page', async () => {
    auth.user = { email: 'dan@test.invalid' };
    const { getByRole, getByText, queryByRole } = known();
    await waitFor(() => getByText(/signed in as dan@test.invalid/));
    expect(queryByRole('button', { name: 'Accept the invitation' })).toBeNull();
    await fireEvent.click(getByRole('button', { name: 'Sign in with the other account' }));
    await waitFor(() => expect(goto).toHaveBeenLastCalledWith(LOGIN));
    expect(auth.signOut).toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('says when the invitation was used or expired', async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(json({ detail: 'Invitation expired' }, 410));
    const { getByText } = render(Page);
    await waitFor(() => getByText(/This invitation cannot be used/));
    expect(document.querySelector('form')).toBeNull();
  });
});
