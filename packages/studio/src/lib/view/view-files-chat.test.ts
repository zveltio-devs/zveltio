import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/** `files` and `chat` (ADR 0109) against a mocked engine, and where else Studio shows such a page. */
const calls: string[] = [];
const store = {
  files: [] as Record<string, unknown>[],
  folders: [] as Record<string, unknown>[],
  stars: [] as Record<string, unknown>[],
  messages: [] as Record<string, unknown>[],
  conversations: [] as Record<string, unknown>[],
};
const act = vi.fn(async (_input: unknown): Promise<unknown> => ({}));
const went = vi.hoisted(() => vi.fn());

vi.mock('$app/navigation', () => ({ goto: went }));
vi.mock('#lib/api.js', () => ({
  uploadFile: async (f: File, o?: { folderId?: string }) => {
    calls.push(`UPLOAD ${f.name} ${o?.folderId}`);
    return { id: 'up1', original_name: f.name, size: '1', mimetype: f.type };
  },
  collectionsApi: { list: async () => ({ collections: [] }) },
  api: {
    get: async (url: string) => {
      calls.push(`GET ${url}`);
      if (url === '/api/actions')
        return {
          actions: ['ask', 'addVersion'].map((name) => ({ extension: 'kit', name, input: {} })),
        };
      if (url === '/api/storage/folders') return { folders: store.folders };
      if (url === '/api/storage/quota') return { used_bytes: 1024, quota_bytes: 2048 };
      if (url.startsWith('/api/storage?')) return { files: store.files };
      return {
        collections: ['conversations', 'messages', 'stars'].map((name) => ({ name, fields: [] })),
      };
    },
    post: async (url: string, body: unknown) => {
      calls.push(`POST ${url} ${JSON.stringify(body)}`);
      return url.startsWith('/ext/') ? { result: await act(body) } : {};
    },
    patch: async (url: string, body: unknown) => {
      calls.push(`PATCH ${url} ${JSON.stringify(body)}`);
    },
    delete: async (url: string) => {
      calls.push(`DELETE ${url}`);
    },
  },
  dataApi: {
    list: async (c: string, params: Record<string, unknown>) => {
      calls.push(`LIST ${c} ${params.filter ?? ''}`);
      const records = store[c as 'messages'];
      return { records, pagination: { total: records.length } };
    },
    create: async (c: string, data: unknown) => {
      calls.push(`CREATE ${c} ${JSON.stringify(data)}`);
    },
    delete: async (c: string, id: string) => {
      calls.push(`DELETE ${c}/${id}`);
    },
  },
}));

const files = {
  spec: 'zveltio.view/2',
  type: 'files',
  mark: { collection: 'stars', field: 'file_id', label: 'Favourite' },
  rowActions: [{ action: 'addVersion', label: 'New version', input: { file: { $record: 'id' } } }],
};
const chat = {
  spec: 'zveltio.view/2',
  type: 'split',
  panes: [
    { type: 'list', id: 'conversation', collection: 'conversations', fields: ['title'] },
    {
      type: 'chat',
      collection: 'messages',
      filter: [{ field: 'conversation_id', op: 'eq', value: { $selected: 'conversation' } }],
      text: 'content',
      mine: [{ field: 'role', op: 'eq', value: 'user' }],
      error: 'error',
      busyWhen: [{ field: 'status', op: 'eq', value: 'running' }],
      send: {
        action: 'ask',
        text: 'content',
        input: { conversation_id: { $selected: 'conversation' } },
        starts: { pane: 'conversation', field: 'conversation_id' },
      },
    },
  ],
};
const draw = async (view: unknown, params: Record<string, string> = {}) => {
  const { default: ViewPage } = await import('./ViewPage.svelte');
  return render(ViewPage, { props: { ext: 'kit', view: view as never, params } });
};
const at = (id: string, role: string, content: string, rest = {}) => ({
  id,
  role,
  content,
  status: 'done',
  created_at: `2027-01-01T10:00:0${id}Z`,
  ...rest,
});

beforeEach(() => {
  calls.length = 0;
  act.mockReset();
  act.mockResolvedValue({ conversation_id: 'c1' });
  store.files = [
    {
      id: 'f1',
      original_name: 'offer.pdf',
      size: '2048',
      mimetype: 'application/pdf',
      visibility: 'personal',
      created_at: '2027-01-01T10:00:00Z',
    },
  ];
  store.folders = [{ id: 'd1', name: 'Work', parent_id: null }];
  store.stars = [{ id: 's1', file_id: 'f1' }];
  store.conversations = [{ id: 'c0', title: 'Earlier' }];
  store.messages = [];
});
afterEach(cleanup);

