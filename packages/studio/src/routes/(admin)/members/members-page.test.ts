import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** The unit's members and invitations, for its owner or administrator (ADR 0105). */
const { api, auth, fixture } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
  auth: { user: { id: 'me', role: 'member' } },
  fixture: { mine: 'admin', refused: 0, limit: 0, children: [] as object[] },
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
    if (path.endsWith('/children')) {
      return { children: fixture.children, child_limit: fixture.limit };
    }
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
  fixture.limit = 0;
  fixture.children = [];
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
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(5));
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

describe('units below this one (ADR 0110)', () => {
  const child = (id: string, awaiting_first_admin: boolean) => ({
    id,
    name: id,
    slug: `acme-${id}`,
    status: 'active',
    awaiting_first_admin,
  });
  const fill = (r: Awaited<ReturnType<typeof open>>, label: RegExp, value: string) =>
    fireEvent.input(r.getByLabelText(label), { target: { value } });

  it('is not there for a unit that may have none', async () => {
    const r = await open();
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/api/tenants/current/children'));
    expect(r.queryByText('Organizations below this one')).toBeNull();
  });

  it('makes one and says when its mail was not sent', async () => {
    fixture.limit = 2;
    const r = await open();
    await fireEvent.click(await r.findByText('New organization'));
    await fill(r, /^Name/, 'North');
    await fill(r, /^Slug/, 'north');
    await fill(r, /first administrator/, 'eva@test.invalid');
    api.post.mockResolvedValue({ invited: false });
    await fireEvent.submit(r.getByLabelText(/^Slug/).closest('form')!);
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/api/tenants/current/children', {
        name: 'North',
        slug: 'north',
        admin_email: 'eva@test.invalid',
      }),
    );
    await waitFor(() => expect(r.queryByLabelText(/^Slug/)).toBeNull());
  });

  it('invites again only where nobody joined, and makes no more than allowed', async () => {
    fixture.limit = 2;
    fixture.children = [child('north', true), child('south', false)];
    const r = await open();
    const again = await r.findByLabelText('Invite the administrator of north again');
    expect(r.queryByLabelText('Invite the administrator of south again')).toBeNull();
    expect((r.getByText('New organization').closest('button') as HTMLButtonElement).disabled).toBe(
      true,
    );
    await fireEvent.click(again);
    await fill(r, /first administrator/, 'eva@test.invalid');
    await fireEvent.submit(r.getByLabelText(/first administrator/).closest('form')!);
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/api/tenants/current/children/north/invitation', {
        email: 'eva@test.invalid',
      }),
    );
  });
});
