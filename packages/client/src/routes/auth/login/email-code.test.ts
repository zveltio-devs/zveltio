import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { $fetch, openWorkspace } = vi.hoisted(() => ({ $fetch: vi.fn(), openWorkspace: vi.fn() }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('#lib/offline.js', () => ({ openWorkspace, forgetWorkspace: async () => {} }));
vi.mock('#lib/zveltio.js', () => ({ sync: {} }));
vi.mock('#lib/auth-client.js', () => ({ authClient: { $fetch }, useSession: () => ({}) }));

const { default: Login } = await import('./+page.svelte');
const open = (emailCode: boolean) =>
  render(Login, { props: { data: { registrationEnabled: false, emailCode } } as never });
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => $fetch.mockResolvedValue({ data: {}, error: null }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('offers a code only where the engine does', () => {
  open(false);
  expect(screen.queryByRole('button', { name: 'Sign in with a code by email' })).toBeNull();
});

it('sends the code, says why one is refused, and opens the App with a good one', async () => {
  open(true);
  await press('Sign in with a code by email');
  await fireEvent.input(screen.getByLabelText('Email'), { target: { value: 'ana@acme.test' } });
  await press('Send the code');
  const code = await screen.findByLabelText('Code from the email');
  expect($fetch).toHaveBeenLastCalledWith('/email-otp/send-verification-otp', {
    method: 'POST',
    body: { email: 'ana@acme.test', type: 'sign-in' },
  });

  $fetch.mockResolvedValueOnce({ data: null, error: { code: 'INVALID_OTP', status: 400 } });
  await fireEvent.input(code, { target: { value: ' 123456 ' } });
  await press('Sign In');
  expect((await screen.findByRole('alert')).textContent).toContain('wrong or has expired');
  expect(openWorkspace).not.toHaveBeenCalled();

  await press('Sign In');
  await waitFor(() => expect(openWorkspace).toHaveBeenCalledWith('/app'));
  expect($fetch).toHaveBeenLastCalledWith('/sign-in/email-otp', {
    method: 'POST',
    body: { email: 'ana@acme.test', otp: '123456' },
  });
});
