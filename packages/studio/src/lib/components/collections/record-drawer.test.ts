import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The record drawer is reused for every record of a collection: one instance is
 * mounted by the collection page and `openEdit()` is called again and again.
 * Everything it caches between those calls — the revision history, the relation
 * dropdowns — has to belong to the record currently on screen.
 */
const get = vi.fn(async (url: string): Promise<unknown> => {
  if (url.endsWith('/comments')) return { comments: [] };
  if (url.includes('record_id=rec-a'))
    return {
      revisions: [
        {
          id: 'rev-a',
          action: 'update',
          delta: { title: 1 },
          user_email: 'a@x',
          user_id: null,
          created_at: '2026-01-01T00:00:00Z',
        },
      ],
    };
  if (url.includes('record_id=rec-b'))
    return {
      revisions: [
        {
          id: 'rev-b',
          action: 'create',
          delta: null,
          user_email: 'b@x',
          user_id: null,
          created_at: '2026-01-02T00:00:00Z',
        },
      ],
    };
  return { revisions: [] };
});
const post = vi.fn(async (_url: string, _body: unknown): Promise<unknown> => ({}));
const update = vi.fn(async (_c: string, _id: string, _body: unknown) => ({}));
const listRecords = vi.fn(async (_c: string, _p?: unknown) => ({ records: [], pagination: {} }));
vi.mock('#lib/api.js', () => ({
  api: {
    get: (url: string) => get(url),
    post: (url: string, b: unknown) => post(url, b),
    patch: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    fetch: vi.fn(),
  },
  dataApi: {
    list: (c: string, p?: unknown) => listRecords(c, p),
    create: vi.fn(async () => ({})),
    update: (c: string, id: string, b: unknown) => update(c, id, b),
    delete: vi.fn(),
    bulkDelete: vi.fn(),
  },
}));
vi.mock('#lib/stores/toast.svelte.js', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

import { toast } from '#lib/stores/toast.svelte.js';
import RecordDrawer from './RecordDrawer.svelte';
import type { CollectionField } from './types.js';

const fields: CollectionField[] = [{ name: 'title', label: 'Title', type: 'text' }];

function mount(extra: CollectionField[] = fields): any {
  return render(RecordDrawer, {
    props: {
      collectionName: 'orders',
      insertableFields: extra,
      onSaved: vi.fn(),
      onGoToSchema: vi.fn(),
    },
  });
}

beforeEach(() => {
  get.mockClear();
  update.mockClear();
  listRecords.mockClear();
});
afterEach(cleanup);

describe('RecordDrawer', () => {
  it('does not show the previous record history after opening another record', async () => {
    const { component, getByText, queryByText } = mount();
    component.openEdit({ id: 'rec-a', title: 'A' });
    await waitFor(() => getByText(/History/i));
    await fireEvent.click(getByText(/History/i));
    await waitFor(() => getByText(/a@x/));

    component.openEdit({ id: 'rec-b', title: 'B' });
    await waitFor(() => expect(queryByText(/a@x/)).toBeNull());
  });

  it('puts back an earlier version once confirmed, and never the newest or a deletion', async () => {
    const rev = {
      delta: null,
      user_email: 'a@x',
      user_id: null,
      created_at: '2026-01-01T00:00:00Z',
    };
    get.mockImplementation(async (url: string) =>
      url.endsWith('/comments')
        ? { comments: [] }
        : {
            revisions: [
              { ...rev, id: 'r3', action: 'update' },
              { ...rev, id: 'r2', action: 'delete' },
              { ...rev, id: 'r1', action: 'create' },
            ],
          },
    );
    const { component, getByText, findByRole, getAllByRole } = mount();
    component.openEdit({ id: 'rec-a', title: 'A' });
    await waitFor(() => getByText(/History/i));
    await fireEvent.click(getByText(/History/i));
    await fireEvent.click(await findByRole('button', { name: 'Restore' }));
    expect(post).not.toHaveBeenCalled();
    await fireEvent.click(getAllByRole('button', { name: 'Restore' }).at(-1)!);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/api/revisions/r1/revert', {}));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
  });

  it('says which linked records could not be put back', async () => {
    const r1 = { id: 'r1', action: 'create', delta: null, created_at: '2026-01-01T00:00:00Z' };
    get.mockImplementation(async (url: string) =>
      url.endsWith('/comments')
        ? { comments: [] }
        : { revisions: [{ ...r1, id: 'r2', action: 'update' }, r1] },
    );
    post.mockResolvedValueOnce({ success: true, skipped: [{ field: 'tags', ids: ['t1'] }] });
    const { component, getByText, findByRole, getAllByRole } = mount();
    component.openEdit({ id: 'rec-a', title: 'A' });
    await waitFor(() => getByText(/History/i));
    await fireEvent.click(getByText(/History/i));
    await fireEvent.click(await findByRole('button', { name: 'Restore' }));
    await fireEvent.click(getAllByRole('button', { name: 'Restore' }).at(-1)!);
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('tags')),
    );
  });

  it('shows stored dates, times, JSON and lists in their inputs, and sends only what changed', async () => {
    const fields = ['date', 'datetime', 'json', 'tags', 'location', 'vector', 'money'].map((t) => ({
      name: t,
      type: t,
    }));
    const { component, container, getByText } = mount(fields);
    component.openEdit({
      id: 'rec-a',
      date: '2026-12-23T00:00:00.000Z',
      datetime: '2026-12-23T10:20:30.000Z',
      json: { a: 1 },
      tags: ['x', 'y'],
      location: { lat: 44, lng: 26 },
      vector: [1, 2],
      money: '1234.50',
    });
    const input = (n: string) => container.querySelector(`#ins-${n}`) as HTMLInputElement;
    await waitFor(() => expect(input('date').value).toBe('2026-12-23'));
    expect(new Date(input('datetime').value).toISOString()).toBe('2026-12-23T10:20:30.000Z');
    expect(JSON.parse(input('json').value)).toEqual({ a: 1 });
    expect(input('tags').value).toBe('x, y');
    expect(input('location').value).toBe('44, 26');
    expect(input('vector').value).toBe('1, 2');
    expect(input('money').value).toBe('1234.50');

    await fireEvent.input(input('money'), { target: { value: '7.5' } });
    await fireEvent.input(input('tags'), { target: { value: 'x, z,' } });
    await fireEvent.input(input('location'), { target: { value: '1' } });
    const save = getByText(/update record|save record/i);
    await fireEvent.click(save);
    expect(update).not.toHaveBeenCalled();
    await fireEvent.input(input('location'), { target: { value: '1, 2' } });
    await fireEvent.click(save);
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith('orders', 'rec-a', {
        tags: ['x', 'z'],
        location: { lat: 1, lng: 2 },
        money: 7.5,
      }),
    );
  });

  it('sends an explicit null when a text field is cleared in edit mode', async () => {
    const { component, getByLabelText, getByText } = mount();
    component.openEdit({ id: 'rec-a', title: 'A' });
    await waitFor(() => getByLabelText('Title'));
    await fireEvent.input(getByLabelText('Title'), { target: { value: '' } });
    await fireEvent.click(getByText(/update record|save record/i));
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0][2]).toHaveProperty('title', null);
  });

  it('renders a secret as an empty write-only input, and an empty one is kept, not cleared', async () => {
    const { component, getByLabelText, getByText } = mount([
      ...fields,
      { name: 'tok', label: 'Token', type: 'secret', required: true },
    ]);
    component.openEdit({ id: 'rec-a', title: 'A' });
    await waitFor(() => getByLabelText('Token'));
    await fireEvent.input(getByLabelText('Title'), { target: { value: 'B' } });
    const input = getByLabelText('Token') as HTMLInputElement;
    expect(input.type).toBe('password');
    expect(input.value).toBe('');
    await fireEvent.input(input, { target: { value: '' } });
    await fireEvent.click(getByText(/update record|save record/i));
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0][2]).not.toHaveProperty('tok');
  });

  it('clears a secret on edit only through its Clear control, which sends null', async () => {
    const { component, getByLabelText, getByRole, getByText } = mount([
      ...fields,
      { name: 'tok', label: 'Token', type: 'secret' },
    ]);
    component.openEdit({ id: 'rec-a', title: 'A' });
    await waitFor(() => getByLabelText('Token'));
    const clear = getByRole('button', { name: /^clear$/i });
    expect(clear.getAttribute('aria-pressed')).toBe('false');
    await fireEvent.click(clear);
    expect(clear.getAttribute('aria-pressed')).toBe('true');
    expect((getByLabelText('Token') as HTMLInputElement).disabled).toBe(true);
    await fireEvent.click(getByText(/update record|save record/i));
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0][2]).toHaveProperty('tok', null);
  });

  it('does not claim the related collection is empty when its fetch failed', async () => {
    listRecords.mockImplementationOnce(async () => {
      throw new Error('boom');
    });
    const { component, findByText, queryByText } = mount([
      {
        name: 'customer_id',
        label: 'Customer',
        type: 'm2o',
        options: { related_collection: 'customers' },
      },
    ]);
    component.openCreate();
    // The server's own words, not an empty dropdown plus "no records in customers".
    expect(await findByText('boom')).toBeTruthy();
    expect(queryByText(/No records in/i)).toBeNull();
  });
});

