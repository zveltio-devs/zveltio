import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** The unit's members and invitations, for its owner or administrator (ADR 0105). */
const { api, auth, fixture } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
  auth: { user: { id: 'me', role: 'member' } },
  fixture: { mine: 'admin', refused: 0 },
}));
vi.mock('#lib/api.js', () => ({ api }));
vi.mock('#lib/auth.svelte.js', () => ({ auth }));

import Page from './+page.svelte';

const person = (user_id: string, role: string) => ({
  user_id,
  role,
  name: user_id,
  email: `${user_id}@test.invalid`,
  joined_at: '2026-12-01T10:00:00Z',
});

async function open(mine = 'admin') {
  fixture.mine = mine;
  api.get.mockImplementation(async (path: string) => {
    if (fixture.refused) throw Object.assign(new Error('no'), { status: fixture.refused });
    if (path.endsWith('/members')) {
      return {
        members: [person('me', fixture.mine), person('boss', 'owner'), person('ana', 'member')],
      };
    }
    return {
      invitations: [
        {
          id: 'i1',
          email: 'dan@test.invalid',
          role: 'viewer',
          invited_by_name: null,
          expires_at: '2026-12-31T10:00:00Z',
        },
      ],
    };
  });
  const r = render(Page);
  await waitFor(() =>
    fixture.refused ? r.getByText(/do not administer/) : r.getByText('ana@test.invalid'),
  );
  return r;
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  fixture.refused = 0;
});

const roleOf = (r: Awaited<ReturnType<typeof open>>, who: string) =>
  r.queryByLabelText(`Role of ${who}@test.invalid`) as HTMLSelectElement | null;

describe('members of a unit', () => {
  it("leaves an owner's role to owners", async () => {
    const r = await open('admin');
    expect(roleOf(r, 'boss')).toBeNull();
    expect(r.queryByLabelText('Remove boss@test.invalid')).toBeNull();
    expect([...roleOf(r, 'ana')!.options].map((o) => o.value)).not.toContain('owner');
    cleanup();
    const o = await open('owner');
    expect([...roleOf(o, 'boss')!.options].map((x) => x.value)).toContain('owner');
  });

  it('changes a role, and shows the one that holds when the engine refuses', async () => {
    const r = await open();
    api.patch.mockRejectedValueOnce(new Error('The last administrator'));
    await fireEvent.change(roleOf(r, 'ana')!, { target: { value: 'viewer' } });
    expect(api.patch).toHaveBeenCalledWith('/api/tenants/current/members/ana', { role: 'viewer' });
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(4));
    expect(roleOf(r, 'ana')!.value).toBe('member');
  });

  it('asks before it removes a member or withdraws an invitation', async () => {
    const r = await open();
    await fireEvent.click(r.getByLabelText('Remove ana@test.invalid'));
    expect(api.delete).not.toHaveBeenCalled();
    await fireEvent.click(await waitFor(() => r.getByRole('button', { name: 'Remove' })));
    await waitFor(() =>
      expect(api.delete).toHaveBeenCalledWith('/api/tenants/current/members/ana'),
    );
    await fireEvent.click(r.getByLabelText('Withdraw the invitation of dan@test.invalid'));
    await fireEvent.click(await waitFor(() => r.getByRole('button', { name: 'Withdraw' })));
    await waitFor(() =>
      expect(api.delete).toHaveBeenLastCalledWith('/api/tenants/current/invitations/i1'),
    );
  });

  it('invites, and keeps the form open with the reason when it is refused', async () => {
    const r = await open();
    await fireEvent.click(r.getByRole('button', { name: 'Invite a colleague' }));
    await fireEvent.input(r.getByLabelText('Email'), { target: { value: 'eva@test.invalid' } });
    api.post.mockRejectedValueOnce(new Error('No mail server is set'));
    await fireEvent.submit(document.querySelector('form')!);
    await waitFor(() => r.getByText('No mail server is set'));
    api.post.mockResolvedValueOnce({ success: true });
    await fireEvent.submit(document.querySelector('form')!);
    await waitFor(() => expect(r.queryByLabelText('Email')).toBeNull());
    expect(api.post).toHaveBeenLastCalledWith('/api/tenants/current/invitations', {
      email: 'eva@test.invalid',
      role: 'member',
    });
  });

  it('says so when they administer another unit', async () => {
    fixture.refused = 403;
    const r = await open();
    expect(r.queryByRole('button', { name: 'Invite a colleague' })).toBeNull();
    expect(r.queryByRole('table')).toBeNull();
  });
});
