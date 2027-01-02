/**
 * `/app/data/<collection>` on the kit (ADR 0007): the table orders by a column
 * through a link, says which column orders it (`aria-sort`), offers no ordering
 * on a relation, and the loader only forwards a sort on a column the user sees
 * — the engine answers 400 to any other.
 */

import { render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@zveltio/ui/toast';

vi.mock('$app/navigation', () => ({ goto: vi.fn(), invalidateAll: vi.fn() }));
const upload = vi.hoisted(() => vi.fn());
const get = vi.hoisted(() => vi.fn(async (_path: string): Promise<unknown> => ({ comments: [] })));
const post = vi.hoisted(() => vi.fn(async (_path: string, _body: unknown) => ({})));
vi.mock('#lib/zveltio.js', () => ({ client: { get, post, delete: vi.fn(), storage: { upload } } }));

const { default: Page } = await import('./[collection]/+page.svelte');
const { default: Record } = await import('./[collection]/[id]/+page.svelte');
const { load } = await import('./[collection]/+page.ts');

const collection = {
  name: 'tasks',
  display_name: 'Tasks',
  fields: [
    { name: 'title', label: 'Title', type: 'text' },
    { name: 'tags', label: 'Tags', type: 'm2m' },
  ],
};
const data = (sort: { key: string; dir: 'asc' | 'desc' } | null) => ({
  collection,
  records: [{ id: 'r1', title: 'First', tags: null }],
  pagination: { page: 1, limit: 25, pages: 2 },
  search: '',
  sort,
});

describe('/app/data list on the kit', () => {
  it('orders by a column through a link and marks the column that orders', () => {
    render(Page, { props: { data: data({ key: 'title', dir: 'asc' }) } as never });
    const title = screen.getByRole('columnheader', { name: /Title/ });
    expect(title.getAttribute('aria-sort')).toBe('ascending');
    expect(title.querySelector('a')?.getAttribute('href')).toBe(
      '/app/data/tasks?sort=title&order=desc&page=1',
    );
    const tags = screen.getByRole('columnheader', { name: 'Tags' });
    expect(tags.querySelector('a')).toBeNull();
    expect(tags.hasAttribute('aria-sort')).toBe(false);
    expect(screen.getByLabelText('Next page').getAttribute('href')).toBe(
      '/app/data/tasks?sort=title&order=asc&page=2',
    );
  });

  it('marks a descending order and offers the ascending one', () => {
    render(Page, { props: { data: data({ key: 'title', dir: 'desc' }) } as never });
    const title = screen.getByRole('columnheader', { name: /Title/ });
    expect(title.getAttribute('aria-sort')).toBe('descending');
    expect(title.querySelector('a')?.getAttribute('href')).toBe(
      '/app/data/tasks?sort=title&order=asc&page=1',
    );
  });

  it('shows the columns the person chose, and keeps the choice', async () => {
    localStorage.clear();
    const heads = () => screen.getAllByRole('columnheader').map((h) => h.textContent?.trim());
    const first = render(Page, { props: { data: data(null) } as never });
    expect(heads()).toEqual(['Title', 'Tags']);
    screen.getByLabelText('Title').click();
    await waitFor(() => expect(heads()).toEqual(['Tags']));
    // The last column stays.
    expect((screen.getByLabelText('Tags') as HTMLInputElement).disabled).toBe(true);
    const menu = document.querySelector('details')!;
    menu.open = true;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(menu.open).toBe(false);
    menu.open = true;
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(menu.open).toBe(false);
    first.unmount();

    const second = render(Page, { props: { data: data(null) } as never });
    expect(heads()).toEqual(['Tags']);
    second.unmount();

    // A field that is gone does not leave the list without columns.
    localStorage.setItem('zveltio-columns:tasks', '["gone"]');
    render(Page, { props: { data: data(null) } as never });
    expect(heads()).toEqual(['Title', 'Tags']);
    localStorage.clear();
  });

  it('forwards only a sort on a column the user sees', async () => {
    const seen: string[] = [];
    const run = (qs: string) =>
      load({
        params: { collection: 'tasks' },
        url: new URL(`http://x/app/data/tasks?${qs}`),
        parent: async () => ({
          collections: [collection],
          collectionsFailed: false,
          engineUrl: '',
          dates: {},
        }),
        fetch: (async (u: string) => {
          seen.push(u);
          return {
            ok: true,
            json: async () => ({ records: [], pagination: { page: 1, limit: 25 } }),
          };
        }) as never,
      } as never) as Promise<{ sort: unknown }>;
    expect((await run('sort=title&order=asc')).sort).toEqual({ key: 'title', dir: 'asc' });
    expect(seen.at(-1)).toContain('sort=title&order=asc');
    expect((await run('sort=password_hash')).sort).toBeNull();
    expect(seen.at(-1)).not.toContain('sort=');
    expect((await run('sort=tags')).sort).toBeNull();
    expect(seen.at(-1)).not.toContain('sort=');
  });
});

describe('/app/data record form on the kit', () => {
  it('ties each input to its label and its description', () => {
    render(Record, {
      props: {
        data: {
          collection: {
            ...collection,
            fields: [
              {
                name: 'title',
                label: 'Title',
                type: 'text',
                description: 'Shown in lists',
                required: true,
              },
            ],
          },
          record: null,
          relations: {},
          engineUrl: '',
          dates: {},
        },
      } as never,
    });
    const input = screen.getByRole('textbox', { name: 'Title' });
    const hint = document.getElementById(input.getAttribute('aria-describedby') ?? '');
    expect(hint?.textContent).toBe('Shown in lists');
    expect(input.getAttribute('aria-required')).toBe('true');
  });
});

describe('/app/data relations and choices in the form', () => {
  it('offers the linked records and the choices by name, and keeps a value not offered', () => {
    render(Record, {
      props: {
        data: {
          collection: {
            ...collection,
            fields: [
              { name: 'org', type: 'm2o', options: { related_collection: 'orgs' } },
              { name: 'state', type: 'enum', options: { values: ['open'] } },
            ],
          },
          record: { id: 'r1', org: 'o1', state: 'gone' },
          relations: { org: [{ id: 'o1', label: 'Acme' }] },
          engineUrl: '',
          dates: {},
        },
      } as never,
    });
    const org = screen.getByRole('combobox', { name: 'Org' }) as HTMLSelectElement;
    expect(org.selectedOptions[0]?.textContent).toBe('Acme');
    expect((screen.getByRole('combobox', { name: 'State' }) as HTMLSelectElement).value).toBe(
      'gone',
    );
  });
});

describe('/app/data save', () => {
  it('names the field and the reason when the engine refuses the record', async () => {
    const { fireEvent } = await import('@testing-library/svelte');
    const errors = [{ pointer: '/title', detail: 'Starts with A' }];
    const fetched = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ title: 'Unprocessable Entity', errors }), { status: 422 }),
      );
    render(Record, {
      props: {
        data: {
          collection,
          record: null,
          relations: {},
          engineUrl: '',
          dates: {},
          collections: [],
        },
      } as never,
    });
    const input = screen.getByRole('textbox', { name: 'Title' });
    await fireEvent.input(input, { target: { value: 'b' } });
    await fireEvent.submit(input.closest('form')!);
    expect((await screen.findByRole('alert')).textContent).toBe('Title: Starts with A');
    fetched.mockRestore();
  });

  it('sends nothing when nothing changed', async () => {
    const { fireEvent } = await import('@testing-library/svelte');
    const fetched = vi.spyOn(globalThis, 'fetch');
    render(Record, {
      props: {
        data: {
          collection,
          record: { id: 'r1', title: 'A' },
          relations: {},
          engineUrl: '',
          dates: {},
        },
      } as never,
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(toast.items.at(-1)?.kind).toBe('success'));
    for (const t of toast.items) toast.dismiss(t.id);
    expect(fetched).not.toHaveBeenCalled();
    fetched.mockRestore();
  });

  it('asks for a field no one is shown, keeps it when left empty and removes it with "Clear"', async () => {
    const { fireEvent } = await import('@testing-library/svelte');
    const fetched = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('{}', { status: 200 }));
    const sent = () => JSON.parse(String(fetched.mock.calls.at(-1)?.[1]?.body));
    render(Record, {
      props: {
        data: {
          collection: {
            ...collection,
            write_only_fields: [
              { name: 'pin', type: 'secret', label: 'PIN', required: true },
              { name: 'api_key', type: 'secret', label: 'API key' },
            ],
          },
          record: { id: 'r1', title: 'A' },
          relations: {},
          engineUrl: '',
          dates: {},
        },
      } as never,
    });
    const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const key = screen.getByLabelText<HTMLInputElement>('API key');
    expect(key.type).toBe('password');
    expect(screen.queryByRole('button', { name: 'Clear: PIN' })).toBeNull();
    await save();
    await vi.waitFor(() => expect(toast.items.at(-1)?.kind).toBe('success'));
    expect(fetched).not.toHaveBeenCalled();

    await fireEvent.input(key, { target: { value: 'k1' } });
    await save();
    await vi.waitFor(() => expect(fetched).toHaveBeenCalledTimes(1));
    expect(sent()).toEqual({ api_key: 'k1' });

    await vi.waitFor(() => screen.getByRole('button', { name: 'Save' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Clear: API key' }));
    await save();
    await vi.waitFor(() => expect(fetched).toHaveBeenCalledTimes(2));
    expect(sent()).toEqual({ api_key: null });
    for (const t of toast.items) toast.dismiss(t.id);
    fetched.mockRestore();
  });
});

describe('/app/data links to several collections (m2a)', () => {
  const invoice = { collection: 'invoices', id: 'i1' };
  const gone = { collection: 'clients', id: 'c9' };
  const readable = [
    { name: 'invoices', display_name: 'Invoices', fields: [] },
    { name: 'clients', display_name: 'Clients', fields: [] },
    { name: 'tasks', display_name: 'Tasks', fields: [] },
  ];
  const open = (field: object, record: object) =>
    render(Record, {
      props: {
        data: {
          collections: readable,
          collection: {
            ...collection,
            fields: [{ name: 'about', label: 'About', type: 'm2a', ...field }],
          },
          record: { id: 'r1', ...record },
          relations: {},
          engineUrl: '',
          dates: {},
        },
      } as never,
    });

  it('names what it links, adds and removes one, and keeps a link it cannot name', async () => {
    const { fireEvent } = await import('@testing-library/svelte');
    const calls: unknown[] = [];
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((async (
      _url: string,
      init: RequestInit,
    ) => {
      calls.push(JSON.parse(String(init.body)));
      return new Response('{}');
    }) as never);
    get.mockResolvedValue({ records: [{ id: 'c1', name: 'Acme' }] });
    open(
      { options: { related_collections: ['invoices', 'clients'] } },
      {
        about: [invoice, gone],
        about_expanded: [{ ...invoice, record: { _label: 'INV-1' } }],
      },
    );
    expect(screen.getByText('INV-1')).toBeTruthy();
    expect(screen.getByText('deleted, or not visible to you')).toBeTruthy();
    const pick = screen.getByRole('combobox', { name: 'Choose a collection' });
    expect([...pick.querySelectorAll('option')].map((o) => o.textContent)).toEqual([
      'Choose a collection',
      'Invoices',
      'Clients',
    ]);
    await fireEvent.change(pick, { target: { value: 'clients' } });
    await fireEvent.input(screen.getByLabelText('Search for a record to add'), {
      target: { value: 'ac' },
    });
    await fireEvent.click(await screen.findByRole('button', { name: 'Acme' }));
    expect(get.mock.calls.at(-1)?.[0]).toBe('/api/data/clients?limit=20&search=ac');
    await fireEvent.click(screen.getByRole('button', { name: 'Remove: INV-1' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() =>
      expect(calls).toEqual([{ about: [gone, { collection: 'clients', id: 'c1' }] }]),
    );
    spy.mockRestore();
    for (const t of [...toast.items]) toast.dismiss(t.id);
  });

  it('only shows the links of a field the person may not change', () => {
    open(
      { readonly: true },
      { about: [invoice], about_expanded: [{ ...invoice, record: { _label: 'INV-1' } }] },
    );
    expect(screen.getByText('INV-1')).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
  });
});

describe('/app/data files and places', () => {
  afterEach(() => {
    for (const t of [...toast.items]) toast.dismiss(t.id);
  });
  const stored = { id: 'f1', name: 'offer.pdf', size: 3, type: 'application/pdf' };
  const added = { id: 'f2', name: 'plan.png', size: 4, type: 'image/png' };
  const open = (record: object, docs: object = {}) =>
    render(Record, {
      props: {
        data: {
          collection: {
            ...collection,
            fields: [
              { name: 'docs', label: 'Docs', type: 'file', options: { multiple: true }, ...docs },
              { name: 'at', label: 'Place', type: 'location' },
            ],
          },
          record: { id: 'r1', ...record },
          relations: {},
          engineUrl: '',
          dates: {},
        },
      } as never,
    });
  const patched = () => {
    const calls: unknown[] = [];
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((async (
      _url: string,
      init: RequestInit,
    ) => {
      calls.push(JSON.parse(String(init.body)));
      return new Response('{}');
    }) as never);
    return { calls, spy };
  };

  it('uploads a file and keeps its id, and removes the one before', async () => {
    const { fireEvent } = await import('@testing-library/svelte');
    const { calls, spy } = patched();
    upload.mockResolvedValueOnce({
      file: { id: 'f2', original_name: 'plan.png', size: '4', mimetype: 'image/png' },
    });
    open({ docs: [stored], at: null });
    await fireEvent.change(screen.getByLabelText('Upload'), {
      target: { files: [new File(['x'], 'plan.png')] },
    });
    await screen.findByText('plan.png');
    await fireEvent.click(screen.getByRole('button', { name: 'Remove: offer.pdf' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(calls).toEqual([{ docs: [added] }]));
    spy.mockRestore();
  });

  it('takes a file stored before, from its folder', async () => {
    const { fireEvent } = await import('@testing-library/svelte');
    const { calls, spy } = patched();
    const row = (id: string, name: string) => ({
      id,
      original_name: name,
      size: '4',
      mimetype: 'image/png',
    });
    get.mockImplementation(async (path: string) => {
      if (path === '/api/storage/folders') {
        return {
          folders: [
            { id: 'd2', name: '2026', parent_id: 'd1' },
            { id: 'd1', name: 'Plans', parent_id: null },
          ],
        };
      }
      const query = new URL(path, 'http://x').searchParams;
      if (query.get('folder_id') === 'd2') return { files: [row('f2', 'plan.png')] };
      // A full page says there may be another.
      const page = Number(query.get('page'));
      return {
        files: Array.from({ length: page === 1 ? 50 : 1 }, (_, i) =>
          row(`r${page}-${i}`, `root-${page}-${i}.png`),
        ),
      };
    });
    open({ docs: [stored], at: null });
    await fireEvent.click(screen.getByRole('button', { name: 'Choose a stored file' }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    await screen.findByRole('button', { name: 'root-2-0.png' });
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
    await fireEvent.change(await screen.findByLabelText('Folder'), { target: { value: 'd2' } });
    expect(screen.getByRole('option', { name: 'Plans / 2026' })).toBeTruthy();
    await fireEvent.click(await screen.findByRole('button', { name: 'plan.png' }));
    expect(screen.queryByRole('button', { name: 'root-1-0.png' })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(calls).toEqual([{ docs: [stored, added] }]));
    spy.mockRestore();
  });

  it('offers no stored file to a field that owns its files', () => {
    open({ docs: [stored], at: null }, { ownsFile: true });
    expect(screen.getByLabelText('Upload')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Choose a stored file' })).toBeNull();
  });

  it('takes a place as coordinates, and says so when it is none', async () => {
    const { fireEvent } = await import('@testing-library/svelte');
    const { calls, spy } = patched();
    open({ docs: [stored], at: { lat: 1, lng: 2 } });
    const place = screen.getByLabelText('Place') as HTMLInputElement;
    expect(place.value).toBe('1, 2');
    await fireEvent.input(place, { target: { value: 'home' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toContain('latitude and longitude');
    expect(calls).toEqual([]);
    await fireEvent.input(place, { target: { value: '44.4, 26.1' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(calls).toEqual([{ at: { lat: 44.4, lng: 26.1 } }]));
    spy.mockRestore();
    await vi.waitFor(() => expect(toast.items.at(-1)?.kind).toBe('success'));
    for (const t of [...toast.items]) toast.dismiss(t.id);
  });
});

describe('kit toasts', () => {
  it('lets an error stay until dismissed and others expire', () => {
    vi.useFakeTimers();
    try {
      const info = toast.show('saved', 'success', 1000);
      const err = toast.show('failed', 'error');
      vi.advanceTimersByTime(1500);
      expect(toast.items.map((t) => t.id)).toEqual([err]);
      expect(toast.items.some((t) => t.id === info)).toBe(false);
      toast.dismiss(err);
      expect(toast.items).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('/app/data record form words a bad value in the host catalogue', () => {
  it('names the field that is not a number, in the host words', async () => {
    const { fireEvent } = await import('@testing-library/svelte');
    render(Record, {
      props: {
        data: {
          collection: { ...collection, fields: [{ name: 'qty', label: 'Qty', type: 'integer' }] },
          record: null,
          relations: {},
          engineUrl: '',
          dates: {},
        },
      } as never,
    });
    const input = screen.getByRole('spinbutton', { name: 'Qty' }) as HTMLInputElement;
    // jsdom keeps a typed value on a number input only if it parses; set it raw.
    Object.defineProperty(input, 'value', { configurable: true, get: () => 'four', set: () => {} });
    await fireEvent.input(input);
    await fireEvent.submit(input.closest('form')!);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Qty');
    expect(alert.textContent).not.toContain('not a valid');
  });
});

describe('/app/data filters on the kit', () => {
  const fields = [
    { name: 'title', label: 'Title', type: 'text' },
    { name: 'qty', label: 'Qty', type: 'integer' },
    { name: 'tags', label: 'Tags', type: 'm2m' },
  ];

  it('forwards only a filter on a seen field with an operator that field takes', async () => {
    const seen: string[] = [];
    const out = (await load({
      params: { collection: 'tasks' },
      url: new URL(
        'http://x/app/data/tasks?title[contains]=a&qty[gt]=3&qty[contains]=x&tags[eq]=1&secret[eq]=1&title[is_null]=zz',
      ),
      parent: async () => ({
        collections: [{ ...collection, fields }],
        collectionsFailed: false,
        engineUrl: '',
        dates: {},
      }),
      fetch: (async (u: string) => {
        seen.push(u);
        return {
          ok: true,
          json: async () => ({ records: [], pagination: { page: 1, limit: 25 } }),
        };
      }) as never,
    } as never)) as { filters: unknown };
    expect(out.filters).toEqual([
      { field: 'title', op: 'contains', value: 'a' },
      { field: 'qty', op: 'gt', value: '3' },
      { field: 'title', op: 'is_null', value: '' },
    ]);
    const qs = new URL(seen[0], 'http://x').searchParams;
    expect(qs.get('title[contains]')).toBe('a');
    expect(qs.get('qty[gt]')).toBe('3');
    expect(qs.has('qty[contains]')).toBe(false);
    expect(qs.has('tags[eq]')).toBe(false);
    expect(qs.has('secret[eq]')).toBe(false);
  });

  it('shows each filter with a link that drops it and keeps the rest', () => {
    render(Page, {
      props: {
        data: {
          ...data({ key: 'title', dir: 'asc' }),
          collection: { ...collection, fields },
          search: 'hi',
          filters: [
            { field: 'title', op: 'contains', value: 'a' },
            { field: 'qty', op: 'gt', value: '3' },
          ],
        },
      } as never,
    });
    const drop = screen.getByLabelText('Remove filter: Title contains a');
    const href = new URL(drop.getAttribute('href')!, 'http://x');
    expect(href.pathname).toBe('/app/data/tasks');
    expect(href.searchParams.get('q')).toBe('hi');
    expect(href.searchParams.get('sort')).toBe('title');
    expect(href.searchParams.get('qty[gt]')).toBe('3');
    expect(href.searchParams.has('title[contains]')).toBe(false);
    expect(href.searchParams.has('page')).toBe(false);
    // Paging and ordering keep the filters.
    expect(screen.getByLabelText('Next page').getAttribute('href')).toContain('qty%5Bgt%5D=3');
    // A relation is not offered.
    const field = screen.getByRole('combobox', { name: 'Field' });
    expect([...field.querySelectorAll('option')].map((o) => o.value)).toEqual(['title', 'qty']);
    expect(screen.getByRole('textbox', { name: 'Value' }).getAttribute('name')).toBe(
      'title[contains]',
    );
  });
});

describe('/app/data comments on a record', () => {
  const said = (id: string, user_id: string) => ({
    id,
    comment: `said by ${user_id}`,
    user_id,
    user_name: user_id,
    user_email: null,
    created_at: '2026-12-01T10:00:00Z',
  });
  const open = () =>
    render(Record, {
      props: {
        data: {
          user: { id: 'ana' },
          collection,
          record: { id: 'r1', title: 'First' },
          relations: {},
          engineUrl: '',
          dates: {},
        },
      } as never,
    });

  it("lists them, adds one, and offers to delete only the reader's own", async () => {
    const { fireEvent } = await import('@testing-library/svelte');
    get.mockImplementation(async () => ({ comments: [said('c1', 'ana'), said('c2', 'dan')] }));
    open();
    await screen.findByText('said by dan');
    expect(get).toHaveBeenLastCalledWith('/api/revisions/record/tasks/r1/comments');
    const section = screen.getByRole('region', { name: 'Comments' });
    expect([...section.querySelectorAll('li button')]).toHaveLength(1);
    await fireEvent.input(screen.getByLabelText('Write a comment'), { target: { value: ' Ok ' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Add comment' }));
    expect(post).toHaveBeenCalledWith('/api/revisions/record/tasks/r1/comments', { comment: 'Ok' });
  });

  it('shows no box on a record that takes none', async () => {
    get.mockRejectedValue(Object.assign(new Error('no comments'), { status: 400 }));
    open();
    await vi.waitFor(() => expect(screen.queryByRole('region', { name: 'Comments' })).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
