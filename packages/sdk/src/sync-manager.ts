import type { ZveltioClient } from './client.js';
import type { ZveltioRealtime } from './realtime.js';
import { LocalStore, type LocalRecord, type SyncQueueItem } from './local-store.js';
import { generateUUID } from './utils.js';
import { ZveltioApiError } from './errors.js';

/** Local-store meta key holding `/api/sync/pull` positions, per table. */
const PULL_CURSORS = 'sync_pull_cursors';
/** How long a pull trusts that the user's access to the rows held is unchanged. */
const HELD_CHECK_MS = 3_600_000;
/** Past this many rows to fetch, a new pull from nothing is cheaper. */
const MAX_FETCH = 1000;

/** What `/api/sync/held` answers per group: the xor of the ids' last 12 hex digits. */
export function heldGroups(ids: Iterable<string>): Map<string, bigint> {
  const groups = new Map<string, bigint>();
  for (const id of ids) {
    const g = id.slice(0, 2);
    groups.set(g, (groups.get(g) ?? 0n) ^ BigInt(`0x${id.slice(-12).padEnd(12, '0')}`));
  }
  return groups;
}

/** The most operations `/api/sync/push` takes in one request. */
const MAX_PUSH = 500;
/** Columns the engine writes; a create alone may name its `tenant_id`. */
const ENGINE_COLUMNS = new Set([
  'id',
  'created_at',
  'updated_at',
  'created_by',
  'updated_by',
  'tenant_id',
  'search_vector',
  'search_text',
]);

/** One record's waiting operations, sent as one. */
interface PushOp {
  ops: SyncQueueItem[];
  collection: string;
  recordId: string;
  operation: SyncQueueItem['operation'];
  payload: Record<string, unknown>;
}

interface PushResult {
  recordId: string;
  status: 'ok' | 'conflict' | 'error';
  serverVersion?: number;
  error?: string;
}

/** Not an answer to the write itself: the connection, the session or the server's load. */
function isTransient(err: unknown): boolean {
  if (!(err instanceof ZveltioApiError)) return true;
  return [401, 408, 429, 502, 503, 504].includes(err.status);
}

/**
 * One record's operations as one: its fields as the last write left them. A
 * record created and edited offline is one create, so an edit also corrects a
 * create the server refused. What follows a delete waits for it to land.
 */
function asOne(ops: SyncQueueItem[]): PushOp {
  const del = ops.findIndex((o) => o.operation === 'delete');
  const now = del < 0 ? ops : ops.slice(0, del + 1);
  const operation = del >= 0 ? 'delete' : now[0]!.operation;
  const all: Record<string, unknown> = Object.assign({}, ...now.map((o) => o.payload));
  const payload = Object.fromEntries(
    Object.entries(all).filter(
      ([k]) => !ENGINE_COLUMNS.has(k) || (k === 'tenant_id' && operation === 'create'),
    ),
  );
  return {
    ops: now,
    collection: now[0]!.collection,
    recordId: now[0]!.recordId,
    operation,
    payload: operation === 'delete' ? {} : payload,
  };
}

/** What waits to be sent for one record, its edits taken together. */
export interface WaitingWrite {
  collection: string;
  id: string;
  operation: 'create' | 'update' | 'delete';
  /** The fields to send; empty for a delete. */
  data: Record<string, unknown>;
  /** The server's last refusal, when it refused it. */
  error?: string;
  /** Refused `maxRetries` times: it waits for an edit, `retry()` or `discard()`. */
  stopped: boolean;
}

