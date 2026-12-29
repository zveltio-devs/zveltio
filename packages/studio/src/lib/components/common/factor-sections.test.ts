/** A first factor waits for the address to be confirmed, when the engine says so (ADR 0087). */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  verified: false,
  first: 'confirm_address' as string | null,
  send: { status: 200, body: { status: true } as Record<string, unknown> },
  sent: [] as unknown[],
}));
vi.mock('#lib/api.js', () => ({
  api: {
    fetch: vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith('/get-session'))
        return Response.json({
          user: { email: 'ana@test.invalid', emailVerified: state.verified },
        });
      if (path.endsWith('/step-up/options'))
        return state.first === null
          ? Response.json({ method: 'totp' })
          : Response.json(
              { code: 'step_up_enrollment_required', errors: { first_factor: state.first } },
              { status: 403 },
            );
      if (path.endsWith('/send-verification-email')) {
        state.sent.push(JSON.parse(String(init?.body)));
        return Response.json(state.send.body, { status: state.send.status });
      }
      return Response.json([]);
    }),
  },
}));
vi.mock('#lib/auth.svelte.js', () => ({ auth: { user: {} } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

import FactorSections from './FactorSections.svelte';

afterEach(cleanup);
beforeEach(() => {
  state.verified = false;
  state.first = 'confirm_address';
  state.send = { status: 200, body: { status: true } };
  state.sent = [];
});

describe('FactorSections', () => {
  it('sends the link that leads back here, instead of asking for a factor', async () => {
    const v = render(FactorSections);
    await fireEvent.click(await v.findByRole('button', { name: 'Send the link' }));
    await v.findByText(/The link was sent to ana@test.invalid/);
    expect(state.sent).toEqual([{ email: 'ana@test.invalid', callbackURL: window.location.href }]);
    expect(v.queryByText('Authenticator app')).toBeNull();
  });

  it('says why the link was not sent', async () => {
    state.send = { status: 503, body: { detail: 'No mail server is set.' } };
    const v = render(FactorSections);
    await fireEvent.click(await v.findByRole('button', { name: 'Send the link' }));
    await v.findByText('No mail server is set.');
  });

  it('shows the factors once the address is found confirmed', async () => {
    state.send = { status: 400, body: { code: 'EMAIL_ALREADY_VERIFIED' } };
    const v = render(FactorSections);
    await fireEvent.click(await v.findByRole('button', { name: 'Send the link' }));
    await v.findByText('Authenticator app');
  });

  it.each([
    ['a confirmed address', true, 'confirm_address'],
    ['an engine that does not wait for it', false, 'password'],
  ])('%s: the factors at once', async (_, verified, first) => {
    state.verified = verified as boolean;
    state.first = first as string;
    const v = render(FactorSections);
    await v.findByText('Authenticator app');
    await waitFor(() => expect(v.queryByRole('button', { name: 'Send the link' })).toBeNull());
  });
});