it('files: a folder opens, what is uploaded goes in it, and a file is starred, shared and acted on', async () => {
  const { container, findByText, getByRole, getByText } = await draw(files);
  await findByText('offer.pdf');
  expect(container.textContent).toContain('2 KB');

  const star = getByRole('button', { name: 'Favourite: offer.pdf' });
  expect(star.getAttribute('aria-pressed')).toBe('true');
  await fireEvent.click(star);
  await waitFor(() => expect(calls).toContain('DELETE stars/s1'));
  await fireEvent.click(getByRole('button', { name: 'Show it to everyone in the organization' }));
  await waitFor(() => expect(calls).toContain('PATCH /api/storage/f1 {"visibility":"tenant"}'));
  await fireEvent.click(getByText('New version'));
  await waitFor(() => expect(act).toHaveBeenCalledWith({ file: 'f1' }));

  await fireEvent.click(getByText('Work'));
  await waitFor(() => expect(calls).toContain('GET /api/storage?limit=200&page=1&folder_id=d1'));
  await findByText('offer.pdf');
  const input = container.querySelector('input[type=file]') as HTMLInputElement;
  await fireEvent.change(input, { target: { files: [new File(['x'], 'x.txt')] } });
  await waitFor(() => expect(calls).toContain('UPLOAD x.txt d1'));
}, 60_000);

it('files: a deletion is asked about first', async () => {
  const { findByRole, getByRole, getByText } = await draw(files);
  await fireEvent.click(await findByRole('button', { name: 'Delete: offer.pdf' }));
  expect(calls.some((c) => c.startsWith('DELETE'))).toBe(false);
  expect(getByText(/offer\.pdf.*\?/)).toBeTruthy();
  await fireEvent.click(getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(calls).toContain('DELETE /api/storage/f1'));
}, 60_000);

it('chat: what is written with no conversation chosen begins one; Enter sends, Shift+Enter does not', async () => {
  const { container, findByLabelText } = await draw(chat);
  const box = (await findByLabelText('Write a message')) as HTMLTextAreaElement;
  expect(calls.some((c) => c.startsWith('LIST messages'))).toBe(false);
  await fireEvent.input(box, { target: { value: ' Hello ' } });
  await fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
  expect(act).not.toHaveBeenCalled();
  store.messages = [at('2', 'assistant', '<b>Hi</b>'), at('1', 'user', 'Hello')];
  await fireEvent.keyDown(box, { key: 'Enter' });
  await waitFor(() => expect(act).toHaveBeenCalledWith({ content: 'Hello' }));
  await waitFor(() => expect(calls).toContain('LIST messages {"conversation_id":{"eq":"c1"}}'));
  await waitFor(() => {
    const said = [...container.querySelectorAll('[data-mine]')];
    expect(said.map((x) => [x.textContent?.trim(), x.getAttribute('data-mine')])).toEqual([
      ['Hello', 'true'],
      // Text, never markup.
      ['<b>Hi</b>', 'false'],
    ]);
  });
  expect(box.value).toBe('');
}, 60_000);

it('chat: nothing is sent while an answer is written; refused words stay in the box', async () => {
  store.messages = [at('1', 'assistant', '', { status: 'running' })];
  const { findByLabelText, findByText, getByRole } = await draw(chat, { text: 'Typed before' });
  const box = (await findByLabelText('Write a message')) as HTMLTextAreaElement;
  expect(box.value).toBe('Typed before');
  act.mockRejectedValueOnce(new Error('No provider.'));
  await fireEvent.click(getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(act).toHaveBeenCalledTimes(1));
  expect(box.value).toBe('Typed before');
  await fireEvent.click(await findByText('Earlier'));
  await waitFor(() => expect(calls).toContain('LIST messages {"conversation_id":{"eq":"c0"}}'));
  await waitFor(() =>
    expect((getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true),
  );
}, 60_000);

it('the menu, the home and the palette know which pages a person can use', async () => {
  const { chatPages, homePages, menuPage } = await import('@zveltio/ui/view/pages');
  const kit = {
    name: 'kit',
    studio: {
      pages: [
        { path: '/admin/kit/none', label: 'No view' },
        { path: '/admin/kit/chat', label: 'Chat', schema: chat },
        { path: '/admin/kit/files', label: 'Files', schema: files, home: true },
      ],
    },
  } as never;
  const all = () => true;
  const none = () => false;
  const path = (x: { page: { path: string } }) => x.page.path;
  expect(menuPage(kit, all, all)?.path).toBe('/admin/kit/chat');
  // Everyone has stored files.
  expect(menuPage(kit, none, none)?.path).toBe('/admin/kit/files');
  expect(homePages([kit], none, none).map(path)).toEqual(['/admin/kit/files']);
  expect(chatPages([kit], all, all).map(path)).toEqual(['/admin/kit/chat']);
  expect(chatPages([kit], all, none)).toEqual([]);
}, 60_000);

it('the palette sends what was typed to a chat', async () => {
  const { default: CommandPalette } = await import('#lib/components/common/CommandPalette.svelte');
  const { findByText, getByRole } = render(CommandPalette, {
    props: {
      open: true,
      onclose: () => {},
      navItems: [],
      chats: [{ label: 'AI Chat', href: '/admin/ai/chat' }],
    } as never,
  });
  const box = getByRole('searchbox');
  await fireEvent.input(box, { target: { value: 'who & why' } });
  await fireEvent.click(await findByText('Send to AI Chat'));
  expect(went).toHaveBeenCalledWith('/admin/ai/chat?text=who%20%26%20why');
}, 60_000);