export interface SyncManagerConfig {
  /** Sync interval in ms (default: 5000) */
  syncInterval?: number;
  /**
   * How many times the server may refuse a write before it is left alone until
   * the record is edited again (default: 5). Being offline counts for nothing.
   */
  maxRetries?: number;
  /** Wait after a refusal, in ms, doubled at each further one (default: 1000) */
  backoffBase?: number;
  /** The record to keep when the server already holds one with its id (default: the server's) */
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  onConflict?: (local: any, server: any) => any;
  /**
   * The rows to hold of a collection, by its name, in the shape of `list()`'s
   * `filter`; without one, every row the user may read. A row that stops matching
   * leaves the local store at the next pull. A changed filter pulls the
   * collection again from nothing.
   */
  filters?: Record<string, Record<string, unknown>>;
}

export class SyncManager {
  private store: LocalStore;
  private client: ZveltioClient;
  private realtime: ZveltioRealtime | null = null;
  private config: Required<SyncManagerConfig>;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private isOnline: boolean = true;
  private isSyncing: boolean = false;
  /** Asked to sync while syncing: once more when it ends. */
  private syncAgain = false;
  /**
   * Collections an API key's client has read whole since it was last offline.
   * It has no `/api/sync/pull`, and reading every page at each interval is not
   * a sync.
   */
  private readWhole = new Set<string>();
  /** Whether this pull dropped rows to start a collection again. */
  private emptied = false;
  /** Set by `stop()`; `start()` checks it after every await it makes. */
  private stopped = false;
  /**
   * Bumped by `clearLocalData()`. A pull or realtime read that started before it
   * checks it after its fetch and writes nothing: the rows are the last user's.
   */
  private generation = 0;
  /** When each collection's rows were last compared with what the user may read. */
  private heldChecked = new Map<string, number>();
  private readonly onOnline = () => {
    this.isOnline = true;
    this.heldChecked.clear();
    this.readWhole.clear();
    this.syncNow(); // Sync immediately on reconnect
  };
  private readonly onOffline = () => {
    this.isOnline = false;
  };
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  private listeners: Map<string, Set<(records: any[]) => void>> = new Map();

  constructor(client: ZveltioClient, config: SyncManagerConfig = {}) {
    this.store = new LocalStore();
    this.client = client;
    this.config = {
      syncInterval: config.syncInterval ?? 5000,
      maxRetries: config.maxRetries ?? 5,
      backoffBase: config.backoffBase ?? 1000,
      onConflict: config.onConflict ?? ((_local, server) => server),
      filters: config.filters ?? {},
    };
  }