/**
 * The drawer says `aria-modal="true"`, so a screen reader treats the page
 * behind it as gone. It has to behave like it: Escape bound to a backdrop that
 * never takes focus did nothing, focus stayed on the button that opened it, Tab
 * walked into the table behind, and closing dropped the keyboard at the top of
 * the document. And it announced "New record" while editing one.
 */
describe('RecordDrawer as a modal dialog', () => {
  // `focusables()`-style filters drop elements with a null offsetParent, which
  // jsdom reports for everything — see Modal.test.ts.
  const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent');
  beforeEach(() =>
    Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
      configurable: true,
      get(this: HTMLElement) {
        return this.parentElement;
      },
    }),
  );
  afterEach(() => {
    if (desc) Object.defineProperty(HTMLElement.prototype, 'offsetParent', desc);
  });

  async function openFrom() {
    const opener = document.createElement('button');
    opener.textContent = 'open';
    document.body.appendChild(opener);
    opener.focus();
    const view = mount();
    view.component.openEdit({ id: 'rec-a', title: 'A' });
    const dialog = await view.findByRole('dialog');
    return { ...view, opener, dialog };
  }

  it('moves focus into the drawer when it opens', async () => {
    const { dialog } = await openFrom();
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  });

  it('closes on Escape pressed inside a field', async () => {
    const { getByLabelText, queryByRole } = await openFrom();
    await fireEvent.keyDown(getByLabelText('Title'), { key: 'Escape' });
    await waitFor(() => expect(queryByRole('dialog')).toBeNull());
  });

  it('keeps Tab inside the drawer', async () => {
    const { dialog } = await openFrom();
    const items = [
      ...(dialog as HTMLElement).querySelectorAll<HTMLElement>('button:not([disabled]), input'),
    ];
    const last = items[items.length - 1]!;
    last.focus();
    // jsdom does not move focus on Tab itself, so "still inside" proves
    // nothing; the trap has to wrap to the first control.
    await fireEvent.keyDown(last, { key: 'Tab' });
    expect(document.activeElement).toBe(items[0]);
  });

  it('gives focus back to what opened it on close', async () => {
    const { opener, getByLabelText, queryByRole } = await openFrom();
    await fireEvent.keyDown(getByLabelText('Title'), { key: 'Escape' });
    await waitFor(() => expect(queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));
    opener.remove();
  });

  it('is announced as editing when it edits a record', async () => {
    const { dialog } = await openFrom();
    expect(dialog).toHaveAccessibleName(/edit record/i);
  });

  it('writes no black into an empty colour field nobody touched', async () => {
    const { component, getByLabelText, getByText } = mount([
      { name: 'title', label: 'Title', type: 'text' },
      { name: 'tint', label: 'Tint', type: 'color' },
    ]);
    component.openEdit({ id: 'rec-a', title: 'A', tint: null });
    await waitFor(() => getByLabelText('Title'));
    await fireEvent.input(getByLabelText('Title'), { target: { value: 'B' } });
    await fireEvent.click(getByText(/update record|save record/i));
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0][2]).toEqual({ title: 'B' });
  });

  describe('m2m picker (ADR 0079)', () => {
    const tags: CollectionField[] = [
      { name: 'title', label: 'Title', type: 'text' },
      { name: 'tags', label: 'Tags', type: 'm2m', options: { related_collection: 'tag' } },
    ];
    const listed = async () => ({
      records: [
        { id: 't1', title: 'one' },
        { id: 't2', title: 'two' },
      ],
      pagination: {},
    });

    it('lists the target rows, keeps a linked row past the list, and writes nothing when nothing changed', async () => {
      listRecords.mockImplementation(listed as never);
      const { component, container, getByLabelText, getByText } = mount(tags);
      component.openEdit({ id: 'rec-a', title: 'A', tags: ['t2', 'far'] });
      await waitFor(() => getByText('one'));
      const sel = getByLabelText('Tags') as HTMLSelectElement;
      // `far` is not among the first rows read: still an option, still selected.
      const picked = [...sel.options].filter((o) => o.selected).map((o) => o.value);
      expect(picked.sort()).toEqual(['far', 't2']);
      await fireEvent.click(getByText(/update record|save record/i));
      // Nothing changed, so nothing is written.
      await waitFor(() => expect(container.querySelector('#ins-tags')).toBeNull());
      expect(update).not.toHaveBeenCalled();
    });

    it('sends the chosen set when it changed', async () => {
      listRecords.mockImplementation(listed as never);
      const { component, getByLabelText, getByText } = mount(tags);
      component.openEdit({ id: 'rec-a', title: 'A', tags: ['t2'] });
      await waitFor(() => getByText('one'));
      const sel = getByLabelText('Tags') as HTMLSelectElement;
      for (const o of sel.options) o.selected = o.value === 't1';
      await fireEvent.change(sel);
      await fireEvent.click(getByText(/update record|save record/i));
      await waitFor(() => expect(update).toHaveBeenCalled());
      expect(update.mock.calls[0][2]).toHaveProperty('tags', ['t1']);
    });
  });
});
