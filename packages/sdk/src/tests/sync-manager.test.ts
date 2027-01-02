import './setup';
import { describe, it, expect, afterEach } from 'bun:test';
import { heldGroups, SyncManager } from '../sync-manager.js';
import { LocalStore } from '../local-store.js';
import type { ZveltioClient } from '../client.js';
import { ZveltioApiError } from '../errors.js';

/**
 * A client whose `get` answers the server's copy of a record — the only call the
 * realtime handler makes.
 */
function fakeClient(): ZveltioClient {
  return {
    collection: () => ({ get: async (id: string) => ({ id, title: 'from server' }) }),
  } as unknown as ZveltioClient;
}

/** Stands in for `ZveltioRealtime`; `push` delivers a frame as the socket would. */
function fakeRealtime() {
  let handler: ((msg: unknown) => unknown) | undefined;
  return {
    subscribe: (_collection: string, cb: (msg: unknown) => unknown) => {
      handler = cb;
      return () => {};
    },
    disconnect: () => {},
    push: async (msg: unknown) => handler?.(msg),
  };
}

let sync: SyncManager | undefined;
afterEach(async () => {
  await sync?.stop();
  sync = undefined;
});

describe('SyncManager — realtime frames as the engine sends them', () => {
  // The frame shape is `broadcastEvent` in packages/engine/src/routes/ws.ts:
  // `id` always, `data` only when the engine sends it (ADR 0036 decision 3).
  // The handler used to wait for `record.created` / `record_id`, names the
  // socket never sends, so no server push ever reached the local store.
  it('applies an insert and drops a delete without queueing one back', async () => {
    sync = new SyncManager(fakeClient(), { syncInterval: 60_000 });
    await sync.start();
    const store = (sync as unknown as { store: LocalStore }).store;
    await store.clear();
    const rt = fakeRealtime();
    (sync as unknown as { realtime: unknown }).realtime = rt;

    let latest: Array<{ id: string }> = [];
    sync.collection('posts').subscribe((records) => {
      latest = records;
    });

    // No `data`: the manager reads the record by `id`.
    await rt.push({ type: 'event', collection: 'posts', event: 'insert', id: 'p1' });
    expect((await store.get('posts', 'p1'))?.data).toMatchObject({ title: 'from server' });
    expect(latest.map((r) => r.id)).toEqual(['p1']);

    await rt.push({
      type: 'event',
      collection: 'posts',
      event: 'delete',
      id: 'p1',
      data: { id: 'p1' },
    });
    expect(await store.get('posts', 'p1')).toBeUndefined();
    // A queued delete here would send the server's own deletion back to it.
    expect(await store.getPendingOps()).toEqual([]);
  });
});

describe('SyncManager — stop() before start() settles', () => {
  // A React effect cleanup (and StrictMode, on every mount in development) calls
  // `stop()` while `start()` is still awaiting the store. `start()` then armed
  // the sync interval anyway, and nothing was left to clear it.
  it('leaves no timer armed', async () => {
    sync = new SyncManager(fakeClient(), { syncInterval: 60_000 });
    const starting = sync.start();
    await sync.stop();
    await starting;
    expect((sync as unknown as { syncTimer: unknown }).syncTimer).toBeNull();
  });
});

describe('SyncManager — a start on a network that does not answer', () => {
  it('shows what the device holds while a write waits to be sent', async () => {
    const before = new LocalStore();
    await before.open();
    await before.clear();
    await before.put('posts', 'p1', { title: 'offline' });
    await before.close();
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let asked = false;
    const client = {
      post: async () => {
        asked = true;
        await held;
        return { results: [], changes: [], cursors: {}, hasMore: false };
      },
    } as unknown as ZveltioClient;
    sync = new SyncManager(client, { syncInterval: 60_000 });
    await sync.start();
    expect((await sync.collection('posts').list()).map((r) => r.id)).toEqual(['p1']);
    for (let i = 0; i < 50 && !asked; i++) await Bun.sleep(5);
    expect(asked).toBe(true);
    release();
    await sync.clearLocalData();
  });
});

