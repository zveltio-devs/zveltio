import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { $fetch, page } = vi.hoisted(() => ({
  $fetch: vi.fn(),
  page: { url: new URL('http://localhost/auth/login') },
}));
vi.mock('$app/state', () => ({ page }));
vi.mock('#lib/auth-client.js', () => ({ authClient: { $fetch } }));
vi.mock('#lib/stores/auth.svelte.js', () => ({ useAuth: () => ({}) }));

const { default: Login } = await import('./+page.svelte');
const open = (query: string) => {
  page.url = new URL(`http://localhost/auth/login${query}`);
  render(Login, { props: { data: { registrationEnabled: false } } as never });
};
const button = () => screen.queryByRole('button', { name: /organization's account/ });

beforeEach(() => $fetch.mockResolvedValue({ data: null }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('offers the organization account only on its own link, and starts it only on a press', async () => {
  open('');
  expect(button()).toBeNull();
  cleanup();

  open('?sso=p1&error=not_a_member&error_description=x');
  expect(screen.getByRole('alert').textContent).toContain('not a member');
  expect($fetch).not.toHaveBeenCalled();
  await fireEvent.click(button()!);
  await waitFor(() => expect($fetch).toHaveBeenCalled());
  // A second refusal must not pile up on the first one's address.
  expect($fetch.mock.calls[0]![1].body).toEqual({
    providerId: 'p1',
    callbackURL: '/app',
    errorCallbackURL: '/auth/login?sso=p1',
  });
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('did not work'));
});

it('an unknown refusal is still said in words', () => {
  open('?sso=p1&error=toString');
  expect(screen.getByRole('alert').textContent).toContain('did not work');
});
