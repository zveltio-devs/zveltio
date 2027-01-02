/**
 * The React `view/2` renderer against a fake engine: what `loadView` asks the
 * data API for, and what `ViewRenderer` draws from it, rendered on the server.
 */
import { describe, expect, it } from 'bun:test';
import { renderToString } from 'react-dom/server';
import type { ZveltioClient } from '@zveltio/sdk';
import type { View } from '@zveltio/sdk/view';
import {
  actionInputs,
  extensionPages,
  formValues,
  holdPoller,
  type Loaded,
  loadView,
  ViewRenderer,
  type ViewHost,
} from './view.js';

const rows = [
  { id: 'a', name: 'Alpha', stage: 'new' },
  { id: 'b', name: 'Beta', stage: 'won' },
];

function fakeClient(extra: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const client = {
    get: async (path: string) => {
      calls.push(`GET ${path}`);
      if (path === '/api/data') {
        return {
          collections: [
            {
              name: 'deals',
              fields: [
                { name: 'id', type: 'uuid', is_system: true },
                { name: 'name', type: 'text' },
                { name: 'stage', type: 'text' },
                { name: 'tier', type: 'select', options: { choices: ['gold', 'basic'] } },
                { name: 'active', type: 'boolean' },
              ],
            },
            {
              name: 'invoices',
              fields: [
                { name: 'id', type: 'uuid', is_system: true },
                { name: 'deal_id', type: 'm2o', options: { related_collection: 'deals' } },
              ],
            },
          ],
        };
      }
      return extra[path];
    },
    post: async (path: string, body: unknown) => {
      calls.push(`POST ${path} ${JSON.stringify(body)}`);
      return { result: 7 };
    },
    collection: (c: string) => ({
      list: async (p: { filter?: unknown; limit?: number }) => {
        calls.push(`LIST ${c} ${JSON.stringify(p.filter ?? {})} ${p.limit}`);
        return { records: rows, pagination: { total: rows.length, page: 1, limit: p.limit } };
      },
      aggregate: async (p: { fn: string[]; filter?: unknown }) => {
        calls.push(`AGG ${c} ${p.fn.join(',')} ${JSON.stringify(p.filter ?? {})}`);
        return { data: [{ group: {}, values: { [p.fn[0] as string]: 12.5 } }], truncated: false };
      },
      get: async (id: string) => {
        calls.push(`GET ${c}/${id}`);
        return c === 'invoices' ? { id: 'i1', deal_id: 'gone' } : rows.find((r) => r.id === id);
      },
    }),
    actions: {
      list: async () => ({
        actions: [
          {
            extension: 'crm',
            name: 'close',
            input: {
              properties: {
                reason: { type: 'string', title: 'Why now' },
                amount: { type: ['number', 'null'] },
                dueDate: { type: 'string' },
                items: { type: ['array', 'null'] },
              },
            },
          },
        ],
      }),
    },
  };
  return { client: client as unknown as ZveltioClient, calls };
}

const host: ViewHost = {
  t: (s) => s ?? '',
  scope: {},
  press: () => {},
  select: () => {},
  facet: () => {},
  report: () => {},
  save: () => {},
};
const draw = (n: Loaded) => renderToString(<ViewRenderer node={n} host={host} />);