describe('SyncManager — clearLocalData', () => {
  // The next user of the browser must neither see this user's records nor send
  // this user's queued writes under their own session.
  it('drops records and pending writes, open or not', async () => {
    sync = new SyncManager(fakeClient(), { syncInterval: 60_000 });
    await sync.start();
    const store = (sync as unknown as { store: LocalStore }).store;
    await sync.collection('posts').create({ title: 'mine' });
    expect(await store.getPendingOps()).not.toEqual([]);
    await sync.clearLocalData();
    expect(await store.list('posts')).toEqual([]);
    expect(await store.getPendingOps()).toEqual([]);
  });

  it('clears a store this manager never opened', async () => {
    const other = new LocalStore();
    await other.open();
    await other.put('posts', 'p9', { title: 'left behind' });
    await other.close();
    sync = new SyncManager(fakeClient(), { syncInterval: 60_000 });
    await sync.clearLocalData();
    await other.open();
    expect(await other.list('posts')).toEqual([]);
    expect(await other.getPendingOps()).toEqual([]);
    await other.close();
  });
});

describe('SyncManager — clearLocalData during a fetch', () => {
  // A pull or realtime read still waiting on the server when the user signed
  // out wrote that user's rows into the cleared store for the next user.
  it('drops what a pull or realtime read fetched before the clear', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const client = {
      collection: () => ({
        get: async (id: string) => {
          await held;
          return { id, title: 'previous user' };
        },
      }),
      post: async () => {
        await held;
        return {
          changes: [
            { collection: 'zvd_posts', id: 'p2', data: { title: 'x' }, operation: 'upsert' },
          ],
          hasMore: false,
          cursors: { zvd_posts: 'c1' },
        };
      },
    } as unknown as ZveltioClient;
    sync = new SyncManager(client, { syncInterval: 60_000 });
    await sync.open();
    const store = (sync as unknown as { store: LocalStore }).store;
    await store.clear();
    const rt = fakeRealtime();
    (sync as unknown as { realtime: unknown }).realtime = rt;
    sync.collection('posts').subscribe(() => {});

    const pushing = rt.push({ type: 'event', collection: 'posts', event: 'insert', id: 'p1' });
    const pulling = sync.pull(['posts']);
    await sync.clearLocalData();
    release();
    await Promise.all([pushing, pulling]);
    expect(await store.list('posts')).toEqual([]);
    expect(await store.getMeta('sync_pull_cursors')).toBeUndefined();
  });
});

