/**
 * `SyncManager` against the engine it writes to: what a user does offline has to
 * be in the database after the push. Its own tests hand it a fake engine, and
 * every write it sent was refused by the real one (422 `unknown field "__crdt"`).
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { createZveltioClient, LocalStore, SyncManager } from '@zveltio/sdk';
import type { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import {
  createGodSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const COLL = `hsdk_${Date.now()}`;
const ENGINE = 'http://engine.test';

d('SyncManager writes reach the engine (in-process)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let sync: SyncManager;
  let store: LocalStore;
  /** What stands between the device and the engine. */
  let link: 'up' | 'down' | 'answer lost' = 'up';
  const realFetch = globalThis.fetch;
  const client = createZveltioClient({ baseUrl: ENGINE });
  const rows = () => sync.collection(COLL);
  const onServer = (id: string) => client.collection(COLL).get(id);

  /** Runs `work` with the push it would start at once held back. */
  async function offline<T>(work: () => Promise<T>): Promise<T> {
    const m = sync as unknown as { isOnline: boolean };
    m.isOnline = false;
    try {
      return await work();
    } finally {
      m.isOnline = true;
    }
  }

  /**
   * Pulls until `manager` holds the row as `like`. A pull leaves out what is newer
   * than the oldest open transaction, whoever's it is, so one pull may not bring it.
   */
  async function pulled(manager: SyncManager, id: string, like: object) {
    const held = async () => {
      const row: Record<string, unknown> | null = await manager.collection(COLL).get(id);
      return Object.entries(like).every(([k, v]) => row?.[k] === v);
    };
    for (let i = 0; i < 200 && !(await held()); i++) {
      if (i) await Bun.sleep(50);
      await manager.pull([COLL]);
    }
    expect(await manager.collection(COLL).get(id)).toMatchObject(like);
  }

  beforeAll(async () => {
    // The in-memory IndexedDB the SDK's own tests run on; a path, as it is the SDK's dependency.
    await import(`${import.meta.dir}/../../../../sdk/src/tests/setup.ts`);
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: COLL,
      fields: [
        { name: 'title', type: 'text', required: true, unique: false, indexed: false },
        { name: 'note', type: 'text', required: false, unique: false, indexed: false },
        { name: 'code', type: 'text', required: false, unique: true, indexed: false },
        { name: 'photo', type: 'file', required: false, unique: false, indexed: false },
      ],
    } as never);
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith(ENGINE)) return realFetch(input, init);
      if (link === 'down') throw new TypeError('fetch failed');
      const headers = { ...(init?.headers as Record<string, string>), cookie: god };
      const res = await app.request(url.slice(ENGINE.length), { ...init, headers });
      if (link === 'answer lost') throw new TypeError('fetch failed');
      return res;
    }) as typeof fetch;
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    if (db) await dropTestCollection(db, COLL);
  });
  beforeEach(async () => {
    link = 'up';
    sync = new SyncManager(client, { backoffBase: 0 });
    await sync.clearLocalData();
    await sync.open();
    store = new LocalStore();
    await store.open();
  });
  afterEach(async () => {
    await store.close();
    await sync.stop();
  });

  it('creates, edits and deletes under the id the device gave', async () => {
    const { id } = await offline(() => rows().create({ title: 'made offline' }));
    await sync.syncNow();
    expect(await onServer(id)).toMatchObject({ id, title: 'made offline' });
    expect((await rows().get(id))?._syncStatus).toBe('synced');

    await offline(() => rows().update(id, { title: 'edited' }));
    await sync.syncNow();
    expect(await onServer(id)).toMatchObject({ title: 'edited' });

    await offline(() => rows().delete(id));
    await sync.syncNow();
    await expect(onServer(id)).rejects.toMatchObject({ status: 404 });
    expect(await sync.getStatus()).toMatchObject({ pending: 0, conflicts: 0 });
  });

  it('an edit of a pulled row sends the fields it changed, not the whole row', async () => {
    const made = await client.collection(COLL).create({ title: 'a', note: 'n1' });
    await pulled(sync, made.id, { note: 'n1' });
    await offline(() => rows().update(made.id, { title: 'b' }));
    await client.collection(COLL).update(made.id, { note: 'n2, by someone else' });
    await sync.syncNow();
    expect(await onServer(made.id)).toMatchObject({ title: 'b', note: 'n2, by someone else' });
  });

  it('an edit of a row this device never pulled is an edit, not a create', async () => {
    const made = await client.collection(COLL).create({ title: 'a', note: 'n1' });
    await offline(() => rows().update(made.id, { note: 'n2' }));
    await sync.syncNow();
    expect(await onServer(made.id)).toMatchObject({ title: 'a', note: 'n2' });
    expect(await sync.getStatus()).toMatchObject({ pending: 0, conflicts: 0 });
  });

  it('keeps a write through any time offline', async () => {
    const { id } = await offline(() => rows().create({ title: 'patient' }));
    link = 'down';
    for (let i = 0; i < 8; i++) await sync.syncNow();
    link = 'up';
    await sync.syncNow();
    expect(await onServer(id)).toMatchObject({ title: 'patient' });
  });

  it('a create whose answer was lost keeps the edits made since', async () => {
    const { id } = await offline(() => rows().create({ title: 'first' }));
    link = 'answer lost';
    await sync.syncNow();
    link = 'up';
    await offline(() => rows().update(id, { title: 'second' }));
    await sync.syncNow();
    expect(await onServer(id)).toMatchObject({ title: 'second' });
    expect((await sync.getStatus()).pending).toBe(0);
  });

  it('a refused create is kept with its reason, and an edit corrects it', async () => {
    const { id } = await offline(() => rows().create({ title: 'x', nope: 1 }));
    for (let i = 0; i < 6; i++) await sync.syncNow();
    const [op] = await store.getPendingOps();
    expect(op).toMatchObject({ attempts: 5, operation: 'create' });
    expect(op?.error).toContain('nope');
    await expect(onServer(id)).rejects.toMatchObject({ status: 404 });

    await offline(() => rows().update(id, { nope: undefined }));
    await sync.syncNow();
    expect(await onServer(id)).toMatchObject({ title: 'x' });
  });

  it('an id the server already holds keeps the server row, or what onConflict says', async () => {
    const made = await client.collection(COLL).create({ title: 'theirs', note: 'n' });
    await offline(() => rows().create({ id: made.id, title: 'mine' }));
    await sync.syncNow();
    expect(await rows().get(made.id)).toMatchObject({ title: 'theirs', _syncStatus: 'synced' });

    await sync.clearLocalData();
    (sync as unknown as { config: { onConflict: unknown } }).config.onConflict = (
      local: { title: string },
      server: object,
    ) => ({ ...server, title: local.title });
    await offline(() => rows().create({ id: made.id, title: 'mine' }));
    await sync.syncNow();
    expect(await onServer(made.id)).toMatchObject({ title: 'mine', note: 'n' });
    expect((await sync.getStatus()).pending).toBe(0);
  });

  it('a duplicate refuses its own row, not the others written with it', async () => {
    const [a, b, c] = await offline(async () => [
      await rows().create({ title: 'a', code: 'same' }),
      await rows().create({ title: 'b', code: 'same' }),
      await rows().create({ title: 'c', code: 'other' }),
    ]);
    await sync.syncNow();
    expect(await onServer(a!.id)).toMatchObject({ title: 'a' });
    expect(await onServer(c!.id)).toMatchObject({ title: 'c' });
    expect((await store.getPendingOps()).map((o) => o.recordId)).toEqual([b!.id]);
  });

  it('a started manager brings what the server holds and what changes there', async () => {
    const made = await client.collection(COLL).create({ title: 'before' });
    const started = new SyncManager(client, { backoffBase: 0, syncInterval: 60_000 });
    await started.start();
    let latest: Array<{ id: string; title: string; _syncStatus: string }> = [];
    const unsub = started.collection(COLL).subscribe((records) => {
      latest = records;
    });
    const title = () => latest.find((r) => r.id === made.id)?.title;
    // By itself while nothing else writes; held back by an open transaction, at a later sync.
    const shows = async (want: string) => {
      for (let i = 0; i < 100 && title() !== want; i++) await Bun.sleep(20);
      for (let i = 0; i < 200 && title() !== want; i++) {
        await started.syncNow();
        await Bun.sleep(50);
      }
      expect(title()).toBe(want);
    };
    try {
      await shows('before');
      await client.collection(COLL).update(made.id, { title: 'after' });
      await started.syncNow();
      await shows('after');
      // Typed one after the other: never told as a conflict with oneself.
      const seen = new Set<string>();
      const watch = started.collection(COLL).subscribe((records) => {
        for (const r of records) seen.add(r._syncStatus);
      });
      for (let i = 0; i < 10; i++) {
        await started.collection(COLL).update(made.id, { title: `typed ${i}` });
        await Bun.sleep(5);
      }
      for (let i = 0; i < 100 && (await started.getStatus()).pending > 0; i++) await Bun.sleep(20);
      await started.syncNow();
      watch();
      expect(await onServer(made.id)).toMatchObject({ title: 'typed 9' });
      expect(title()).toBe('typed 9');
      expect([...seen].sort()).toEqual(['pending', 'synced']);
    } finally {
      unsub();
      await started.stop();
    }
  });

  it('a file saved offline is uploaded, and the record holds it by id', async () => {
    const id = crypto.randomUUID();
    await offline(async () => {
      const photo = await store.saveBlob(
        new File(['bytes'], 'site.txt', { type: 'text/plain' }),
        COLL,
        id,
        'photo',
      );
      await rows().create({ id, title: 'with a file', photo });
    });
    await sync.syncNow();
    const row = await onServer(id);
    expect(row.photo).toMatchObject({ name: 'site.txt', size: 5 });
    const { files } = (await client.storage.list()) as { files: Array<{ id: string }> };
    expect(files.map((f) => f.id)).toContain(row.photo.id);
    expect(await rows().get(id)).toMatchObject({ photo: row.photo });
    expect(await store.getPendingBlobs()).toEqual([]);
  });
});
