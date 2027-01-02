/** `files` and `chat` open in a page (ADR 0109): what is read, and what each request does. */
import { describe, expect, it } from 'bun:test';
import type { ZveltioClient } from '../client.js';
import { type View, validateView } from '../view/index.js';
import { type Loaded, ViewPage } from '../view/reader.js';

const settled = () => Bun.sleep(2);
const find = <K extends Loaded['kind']>(n: Loaded | null, kind: K) => {
  const all = (x: Loaded): Loaded[] => [x, ...('children' in x ? x.children.flatMap(all) : [])];
  const hit = n && all(n).find((x) => x.kind === kind);
  if (!hit) throw new Error(`no ${kind}`);
  return hit as Extract<Loaded, { kind: K }>;
};

const message = (id: string, role: string, content: string, rest: object = {}) => ({
  id,
  role,
  content,
  status: 'done',
  created_at: `2027-01-01T10:00:0${id}Z`,
  ...rest,
});

function open(view: View, messages: object[] = [], answer: unknown = { conversation_id: 'c9' }) {
  const calls: string[] = [];
  const log =
    (name: string) =>
    async (...a: unknown[]) => {
      calls.push(`${name} ${JSON.stringify(a)}`);
      return { file: {} };
    };
  const client = {
    get: async (path: string) => {
      calls.push(`GET ${path}`);
      if (path === '/api/data') return { collections: [] };
      if (path === '/api/storage/folders')
        return {
          folders: [
            { id: 'd1', name: 'Work', parent_id: null },
            { id: 'd2', name: 'Offers', parent_id: 'd1' },
          ],
        };
      return { files: [{ id: 'f1', original_name: 'a.pdf', size: 3 }] };
    },
    post: async (path: string, body: unknown) => {
      calls.push(`POST ${path} ${JSON.stringify(body)}`);
      if (answer instanceof Error) throw answer;
      return { result: answer };
    },
    collection: (c: string) => ({
      list: async (p: { filter?: unknown }) => {
        calls.push(`LIST ${c} ${JSON.stringify(p.filter ?? null)}`);
        return {
          records: c === 'stars' ? [{ id: 's1', file_id: 'f1' }] : c === 'messages' ? messages : [],
        };
      },
      create: log(`CREATE ${c}`),
      delete: log(`DELETE ${c}`),
    }),
    storage: {
      quota: async () => Promise.reject(new Error('no')),
      upload: log('upload'),
      delete: log('delete'),
      setVisibility: log('share'),
      folders: {
        create: log('folder.create'),
        update: log('folder.update'),
        delete: log('folder.delete'),
      },
    },
    actions: { list: async () => ({ actions: [] }) },
  } as unknown as ZveltioClient;
  const page = new ViewPage({ client, extension: 'kit', view });
  page.read();
  return { page, calls };
}

const files: View = {
  type: 'files',
  mark: { collection: 'stars', field: 'file_id', label: 'Star' },
};
const chat = (starts: boolean): View => ({
  type: 'split',
  panes: [
    { type: 'list', id: 'conversation', collection: 'conversations' },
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
        ...(starts ? { starts: { pane: 'conversation', field: 'conversation_id' } } : {}),
      },
    },
  ],
});

describe('files', () => {
  it('reads a folder, its files and the marks; without a quota it still shows them', async () => {
    const { page } = open(files);
    await settled();
    const n = find(page.state.node, 'files');
    expect(n.folders.map((f) => f.name)).toEqual(['Work']);
    expect([n.files.length, n.marks, n.quota, n.trail]).toEqual([1, { f1: 's1' }, null, []]);
  });

  it('opens a folder, and what is uploaded or made goes in it', async () => {
    const { page, calls } = open(files);
    await settled();
    const ask = (x: Parameters<NonNullable<typeof page.host.file>>[1]) => {
      page.host.file?.(find(page.state.node, 'files'), x);
      return settled();
    };
    await ask({ do: 'folder', id: 'd2' });
    expect(calls).toContain('GET /api/storage?limit=200&folder_id=d2');
    expect(find(page.state.node, 'files').trail.map((f) => f.name)).toEqual(['Work', 'Offers']);
    await ask({ do: 'upload', files: [new File(['x'], 'x.txt')] });
    await ask({ do: 'newFolder', name: 'Old' });
    await ask({ do: 'share', id: 'f1', shared: true });
    await ask({ do: 'mark', id: 'f1', record: 's1' });
    await ask({ do: 'mark', id: 'f2' });
    await ask({ do: 'delete', id: 'f1' });
    expect(calls.filter((c) => !/^(GET|LIST)/.test(c))).toEqual([
      'upload [{},"d2"]',
      'folder.create ["Old","d2"]',
      'share ["f1","tenant"]',
      'DELETE stars ["s1"]',
      'CREATE stars [{"file_id":"f2"}]',
      'delete ["f1"]',
    ]);
  });
});

describe('chat', () => {
  // Across keys, which the JSON Schema cannot say: the CLI refuses it, not the engine.
  it('what is written may not name an input the view already sets', () => {
    const chat = (input: object) =>
      validateView({
        spec: 'zveltio.view/2',
        type: 'chat',
        collection: 'ticket_messages',
        text: 'body',
        send: { action: 'reply', text: 'body', input },
      });
    expect(chat({ ticket_id: 't1' }).ok).toBe(true);
    const refused = chat({ body: 'x' });
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).toContain('/send/text');
  });

  it('with no conversation chosen, what is written begins one and opens it', async () => {
    const { page, calls } = open(chat(true), [
      message('2', 'assistant', 'Hello.'),
      message('1', 'user', 'Hi'),
    ]);
    await settled();
    const empty = find(page.state.node, 'chat');
    expect([empty.waiting, empty.messages]).toEqual([false, []]);
    expect(calls.some((c) => c.startsWith('LIST messages'))).toBe(false);
    expect(await page.host.say?.(empty.view, 'Hi')).toBe(true);
    await settled();
    expect(calls).toContain('POST /ext/kit/actions/ask {"content":"Hi"}');
    expect(page.state.scope.selected).toEqual({ conversation: 'c9' });
    expect(calls).toContain('LIST messages {"conversation_id":{"eq":"c9"}}');
    expect(find(page.state.node, 'chat').messages.map((x) => [x.text, x.mine])).toEqual([
      ['Hi', true],
      ['Hello.', false],
    ]);
  });

  it('without `starts` it waits for a conversation; a refusal is a note and is not sent', async () => {
    const { page, calls } = open(chat(false), [], new Error('No.'));
    await settled();
    const n = find(page.state.node, 'chat');
    expect(n.waiting).toBe(true);
    expect(await page.host.say?.(n.view, 'Hi')).toBe(false);
    expect(calls.some((c) => c.startsWith('POST'))).toBe(false);
    page.host.select('conversation', { id: 'c1' });
    await settled();
    expect(await page.host.say?.(n.view, 'Hi')).toBe(false);
    expect(page.state.note).toBe('No.');
  });

  it('an answer still being written is busy; one that failed says why', async () => {
    const rows = [
      message('1', 'user', 'Hi'),
      message('2', 'assistant', '', { status: 'running' }),
      message('3', 'assistant', '', { error: 'The provider refused.' }),
    ];
    const { page } = open(chat(true), rows);
    await settled();
    page.host.select('conversation', { id: 'c1' });
    await settled();
    const n = find(page.state.node, 'chat');
    expect(n.busy).toBe(true);
    expect(n.messages.map((x) => x.error)).toEqual([undefined, undefined, 'The provider refused.']);
    page.stop();
  });
});
