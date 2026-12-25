import { render, screen } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';

vi.mock('#lib/stores/auth.svelte.js', () => ({ useAuth: () => ({}) }));

const { default: Login } = await import('./+page.svelte');

describe('the sign-in page', () => {
  it.each([true, false])('offers an account only when registration is on (%s)', (on) => {
    render(Login, { props: { data: { registrationEnabled: on } } as never });
    expect(screen.queryByRole('link', { name: 'Create Account' }) !== null).toBe(on);
    expect(screen.getByRole('link', { name: 'Forgot your password?' })).toBeTruthy();
  });
});
