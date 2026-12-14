import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The members table shadowed the message catalogue.
 *
 * `m` is the catalogue imported at the top of the page, and the members loop
 * was written `{#each … as m}`, which shadows it for the whole block. The very
 * next line called `m['tenants.removeMember']()` — a property of the member
 * object, so `undefined` — and the table threw as soon as a tenant had one
 * member. A tenant with no members rendered fine, which is why it survived.
 *
 * Removing a member also went straight through; it is the one destructive
 * action on this screen that asked nothing first.
 */
const { del, post, fixture } = vi.hoisted(() => ({
  del: vi.fn(async () => ({})),
  post: vi.fn(async (_path: string, _body: unknown) => ({})),
  fixture: {
    tenants: [
      { id: 't1', name: 'Acme', slug: 'acme', status: 'active' },
      { id: 't2', name: 'Beta', slug: 'beta', status: 'active' },
    ] as Record<string, string>[],
  },
}));
vi.mock('#lib/api.js', () => ({
  api: {
    get: vi.fn(async (path: string) => {
      if (path === '/api/tenants') {
        return { tenants: fixture.tenants };
      }
      if (path.endsWith('/environments')) return { environments: [] };
      if (path.endsWith('/shares')) {
        return {
          shares: [
            {
              id: 's1',
              owner_tenant_id: 't1',
              grantee_tenant_id: 't2',
              collection: 'employees',
              access: 'read_write',
              expires_at: null,
            },
          ],
        };
      }
      if (path.endsWith('/shared-with-me')) {
        return {
          shares: [
            {
              id: 's2',
              owner_tenant_id: 't2',
              grantee_tenant_id: 't1',
              collection: 'assets',
              access: 'read',
              expires_at: null,
            },
          ],
        };
      }
      if (path.endsWith('/members')) {
        return {
          members: [
            {
              user_id: 'u1',
              email: 'ana@example.com',
              role: 'admin',
              read_scope: 'subtree',
              write_scope: 'subtree',
            },
          ],
        };
      }
      return {};
    }),
    post,
    patch: vi.fn(async () => ({})),
    delete: del,
  },
  collectionsApi: { list: vi.fn(async () => ({ collections: [{ name: 'employees' }] })) },
}));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import Page from './+page.svelte';

afterEach(() => {
  cleanup();
  del.mockClear();
  post.mockClear();
  fixture.tenants = [
    { id: 't1', name: 'Acme', slug: 'acme', status: 'active' },
    { id: 't2', name: 'Beta', slug: 'beta', status: 'active' },
  ];
});

describe('tenants — members table', () => {
  it('renders a member without throwing on the shadowed catalogue', async () => {
    const { getByText, container } = render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('Acme'));

    // Expand the tenant row: environments AND members load from here.
    const expand = container.querySelector('button[data-tip]') as HTMLButtonElement;
    expand.click();

    await waitFor(() => expect(document.body.textContent).toContain('ana@example.com'));
    expect(getByText('ana@example.com')).toBeTruthy();
  });

  it('asks before removing a member and does not delete until confirmed', async () => {
    const { container } = render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('Acme'));
    (container.querySelector('button[data-tip]') as HTMLButtonElement).click();
    await waitFor(() => expect(document.body.textContent).toContain('ana@example.com'));

    const remove = [...container.querySelectorAll('button')].find((b) =>
      b.getAttribute('title')?.match(/member/i),
    ) as HTMLButtonElement;
    remove.click();

    await waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    expect(del).not.toHaveBeenCalled();
  });
});

describe('tenants — member reach (ADR 0075 d9)', () => {
  const open = async () => {
    const r = render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('Acme'));
    (r.container.querySelector('button[data-tip]') as HTMLButtonElement).click();
    await waitFor(() => expect(document.body.textContent).toContain('ana@example.com'));
    return r.container;
  };

  it('shows the read scope and a subtree write scope', async () => {
    await open();
    expect(document.body.textContent).toMatch(/subtree\s*· writes subtree/);
  });

  it('sends read and write scope together, and nothing when the reach is kept', async () => {
    const c = await open();
    // The form re-renders while the members reload, so look it up each time.
    const email = () => c.querySelector('input[type="email"]') as HTMLInputElement;
    const reach = [...c.querySelectorAll('select')].find((s) =>
      [...s.options].some((o) => o.value === 'subtree-write'),
    ) as HTMLSelectElement;
    const add = () =>
      [...c.querySelectorAll('button')].find((b) => /add member/i.test(b.textContent ?? ''))!;

    await fireEvent.input(email(), { target: { value: 'bo@example.com' } });
    await fireEvent.change(reach, { target: { value: 'subtree-write' } });
    await fireEvent.click(add());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]?.[1]).toEqual({
      user_email: 'bo@example.com',
      role: 'member',
      read_scope: 'subtree',
      write_scope: 'subtree',
    });

    await waitFor(() => expect(email()?.value).toBe(''));
    await fireEvent.input(email(), { target: { value: 'cy@example.com' } });
    await waitFor(() => expect(add().disabled).toBe(false));
    await fireEvent.click(add());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1]?.[1]).toEqual({ user_email: 'cy@example.com', role: 'member' });
  });
});