describe('loadView + ViewRenderer', () => {
  it('a report runs its action once its required inputs have a value, and draws the answer', async () => {
    const { client, calls } = fakeClient();
    const view: View = {
      type: 'report',
      action: 'totals',
      prompt: ['year'],
      columns: [
        { field: 'stage', collection: 'deals', label: 'Stage' },
        { field: 'net_value', format: 'money' },
      ],
      groupBy: 'stage',
      summary: [{ field: 'net', format: 'money' }],
    };
    Object.assign(client, {
      actions: {
        list: async () => ({
          actions: [
            {
              extension: 'crm',
              name: 'totals',
              input: { properties: { year: { type: 'string' } }, required: ['year'] },
            },
          ],
        }),
      },
      post: async (path: string, body: unknown) => {
        calls.push(`POST ${path} ${JSON.stringify(body)}`);
        return {
          result: { rows: [{ stage: 'won', net_value: 1234.5 }], totals: { net: 1234.5 } },
        };
      },
    });
    const none = new Map();
    const read = (asked: Map<View, Record<string, unknown>>) =>
      loadView(client, 'crm', view, {}, new WeakMap(), none, 'en', asked);
    const empty = draw(await read(new Map()));
    expect(empty).toContain('name="year"');
    expect(empty).not.toContain('<table');
    expect(calls.some((c) => c.startsWith('POST'))).toBe(false);
    const html = draw(await read(new Map([[view, { year: '2026' }]])));
    expect(calls).toContain('POST /ext/crm/actions/totals {"year":"2026"}');
    expect(html).toContain('<dd>1,234.50</dd>');
    expect(html).toContain('<th>Net value</th>');
    expect(html).toContain('<th colSpan="1">won</th>');
  });

  it('a list reads the data API with its filter and draws its rows', async () => {
    const { client, calls } = fakeClient();
    const view: View = {
      type: 'list',
      collection: 'deals',
      filter: [{ field: 'stage', op: 'eq', value: 'new' }],
    };
    const n = await loadView(client, 'crm', view);
    expect(calls).toContain('LIST deals {"stage":{"eq":"new"}} 25');
    const html = draw(n);
    expect(html).toContain('Alpha');
    expect(html).toContain('<th>name</th>'); // generated default: no system field
    expect(html).not.toContain('<th>id</th>');
  });

  it('a kind it does not draw is drawn as its fallback, else its collection list', async () => {
    const { client } = fakeClient();
    const own = await loadView(client, 'crm', {
      type: 'board',
      collection: 'deals',
      groupBy: 'stage',
      fallback: { type: 'stat', source: { collection: 'deals', aggregate: 'count' } },
    });
    expect(own.kind).toBe('stat');
    expect(own.from).toBe('board');
    expect(draw(own)).toContain('data-kind="board"');
    const generated = await loadView(client, 'crm', {
      type: 'map',
      collection: 'deals',
      location: 'stage',
    });
    expect(generated.kind).toBe('list');
    expect(draw(generated)).toContain('Beta');
  });

  it('a pane waiting on a selection reads nothing until one is made', async () => {
    const { client, calls } = fakeClient();
    const view: View = {
      type: 'split',
      panes: [
        { type: 'list', id: 'deals', collection: 'deals' },
        { type: 'detail', collection: 'deals', record: { $selected: 'deals' } },
      ],
    };
    const before = await loadView(client, 'crm', view);
    expect(calls.some((c) => c.startsWith('GET deals/'))).toBe(false);
    expect(before.kind).toBe('split');
    const after = await loadView(client, 'crm', view, { selected: { deals: 'b' } });
    expect(calls).toContain('GET deals/b');
    expect(draw(after)).toContain('<dd>Beta</dd>');
  });

  it('a toolbar button whose input names an unselected pane is disabled until a row is', async () => {
    const { client } = fakeClient();
    const view: View = {
      type: 'split',
      panes: [
        { type: 'list', id: 'deals', collection: 'deals' },
        {
          type: 'list',
          collection: 'deals',
          actions: [
            { action: 'close', label: 'Close all', input: { deal: { $selected: 'deals' } } },
          ],
        },
      ],
    };
    const button = async (selected: Record<string, unknown>) => {
      const n = await loadView(client, 'crm', view, { selected });
      const html = renderToString(
        <ViewRenderer node={n} host={{ ...host, scope: { selected } }} />,
      );
      return html.match(/<button[^>]*>Close all<\/button>/)?.[0];
    };
    expect(await button({})).toContain('disabled');
    expect(await button({ deals: 'a' })).toBe('<button type="button">Close all</button>');
  });

  it('an action form draws the scalar inputs of the action, and a stat runs its action', async () => {
    const { client, calls } = fakeClient();
    const form = await loadView(client, 'crm', { type: 'form', action: 'close' });
    const html = draw(form);
    expect(html).toContain('name="reason"');
    expect(html).toContain('type="number"');
    expect(html).not.toContain('name="items"');
    // Called by its `title`, through the host's `t`; else by its name in words.
    expect(html).toContain('<label>Why now<input');
    expect(html).toContain('<label>Due Date<input');
    const stat = await loadView(
      client,
      'crm',
      {
        type: 'stat',
        source: { action: 'close', input: { reason: { $param: 'r' } } },
      },
      { params: { r: 'x' } },
    );
    expect(calls).toContain('POST /ext/crm/actions/close {"reason":"x"}');
    expect(draw(stat)).toContain('>7</output>');
  });

  it('a chart is one aggregate call, drawn with its table; a relation by its records', async () => {
    const { client, calls } = fakeClient();
    const ask = client.collection.bind(client);
    const groups: unknown[] = [];
    client.collection = ((c: string) => ({
      ...ask(c),
      aggregate: async (p: { fn: string[]; groupBy: string[] }) => {
        groups.push(p);
        const [by] = p.groupBy as [string];
        return {
          data: [
            { group: { [by]: by === 'deal_id' ? 'b' : 'gold' }, values: { count: 3 } },
            { group: { [by]: null }, values: { count: 1 } },
          ],
          truncated: false,
        };
      },
    })) as unknown as typeof client.collection;
    const chart: View = {
      type: 'chart',
      collection: 'invoices',
      present: 'bar',
      groupBy: 'deal_id',
      values: [{ aggregate: 'count', label: 'Invoices' }],
      filter: [{ field: 'deal_id', op: 'not_null' }],
    };
    const html = draw(await loadView(client, 'crm', chart));
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ fn: ['count'], groupBy: ['deal_id'], limit: 500 });
    expect(calls).toContain('LIST deals {"id":{"in":["b"]}} 1');
    expect(html).toContain('data-kind="chart"');
    expect(html).toContain('<title>Beta: 3</title>');
    expect(html).toContain('Invoices</th>');
    expect(html).not.toContain('NaN');
    const pie = await loadView(client, 'crm', {
      type: 'chart',
      collection: 'deals',
      present: 'pie',
      groupBy: 'tier',
      values: [{ aggregate: 'count' }],
    });
    expect(draw(pie)).toContain('data-present="pie"');
    // A reference with no value yet asks nothing.
    const waiting: View = {
      ...chart,
      filter: [{ field: 'deal_id', op: 'eq', value: { $selected: 'deals' } }],
    };
    await loadView(client, 'crm', waiting);
    expect(groups).toHaveLength(2);
  });

  it('a form sends typed values: an empty field is left out, or cleared on an edit', async () => {
    const { client } = fakeClient();
    const inputs = await actionInputs(client, 'other', 'crm.close');
    expect(inputs.map((f) => [f.name, f.type])).toEqual([
      ['reason', 'text'],
      ['amount', 'number'],
      ['dueDate', 'text'],
    ]);
    const cols = [...inputs, { name: 'done', type: 'boolean' }].map((f) => ({ ...f, label: '' }));
    const data = new FormData();
    data.set('reason', '');
    data.set('amount', '2.5');
    data.set('dueDate', '2027-01-02');
    expect(formValues(cols, data)).toEqual({ amount: 2.5, dueDate: '2027-01-02', done: false });
    data.set('amount', '');
    data.set('done', 'on');
    const record = { reason: 'late', amount: 2.5, dueDate: '2027-01-02', done: false };
    expect(formValues(cols, data, record)).toEqual({ reason: null, amount: null, done: true });
  });

  it('an edit sends what changed, and a structured value as its value, not as text', () => {
    const cols = [
      { name: 'meta', label: 'Meta', type: 'json' },
      { name: 'tags', label: 'Tags', type: 'tags' },
      { name: 'stock', label: 'Stock', type: 'integer' },
      { name: 'price', label: 'Price', type: 'decimal' },
    ];
    const record = { meta: { a: 1 }, tags: ['x'], stock: 3, price: '10.10' };
    const data = new FormData();
    data.set('meta', '{"a":1}');
    data.set('tags', '["x"]');
    data.set('stock', '3');
    data.set('price', '10.10');
    expect(formValues(cols, data, record)).toEqual({});
    data.set('meta', '{"a":2}');
    data.set('tags', '["x","y"]');
    data.set('stock', '4');
    data.set('price', '10.20');
    expect(formValues(cols, data, record)).toEqual({
      meta: { a: 2 },
      tags: ['x', 'y'],
      stock: 4,
      price: '10.20',
    });
  });

  it('a facet draws all and one button per choice (true and false for a boolean), and filters on the pick', async () => {
    const { client, calls } = fakeClient();
    const view: View = { type: 'list', collection: 'deals', facets: ['tier', 'active'] };
    const none = await loadView(client, 'crm', view);
    expect(calls).toContain('LIST deals {} 25');
    const html = draw(none);
    expect(html).toContain('>gold</button>');
    expect(html).toContain('>true</button>');
    expect(html).toContain('>false</button>');
    // Nothing picked: "all" is the pressed one.
    expect(html).toContain('aria-pressed="true">all</button>');
    const gold = await loadView(
      client,
      'crm',
      view,
      {},
      new WeakMap(),
      new Map([[view, { tier: 'gold' }]]),
    );
    expect(calls).toContain('LIST deals {"tier":{"eq":"gold"}} 25');
    expect(draw(gold)).toContain('aria-pressed="true">gold</button>');
    const no = await loadView(
      client,
      'crm',
      view,
      {},
      new WeakMap(),
      new Map([[view, { active: false }]]),
    );
    expect(calls).toContain('LIST deals {"active":{"eq":false}} 25');
    expect(draw(no)).toContain('aria-pressed="true">false</button>');
  });

  it('calls fields and choices by their name in the language asked for', async () => {
    const fields = [
      { name: 'title', type: 'text', translations: { ro: { label: 'Titlu' } } },
      {
        name: 'state',
        type: 'enum',
        label: 'State',
        options: { values: ['new', 'won'] },
        translations: { ro: { label: 'Stare', values: { new: 'Nou', won: 'Câștigat' } } },
      },
      { name: 'tags', type: 'select', options: { multiple: true, choices: ['a', 'b'] } },
    ];
    const record = { id: '1', title: 'X', state: 'new', tags: ['a', 'b'] };
    const client = {
      get: async () => ({ collections: [{ name: 'leads', fields }] }),
      collection: () => ({
        list: async () => ({ records: [record], pagination: { total: 1 } }),
        get: async () => ({ ...record, state: 'gone' }),
      }),
    } as unknown as ZveltioClient;
    const draw = async (view: View, locale?: string) =>
      renderToString(
        <ViewRenderer
          node={await loadView(client, 'crm', view, {}, undefined, undefined, locale)}
          host={host}
        />,
      );
    const list = { type: 'list', collection: 'leads', facets: ['state'] } as unknown as View;
    const ro = await draw(list, 'ro-RO');
    for (const word of ['Titlu', 'Stare', '<td>Nou</td>', 'Câștigat', '<td>a, b</td>'])
      expect(ro).toContain(word);
    const own = await draw(list);
    expect(own).toContain('<th>State</th>');
    expect(own).toContain('<td>new</td>');

    // A form offers the choices, and keeps a stored value that is no longer one.
    const form = await draw(
      { type: 'form', collection: 'leads', record: '1' } as unknown as View,
      'ro',
    );
    expect(form).toContain('<option value="won">Câștigat</option>');
    expect(form).toContain('<option value="gone" selected="">gone</option>');
  });

  it('a relation field is a picker of the related records; a value the caller cannot read keeps its id', async () => {
    const { client, calls } = fakeClient();
    const html = draw(
      await loadView(
        client,
        'crm',
        {
          type: 'form',
          collection: 'invoices',
          record: { $param: 'id' },
          fields: ['deal_id'],
        },
        { params: { id: 'i1' } },
      ),
    );
    expect(calls).toContain('LIST deals {} 100');
    expect(html).toContain('<select name="deal_id"');
    expect(html).toContain('>Alpha</option>');
    expect(html).toContain('<option value="gone" selected="">gone</option>');
  });

  it('a picker offers only what its `among` allows, and nothing while a reference is empty', async () => {
    const { client, calls } = fakeClient();
    const form = (among: Record<string, unknown>) =>
      loadView(client, 'crm', {
        type: 'form',
        action: 'close',
        pick: { reason: 'deals' },
        among: { reason: [{ field: 'stage', op: 'eq', value: among }] },
      } as unknown as View);
    expect(draw(await form({ $param: 'stage' }))).not.toContain('>Beta</option>');
    expect(calls.some((c) => c.startsWith('LIST deals'))).toBe(false);
    await form('won' as never);
    expect(calls).toContain('LIST deals {"stage":{"eq":"won"}} 100');
  });

  it('an action form draws a `pick` input as a picker of the collection', async () => {
    const { client } = fakeClient();
    const html = draw(
      await loadView(client, 'crm', { type: 'form', action: 'close', pick: { reason: 'deals' } }),
    );
    expect(html).toContain('<select name="reason"');
    expect(html).toContain('>Beta</option>');
    expect(html).toContain('name="amount"');
  });

  it('a sum reads the aggregate route with its filter (ADR 0050)', async () => {
    const { client, calls } = fakeClient();
    const n = await loadView(client, 'crm', {
      type: 'stat',
      source: {
        collection: 'deals',
        aggregate: 'sum',
        field: 'amount',
        filter: [{ field: 'stage', op: 'eq', value: 'won' }],
      },
    });
    expect(n.kind).toBe('stat');
    expect(draw(n)).toContain('>12.5</output>');
    expect(calls).toContain('AGG deals sum:amount {"stage":{"eq":"won"}}');
  });

  it('a sum without a field is a notice, not a request', async () => {
    const { client, calls } = fakeClient();
    const n = await loadView(client, 'crm', {
      type: 'stat',
      source: { collection: 'deals', aggregate: 'sum' },
    });
    expect(n.kind).toBe('notice');
    expect(calls.some((c) => c.startsWith('AGG'))).toBe(false);
  });

  it('extensionPages lists the active extensions’ view/2 pages and reports an invalid one', async () => {
    const { client } = fakeClient({
      '/api/extensions': {
        extensions: ['crm'],
        meta: [
          {
            name: 'crm',
            studio: {
              pages: [
                {
                  path: '/admin/crm',
                  schema: { spec: 'zveltio.view/2', type: 'list', collection: 'deals' },
                },
                { path: '/admin/crm/bad', schema: { spec: 'zveltio.view/2', type: 'list' } },
                { path: '/admin/crm/old', schema: { sduiSchema: 1 } },
              ],
            },
          },
          {
            name: 'off',
            studio: {
              pages: [
                { path: '/x', schema: { spec: 'zveltio.view/2', type: 'list', collection: 'x' } },
              ],
            },
          },
        ],
      },
    });
    const pages = await extensionPages(client);
    expect(pages.map((p) => [p.path, p.view.ok])).toEqual([
      ['/admin/crm', true],
      ['/admin/crm/bad', false],
    ]);
  });

  it('a toolbar button with a `when` is not drawn: no record is in scope', () => {
    const html = draw({
      kind: 'list',
      view: {
        type: 'list',
        collection: 'deals',
        actions: [
          { action: 'go', label: 'GO', when: [{ field: 'stage', op: 'null' }] },
          { action: 'all', label: 'ALL' },
        ],
      },
      columns: [],
      rows: [],
      facets: [],
    });
    expect(html).not.toContain('>GO<');
    expect(html).toContain('>ALL<');
  });

  it('onOpen runs once per record across reads, and its failure does not stop the read', async () => {
    const { client, calls } = fakeClient();
    const view: View = {
      type: 'detail',
      collection: 'deals',
      record: { $param: 'id' },
      onOpen: { action: 'markRead', input: { id: { $record: 'id' } } },
    };
    const opened = new WeakMap();
    const posts = () => calls.filter((c) => c.startsWith('POST')).length;
    for (let i = 0; i < 3; i++)
      await loadView(client, 'crm', view, { params: { id: 'a' } }, opened);
    expect(posts()).toBe(1);
    await loadView(client, 'crm', view, { params: { id: 'b' } }, opened);
    expect(posts()).toBe(2);

    client.post = async () => {
      throw new Error('refused');
    };
    const n = await loadView(client, 'crm', view, { params: { id: 'a' } });
    expect(n.kind).toBe('detail');
    const html = draw(n);
    expect(html).toContain('Alpha');
    expect(html).toContain('refused');
  });

  it('a button is busy while its record meets `busyWhen`, and only then', () => {
    const detail = (stage: string): Loaded => ({
      kind: 'detail',
      view: {
        type: 'detail',
        collection: 'deals',
        record: { $param: 'id' },
        actions: [
          {
            action: 'sync',
            label: 'SYNC',
            busyWhen: [{ field: 'stage', op: 'eq', value: 'syncing' }],
          },
        ],
      },
      columns: [],
      record: { id: 'a', stage },
      panels: [],
    });
    const busy = draw(detail('syncing'));
    expect(busy).toMatch(/<button[^>]*disabled=""[^>]*aria-busy="true"[^>]*>SYNC</);
    const idle = draw(detail('new'));
    expect(idle).toContain('>SYNC<');
    expect(idle).not.toContain('disabled');
    expect(idle).not.toContain('aria-busy');
  });
});

describe('holdPoller', () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('reads again while a hold is taken, and stops when the last is released', async () => {
    let reads = 0;
    const p = holdPoller(() => reads++, { ms: 10 });
    await wait(35);
    expect(reads).toBe(0);
    const a = p.hold();
    const b = p.hold();
    await wait(60);
    expect(reads).toBeGreaterThan(0);
    a();
    a(); // a second release of the same hold counts once
    const mid = reads;
    await wait(60);
    expect(reads).toBeGreaterThan(mid);
    b();
    const end = reads;
    await wait(35);
    expect(reads).toBe(end);
    p.stop();
  });

  it('stops reading after the ceiling of one busy spell; a new spell starts again', async () => {
    let reads = 0;
    const p = holdPoller(() => reads++, { ms: 10, ceiling: 30 });
    const release = p.hold();
    await wait(80);
    const capped = reads;
    expect(capped).toBeLessThanOrEqual(4);
    await wait(40);
    expect(reads).toBe(capped);
    release();
    const again = p.hold();
    await wait(25);
    expect(reads).toBeGreaterThan(capped);
    again();
    p.stop();
  });
});
