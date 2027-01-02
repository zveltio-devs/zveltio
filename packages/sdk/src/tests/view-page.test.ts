/** `ViewPage`: a view open in a browser, without a browser. What it reads is tested with the renderers. */
import { describe, expect, it } from 'bun:test';
import type { ZveltioClient } from '../client.js';
import type { View } from '../view/index.js';
import { type Loaded, ViewPage } from '../view/reader.js';

const settled = () => Bun.sleep(2);

function open(view: View, post: (body: unknown) => unknown = () => null) {
  const calls: string[] = [];
  const client = {
    get: async () => ({
      collections: [{ name: 'deals', fields: [{ name: 'name', type: 'text' }] }],
    }),
    post: async (path: string, body: unknown) => {
      calls.push(`POST ${path} ${JSON.stringify(body)}`);
      return { result: await post(body) };
    },
    collection: () => ({
      list: async () => {
        calls.push('LIST');
        return { records: [{ id: 'a', name: 'Alpha' }] };
      },
      update: async (id: string, v: unknown) => {
        calls.push(`PATCH ${id} ${JSON.stringify(v)}`);
        return { id, ...(v as object) };
      },
      create: async (v: unknown) => ({ id: 'new', ...(v as object) }),
    }),
    actions: {
      list: async () => ({
        actions: [
          {
            extension: 'crm',
            name: 'close',
            input: { properties: { reason: { type: 'string' }, amount: { type: 'number' } } },
          },
        ],
      }),
    },
  } as unknown as ZveltioClient;
  const went: unknown[] = [];
  const page = new ViewPage({ client, extension: 'crm', view, onNavigate: (...a) => went.push(a) });
  let changes = 0;
  page.subscribe(() => changes++);
  return { page, calls, went, changes: () => changes };
}
const list: View = { type: 'list', collection: 'deals' };

describe('ViewPage', () => {
  it('reads, tells who listens, and after an action shows its answer and reads again', async () => {
    const { page, calls, changes } = open(list, () => ({ reveal: 'key-1' }));
    page.read();
    await settled();
    expect(page.state.node?.kind).toBe('list');
    expect(changes()).toBe(1);
    page.host.press({ action: 'close', label: 'x' }, {});
    await settled();
    expect(page.state.note).toBe('key-1');
    expect(calls).toEqual(['LIST', 'POST /ext/crm/actions/close {}', 'LIST']);
  });

  it('a refusal is a note, and the page stays', async () => {
    const { page } = open(list, () => Promise.reject(new Error('No.')));
    page.read();
    await settled();
    page.host.press({ action: 'close', label: 'x' }, {});
    await settled();
    expect([page.state.note, page.state.node?.kind]).toEqual(['No.', 'list']);
  });

  it('a value not chosen yet is said, and nothing is sent', async () => {
    const { page, calls } = open(list);
    page.host.press(
      { action: 'close', label: 'x', input: { id: { $selected: 'deals' } } },
      { selected: {} },
    );
    await settled();
    expect(page.state.note).toContain('not chosen');
    expect(calls).toEqual([]);
  });

  it('a prompt is asked for first, and its answer goes with the input', async () => {
    const { page, calls } = open(list);
    page.host.press({ action: 'close', label: 'x', input: { id: 'a' }, prompt: ['reason'] }, {});
    await settled();
    expect(page.state.asking?.columns.map((c) => c.label)).toEqual(['Reason']);
    expect(calls).toEqual([]);
    page.answer({ reason: 'done' });
    await settled();
    expect(page.state.asking).toBeNull();
    expect(calls[0]).toBe('POST /ext/crm/actions/close {"id":"a","reason":"done"}');
  });

  it('a form writes what changed, and a navigation goes to who opens pages', async () => {
    const { page, calls, went } = open(list);
    const form = {
      kind: 'form',
      view: { type: 'form', collection: 'deals' },
      columns: [],
      record: { id: 'a' },
      picks: {},
    } as Extract<Loaded, { kind: 'form' }>;
    page.host.save(form, { name: 'Beta' });
    await settled();
    expect(calls).toEqual(['PATCH a {"name":"Beta"}', 'LIST']);
    page.host.press(
      { navigate: 'crm.deal', label: 'x', params: { id: { $record: 'id' } } },
      { record: { id: 'a' } },
    );
    expect(went).toEqual([['crm.deal', { id: 'a' }]]);
  });

  it('once stopped, a read under way does not answer', async () => {
    const { page, changes } = open(list);
    page.read();
    page.stop();
    await settled();
    expect([page.state.node, changes()]).toEqual([null, 0]);
  });
});
