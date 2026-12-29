import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The `view/2` renderer against a mocked engine: what it asks for (names turned
 * into data API and action calls as the signed-in user) and what it draws.
 * `tests/integration/view-page.test.ts` runs the same renderer on a live engine.
 */
const rows = [
  { id: 'n1', title: 'First', status: 'open', body: '<img src=x onerror=alert(1)>' },
  { id: 'n2', title: 'Second', status: 'done', body: 'plain' },
];
const calls: string[] = [];
/** Holds `dataApi.get` until released: a record still on its way. */
let getGate: Promise<void> = Promise.resolve();
const post = vi.fn(
  async (_url: string, _body: unknown): Promise<unknown> => ({ result: { total: 3 } }),
);

vi.mock('#lib/api.js', () => ({
  uploadFile: async (f: File) => ({
    id: 'f9',
    original_name: f.name,
    size: String(f.size),
    mimetype: f.type,
  }),
  api: {
    get: async (url: string) => {
      calls.push(`GET ${url}`);
      if (url === '/api/data') {
        return {
          collections: [
            {
              name: 'notes',
              fields: [
                { name: 'title', type: 'text' },
                { name: 'status', type: 'text' },
                { name: 'body', type: 'richtext' },
              ],
            },
          ],
        };
      }
      if (url === '/api/actions')
        return { actions: [{ extension: 'notes', name: 'archive', input: {} }] };
      throw new Error(`unexpected ${url}`);
    },
    post: (url: string, body: unknown) => post(url, body),
  },
  dataApi: {
    list: async (collection: string, params: Record<string, unknown>) => {
      calls.push(`LIST ${collection} ${JSON.stringify(params)}`);
      return { records: rows, pagination: { total: rows.length } };
    },
    aggregate: async (collection: string, params: Record<string, unknown>) => {
      calls.push(`AGG ${collection} ${JSON.stringify(params)}`);
      return {
        data: [
          { group: { status: 'done' }, values: { count: 1 } },
          { group: { status: 'open' }, values: { count: 4 } },
        ],
        truncated: false,
      };
    },
    get: async (collection: string, id: string) => {
      calls.push(`GET ${collection}/${id}`);
      await getGate;
      return rows.find((r) => r.id === id);
    },
    delete: async (collection: string, id: string) => {
      calls.push(`DELETE ${collection}/${id}`);
    },
  },
}));

beforeEach(() => {
  calls.length = 0;
  post.mockClear();
  post.mockImplementation(async () => ({ result: { total: 3 } }));
});
afterEach(cleanup);

