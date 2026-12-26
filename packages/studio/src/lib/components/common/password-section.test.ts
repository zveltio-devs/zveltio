import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('#lib/api.js', () => ({ api: { fetch: apiFetch } }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast }));

import PasswordSection from './PasswordSection.svelte';

afterEach(() => {
  cleanup();
  apiFetch.mockReset();
  toast.success.mockClear();
  toast.error.mockClear();
});

it('changes the password, and says when the current one is wrong', async () => {
  apiFetch.mockResolvedValueOnce(Response.json([{ providerId: 'credential' }]));
  const { findByLabelText, getByLabelText, getByRole } = render(PasswordSection);
  await fireEvent.input(await findByLabelText('Current password'), { target: { value: 'nope' } });
  await fireEvent.input(getByLabelText('New password'), { target: { value: 'new-password' } });

  apiFetch.mockResolvedValueOnce(Response.json({ code: 'INVALID_PASSWORD' }, { status: 400 }));
  await fireEvent.click(getByRole('button'));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('That password is not correct.'));

  apiFetch.mockResolvedValueOnce(Response.json({}));
  await fireEvent.click(getByRole('button'));
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Password changed'));
  expect(JSON.parse(apiFetch.mock.calls[2]![1].body)).toEqual({
    currentPassword: 'nope',
    newPassword: 'new-password',
  });
});

it('is not drawn for an account that signs in without a password', async () => {
  apiFetch.mockResolvedValueOnce(Response.json([{ providerId: 'google' }]));
  const { container } = render(PasswordSection);
  await waitFor(() => expect(apiFetch).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 0));
  expect(container.querySelector('form')).toBeNull();
});
