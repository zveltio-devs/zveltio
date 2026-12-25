import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The link of every invitation led to a 404: no page served `/accept-invite`. */
const { goto, page } = vi.hoisted(() => ({
  goto: vi.fn(async () => {}),
  page: { url: new URL('http://localhost/accept-invite?token=abc') },
}));
vi.mock('$app/navigation', () => ({ goto }));
vi.mock('$app/state', () => ({ page }));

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

  it('says when the invitation was used or expired', async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(json({ detail: 'Invitation expired' }, 410));
    const { getByText } = render(Page);
    await waitFor(() => getByText(/This invitation cannot be used/));
    expect(document.querySelector('form')).toBeNull();
  });
});
