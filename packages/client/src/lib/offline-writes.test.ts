import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WaitingWrite } from '@zveltio/sdk';

/** The queue as the local store keeps it, without IndexedDB. */
let queue: WaitingWrite[] = [];
const keep = vi.fn(async (w: WaitingWrite & { mayHaveLanded?: boolean }) => {
  const own = queue.find((q) => q.id === w.id);
  if (own) Object.assign(own.data, w.data);
  else queue.push({ ...w, data: { ...w.data }, stopped: false });
});
vi.mock('#lib/zveltio.js', () => ({
  sync: { keep, waiting: async () => structuredClone(queue), syncNow: async () => {} },
}));

const { knowCollections, mayLose, read, readWaiting, write } = await import(
  './offline-writes.svelte.js'
);

const noAnswer = async () => {
  throw new TypeError('Failed to fetch');
};

describe('writes without an answer', () => {
  beforeEach(async () => {
    queue = [];
    keep.mockClear();
    knowCollections([{ name: 'tasks' }, { name: 'remote', source_type: 'virtual' }]);
    await readWaiting();
  });

  it('sends a new record under an id of its own, and keeps it under the same one', async () => {
    let sent = '';
    const made = await write<{ id: string }>('POST', '/api/data/tasks', { title: 'a' }, (to) => {
      sent = to;
      return noAnswer();
    });
    const id = sent.split('?id=')[1];
    expect(made).toEqual({ id, title: 'a' });
    expect(keep).toHaveBeenCalledWith({
      collection: 'tasks',
      id,
      operation: 'create',
      data: { title: 'a' },
      mayHaveLanded: true,
    });
  });

  it('keeps nothing the engine answered, a refusal included', async () => {
    const refusal = new Error('422');
    await expect(
      write('PATCH', '/api/data/tasks/1', { title: 'a' }, async () => {
        throw refusal;
      }),
    ).rejects.toBe(refusal);
    expect(await write('DELETE', '/api/data/tasks/1', undefined, async () => 'gone')).toBe('gone');
    expect(keep).not.toHaveBeenCalled();
  });

  it('leaves to the engine what no queue can carry', async () => {
    for (const [method, path, body] of [
      ['POST', '/api/data/tasks/bulk', { records: [] }],
      ['PATCH', '/api/data/tasks/1', { title: 'a', expect: { title: 'b' } }],
      ['POST', '/api/data/remote', { title: 'a' }],
      ['POST', '/ext/crm/actions/close', { id: '1' }],
    ] as const)
      await expect(write(method, path, body, noAnswer)).rejects.toBeInstanceOf(TypeError);
    expect(keep).not.toHaveBeenCalled();
  });

  it('writes over a kept record go after it, not past it', async () => {
    await write('PATCH', '/api/data/tasks/1', { title: 'a' }, noAnswer);
    const send = vi.fn(async () => 'sent');
    await write('PATCH', '/api/data/tasks/1', { note: 'b' }, send);
    expect(send).not.toHaveBeenCalled();
    expect(queue[0]!.data).toEqual({ title: 'a', note: 'b' });
  });

  it('shows what waits over what the engine said last', async () => {
    queue = [
      { collection: 'tasks', id: '9', operation: 'create', data: { title: 'new' }, stopped: false },
      { collection: 'tasks', id: '1', operation: 'update', data: { owner: 'x' }, stopped: false },
      { collection: 'tasks', id: '2', operation: 'delete', data: {}, stopped: false },
    ];
    await readWaiting();
    const answer = async () => ({
      records: [{ id: '1', title: 'one', owner: 'y', owner_expanded: { name: 'Y' } }, { id: '2' }],
      pagination: { total: 2 },
    });
    expect(await read('/api/data/tasks?page=1&limit=25', answer)).toEqual({
      records: [
        { id: '9', title: 'new' },
        { id: '1', title: 'one', owner: 'x' },
      ],
      pagination: { total: 2 },
    });
    // Whether the new one matches a search is the engine's to say.
    const found = await read('/api/data/tasks?search=one', answer);
    expect(found.records.map((r) => r.id)).toEqual(['1']);
    // The engine does not have it: nobody is asked.
    expect(await read('/api/data/tasks/9', noAnswer)).toEqual({ id: '9', title: 'new' });
  });

  it('asks before what waits is lost', async () => {
    const ask = vi.fn(() => false);
    expect(await mayLose(ask)).toBe(true);
    expect(ask).not.toHaveBeenCalled();
    queue = [{ collection: 'tasks', id: '2', operation: 'delete', data: {}, stopped: false }];
    expect(await mayLose(ask)).toBe(false);
    expect(ask).toHaveBeenCalledWith(1);
  });
});
