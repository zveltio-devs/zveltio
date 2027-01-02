/**
 * The Vue `view/2` renderer. That it draws every extension page as React does is
 * proved by `packages/sdk-react/scripts/proof-views.tsx`; here is what that
 * proof cannot show: a chart with data, and a page that answers presses.
 * Mounted on a renderer that keeps a small tree, so no DOM is needed.
 */
import { describe, expect, it } from 'bun:test';
import type { ZveltioClient } from '@zveltio/sdk';
import type { View } from '@zveltio/sdk/view';
import { loadView } from '@zveltio/sdk/view/reader';
import { createRenderer, createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { ZveltioPlugin } from './plugin.js';
import { ExtensionView, ViewRenderer } from './view.js';

interface Node {
  tag: string;
  text: string;
  props: Record<string, unknown>;
  children: Node[];
  parent: Node | null;
}
const node = (tag: string, text = ''): Node => ({
  tag,
  text,
  props: {},
  children: [],
  parent: null,
});
const out = (n: Node) => {
  if (n.parent) n.parent.children.splice(n.parent.children.indexOf(n), 1);
  n.parent = null;
};
const { createApp } = createRenderer<Node, Node>({
  createElement: (tag) => node(tag),
  createText: (text) => node('#text', text),
  createComment: () => node('#comment'),
  insert: (n, parent, before) => {
    out(n);
    const at = before ? parent.children.indexOf(before) : parent.children.length;
    parent.children.splice(at, 0, n);
    n.parent = parent;
  },
  remove: out,
  patchProp: (n, key, _old, value) => {
    n.props[key] = value;
  },
  setText: (n, text) => {
    n.text = text;
  },
  setElementText: (n, text) => {
    n.children = [{ ...node('#text', text), parent: n }];
  },
  parentNode: (n) => n.parent,
  nextSibling: (n) => n.parent?.children[n.parent.children.indexOf(n) + 1] ?? null,
});
const text = (n: Node): string => n.text + n.children.map(text).join('');
const all = (n: Node, tag: string): Node[] => [
  ...(n.tag === tag ? [n] : []),
  ...n.children.flatMap((c) => all(c, tag)),
];
const press = (n: Node | undefined) => {
  const click = n?.props.onClick as (() => void) | undefined;
  if (!click) throw new Error('nothing to press');
  click();
};
const settled = () => Bun.sleep(5);

function engine() {
  const calls: string[] = [];
  const rows = [
    { id: 'a', name: 'Alpha', stage: 'new' },
    { id: 'b', name: 'Beta', stage: 'won' },
  ];
  const client = {
    get: async () => ({
      collections: [
        {
          name: 'deals',
          fields: [
            { name: 'name', type: 'text' },
            { name: 'stage', type: 'text' },
          ],
        },
      ],
    }),
    post: async (path: string, body: unknown) => {
      calls.push(`${path} ${JSON.stringify(body)}`);
      return { result: null };
    },
    collection: () => ({
      list: async (p: { filter?: unknown }) => {
        calls.push(`LIST ${JSON.stringify(p.filter)}`);
        return { records: rows, pagination: { total: 2 } };
      },
      get: async (id: string) => rows.find((r) => r.id === id),
      aggregate: async () => ({
        data: [
          { group: { stage: 'won' }, values: { count: 3 } },
          { group: { stage: null }, values: { count: 1 } },
        ],
        truncated: false,
      }),
    }),
    actions: {
      list: async () => ({
        actions: [
          {
            extension: 'crm',
            name: 'close',
            input: { properties: { reason: { type: 'string' } } },
          },
        ],
      }),
    },
  } as unknown as ZveltioClient;
  return { client, calls };
}

function open(view: View, props: Record<string, unknown> = {}) {
  const { client, calls } = engine();
  const root = node('root');
  const app = createApp(ExtensionView, { extension: 'crm', view, ...props });
  app.use(ZveltioPlugin, { client });
  app.mount(root);
  return { root, calls, app };
}

describe('the Vue view/2 renderer', () => {
  it('draws a chart with its marks and its table', async () => {
    const { client } = engine();
    const view: View = {
      type: 'chart',
      collection: 'deals',
      present: 'bar',
      groupBy: 'stage',
      values: [{ aggregate: 'count', label: 'Deals' }],
    };
    const host = {
      t: (s?: string) => s ?? '',
      scope: {},
      press() {},
      select() {},
      facet() {},
      report() {},
      save() {},
    };
    const chart = await loadView(client, 'crm', view);
    const html = await renderToString(createSSRApp(() => h(ViewRenderer, { node: chart, host })));
    expect(html).toContain('<title>won: 3</title>');
    expect(html).toContain('Deals</th>');
    expect(html).not.toMatch(/NaN|undefined|false</);
  });

  it('a row chosen in one pane is read by the other, and its button sends it', async () => {
    const { root, calls } = open({
      type: 'split',
      panes: [
        { type: 'list', id: 'deals', collection: 'deals' },
        {
          type: 'detail',
          collection: 'deals',
          record: { $selected: 'deals' },
          actions: [{ action: 'close', label: 'Close', input: { id: { $record: 'id' } } }],
        },
      ],
    });
    await settled();
    expect(all(root, 'button')).toHaveLength(0);
    press(all(root, 'tr').find((r) => text(r).includes('Beta')));
    await settled();
    expect(all(root, 'dd').map(text)).toContain('Beta');
    press(all(root, 'button').find((b) => text(b) === 'Close'));
    await settled();
    expect(calls).toContain('/ext/crm/actions/close {"id":"b"}');
    expect(all(root, 'p').filter((p) => p.props.role === 'status')).toHaveLength(0);
  });

  it('a button asks for its prompt first; a tab opens its own view; a navigation is an event', async () => {
    const went: unknown[] = [];
    const { root, calls } = open(
      {
        type: 'tabs',
        items: [
          {
            type: 'list',
            collection: 'deals',
            title: 'All',
            actions: [{ action: 'close', label: 'Close', prompt: ['reason'] }],
          },
          {
            type: 'list',
            collection: 'deals',
            title: 'Won',
            actions: [{ navigate: 'crm.new', label: 'New' }],
          },
        ],
      },
      { onNavigate: (...a: unknown[]) => went.push(a) },
    );
    await settled();
    const button = (label: string) => all(root, 'button').find((b) => text(b) === label);
    press(button('Close'));
    await settled();
    expect(text(all(root, 'form')[0] as Node)).toContain('Reason');
    expect(calls.some((c) => c.includes('actions/close'))).toBe(false);
    press(button('Cancel'));
    await settled();
    expect(all(root, 'form')).toHaveLength(0);
    press(button('Won'));
    await settled();
    press(button('New'));
    expect(went).toEqual([['crm.new', {}]]);
  });

  it('a chat sends what was written, and keeps it when it is refused', async () => {
    const { root, calls } = open({
      type: 'chat',
      collection: 'deals',
      filter: [],
      text: 'name',
      send: { action: 'close', text: 'reason' },
    });
    await settled();
    expect(all(root, 'li').map(text)).toEqual(['Alpha', 'Beta']);
    const box = () => all(root, 'textarea')[0] as Node;
    const send = () => {
      const submit = (all(root, 'form')[0] as Node).props.onSubmit as (e: object) => void;
      submit({ preventDefault: () => {} });
    };
    send();
    expect(calls.some((c) => c.includes('actions/close'))).toBe(false);
    (box().props.onInput as (e: object) => void)({ currentTarget: { value: ' Hi ' } });
    await settled();
    send();
    await settled();
    expect(calls).toContain('/ext/crm/actions/close {"reason":"Hi"}');
    expect(box().props.value).toBe('');
  });
});