describe('SyncManager — paged pull reads the list the engine sends', () => {
  // A client the sync routes refuse (an API key, 403) pages `list()` instead.
  // That path read `result.data`, which `GET /api/data/:collection` has never
  // sent — it answers `{ records, pagination }` — so it applied nothing.
  it('applies the records of each page', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith('/api/sync/pull')) {
        return Response.json({ status: 403, title: 'Forbidden' }, { status: 403 });
      }
      const page = Number(new URL(url).searchParams.get('page'));
      const records = page === 1 ? [{ id: 'p1' }, { id: 'p2' }] : [{ id: 'p3' }];
      return Response.json({ records, pagination: { total: 3, page, limit: 2, pages: 2 } });
    }) as typeof fetch;
    try {
      const { ZveltioClient } = await import('../client.js');
      sync = new SyncManager(new ZveltioClient({ baseUrl: 'http://engine.test' }), {
        syncInterval: 60_000,
      });
      await sync.start();
      const store = (sync as unknown as { store: LocalStore }).store;
      await store.clear();
      expect(await sync.pull(['posts'], 2)).toBe(3);
      expect((await store.list('posts')).map((r) => r.id).sort()).toEqual(['p1', 'p2', 'p3']);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('SyncManager — rows the user lost or gained without a change', () => {
  const uuid = (n: number, group = '7f') =>
    `${group}000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

  /** An engine that sends a change once, and says what is readable now. */
  function engine(rows: string[]) {
    const state = {
      readable: new Set(rows),
      asked: [] as unknown[],
      resync: false,
      down: false,
      costly: false,
      listDown: false,
    };
    let sent = false;
    const client = {
      collection: () => ({
        list: async ({ filter }: { filter: { id: { in: string[] } } }) => {
          if (state.listDown) throw new TypeError('fetch failed');
          return {
            records: filter.id.in
              .filter((id) => state.readable.has(id))
              .map((id) => ({ id, by: 'list' })),
          };
        },
        update: async () => ({}),
      }),
      post: async (path: string, body: { groups?: string[]; cursors?: Record<string, string> }) => {
        if (path === '/api/sync/pull') {
          const fresh = !sent || !body.cursors?.zvd_posts;
          sent = true;
          return {
            changes: fresh
              ? [...state.readable].map((id) => ({
                  collection: 'zvd_posts',
                  id,
                  data: { id, by: 'pull' },
                  operation: 'upsert',
                }))
              : [],
            hasMore: false,
            cursors: { zvd_posts: 'c1' },
          };
        }
        state.asked.push(body.groups ?? 'all');
        if (state.down) throw new TypeError('fetch failed');
        if (state.costly) {
          throw new ZveltioApiError({
            type: 'about:blank',
            title: 'Unprocessable',
            status: 422,
            code: 'held_too_costly',
          });
        }
        if (state.resync) return { resync: true };
        const ids = [...state.readable];
        if (body.groups) return { ids: ids.filter((id) => body.groups!.includes(id.slice(0, 2))) };
        return {
          groups: Object.fromEntries([...heldGroups(ids)].map(([g, x]) => [g, Number(x)])),
        };
      },
    } as unknown as ZveltioClient;
    return { state, client };
  }

  async function started(client: ZveltioClient) {
    sync = new SyncManager(client, { syncInterval: 60_000 });
    await sync.open();
    const store = (sync as unknown as { store: LocalStore }).store;
    await store.clear();
    await sync.pull(['posts']);
    const recheck = async () => {
      (sync as unknown as { heldChecked: Map<string, number> }).heldChecked.clear();
      return sync!.pull(['posts']);
    };
    const held = async () => (await store.list('posts')).map((r) => r.id).sort();
    return { store, recheck, held };
  }

  it('drops what was lost and fetches what was gained, asking only the groups that differ', async () => {
    const { state, client } = engine([uuid(1), uuid(2), uuid(3, 'a0')]);
    const { recheck, held } = await started(client);
    // A pull from nothing has just sent every readable row.
    expect(state.asked).toEqual([]);
    state.readable.delete(uuid(2));
    state.readable.add(uuid(4, 'b1'));
    expect(await sync!.pull(['posts'])).toBe(0);
    expect(await recheck()).toBe(2);
    expect(state.asked).toEqual(['all', ['7f', 'b1']]);
    expect(await held()).toEqual([uuid(1), uuid(3, 'a0'), uuid(4, 'b1')]);
    // Within the hour it does not ask again.
    await sync!.pull(['posts']);
    expect(state.asked).toHaveLength(2);
    // Alike: one question.
    await recheck();
    expect(state.asked).toHaveLength(3);
  });

  it('drops everything once nothing is readable, but not an edit still to push', async () => {
    const { state, client } = engine([uuid(1), uuid(2)]);
    const { store, recheck, held } = await started(client);
    await store.put('posts', uuid(1), { title: 'edited offline' });
    await store.put('posts', uuid(9), { title: 'made offline' });
    state.readable.clear();
    await recheck();
    expect(await held()).toEqual([uuid(1), uuid(9)]);
    expect(await store.getPendingOps()).toHaveLength(2);
  });

  it('keeps its rows when the question fails, and asks again', async () => {
    const { state, client } = engine([uuid(1)]);
    const { recheck, held } = await started(client);
    state.readable.clear();
    state.down = true;
    await recheck();
    expect(await held()).toEqual([uuid(1)]);
    state.down = false;
    await sync!.pull(['posts']);
    expect(await held()).toEqual([]);
  });

  it('waits the hour after a comparison refused as too costly', async () => {
    const { state, client } = engine([uuid(1)]);
    const { recheck, held } = await started(client);
    state.readable.clear();
    state.costly = true;
    await recheck();
    await sync!.pull(['posts']);
    expect(state.asked).toEqual(['all']);
    expect(await held()).toEqual([uuid(1)]);
  });

  it('finishes the pull when fetching the gained rows fails, and fetches them at the next', async () => {
    const { state, client } = engine([uuid(1)]);
    const { recheck, held } = await started(client);
    state.readable.delete(uuid(1));
    state.readable.add(uuid(2));
    state.listDown = true;
    expect(await recheck()).toBe(1);
    expect(await held()).toEqual([]);
    state.listDown = false;
    expect(await sync!.pull(['posts'])).toBe(1);
    expect(await held()).toEqual([uuid(2)]);
  });

  it('pulls again from nothing when the server cannot compare', async () => {
    const { state, client } = engine([uuid(1), uuid(2)]);
    const { recheck, held } = await started(client);
    state.readable.delete(uuid(2));
    state.resync = true;
    await recheck();
    expect(await held()).toEqual([uuid(1)]);
    expect(state.asked).toEqual(['all']);
  });
});

describe('SyncManager — the rows to hold of a collection', () => {
  it('sends the filter with every question, and only for its collection', async () => {
    const asked: Array<[string, unknown]> = [];
    const client = {
      post: async (path: string, body: { filters?: unknown; filter?: unknown }) => {
        asked.push([path, body.filters ?? body.filter]);
        return path === '/api/sync/held'
          ? { groups: {} }
          : { changes: [], hasMore: false, cursors: { zvd_posts: 'c1', zvd_tags: 'c2' } };
      },
    } as unknown as ZveltioClient;
    const filter = { status: 'open' };
    sync = new SyncManager(client, { syncInterval: 60_000, filters: { posts: filter } });
    await sync.open();
    await (sync as unknown as { store: LocalStore }).store.clear();
    await sync.pull(['posts', 'tags']);
    (sync as unknown as { heldChecked: Map<string, number> }).heldChecked.clear();
    await sync.pull(['posts', 'tags']);
    expect(asked).toEqual([
      ['/api/sync/pull', { zvd_posts: filter }],
      ['/api/sync/pull', { zvd_posts: filter }],
      ['/api/sync/held', filter],
      ['/api/sync/held', undefined],
    ]);
  });
});

describe('SyncManager — writes kept for an application that reads from the server', () => {
  type Op = { recordId: string; operation: string; payload: Record<string, unknown> };
  /** An engine that answers each push with `answer`, or not at all. */
  async function started(answer: (op: Op) => { status: string; error?: string } | null) {
    const pushed: Op[] = [];
    const client = {
      post: async (_path: string, body: { operations: Op[] }) => {
        pushed.push(...body.operations);
        return {
          results: body.operations.map((op) => {
            const res = answer(op);
            if (!res) throw new TypeError('Failed to fetch');
            return { recordId: op.recordId, ...res };
          }),
        };
      },
    } as unknown as ZveltioClient;
    sync = new SyncManager(client, { syncInterval: 60_000, maxRetries: 1 });
    await sync.start();
    await sync.clearLocalData();
    return { sync, pushed };
  }

  it('says what waits, one entry for a record, and sends it once there is an answer', async () => {
    let online = false;
    const { sync, pushed } = await started(() => (online ? { status: 'ok' } : null));
    await sync.keep({ collection: 'tasks', id: 'a', operation: 'create', data: { title: '1' } });
    await sync.keep({ collection: 'tasks', id: 'a', operation: 'update', data: { note: 'n' } });
    await sync.keep({ collection: 'tasks', id: 'b', operation: 'delete' });
    expect(await sync.waiting()).toEqual([
      {
        collection: 'tasks',
        id: 'a',
        operation: 'create',
        data: { title: '1', note: 'n' },
        stopped: false,
      },
      { collection: 'tasks', id: 'b', operation: 'delete', data: {}, stopped: false },
    ]);
    online = true;
    pushed.length = 0;
    await sync.syncNow();
    while ((await sync.waiting()).length > 0) await Bun.sleep(5);
    expect(pushed.map((o) => [o.recordId, o.operation])).toEqual([
      ['a', 'create'],
      ['b', 'delete'],
    ]);
  });

  it('sends a field put back to what it was when this device last wrote it', async () => {
    const { sync, pushed } = await started(() => ({ status: 'ok' }));
    const set = async (title: string) => {
      await sync.keep({ collection: 'tasks', id: 'a', operation: 'update', data: { title } });
      while ((await sync.waiting()).length > 0) await Bun.sleep(5);
    };
    await set('B');
    // Changed to C elsewhere since.
    await set('B');
    expect(pushed.map((o) => o.payload)).toEqual([{ title: 'B' }, { title: 'B' }]);
  });

  it('a create that may have landed is no conflict with itself', async () => {
    const { sync, pushed } = await started((op) => ({
      status: op.operation === 'create' ? 'conflict' : 'ok',
    }));
    await sync.keep({
      collection: 'tasks',
      id: 'a',
      operation: 'create',
      data: { title: '1' },
      mayHaveLanded: true,
    });
    while ((await sync.waiting()).length > 0) await Bun.sleep(5);
    expect(pushed.map((o) => o.operation)).toEqual(['create', 'update']);
  });

  it('keeps a refused write with its reason, until it is sent again or given up', async () => {
    let refuse = true;
    const { sync } = await started(() =>
      refuse ? { status: 'error', error: 'title is required' } : { status: 'ok' },
    );
    for (const id of ['a', 'b'])
      await sync.keep({ collection: 'tasks', id, operation: 'update', data: { title: '' } });
    while (!(await sync.waiting()).every((w) => w.stopped)) await Bun.sleep(5);
    expect((await sync.waiting()).map((w) => w.error)).toEqual([
      'title is required',
      'title is required',
    ]);
    await sync.discard('tasks', 'b');
    expect((await sync.waiting()).map((w) => w.id)).toEqual(['a']);
    refuse = false;
    await sync.retry('tasks', 'a');
    while ((await sync.waiting()).length > 0) await Bun.sleep(5);
  });
});