describe('tenants — delete', () => {
  const deleteButton = (c: HTMLElement) =>
    c.querySelector('button[aria-label="Delete tenant"]') as HTMLButtonElement | null;
  const actionButton = (label: RegExp) =>
    [...document.querySelectorAll('.modal-action button')].find((b) =>
      label.test(b.textContent ?? ''),
    ) as HTMLButtonElement;

  it('archives an active tenant; permanent deletion is not offered yet', async () => {
    const { container } = render(Page);
    await waitFor(() => expect(deleteButton(container)).not.toBeNull());
    deleteButton(container)!.click();
    await waitFor(() => expect(document.querySelector('.modal-open')).not.toBeNull());

    const purge = document.querySelector('input[value="purge"]') as HTMLInputElement;
    expect(purge.disabled).toBe(true);
    actionButton(/Archive/).click();
    await waitFor(() => expect(del).toHaveBeenCalledWith('/api/tenants/t1?mode=archive'));
  });

  it('purges an archived tenant only once its slug is typed', async () => {
    fixture.tenants = [{ id: 't1', name: 'Acme', slug: 'acme', status: 'deleted' }];
    const { container } = render(Page);
    await waitFor(() => expect(deleteButton(container)).not.toBeNull());
    deleteButton(container)!.click();
    await waitFor(() => expect(document.querySelector('#delete-confirm')).not.toBeNull());

    const confirm = actionButton(/Delete permanently/);
    expect(confirm.disabled).toBe(true);
    await fireEvent.input(document.querySelector('#delete-confirm') as HTMLInputElement, {
      target: { value: 'acme' },
    });
    await waitFor(() => expect(confirm.disabled).toBe(false));
    confirm.click();
    await waitFor(() =>
      expect(del).toHaveBeenCalledWith('/api/tenants/t1?mode=purge&confirm=acme'),
    );
  });

  it('asks for the member accounts only when the box is ticked', async () => {
    fixture.tenants = [{ id: 't1', name: 'Acme', slug: 'acme', status: 'deleted' }];
    const { container } = render(Page);
    await waitFor(() => expect(deleteButton(container)).not.toBeNull());
    deleteButton(container)!.click();
    await waitFor(() => expect(document.querySelector('#delete-users')).not.toBeNull());

    const box = document.querySelector('#delete-users') as HTMLInputElement;
    expect(box.checked).toBe(false);
    await fireEvent.click(box);
    await fireEvent.input(document.querySelector('#delete-confirm') as HTMLInputElement, {
      target: { value: 'acme' },
    });
    const confirm = actionButton(/Delete permanently/);
    await waitFor(() => expect(confirm.disabled).toBe(false));
    confirm.click();
    await waitFor(() =>
      expect(del).toHaveBeenCalledWith('/api/tenants/t1?mode=purge&confirm=acme&delete_users=true'),
    );
  });

  it('offers no delete for the default tenant', async () => {
    fixture.tenants = [
      {
        id: '00000000-0000-0000-0000-000000000001',
        name: 'Default',
        slug: 'default',
        status: 'active',
      },
    ];
    const { container } = render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('Default'));
    expect(deleteButton(container)).toBeNull();
  });
});

describe('tenants — shares (ADR 0080)', () => {
  const open = async () => {
    const r = render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('Acme'));
    (r.container.querySelector('button[data-tip]') as HTMLButtonElement).click();
    await waitFor(() => expect(document.body.textContent).toContain('employees'));
    return r.container;
  };

  it('lists what the unit shares out and what is shared with it', async () => {
    await open();
    expect(document.body.textContent).toMatch(/Beta\s*employees\s*Read and write/);
    expect(document.body.textContent).toMatch(/Beta\s*assets\s*Read/);
  });

  it('posts a share with the grantee, collection and access', async () => {
    const c = await open();
    const pick = (opt: string) =>
      [...c.querySelectorAll('select')].find((s) =>
        [...s.options].some((o) => o.value === opt),
      ) as HTMLSelectElement;
    await fireEvent.change(pick('t2'), { target: { value: 't2' } });
    await waitFor(() => expect(pick('employees')).toBeTruthy());
    await fireEvent.change(pick('employees'), { target: { value: 'employees' } });
    await fireEvent.change(pick('read_write'), { target: { value: 'read_write' } });
    const share = [...c.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Share',
    ) as HTMLButtonElement;
    await fireEvent.click(share);
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/api/tenants/t1/shares', {
        grantee_tenant_id: 't2',
        collection: 'employees',
        access: 'read_write',
        expires_at: null,
      }),
    );
  });

  it('asks before stopping a share', async () => {
    const c = await open();
    const stop = [...c.querySelectorAll('button')].find(
      (b) => b.getAttribute('title') === 'Stop sharing',
    ) as HTMLButtonElement;
    stop.click();
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    expect(del).not.toHaveBeenCalled();
  });
});