describe('view/2 renderer', () => {
  it('draws a list with the generated columns, filtered through the data API', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: {
          type: 'list',
          collection: 'notes',
          filter: [{ field: 'status', op: 'neq', value: 'void' }],
          sort: '-title',
        },
      },
    });
    await waitFor(() => expect(container.textContent).toContain('Second'));
    // No `fields`: the collection's default columns, in schema order.
    const heads = [...container.querySelectorAll('th')].map((th) => th.textContent?.trim());
    expect(heads).toEqual(['title', 'status', 'body']);
    expect(calls).toContain(
      'LIST notes {"page":1,"limit":25,"filter":"{\\"status\\":{\\"neq\\":\\"void\\"}}","sort":"title","order":"desc"}',
    );
    // Untrusted rich text is text, never markup.
    expect(container.querySelector('img')).toBeNull();
  }, 60_000);

  it('a chart is one aggregate call, and its numbers are in a table', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container, getByText } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: {
          type: 'chart',
          collection: 'notes',
          present: 'bar',
          groupBy: 'status',
          values: [{ aggregate: 'count', label: 'Notes' }],
          filter: [{ field: 'status', op: 'neq', value: 'void' }],
        },
      },
    });
    const details = await waitFor(() => {
      const d = container.querySelector('details');
      expect(d).toBeTruthy();
      return d as HTMLDetailsElement;
    });
    details.open = true;
    await fireEvent(details, new Event('toggle'));
    await waitFor(() => getByText('Notes'));
    expect([...container.querySelectorAll('tbody tr')].map((r) => r.textContent?.trim())).toEqual([
      'open4',
      'done1',
    ]);
    expect(calls.filter((c) => c.startsWith('AGG'))).toEqual([
      'AGG notes {"fn":"count","group_by":"status","filter":"{\\"status\\":{\\"neq\\":\\"void\\"}}","limit":500}',
    ]);
  }, 60_000);

  it('a split pane waits for a selection, then reads the selected record', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container, getByText } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: {
          type: 'split',
          panes: [
            { type: 'list', id: 'notes', collection: 'notes', fields: ['title'] },
            {
              type: 'detail',
              collection: 'notes',
              record: { $selected: 'notes' },
              fields: ['status'],
            },
          ],
        },
      },
    });
    await waitFor(() => expect(container.textContent).toContain('First'));
    expect(container.querySelector('[data-testid="view-detail"]')?.textContent).not.toContain(
      'open',
    );
    await fireEvent.click(getByText('First'));
    await waitFor(() => expect(calls).toContain('GET notes/n1'));
    await waitFor(() =>
      expect(container.querySelector('[data-testid="view-detail"]')?.textContent).toContain('open'),
    );
  }, 60_000);

  it('a detail never offers the record it showed before for a new selection', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container, getByText, queryByText } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: {
          type: 'split',
          panes: [
            { type: 'list', id: 'notes', collection: 'notes', fields: ['title'] },
            {
              type: 'detail',
              collection: 'notes',
              record: { $selected: 'notes' },
              fields: ['status'],
              actions: [{ action: 'archive', label: 'Archive', input: { id: { $record: 'id' } } }],
            },
          ],
        },
      },
    });
    await waitFor(() => expect(container.textContent).toContain('First'));
    await fireEvent.click(getByText('First'));
    await waitFor(() => expect(getByText('Archive')).toBeTruthy());
    let release = () => {};
    getGate = new Promise((r) => (release = r));
    await fireEvent.click(getByText('Second'));
    await waitFor(() => expect(calls).toContain('GET notes/n2'));
    // `n2` is still on its way: `n1` and its button are not shown for it.
    expect(queryByText('Archive')).toBeNull();
    release();
    getGate = Promise.resolve();
    await fireEvent.click(await waitFor(() => getByText('Archive')));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/ext/notes/actions/archive', { id: 'n2' }),
    );
  }, 60_000);

  it('leaves out what the caller may not read, and says so when nothing is left', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const closed = { type: 'list' as const, title: 'Salaries', collection: 'salaries' };
    const { container, queryByText, rerender } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: {
          type: 'tabs',
          items: [
            closed,
            {
              type: 'detail',
              title: 'Person',
              collection: 'notes',
              record: { $param: 'id' },
              fields: ['title'],
              panels: [closed, { type: 'list', title: 'Notes', collection: 'notes' }],
            },
          ],
        },
        params: { id: 'n1' },
      },
    });
    await waitFor(() => expect(queryByText('Notes')).toBeTruthy());
    expect([...container.querySelectorAll('[role=tab]')].map((t) => t.textContent?.trim())).toEqual(
      ['Person'],
    );
    expect(queryByText('Salaries')).toBeNull();
    expect(calls.join()).not.toContain('salaries');

    await rerender({ ext: 'notes', view: closed });
    expect(container.textContent).toContain('You do not have access to this screen.');
  }, 60_000);

  it('a toolbar button whose input names an unselected pane is disabled, never sent', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container, getByText } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: {
          type: 'split',
          panes: [
            { type: 'list', id: 'notes', collection: 'notes', fields: ['title'] },
            {
              type: 'list',
              collection: 'notes',
              fields: ['status'],
              actions: [
                {
                  action: 'archive',
                  label: 'Dismiss all',
                  input: { note_id: { $selected: 'notes' } },
                },
              ],
            },
          ],
        },
      },
    });
    await waitFor(() => expect(container.textContent).toContain('First'));
    const button = () => getByText('Dismiss all').closest('button') as HTMLButtonElement;
    await waitFor(() => expect(button()).toBeTruthy());
    expect(button().disabled).toBe(true);
    await fireEvent.click(button());
    expect(post).not.toHaveBeenCalled();
    await fireEvent.click(getByText('First'));
    await waitFor(() => expect(button().disabled).toBe(false));
    await fireEvent.click(button());
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/ext/notes/actions/archive', { note_id: 'n1' }),
    );
  }, 60_000);

  it('runs a row action as the user, with its input filled from the row', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container, getAllByText } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: {
          type: 'list',
          collection: 'notes',
          fields: ['title'],
          rowActions: [
            { action: 'archive', label: 'Archive', input: { note_id: { $record: 'id' } } },
            // Not runnable for this caller (`GET /api/actions` does not list it): not drawn.
            { action: 'purge', label: 'Purge' },
            {
              action: 'archive',
              label: 'Reopen',
              when: [{ field: 'status', op: 'eq', value: 'done' }],
            },
          ],
        },
      },
    });
    await waitFor(() => expect(getAllByText('Archive')).toHaveLength(2));
    expect(container.textContent).not.toContain('Purge');
    expect(getAllByText('Reopen')).toHaveLength(1);
    await fireEvent.click(getAllByText('Archive')[0]);
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/ext/notes/actions/archive', { note_id: 'n1' }),
    );
  }, 60_000);

  it('`files.prompt` asks for one file, uploads it and hands its id with `read`', async () => {
    post.mockImplementation(async () => ({ result: null }));
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container, getByText } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: {
          type: 'list',
          collection: 'notes',
          fields: ['title'],
          actions: [
            {
              action: 'archive',
              label: 'Import',
              files: { read: 'f1', prompt: { input: 'file', label: 'CSV file' } },
            },
          ],
        },
      },
    });
    await waitFor(() => expect(getByText('Import')).toBeTruthy());
    await fireEvent.click(getByText('Import'));
    await waitFor(() => expect(getByText('CSV file')).toBeTruthy());
    // No file picked: the dialog stays, nothing is sent.
    await fireEvent.click(getByText('Confirm'));
    expect(post.mock.calls.some(([u]) => u === '/ext/notes/actions/archive')).toBe(false);
    const input = container.ownerDocument.querySelector('input[type="file"]') as HTMLInputElement;
    const csv = new File(['a,b'], 'rows.csv', { type: 'text/csv' });
    Object.defineProperty(input, 'files', { value: [csv], configurable: true });
    await fireEvent.change(input);
    await waitFor(() => expect(getByText('rows.csv')).toBeTruthy());
    await fireEvent.click(getByText('Confirm'));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/ext/notes/actions/archive', {
        file: 'f9',
        $files: { read: ['f1', 'f9'] },
      }),
    );
  }, 60_000);

  it('falls back to the generated list for a kind it does not draw', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container } = render(ViewPage, {
      // A kind of a later `view/2` than this Studio knows.
      props: { ext: 'notes', view: { type: 'gallery', collection: 'notes' } as never },
    });
    await waitFor(() => expect(container.textContent).toContain('First'));
    expect(container.querySelector('[data-testid="view-not-drawn"]')).toBeTruthy();
  }, 60_000);

  it('a toolbar button with `when` has no record to hold of: hidden', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: {
          type: 'list',
          collection: 'notes',
          title: 'Notes',
          actions: [
            { action: 'archive', label: 'Always' },
            {
              action: 'archive',
              label: 'Only if',
              when: [{ field: 'status', op: 'eq', value: 'open' }],
            },
          ],
        },
      },
    });
    await waitFor(() => expect(container.textContent).toContain('Always'));
    expect(container.textContent).not.toContain('Only if');
  }, 60_000);

  it('a button is held until its confirmed action settles: no double submit', async () => {
    let finish: (v: unknown) => void = () => {};
    post.mockImplementation(() => new Promise<unknown>((r) => (finish = r)));
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { getByText } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: {
          type: 'list',
          collection: 'notes',
          title: 'Notes',
          actions: [{ action: 'archive', label: 'Go', confirm: 'Sure?' }],
        },
      },
    });
    const go = () => getByText('Go') as HTMLButtonElement;
    await waitFor(() => expect(go()).toBeTruthy());
    await fireEvent.click(go());
    // Held while the confirm dialog is open, and after it, while the action runs.
    expect(go().disabled).toBe(true);
    const confirm = await waitFor(() => {
      const b = [...document.body.querySelectorAll('button')].find(
        (x) => x.textContent?.trim() === 'Confirm',
      );
      if (!b) throw new Error('no confirm button');
      return b;
    });
    await fireEvent.click(confirm);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(go().disabled).toBe(true);
    await fireEvent.click(go());
    finish({ result: null });
    await waitFor(() => expect(go().disabled).toBe(false));
    expect(post).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('`edit` opens the row in the generated form; `delete` deletes it after a confirm', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { getAllByText, container } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: { type: 'list', collection: 'notes', edit: true, delete: true },
      },
    });
    await waitFor(() => expect(container.textContent).toContain('Second'));
    await fireEvent.click(getAllByText('Delete')[0] as HTMLElement);
    expect(calls).not.toContain('DELETE notes/n1');
    // The confirm dialog's own button is the last "Delete" on the page.
    const confirm = await waitFor(() => {
      const all = getAllByText('Delete');
      if (all.length <= rows.length) throw new Error('no confirm button');
      return all[all.length - 1] as HTMLElement;
    });
    await fireEvent.click(confirm);
    await waitFor(() => expect(calls).toContain('DELETE notes/n1'));
    await fireEvent.click(getAllByText('Edit')[1] as HTMLElement);
    await waitFor(() => expect(calls).toContain('GET notes/n2'));
  }, 60_000);

  it('a busy button re-reads the page; an open edit form keeps what the user typed', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { getAllByText, container } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: {
          type: 'list',
          collection: 'notes',
          edit: true,
          // `n1` is open: the button is busy and the page reads again every 3 s.
          rowActions: [
            { action: 'archive', busyWhen: [{ field: 'status', op: 'in', value: ['open'] }] },
          ],
        },
      },
    });
    await waitFor(() => expect(container.textContent).toContain('Second'));
    await fireEvent.click(getAllByText('Edit')[1] as HTMLElement);
    const input = await waitFor(() => {
      const el = [...container.ownerDocument.querySelectorAll('input')].find(
        (i) => i.value === 'Second',
      );
      if (!el) throw new Error('no title input');
      return el;
    });
    await fireEvent.input(input, { target: { value: 'Typed' } });
    const reads = () => calls.filter((c) => c === 'GET notes/n2').length;
    const before = reads();
    await waitFor(() => expect(reads()).toBeGreaterThan(before), { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 50));
    const now = [...container.ownerDocument.querySelectorAll('input')].map((i) => i.value);
    expect(now).toContain('Typed');
  }, 60_000);

  it('an action-sourced stat runs once, only if the caller may run it', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container, getByText } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: {
          type: 'split',
          panes: [
            { type: 'stat', source: { action: 'archive' } },
            { type: 'stat', source: { action: 'purge' } },
            {
              type: 'list',
              collection: 'notes',
              title: 'Notes',
              actions: [{ action: 'archive', label: 'Bump' }],
            },
          ],
        },
      },
    });
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][0]).toBe('/ext/notes/actions/archive');
    // Another action ran (`host.version` moved): the stat does not run its action again.
    await fireEvent.click(getByText('Bump'));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 50));
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls.some(([u]) => u === '/ext/notes/actions/purge')).toBe(false);
    void container;
  }, 60_000);

  it('a report asks for its input, runs the action and draws rows, headings and totals', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    post.mockImplementation(async () => ({
      result: {
        rows: [
          { status: 'open', code: '512', balance: 1207.05 },
          { status: 'open', code: '531', balance: '3' },
          { status: 'done', code: '704', balance: -307.1 },
        ],
        totals: { net: 900 },
      },
    }));
    const columns = [
      { field: 'status', collection: 'notes' },
      { field: 'code', label: 'Account' },
      { field: 'balance', format: 'money' as const },
    ];
    const { container, getByText, getByTestId } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: {
          type: 'split',
          panes: [
            {
              type: 'report',
              action: 'archive',
              prompt: ['reason'],
              columns,
              groupBy: 'status',
              summary: [{ field: 'net', label: 'Net', format: 'money' as const }],
            },
            { type: 'report', action: 'purge', columns },
          ],
        },
      },
    });
    // Nothing required is asked for: it runs on open; `purge` is not the caller's to run.
    await waitFor(() => expect(container.querySelector('table')).toBeTruthy());
    expect(post.mock.calls).toEqual([['/ext/notes/actions/archive', {}]]);
    const cells = [...container.querySelectorAll('tbody tr')].map((r) =>
      [...r.children].map((c) => c.textContent?.trim()),
    );
    expect(cells).toEqual([
      ['open'],
      ['512', '1,207.05'],
      ['531', '3.00'],
      ['done'],
      ['704', '-307.10'],
    ]);
    expect(getByTestId('view-report-summary').textContent).toMatch(/Net\s*900\.00/);
    const input = container.querySelector('form input') as HTMLInputElement;
    await fireEvent.input(input, { target: { value: 'year end' } });
    await fireEvent.click(getByText('Show'));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1]).toEqual(['/ext/notes/actions/archive', { reason: 'year end' }]);
  }, 60_000);

  it('a report on screen is saved as an Excel workbook, its numbers numbers and its codes text', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    post.mockImplementation(async () => ({
      result: {
        rows: [
          { status: 'open', code: '0512', on: '2026-12-29', balance: '1207.05', share: 0.125 },
          { status: 'done', code: '704', on: null, balance: -307.1, share: 0.07 },
        ],
        totals: { net: 900 },
      },
    }));
    // jsdom's Blob has no `stream`, which every browser's has.
    vi.stubGlobal('Blob', (await import('node:buffer')).Blob);
    const saved: { name: string; blob: Blob }[] = [];
    let last: Blob | undefined;
    const made = vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
      last = b as Blob;
      return 'blob:x';
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push({ name: this.download, blob: last as Blob });
    });
    const { getByText } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: {
          type: 'report',
          title: 'Balance: 2026/12',
          action: 'archive',
          columns: [
            { field: 'status', collection: 'notes' },
            { field: 'code', label: 'Account' },
            { field: 'on', label: 'On', format: 'date' as const },
            { field: 'balance', label: 'Balance', format: 'money' as const },
            { field: 'share', label: 'Share', format: 'percent' as const },
          ],
          groupBy: 'status',
          summary: [{ field: 'net', label: 'Net', format: 'money' as const }],
        },
      },
    });
    await waitFor(() => getByText('Save as Excel'));
    await fireEvent.click(getByText('Save as Excel'));
    await waitFor(() => expect(saved).toHaveLength(1), { timeout: 10_000 });
    made.mockRestore();
    click.mockRestore();
    expect(saved[0].name).toMatch(/^Balance 2026 12 \d{4}-\d\d-\d\d\.xlsx$/);
    const { readXlsx } = await import('@zveltio/sdk/xlsx');
    const book = await readXlsx(new Uint8Array(await saved[0].blob.arrayBuffer()), {
      maxBytes: 1_000_000,
    });
    expect(book).toEqual([
      ['Status', 'Account', 'On', 'Balance', 'Share (%)'],
      ['open', '0512', { date: '2026-12-29' }, 1207.05, 12.5],
      ['done', '704', null, -307.1, 7],
    ]);
    vi.unstubAllGlobals();
  }, 60_000);

  it('a tab chosen on one view does not index past the next, shorter one', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const list = { type: 'list' as const, collection: 'notes' };
    const { container, getByText, findAllByText, rerender } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: {
          type: 'tabs',
          items: [
            { ...list, title: 'One' },
            { ...list, title: 'Two' },
          ],
        },
      },
    });
    await waitFor(() => getByText('Two'));
    await fireEvent.click(getByText('Two'));
    await rerender({ ext: 'notes', view: { type: 'tabs', items: [{ ...list, title: 'Only' }] } });
    expect(await findAllByText('First')).not.toHaveLength(0);
    expect(container.querySelector('[data-testid="view-not-drawn"]')).toBeNull();
    expect(container.querySelector('.tab-active')?.textContent?.trim()).toBe('Only');
  }, 60_000);
});
