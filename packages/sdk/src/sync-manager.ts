import type { ZveltioClient } from './client.js';
import type { ZveltioRealtime } from './realtime.js';
import { LocalStore } from './local-store.js';
import { mergeLWW, fromDocument } from './crdt.js';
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

export type CRDTConflictResolution = 'lww' | 'custom';

export interface SyncManagerConfig {
  /** Sync interval in ms (default: 5000) */
  syncInterval?: number;
  /** Max retry attempts per operation (default: 5) */
  maxRetries?: number;
  /** Exponential backoff base in ms (default: 1000) */
  backoffBase?: number;
  /** Callback for conflicts (default: server-wins) */
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  onConflict?: (local: any, server: any) => any;
  /** CRDT conflict resolution strategy: 'lww' (field-level LWW merge) or 'custom' (onConflict cb). Default: 'lww' */
  conflictResolution?: CRDTConflictResolution;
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
      conflictResolution: config.conflictResolution ?? 'lww',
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
      this.realtime = new ZveltioRealtime(realtimeUrl);
      this.realtime.connect();
      // Subscriptions are per-collection via collection()
    }

    // Periodic sync
    this.syncTimer = setInterval(() => this.syncNow(), this.config.syncInterval);

    // Initial sync
    await this.syncNow();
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
        const record = await this.store.put(name, id, merged);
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

  /** Force sync now (non-blocking) */
  async syncNow(): Promise<void> {
    if (!this.isOnline || this.isSyncing) return;
    this.isSyncing = true;

    try {
      // Step 1: Upload offline blobs BEFORE syncing records
      const pendingBlobs = await this.store.getPendingBlobs();
      for (const blobItem of pendingBlobs) {
        try {
          const file = new File([blobItem.blob], `offline_${blobItem.id}`, {
            type: blobItem.blob.type,
          });
          // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
          const result = (await this.client.storage.upload(file)) as any;
          const url: string = result?.url || result?.publicUrl || result?.path || '';
          if (!url) continue; // Upload returned without URL — skip

          // Replace local_blob_* reference with real URL in record
          const record = await this.store.get(blobItem.collection, blobItem.recordId);
          if (record && record.data[blobItem.field] === blobItem.id) {
            await this.store.put(blobItem.collection, blobItem.recordId, {
              ...record.data,
              [blobItem.field]: url,
            });
          }

          await this.store.deleteBlob(blobItem.id);
        } catch {
          // Offline or upload error — skip, retry at next sync cycle
        }
      }

      const pending = await this.store.getPendingOps();

      for (const op of pending) {
        if (op.attempts >= this.config.maxRetries) continue; // Skip exhausted operations

        try {
          const serverVersion = Date.now();

          // Attach CRDT doc to payload if available
          const localRecord = await this.store.get(op.collection, op.recordId);
          const crdtPayload = localRecord?._crdtDoc
            ? { ...op.payload, __crdt: localRecord._crdtDoc }
            : op.payload;

          switch (op.operation) {
            case 'create':
              await this.client
                .collection(op.collection)
                .create({ id: op.recordId, ...crdtPayload });
              break;
            case 'update':
              await this.client.collection(op.collection).update(op.recordId, crdtPayload);
              break;
            case 'delete':
              await this.client.collection(op.collection).delete(op.recordId);
              break;
          }

          await this.store.markSynced(op.id, op.collection, op.recordId, serverVersion);
          this.notifyListeners(op.collection);
          // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
        } catch (err: any) {
          // Conflict from server (409) — apply conflict resolution
          if (err.message?.includes('409')) {
            try {
              const serverRecord = await this.client.collection(op.collection).get(op.recordId);
              const localRecord = await this.store.get(op.collection, op.recordId);
              // CRDT LWW merge if both sides have CRDT docs and strategy is 'lww'
              if (
                this.config.conflictResolution === 'lww' &&
                localRecord?._crdtDoc &&
                // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
                (serverRecord as any).__crdt
              ) {
                // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
                const merged = mergeLWW(localRecord._crdtDoc, (serverRecord as any).__crdt);
                await this.store.resolveConflict(op.collection, op.recordId, fromDocument(merged));
              } else {
                const resolved = this.config.onConflict(localRecord?.data, serverRecord);
                await this.store.resolveConflict(op.collection, op.recordId, resolved);
              }
              // The operation the server just rejected stayed in the queue with
              // its original payload and its attempt count untouched, so the next
              // tick sent the same payload, took the same 409 and resolved the
              // same conflict again — every `syncInterval`, with no end. Count
              // the attempt so `maxRetries` retires it; the resolved row is
              // queued by `resolveConflict` as its own operation.
              await this.store.markFailed(op.id, 'rejected with 409 — resolved locally');
            } catch {
              /* fallback: server wins — ignore error */
            }
          } else {
            // Exponential backoff
            await this.store.markFailed(op.id, err.message || 'Unknown error');
          }
        }
      }
    } finally {
      this.isSyncing = false;
    }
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
    const gen = this.generation;
    let applied = 0;
    // The server takes at most 20 collections per pull.
    for (let i = 0; i < collections.length; i += 20) {
      const names = collections.slice(i, i + 20);
      try {
        applied += await this.pullChanges(names, gen);
        for (const name of names) applied += await this.checkHeld(name, gen);
      } catch (err) {
        if (!(err instanceof ZveltioApiError && err.status === 403)) throw err;
        applied += await this.pullPages(names, pageSize, gen);
      }
      if (gen !== this.generation) return applied;
      for (const name of names) await this.notifyListeners(name);
    }
    return applied;
  }

  private async pullChanges(names: string[], gen: number): Promise<number> {
    const byTable = new Map(names.map((n) => [n.startsWith('zvd_') ? n : `zvd_${n}`, n]));
    const cursors = (await this.store.getMeta<Record<string, string>>(PULL_CURSORS)) ?? {};
    for (const [table, name] of byTable) {
      if (!cursors[table]) await this.fromNothing(name);
    }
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
      for (const [table, flag] of Object.entries(res.resync ?? {})) {
        const name = byTable.get(table);
        if (flag && name) await this.fromNothing(name);
      }
      for (const ch of res.changes) {
        // Checked before every write: a clear can land between two of them.
        if (gen !== this.generation) return applied;
        const name = byTable.get(ch.collection) ?? ch.collection;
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
    await this.store.dropSynced(name);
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
