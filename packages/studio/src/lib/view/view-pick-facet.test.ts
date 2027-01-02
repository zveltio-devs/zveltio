import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * DR-45: a relation drawn as a picker (a collection form's `m2o`, an action
 * input named by `pick`, in a button's prompt and in an action form) and a
 * list's `facets` as quick filters, against a mocked engine.
 */
const people = [
  { id: 'p1', name: 'Alice' },
  { id: 'p2', name: 'Bob' },
];
const calls: string[] = [];
const post = vi.fn(async (_url: string, _body: unknown): Promise<unknown> => ({ result: null }));
const create = vi.fn(async (_c: string, d: unknown) => ({ id: 'n9', ...(d as object) }));
let noteRecord: Record<string, unknown> = { id: 'n1', title: 'First', owner: 'p1' };

vi.mock('#lib/api.js', () => ({
  api: {
    get: async (url: string) => {
      if (url === '/api/data') {
        return {
          collections: [
            {
              name: 'notes',
              fields: [
                { name: 'title', type: 'text' },
                {
                  name: 'status',
                  type: 'select',
                  options: { choices: ['todo', 'doing', { value: 'done', label: 'Done!' }] },
                  translations: { en: { values: { doing: 'Under way' } } },
                },
                { name: 'done', type: 'boolean' },
                { name: 'level', type: 'select', options: { choices: [1, 2] } },
                { name: 'owner', type: 'm2o', options: { related_collection: 'people' } },
              ],
            },
            { name: 'people', fields: [{ name: 'name', type: 'text' }] },
          ],
        };
      }
      if (url === '/api/actions') {
        return {
          actions: [
            {
              extension: 'notes',
              name: 'assign',
              input: {
                properties: {
                  assignee: { type: 'string', title: 'account.name' },
                  reason: { type: 'string', title: 'Why now' },
                  status: { type: 'string', enum: ['todo', 'doing'], title: 'common.col.status' },
                },
              },
            },
            {
              extension: 'notes',
              name: 'plan',
              input: {
                properties: {
                  steps: {
                    type: 'array',
                    minItems: 1,
                    items: {
                      type: 'object',
                      properties: { status: { type: 'string', enum: ['todo', 'doing'] } },
                    },
                  },
                },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected ${url}`);
    },
    post: (url: string, body: unknown) => post(url, body),
  },
  dataApi: {
    list: async (collection: string, params: Record<string, unknown>) => {
      calls.push(`LIST ${collection} ${JSON.stringify(params)}`);
      if (collection === 'people') {
        const filter = JSON.parse(String(params.filter ?? '{}')) as { id?: { in?: string[] } };
        const q = String(params.search ?? '').toLowerCase();
        const found = people
          .filter((p) => !filter.id?.in || filter.id.in.includes(p.id))
          .filter((p) => p.name.toLowerCase().includes(q));
        return { records: found, pagination: { total: found.length } };
      }
      return { records: [noteRecord], pagination: { total: 1 } };
    },
    get: async () => noteRecord,
    create: (c: string, d: unknown) => create(c, d),
  },
}));

beforeEach(() => {
  calls.length = 0;
  post.mockClear();
  create.mockClear();
  noteRecord = { id: 'n1', title: 'First', owner: 'p1' };
});
afterEach(cleanup);

describe('relation input (picker)', () => {
  it("a button's prompt draws a `pick` input as a picker: search as the user, store the id", async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container, getByText, getByTestId } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: {
          type: 'list',
          collection: 'notes',
          fields: ['title'],
          actions: [
            {
              action: 'assign',
              label: 'Assign',
              prompt: ['assignee', 'reason'],
              pick: { assignee: 'people' },
            },
          ],
        },
      },
    });
    await waitFor(() => expect(getByText('Assign')).toBeTruthy());
    await fireEvent.click(getByText('Assign'));
    const doc = container.ownerDocument;
    await waitFor(() => expect(doc.querySelector('[data-testid="view-picker"]')).toBeTruthy());
    // An input's `title` is a message key or text, as a view's `label` is.
    const labels = [...doc.querySelectorAll('.modal label, dialog label')].map(
      (l) => l.textContent,
    );
    expect(labels.some((l) => l?.includes('Name'))).toBe(true);
    expect(labels.some((l) => l?.includes('Why now'))).toBe(true);
    // The other prompt input stays a text box; the picked one is not.
    expect(doc.querySelectorAll('[data-testid="view-picker"]').length).toBe(1);
    expect(
      doc.querySelector('input[id$="prompt:reason"], #field-view\\:notes\\:prompt-reason'),
    ).toBeTruthy();
    const search = doc.querySelector('[data-testid="view-picker"] input') as HTMLInputElement;
    await fireEvent.input(search, { target: { value: 'ali' } });
    await waitFor(() =>
      expect(calls).toContain('LIST people {"page":1,"limit":20,"search":"ali"}'),
    );
    await waitFor(() => expect(getByText('Alice')).toBeTruthy());
    expect(doc.body.textContent).not.toContain('Bob');
    await fireEvent.click(getByText('Alice'));
    await waitFor(() => expect(getByTestId('view-picker-current').textContent).toBe('Alice'));
    await fireEvent.click(getByText('Confirm'));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/ext/notes/actions/assign', { assignee: 'p1' }),
    );
  }, 60_000);

  it('a prompt opens with its `prefill`; an emptied input is sent as null', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container, getByText, getByTestId } = render(ViewPage, {
      props: {
        ext: 'notes',
        params: { id: 'n1' },
        view: {
          type: 'detail',
          collection: 'notes',
          record: { $param: 'id' },
          fields: ['title'],
          actions: [
            {
              action: 'assign',
              label: 'Assign',
              prompt: ['assignee', 'reason'],
              pick: { assignee: 'people' },
              prefill: { assignee: { $record: 'owner' }, reason: { $record: 'title' } },
            },
          ],
        },
      },
    });
    await waitFor(() => expect(getByText('Assign')).toBeTruthy());
    await fireEvent.click(getByText('Assign'));
    await waitFor(() => expect(getByTestId('view-picker-current').textContent).toBe('Alice'));
    const reason = container.ownerDocument.querySelector(
      'input[id$="prompt:reason"], #field-view\\:notes\\:prompt-reason',
    ) as HTMLInputElement;
    expect(reason.value).toBe('First');
    await fireEvent.input(reason, { target: { value: '' } });
    await fireEvent.click(getByText('Confirm'));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/ext/notes/actions/assign', {
        assignee: 'p1',
        reason: null,
      }),
    );
  }, 60_000);

  it('a collection form draws an m2o field as a picker and saves the picked id', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container, getByText } = render(ViewPage, {
      props: { ext: 'notes', view: { type: 'form', collection: 'notes', fields: ['owner'] } },
    });
    await waitFor(() =>
      expect(container.querySelector('[data-testid="view-picker"]')).toBeTruthy(),
    );
    // Not a text box of the id.
    expect(container.querySelectorAll('input').length).toBe(1);
    await fireEvent.focus(container.querySelector('[data-testid="view-picker"] input') as Element);
    await waitFor(() => expect(getByText('Bob')).toBeTruthy());
    await fireEvent.click(getByText('Bob'));
    await fireEvent.click(getByText('Save'));
    await waitFor(() => expect(create).toHaveBeenCalledWith('notes', { owner: 'p2' }));
  }, 60_000);

  it('a value the caller cannot read keeps its id', async () => {
    noteRecord = { id: 'n1', title: 'First', owner: 'gone' };
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container } = render(ViewPage, {
      props: {
        ext: 'notes',
        params: { id: 'n1' },
        view: { type: 'form', collection: 'notes', record: { $param: 'id' }, fields: ['owner'] },
      },
    });
    await waitFor(() =>
      expect(container.querySelector('[data-testid="view-picker-current"]')?.textContent).toBe(
        'gone',
      ),
    );
    expect(calls.some((c) => c.startsWith('LIST people') && c.includes('gone'))).toBe(true);
  }, 60_000);

  it('an action form draws a `pick` input as a picker; the others stay text', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container, getByText } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: { type: 'form', action: 'assign', pick: { assignee: 'people' } },
      },
    });
    await waitFor(() =>
      expect(container.querySelector('[data-testid="view-picker"]')).toBeTruthy(),
    );
    expect(container.querySelectorAll('[data-testid="view-picker"]').length).toBe(1);
    await fireEvent.focus(container.querySelector('[data-testid="view-picker"] input') as Element);
    await waitFor(() => expect(getByText('Alice')).toBeTruthy());
    await fireEvent.click(getByText('Alice'));
    await fireEvent.click(getByText('Save'));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/ext/notes/actions/assign', { assignee: 'p1' }),
    );
  }, 60_000);

  it('a picker stands where the view puts it, not after the other fields', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: {
          type: 'form',
          action: 'assign',
          pick: { assignee: 'people' },
          fields: ['status', 'assignee', 'reason'],
        },
      },
    });
    await waitFor(() =>
      expect(container.querySelector('[data-testid="view-picker"]')).toBeTruthy(),
    );
    const at = [...container.querySelectorAll('.form-control')].findIndex((f) =>
      f.querySelector('[data-testid="view-picker"]'),
    );
    expect(at).toBe(1);
  }, 60_000);
});

describe('a record added from a filtered list', () => {
  it("starts with the list's `eq` conditions: a detail's panel adds to the record shown", async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { getByText, container } = render(ViewPage, {
      props: {
        ext: 'notes',
        params: { id: 'p1' },
        view: {
          type: 'list',
          collection: 'notes',
          fields: ['title'],
          filter: [
            { field: 'owner', op: 'eq', value: { $param: 'id' } },
            { field: 'status', op: 'neq', value: 'done' },
          ],
          create: true,
        },
      },
    });
    await waitFor(() => expect(getByText('New')).toBeTruthy());
    await fireEvent.click(getByText('New'));
    const doc = container.ownerDocument;
    await waitFor(() =>
      expect(doc.querySelector('[data-testid="view-picker-current"]')?.textContent).toBe('Alice'),
    );
    await fireEvent.click(getByText('Save'));
    await waitFor(() => expect(create).toHaveBeenCalledWith('notes', { owner: 'p1' }));
  }, 60_000);
});

describe("an action input's choices", () => {
  const options = (doc: ParentNode) =>
    [...doc.querySelectorAll('select option')].map((o) => o.textContent?.trim());

  it('are named as the collection field of the same name and values names them', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { getByText, container } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: {
          type: 'list',
          collection: 'people',
          fields: ['name'],
          actions: [{ action: 'assign', label: 'Assign', prompt: ['status'] }],
        },
      },
    });
    await waitFor(() => expect(getByText('Assign')).toBeTruthy());
    await fireEvent.click(getByText('Assign'));
    await waitFor(() => expect(options(container.ownerDocument)).toContain('Under way'));
    // No name in the user's language: the stored value.
    expect(options(container.ownerDocument)).toContain('todo');
  }, 60_000);

  it('in an action form too', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container } = render(ViewPage, {
      props: { ext: 'notes', view: { type: 'form', action: 'assign', fields: ['status'] } },
    });
    await waitFor(() => expect(options(container)).toContain('Under way'));
  }, 60_000);

  it('in the lines of an action form, where the stored value is sent', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container, getByText } = render(ViewPage, {
      props: { ext: 'notes', view: { type: 'form', action: 'plan' } },
    });
    await waitFor(() => expect(options(container)).toEqual(['', 'todo', 'Under way']));
    await fireEvent.change(container.querySelector('select')!, { target: { value: 'doing' } });
    await fireEvent.click(getByText(/save/i, { selector: 'button' }));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/ext/notes/actions/plan', {
        steps: [{ status: 'doing' }],
      }),
    );
  }, 60_000);

  it('in the lines of a collection form, as their field names them', async () => {
    const { collectionLines, choicesOf } = await import('./engine.js');
    const status = {
      name: 'status',
      type: 'select',
      options: { choices: ['doing', { value: 'done', label: 'Done!' }] },
      translations: { en: { values: { doing: 'Under way' } } },
    };
    const { columns } = collectionLines(
      { collection: 'notes', fk: 'parent' },
      [status],
      (f) => f.name,
    );
    expect(choicesOf(columns[0], 'en').map((o) => o.label)).toEqual(['Under way', 'Done!']);
  });
});

describe('pick names are own keys', () => {
  it('a prompt input named like an inherited property is no picker', async () => {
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
              action: 'assign',
              label: 'Assign',
              prompt: ['constructor'],
              pick: { assignee: 'people' },
            },
          ],
        },
      },
    });
    await waitFor(() => expect(getByText('Assign')).toBeTruthy());
    await fireEvent.click(getByText('Assign'));
    await waitFor(() => expect(getByText('Confirm')).toBeTruthy());
    expect(container.ownerDocument.querySelector('[data-testid="view-picker"]')).toBeNull();
  }, 60_000);
});

describe('filter facet', () => {
  it('a numeric choice is queried as a number', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: { type: 'list', collection: 'notes', fields: ['title'], facets: ['level'] },
      },
    });
    const one = () =>
      [...container.querySelectorAll('[data-field="level"] button')].find(
        (b) => b.textContent?.trim() === '1',
      ) as HTMLElement;
    await waitFor(() => expect(one()).toBeTruthy());
    await fireEvent.click(one());
    await waitFor(() =>
      expect(calls.some((c) => c.includes('"filter":"{\\"level\\":{\\"eq\\":1}}"'))).toBe(true),
    );
  }, 60_000);

  const listCalls = () => calls.filter((c) => c.startsWith('LIST notes'));
  const lastFilter = () => {
    const last = listCalls().at(-1) as string;
    return JSON.parse(JSON.parse(last.slice('LIST notes '.length)).filter ?? '{}');
  };

  it('draws all and one button per choice (yes and no for a boolean); a pick adds `eq` to the query', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container } = render(ViewPage, {
      props: {
        ext: 'notes',
        view: {
          type: 'list',
          collection: 'notes',
          fields: ['title'],
          filter: [{ field: 'title', op: 'neq', value: 'void' }],
          facets: ['status', 'done'],
        },
      },
    });
    const facet = (field: string) =>
      container.querySelector(`[data-testid="view-facet"][data-field="${field}"]`) as HTMLElement;
    const button = (field: string, text: string) =>
      [...facet(field).querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === text,
      ) as HTMLElement;
    await waitFor(() => expect(facet('status')).toBeTruthy());
    await waitFor(() => expect(facet('status').querySelectorAll('button').length).toBe(4));
    expect(
      [...facet('status').querySelectorAll('button')].map((b) => b.textContent?.trim()),
    ).toEqual(['All', 'todo', 'Under way', 'Done!']);
    expect([...facet('done').querySelectorAll('button')].map((b) => b.textContent?.trim())).toEqual(
      ['All', 'Yes', 'No'],
    );
    // Nothing picked: the view's own filter only.
    expect(lastFilter()).toEqual({ title: { neq: 'void' } });

    await fireEvent.click(button('status', 'Under way'));
    await waitFor(() =>
      expect(lastFilter()).toEqual({ title: { neq: 'void' }, status: { eq: 'doing' } }),
    );
    // One value per facet at a time; facets combine.
    await fireEvent.click(button('status', 'Done!'));
    await fireEvent.click(button('done', 'No'));
    await waitFor(() =>
      expect(lastFilter()).toEqual({
        title: { neq: 'void' },
        status: { eq: 'done' },
        done: { eq: false },
      }),
    );
    await fireEvent.click(button('status', 'All'));
    await waitFor(() =>
      expect(lastFilter()).toEqual({ title: { neq: 'void' }, done: { eq: false } }),
    );
  }, 60_000);
});