  async start(realtimeUrl?: string): Promise<void> {
    this.stopped = false;
    await this.store.open();
    // A caller that unmounts before `start()` settles calls `stop()` first — a
    // React effect cleanup, and StrictMode runs one on every mount in
    // development. Arming the timer and socket after that leaked both forever.
    if (this.stopped) return this.store.close();

    // Online/offline detection
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.onOnline);
      window.addEventListener('offline', this.onOffline);
      this.isOnline = navigator.onLine;
    }

    // Realtime: receives push updates from server
    if (realtimeUrl) {
      const { ZveltioRealtime } = await import('./realtime.js');
      if (this.stopped) return;
      this.realtime = new ZveltioRealtime(realtimeUrl, { tenant: this.client.tenant });
      this.realtime.connect();
      // Subscriptions are per-collection via collection()
    }

    // Periodic sync
    this.syncTimer = setInterval(() => this.syncNow(), this.config.syncInterval);

    // Not awaited: what the device holds can be read while a write waits on the network.
    void this.syncNow();
  }

  /**
   * Returns a local-first collection proxy:
   * - list/get reads LOCAL (instant)
   * - create/update/delete writes LOCAL + queues sync
   * - subscribe receives realtime updates
   */
  collection(name: string) {
    return {
      /** List records — reads LOCAL instantly */
      list: async () => {
        const records = await this.store.list(name);
        return records.map((r) => ({
          id: r.id,
          ...r.data,
          _syncStatus: r._syncStatus,
        }));
      },

      /** Get one record — reads LOCAL instantly */
      get: async (id: string) => {
        const record = await this.store.get(name, id);
        if (!record) return null;
        return {
          id: record.id,
          ...record.data,
          _syncStatus: record._syncStatus,
        };
      },

      /** Create — writes LOCAL + queues sync */
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      create: async (data: Record<string, any>) => {
        const id = data.id || generateUUID();
        const record = await this.store.put(name, id, data);
        this.notifyListeners(name);
        this.syncNow(); // Trigger sync immediately (non-blocking)
        return {
          id: record.id,
          ...record.data,
          _syncStatus: record._syncStatus,
        };
      },

      /** Update — writes LOCAL + queues sync */
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      update: async (id: string, data: Record<string, any>) => {
        const existing = await this.store.get(name, id);
        const merged = { ...(existing?.data || {}), ...data };
        // A row this device never pulled exists on the server all the same.
        const record = await this.store.put(name, id, merged, 'update');
        this.notifyListeners(name);
        this.syncNow();
        return {
          id: record.id,
          ...record.data,
          _syncStatus: record._syncStatus,
        };
      },

      /** Delete — soft delete LOCAL + queues sync */
      delete: async (id: string) => {
        await this.store.delete(name, id);
        this.notifyListeners(name);
        this.syncNow();
      },

      /** Subscribe la changes (realtime + local writes) */
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      subscribe: (callback: (records: any[]) => void) => {
        if (!this.listeners.has(name)) this.listeners.set(name, new Set());
        this.listeners.get(name)!.add(callback);
        // What the server holds already, now rather than at the next interval.
        if (this.syncTimer) void this.syncNow();

        // Subscribe to realtime server push
        let unsubRealtime: (() => void) | undefined;
        if (this.realtime) {
          unsubRealtime = this.realtime.subscribe(name, async (event) => {
            // Apply update from server to local store. The event names its
            // record (`id`) and may carry no `data`; the record is read through
            // the data API either way.
            const id = event.id;
            if (event.type !== 'event' || !id) return;
            if (event.event === 'insert' || event.event === 'update') {
              const gen = this.generation;
              try {
                const serverRecord = await this.client.collection(name).get(id);
                if (gen !== this.generation) return;
                await this.store.applyServerUpdate(name, id, serverRecord, Date.now());
                this.notifyListeners(name);
              } catch {
                /* offline or error — ignore, periodic sync will resolve */
              }
            } else if (event.event === 'delete') {
              await this.store.applyServerDelete(name, id);
              this.notifyListeners(name);
            }
          });
        }

        // Emit current state immediately
        this.store.list(name).then((records) => {
          callback(
            records.map((r) => ({
              id: r.id,
              ...r.data,
              _syncStatus: r._syncStatus,
            })),
          );
        });

        // Return unsubscribe function
        return () => {
          this.listeners.get(name)?.delete(callback);
          unsubRealtime?.();
        };
      },

      /** Get pending conflicts for UI resolution */
      getConflicts: async () => {
        return this.store.getConflicts(name);
      },

      /** Resolve a conflict manually */
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      resolveConflict: async (id: string, resolvedData: Record<string, any>) => {
        await this.store.resolveConflict(name, id, resolvedData);
        this.notifyListeners(name);
        this.syncNow();
      },
    };
  }

  /**
   * Send what waits, then, once started, bring what changed on the server in the
   * collections somebody subscribes to. Sent first: the files saved offline, then the writes, through
   * `POST /api/sync/push`, which keeps the ids given here and answers each
   * write on its own. It takes sessions only: an API key's writes are refused.
   */
  async syncNow(): Promise<void> {
    if (!this.isOnline) return;
    if (this.isSyncing) {
      this.syncAgain = true;
      return;
    }
    this.isSyncing = true;
    const gen = this.generation;
    try {
      await this.uploadBlobs(gen);
      // Again while something lands: a batch is capped, a write can follow a
      // delete of the same record, and one can be made during the push.
      while (gen === this.generation && (await this.pushBatch()));
      if (this.syncTimer && gen === this.generation) await this.pullSubscribed();
    } catch (err) {
      // `stop()` closed the store under it: what waits goes at the next start.
      if (!this.stopped) throw err;
    } finally {
      this.isSyncing = false;
    }
    if (this.syncAgain) {
      this.syncAgain = false;
      if (!this.stopped) await this.syncNow();
    }
  }

  private async pullSubscribed(): Promise<void> {
    const names = [...this.listeners]
      .filter(([name, callbacks]) => callbacks.size > 0 && !this.readWhole.has(name))
      .map(([name]) => name);
    if (names.length === 0) return;
    try {
      await this.pullNamed(names, 200, true);
    } catch (err) {
      // No answer now: the next interval asks again. A refusal is said, since
      // nobody awaits a background pull.
      if (this.stopped) throw err;
      if (!isTransient(err)) console.warn('[sync] pull refused:', (err as Error).message);
    }
  }

  private async uploadBlobs(gen: number): Promise<void> {
    for (const item of await this.store.getPendingBlobs()) {
      if ((item.attempts ?? 0) >= this.config.maxRetries) continue;
      // Saved before the record that names it: that record is still being written.
      if (!(await this.store.get(item.collection, item.recordId))) continue;
      if (gen !== this.generation) return;
      const name = item.blob instanceof File ? item.blob.name : item.id;
      const file = new File([item.blob], name, { type: item.blob.type });
      try {
        const { file: up } = await this.client.storage.upload(file);
        // What a `file` field holds: the file by id, never its address, which expires.
        const value = { id: up.id, name, size: file.size, type: file.type };
        await this.store.replaceBlob(item, value);
        await this.notifyListeners(item.collection);
      } catch (err) {
        if (isTransient(err)) return;
        await this.store.markBlobFailed(item, (err as Error).message);
      }
    }
  }

  /** What waits, one write for each record, the oldest first. */
  private async queued(): Promise<PushOp[]> {
    const byRecord = new Map<string, SyncQueueItem[]>();
    for (const op of await this.store.getPendingOps()) {
      const key = `${op.collection}\0${op.recordId}`;
      byRecord.set(key, [...(byRecord.get(key) ?? []), op]);
    }
    return [...byRecord.values()].map(asOne);
  }

  /** One `/api/sync/push`; whether anything landed and more may be waiting. */
  private async pushBatch(): Promise<boolean> {
    const blobs = new Set((await this.store.getPendingBlobs()).map((b) => b.id));
    const batch = new Map<string, PushOp>();
    for (const one of await this.queued()) {
      // The answer names a write by its record id alone.
      if (batch.has(one.recordId) || batch.size >= MAX_PUSH) continue;
      // The newest one's count: an edit made after a refusal is sent at once.
      const { attempts, lastAttemptAt = 0 } = one.ops.at(-1)!;
      if (attempts >= this.config.maxRetries) continue;
      if (attempts && Date.now() < lastAttemptAt + this.config.backoffBase * 2 ** (attempts - 1)) {
        continue;
      }
      // Its file is not on the server yet.
      if (Object.values(one.payload).some((v) => typeof v === 'string' && blobs.has(v))) continue;
      batch.set(one.recordId, one);
    }
    if (batch.size === 0) return false;

    for (const { operation, ops } of batch.values()) {
      if (operation === 'create') await this.store.markSent(ops[0]!.id);
    }
    let landed = false;
    const touched = new Set<string>();
    const answers = await this.send([...batch.values()]);
    if (!answers) return false;
    for (const res of answers) {
      const op = batch.get(res.recordId);
      if (!op) continue;
      if (await this.settle(op, res)) landed = true;
      touched.add(op.collection);
    }
    for (const name of touched) await this.notifyListeners(name);
    return landed;
  }

  /** The server's answers; null when it gave none and the writes keep waiting. */
  private async send(ops: PushOp[]): Promise<PushResult[] | null> {
    try {
      const operations = ops.map(({ collection, recordId, operation, payload }) => ({
        collection,
        recordId,
        operation,
        payload,
      }));
      return (await this.client.post<{ results: PushResult[] }>('/api/sync/push', { operations }))
        .results;
    } catch (err) {
      if (err instanceof ZveltioApiError && err.status === 413 && ops.length > 1) {
        const half = Math.ceil(ops.length / 2);
        const first = await this.send(ops.slice(0, half));
        return first && [...first, ...((await this.send(ops.slice(half))) ?? [])];
      }
      if (isTransient(err)) return null;
      // Refused as a whole (an API key, a body too large): each write says why.
      const error = (err as Error).message;
      return ops.map((o) => ({ recordId: o.recordId, status: 'error', error }));
    }
  }

  /** Record the server's answer to one write; whether it is done with. */
  private async settle(op: PushOp, res: PushResult): Promise<boolean> {
    const { collection, recordId } = op;
    const fail = async (error: string) => {
      for (const o of op.ops) await this.store.markFailed(o.id, error);
      return false;
    };
    const done = async (version: number) => {
      for (const o of op.ops) await this.store.markSynced(o.id, collection, recordId, version);
      return true;
    };
    if (res.status === 'error') return fail(res.error ?? 'Unknown error');
    // A delete that met no row has nothing left to do.
    if (res.status === 'ok' || op.operation === 'delete') {
      return done(res.serverVersion ?? Date.now());
    }

    // The create landed before and its answer was lost: the rest is an update.
    if (op.operation === 'create' && op.ops[0]!.sentAt) {
      await this.store.markCreated(op.ops[0]!.id);
      return true;
    }

    // The id of a create is taken, or an update found no row.
    let server: Record<string, unknown>;
    try {
      server = await this.client.collection(collection).get(recordId);
    } catch (err) {
      if (isTransient(err)) return false;
      return fail('conflict: the record is gone, or not yours to change');
    }
    const local: LocalRecord | undefined = await this.store.get(collection, recordId);
    const kept = local && this.config.onConflict(local.data, server);
    await done(Date.now());
    if (kept) await this.store.resolveConflict(collection, recordId, kept, server);
    return true;
  }

  private async notifyListeners(collection: string): Promise<void> {
    const callbacks = this.listeners.get(collection);
    if (!callbacks?.size) return;

    const records = await this.store.list(collection);
    const mapped = records.map((r) => ({
      id: r.id,
      ...r.data,
      _syncStatus: r._syncStatus,
    }));
    callbacks.forEach((cb) => {
      try {
        cb(mapped);
      } catch {
        /* ignore callback errors */
      }
    });
  }

  /**
   * Open the local store without starting background sync.
   *
   * `start()` opens the store, attaches online/offline listeners, connects
   * realtime and installs a periodic timer. A caller driving `pull()` and
   * `push()` explicitly — the `OfflineProvider` contract in `offline/` — wants
   * the store and none of the rest, and a timer firing `syncNow()` underneath it
   * makes "how many operations did that push send" unanswerable.
   */
  async open(): Promise<void> {
    await this.store.open();
  }

  /**
   * Pull rows for the named collections from the server into the local store.
   *
   * There was no way to do this. Records reached the local store only through
   * realtime events, one at a time, which means a client that was offline while
   * a row was created never learns it exists: it missed the event and nothing
   * ever asks the server what it has. `syncNow()` is push-only despite the name.
   *
   * Reads `POST /api/sync/pull`, which returns what changed since the cursors
   * kept in the local store, deletes included. Paging `list()` instead — what
   * this did before — never removed anything: a row deleted on the server
   * stayed in every local store that had pulled it.
   *
   * A collection pulled for the first time, or one the server answers with
   * `resync`, loses its synced local rows before the page is applied; local
   * edits not yet pushed stay. `/api/sync` takes sessions only, so a client
   * authenticated by an API key (403) falls back to paging `list()`, without
   * deletes.
   *
   * A row can enter or leave what the user may read without changing (a row
   * rule, a role, a share), and then no change says so. So the first pull of a
   * collection by this manager, the first after the connection returns and one an hour compare
   * the rows held with those the user reads now (ADR 0084): a row they lost
   * goes, unless it holds an edit not yet pushed, and one they gained comes.
   */
  async pull(collections: string[], pageSize = 200): Promise<number> {
    return this.pullNamed(collections, pageSize, false);
  }

  /**
   * `afterPush`: the writes waiting now were made while this sync ran, and go
   * out next. Their rows are left as the user has them: the push changes them on
   * the server, so the pull after it brings them.
   */
  private async pullNamed(
    collections: string[],
    pageSize: number,
    afterPush: boolean,
  ): Promise<number> {
    const gen = this.generation;
    let applied = 0;
    // The server takes at most 20 collections per pull.
    for (let i = 0; i < collections.length; i += 20) {
      const names = collections.slice(i, i + 20);
      const before = applied;
      this.emptied = false;
      try {
        applied += await this.pullChanges(names, gen, afterPush);
        for (const name of names) applied += await this.checkHeld(name, gen);
      } catch (err) {
        if (!(err instanceof ZveltioApiError && err.status === 403)) throw err;
        applied += await this.pullPages(names, pageSize, gen);
        for (const name of names) this.readWhole.add(name);
      }
      if (gen !== this.generation) return applied;
      // At every interval, so only when there is something to tell.
      if (applied > before || this.emptied) {
        for (const name of names) await this.notifyListeners(name);
      }
    }
    return applied;
  }

  private async pullChanges(names: string[], gen: number, afterPush = false): Promise<number> {
    const byTable = new Map(names.map((n) => [n.startsWith('zvd_') ? n : `zvd_${n}`, n]));
    const cursors = (await this.store.getMeta<Record<string, string>>(PULL_CURSORS)) ?? {};
    // Emptied once the server has answered: no answer must not cost the rows held.
    let restarted = [...byTable].filter(([table]) => !cursors[table]).map(([, name]) => name);
    const filters = Object.fromEntries(
      [...byTable].flatMap(([table, name]) => {
        const filter = this.config.filters[name];
        return filter ? [[table, filter] as const] : [];
      }),
    );
    let applied = 0;
    for (;;) {
      const res = await this.client.post<{
        changes: Array<{
          collection: string;
          id: string;
          data: Record<string, unknown> | null;
          operation: 'upsert' | 'delete';
        }>;
        hasMore: boolean;
        cursors?: Record<string, string>;
        resync?: Record<string, boolean>;
      }>('/api/sync/pull', { collections: [...byTable.keys()], cursors, filters });
      if (gen !== this.generation) return applied;
      for (const [table, flag] of Object.entries(res.resync ?? {})) {
        const name = byTable.get(table);
        if (flag && name && !restarted.includes(name)) restarted.push(name);
      }
      for (const name of restarted) await this.fromNothing(name);
      restarted = [];
      const waiting = new Set(
        afterPush
          ? (await this.store.getPendingOps())
              .filter((o) => o.attempts === 0)
              .map((o) => `${o.collection}\0${o.recordId}`)
          : [],
      );
      for (const ch of res.changes) {
        // Checked before every write: a clear can land between two of them.
        if (gen !== this.generation) return applied;
        const name = byTable.get(ch.collection) ?? ch.collection;
        if (waiting.has(`${name}\0${ch.id}`)) continue;
        if (ch.operation === 'delete') await this.store.applyServerDelete(name, ch.id);
        else await this.store.applyServerUpdate(name, ch.id, ch.data ?? {}, Date.now());
        applied++;
      }
      // Saved only after the page is applied: a pull cut short resumes here.
      Object.assign(cursors, res.cursors);
      if (gen !== this.generation) return applied;
      await this.store.setMeta(PULL_CURSORS, cursors);
      if (!res.hasMore) return applied;
    }
  }

  /** Compare the rows held of `name` with those the user reads now; how many changed. */
  private async checkHeld(name: string, gen: number): Promise<number> {
    if (Date.now() - (this.heldChecked.get(name) ?? Number.NEGATIVE_INFINITY) < HELD_CHECK_MS) {
      return 0;
    }
    // Read before the server is asked: a row that arrives in between is not one it left out.
    const { all, known } = await this.store.heldIds(name);
    const ask = (groups?: string[]) =>
      this.client.post<{ groups?: Record<string, number>; ids?: string[]; resync?: boolean }>(
        '/api/sync/held',
        { collection: name, filter: this.config.filters[name], ...(groups ? { groups } : {}) },
      );
    // The pull itself is done. Cut off or refused, the comparison is tried again
    // at the next pull; too costly to compare, only after the interval.
    const failed = (err: unknown) => {
      if (!(err instanceof ZveltioApiError || err instanceof TypeError)) throw err;
      if (err instanceof ZveltioApiError && err.code === 'held_too_costly') {
        this.heldChecked.set(name, Date.now());
      }
    };
    const live = new Set<string>();
    let differ: string[];
    try {
      const answer = await ask();
      if (answer.resync) return await this.restart(name, gen);
      const theirs = new Map(
        Object.entries(answer.groups ?? {}).map(([g, x]) => [g, BigInt(x)] as const),
      );
      const mine = heldGroups(known);
      differ = [...new Set([...mine.keys(), ...theirs.keys()])].filter(
        (g) => mine.get(g) !== theirs.get(g),
      );
      for (let i = 0; i < differ.length; i += 32) {
        for (const id of (await ask(differ.slice(i, i + 32))).ids ?? []) live.add(id);
      }
    } catch (err) {
      failed(err);
      return 0;
    }
    if (gen !== this.generation) return 0;
    const compared = new Set(differ);
    const lost = known.filter((id) => compared.has(id.slice(0, 2)) && !live.has(id));
    const gained = [...live].filter((id) => !all.has(id));
    if (gained.length > MAX_FETCH) return this.restart(name, gen);

    let changed = await this.store.dropSyncedIds(name, lost);
    for (let i = 0; i < gained.length; i += 100) {
      const ids = gained.slice(i, i + 100);
      let records: Record<string, unknown>[];
      try {
        ({ records } = await this.client
          .collection(name)
          .list({ filter: { id: { in: ids } }, limit: ids.length }));
      } catch (err) {
        failed(err);
        return changed;
      }
      for (const row of records) {
        if (gen !== this.generation) return changed;
        await this.store.applyServerUpdate(name, String(row.id), row, Date.now());
        changed++;
      }
    }
    this.heldChecked.set(name, Date.now());
    return changed;
  }

  /** Pull `name` again from nothing, as after a `resync`. */
  private async restart(name: string, gen: number): Promise<number> {
    if (gen !== this.generation) return 0;
    const cursors = (await this.store.getMeta<Record<string, string>>(PULL_CURSORS)) ?? {};
    delete cursors[name.startsWith('zvd_') ? name : `zvd_${name}`];
    await this.store.setMeta(PULL_CURSORS, cursors);
    return this.pullChanges([name], gen);
  }

  /** The pull that follows sends every row the user reads: there is nothing to compare. */
  private async fromNothing(name: string): Promise<void> {
    if ((await this.store.dropSynced(name)) > 0) this.emptied = true;
    this.heldChecked.set(name, Date.now());
  }

  /** Pages through `list()`; stops on the first page that comes back short. */
  private async pullPages(collections: string[], pageSize: number, gen: number): Promise<number> {
    let applied = 0;
    for (const name of collections) {
      for (let page = 1; ; page++) {
        const result = await this.client
          .collection(name)
          .list({ page, limit: pageSize, filter: this.config.filters[name] });
        const rows = result?.records ?? [];
        for (const row of rows) {
          if (gen !== this.generation) return applied;
          const id = (row as { id?: string }).id;
          if (!id) continue;
          // `Date.now()` as the server version: the collections API does not
          // return a version column, and the local store only compares versions
          // to decide whether an incoming row is newer than one it already has.
          // A server row arriving now IS newer than anything already local.
          await this.store.applyServerUpdate(name, id, row as Record<string, unknown>, Date.now());
          applied++;
        }
        if (rows.length < pageSize) break;
      }
    }
    return applied;
  }

  /**
   * Queue one write that could not be sent, for an application that reads from
   * the server and not from the local store. `data` is what the write changes.
   * `mayHaveLanded`: a create was sent under this id and its answer was lost, so
   * an id that is taken is its own and not a conflict.
   */
  async keep(
    write: Pick<WaitingWrite, 'collection' | 'id' | 'operation'> & {
      data?: Record<string, unknown>;
      mayHaveLanded?: boolean;
    },
  ): Promise<void> {
    const { collection, id, operation, data = {} } = write;
    // A copy the server confirmed says nothing about the row now: compared with
    // it, a field put back to its older value would not be sent.
    await this.store.dropSyncedIds(collection, [id]);
    if (operation === 'delete') await this.store.delete(collection, id);
    else {
      const held = await this.store.get(collection, id);
      await this.store.put(collection, id, { ...held?.data, ...data }, operation);
    }
    if (operation === 'create' && write.mayHaveLanded) {
      const op = (await this.store.getPendingOps()).find(
        (o) => o.collection === collection && o.recordId === id,
      );
      if (op) await this.store.markSent(op.id);
    }
    await this.notifyListeners(collection);
    void this.syncNow();
  }

  /** What waits to be sent, one entry for each record, the oldest first. */
  async waiting(): Promise<WaitingWrite[]> {
    return (await this.queued()).map(({ ops, collection, recordId, operation, payload }) => {
      const { attempts, error } = ops.at(-1)!;
      return {
        collection,
        id: recordId,
        operation,
        data: payload,
        ...(error ? { error } : {}),
        stopped: attempts >= this.config.maxRetries,
      };
    });
  }

  /** Send a refused write again now. */
  async retry(collection: string, id: string): Promise<void> {
    await this.store.retry(collection, id);
    await this.syncNow();
  }

  /** Give up what waits for a record: it stays as the server has it. */
  async discard(collection: string, id: string): Promise<void> {
    await this.store.applyServerDelete(collection, id);
    await this.notifyListeners(collection);
  }

  /** Status: pending operations count, conflicts count */
  async getStatus(): Promise<{
    pending: number;
    conflicts: number;
    isOnline: boolean;
  }> {
    const pending = await this.store.getPendingOps();
    const conflicts = await this.store.getConflicts();
    return {
      pending: pending.length,
      conflicts: conflicts.length,
      isOnline: this.isOnline,
    };
  }

  /**
   * Delete everything the local store holds — records, pending writes, blobs,
   * pull positions — so the next user of this browser neither sees this user's
   * data nor sends this user's queued writes under their own session. Call it
   * after sign-out (a sync started then is refused and stores nothing); call
   * `syncNow()` before sign-out to push what is pending, which is lost otherwise.
   */
  async clearLocalData(): Promise<void> {
    this.generation++;
    this.heldChecked.clear();
    this.readWhole.clear();
    // ponytail: polls the in-flight sync; a stored promise if it ever matters.
    while (this.isSyncing) await new Promise((r) => setTimeout(r, 50));
    await this.store.clear();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.syncTimer = null;
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.onOnline);
      window.removeEventListener('offline', this.onOffline);
    }
    this.realtime?.disconnect();
    this.realtime = null;
    await this.store.close();
  }
}
