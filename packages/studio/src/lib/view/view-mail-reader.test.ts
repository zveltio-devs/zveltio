import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What a reader and a writer of mail need of the renderer: remote images on
 * request and by sender (`remote`), contacts offered while typing (`suggest`),
 * and pickers of one account's records (`among`).
 */
const image = (n: number) => `<p>Hi</p><img src="https://cdn.test/${n}.png">`;
const messages: Record<string, Record<string, unknown>> = {
  m1: { id: 'm1', sender: 'ana@x.ro', body: image(1) },
  m2: { id: 'm2', sender: 'dan@x.ro', body: image(2) },
  d1: { id: 'd1', account: 'a1', to: ['dan@x.ro'] },
};
let trusted: string[] = [];
const asked: [string, Record<string, unknown>][] = [];
const post = vi.fn(async (_url: string, body: unknown): Promise<unknown> => {
  trusted.push(String(messages[(body as { id: string }).id]?.sender));
  return { result: { ok: true } };
});

vi.mock('#lib/api.js', () => ({
  api: {
    get: async (url: string) => {
      if (url === '/api/data') {
        return {
          collections: [
            {
              name: 'msgs',
              fields: [
                { name: 'body', type: 'richtext' },
                { name: 'to', type: 'tags' },
                { name: 'identity', type: 'm2o', options: { related_collection: 'identities' } },
              ],
            },
            { name: 'contacts', fields: [{ name: 'email', type: 'email' }] },
            { name: 'identities', fields: [{ name: 'name', type: 'text' }] },
          ],
        };
      }
      if (url === '/api/actions') {
        return {
          actions: [
            { extension: 'mail', name: 'trust', input: {} },
            {
              extension: 'mail',
              name: 'move',
              input: { properties: { folder: { type: 'string', title: 'Folder' } } },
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
      const filter = JSON.parse(String(params.filter ?? '{}'));
      asked.push([collection, { ...params, filter }]);
      if (collection !== 'contacts') return { records: [], pagination: { total: 0 } };
      const records = filter.email
        ? trusted.filter((t) => t === filter.email.eq).map((email) => ({ id: email, email }))
        : [
            { id: 'c1', email: 'ana@x.ro', name: 'Ana' },
            { id: 'c2', email: 'dan@x.ro', name: 'Dan' },
          ];
      return { records, pagination: { total: records.length } };
    },
    get: async (_c: string, id: string) => messages[id],
  },
}));

beforeEach(() => {
  trusted = [];
  asked.length = 0;
  post.mockClear();
});
afterEach(cleanup);

const reader = (id: string) => ({
  ext: 'mail',
  params: { id },
  view: {
    type: 'detail' as const,
    collection: 'msgs',
    record: { $param: 'id' },
    fields: [
      {
        field: 'body',
        remote: {
          trusted: {
            collection: 'contacts',
            filter: [{ field: 'email', op: 'eq' as const, value: { $record: 'sender' } }],
          },
          trust: { action: 'trust', label: 'Always', input: { id: { $record: 'id' } } },
        },
      },
    ],
  },
});
const shown = (c: HTMLElement) => c.querySelector('iframe')?.getAttribute('srcdoc') ?? '';

describe('remote images', () => {
  it('wait for the reader, who shows those of one message', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container, findByText, rerender } = render(ViewPage, { props: reader('m1') });
    const show = await findByText('Show images');
    expect(shown(container)).not.toContain(' src="https:');
    await fireEvent.click(show);
    await waitFor(() => expect(shown(container)).toContain(' src="https://cdn.test/1.png"'));
    // The next message asks again.
    await rerender(reader('m2'));
    await findByText('Show images');
    expect(shown(container)).not.toContain(' src="https:');
    expect(post).not.toHaveBeenCalled();
  }, 60_000);

  it('are shown without asking once the sender is trusted, and only theirs', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const first = render(ViewPage, { props: reader('m1') });
    await fireEvent.click(await first.findByText('Always'));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/ext/mail/actions/trust', { id: 'm1' }));
    first.unmount();
    const again = render(ViewPage, { props: reader('m1') });
    await waitFor(() => expect(shown(again.container)).toContain(' src="https://cdn.test/1.png"'));
    expect(again.queryByText('Show images')).toBeNull();
    // Another sender's message: never with the answer about the one before.
    const seen: string[] = [];
    const watch = new MutationObserver(() => seen.push(shown(again.container)));
    watch.observe(again.container, { subtree: true, childList: true, attributes: true });
    await again.rerender(reader('m2'));
    await again.findByText('Show images');
    watch.disconnect();
    expect(seen.some((d) => d.includes(' src="https://cdn.test/2.png"'))).toBe(false);
  }, 60_000);
});

describe('writing', () => {
  it('offers the contacts while an address is typed, after those already there', async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { container, findByText } = render(ViewPage, {
      props: {
        ext: 'mail',
        params: { id: 'd1' },
        view: {
          type: 'form',
          collection: 'msgs',
          record: { $param: 'id' },
          fields: [
            { field: 'to', suggest: { collection: 'contacts', value: 'email', label: 'name' } },
            {
              field: 'identity',
              among: [{ field: 'account', op: 'eq', value: { $record: 'account' } }],
            },
          ],
        },
      },
    });
    const input = await waitFor(() => {
      const i = container.querySelector('[data-testid="view-suggest"] input');
      expect(i).toBeTruthy();
      return i as HTMLInputElement;
    });
    expect(input.value).toBe('dan@x.ro');
    await fireEvent.input(input, { target: { value: 'dan@x.ro, a' } });
    const ana = await findByText('Ana (ana@x.ro)');
    expect(container.textContent).not.toContain('Dan (dan@x.ro)');
    expect(asked.find(([c]) => c === 'contacts')?.[1].search).toBe('a');
    await fireEvent.click(ana);
    await waitFor(() => expect(input.value).toBe('dan@x.ro, ana@x.ro, '));
    // The identity picker asks for the draft's account alone.
    await fireEvent.focus(container.querySelector('[data-testid="view-picker"] input')!);
    await waitFor(() =>
      expect(asked.find(([c]) => c === 'identities')?.[1].filter).toEqual({
        account: { eq: 'a1' },
      }),
    );
  }, 60_000);

  it("a button's picker offers only what its `among` allows", async () => {
    const { default: ViewPage } = await import('./ViewPage.svelte');
    const { findByText, findByTestId } = render(ViewPage, {
      props: {
        ext: 'mail',
        params: { id: 'd1' },
        view: {
          type: 'detail',
          collection: 'msgs',
          record: { $param: 'id' },
          fields: ['to'],
          actions: [
            {
              action: 'move',
              label: 'Move',
              prompt: ['folder'],
              pick: { folder: 'folders' },
              among: { folder: [{ field: 'account', op: 'eq', value: { $record: 'account' } }] },
            },
          ],
        },
      },
    });
    await fireEvent.click(await findByText('Move'));
    await fireEvent.focus((await findByTestId('view-picker')).querySelector('input')!);
    await waitFor(() =>
      expect(asked.find(([c]) => c === 'folders')?.[1].filter).toEqual({ account: { eq: 'a1' } }),
    );
  }, 60_000);
});
