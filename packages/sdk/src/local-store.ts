import { openDB, type IDBPDatabase } from 'idb';
import { LamportClock, mergeLWW, toDocument, fromDocument, type LWWDocument } from './crdt.js';
import { generateUUID } from './utils.js';

export interface LocalRecord {
  id: string;
  collection: string;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  data: Record<string, any>;
  _localVersion: number; // Incremented on every local write
  _serverVersion: number; // Confirmed version from server
  _syncStatus: 'synced' | 'pending' | 'conflict';
  _updatedAt: number; // timestamp ms
  _deletedAt?: number; // soft delete for sync
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  _conflictData?: Record<string, any>; // server data at conflict time, for UI resolution
  _crdtDoc?: LWWDocument; // CRDT field-level version vector (optional)
}

export interface SyncQueueItem {
  id: string; // auto-generated
  collection: string;
  recordId: string;
  operation: 'create' | 'update' | 'delete';
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  payload: Record<string, any>;
  attempts: number;
  createdAt: number;
  lastAttemptAt?: number;
  error?: string;
  /** A create sent and not answered: it may have landed. */
  sentAt?: number;
}

export interface OfflineBlob {
  id: string; // 'local_blob_<UUID>'
  blob: Blob;
  collection: string;
  recordId: string;
  field: string; // the field in the record that references the blob
  createdAt: number;
  /** Uploads the server refused, and its last answer; a lost connection counts for nothing. */
  attempts?: number;
  error?: string;
}

/** What `next` changes in `prev`: the fields a write sends, so it overwrites no others. */
function changedFields(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(next).filter(([k, v]) => JSON.stringify(prev[k]) !== JSON.stringify(v)),
  );
}

let queued = 0;
/**
 * A queue key that sorts in the order of writing. The queue is read by
 * `createdAt`, and two writes of one millisecond are told apart by this alone.
 */
const queueId = () =>
  `${Date.now()}-${String(queued++).padStart(9, '0')}-${Math.random().toString(36).slice(2)}`;

const DB_NAME = 'zveltio_local';
const DB_VERSION = 3; // v3: CRDT Lamport clock in meta store

export class LocalStore {
  private db: IDBPDatabase | null = null;
  private clock: LamportClock | null = null;

  async open(): Promise<void> {
    this.db = await openDB(DB_NAME, DB_VERSION, {
      upgrade(db: IDBPDatabase, oldVersion: number) {
        if (oldVersion < 1) {
          // Store for local data (mirror of server collections)
          const store = db.createObjectStore('records', {
            keyPath: ['collection', 'id'],
          });
          store.createIndex('by-collection', 'collection');
          store.createIndex('by-sync-status', '_syncStatus');
          store.createIndex('by-updated', '_updatedAt');

          // Sync queue (pending operations)
          const queue = db.createObjectStore('sync_queue', { keyPath: 'id' });
          queue.createIndex('by-collection', 'collection');
          queue.createIndex('by-created', 'createdAt');

          // Metadata per collection (last sync timestamp, etc.)
          db.createObjectStore('meta', { keyPath: 'key' });
        }

        if (oldVersion < 2) {
          // Blobs saved offline — upload on first reconnect
          db.createObjectStore('offline_blobs', { keyPath: 'id' });
        }
        // v3: no new stores — Lamport clock stored as key in existing 'meta' store
      },
    });

    // Initialize CRDT Lamport clock (persisted in meta store)
    let clientId = (await this.db.get('meta', 'crdt_client_id'))?.value as string | undefined;
    if (!clientId) {
      clientId = generateUUID();
      await this.db.put('meta', { key: 'crdt_client_id', value: clientId });
    }
    const storedLamport = ((await this.db.get('meta', 'crdt_lamport'))?.value as number) ?? 0;
    this.clock = new LamportClock(clientId, storedLamport);
  }

  private async persistLamport(): Promise<void> {
    if (!this.db || !this.clock) return;
    await this.db.put('meta', { key: 'crdt_lamport', value: this.clock.current });
  }

  /**
   * Write a local record and queue what it changes: the whole of a new record,
   * the fields that differ of one already held. `absent`: what a record this
   * store does not hold is, new or one only the server has.
   */
  async put(
    collection: string,
    id: string,
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    data: Record<string, any>,
    absent: 'create' | 'update' = 'create',
  ): Promise<LocalRecord> {
    if (!this.db) throw new Error('LocalStore not opened');

    const held = (await this.db.get('records', [collection, id])) as LocalRecord | undefined;
    const existing = held?._deletedAt ? undefined : held;
    const payload = existing ? changedFields(existing.data, data) : data;
    if (existing && Object.keys(payload).length === 0) return existing;

    const lamport = this.clock ? this.clock.tick() : Date.now();
    const clientId = this.clock?.id ?? 'unknown';
    const crdtDoc = toDocument(data, lamport, clientId);

    const record: LocalRecord = {
      id,
      collection,
      data,
      _localVersion: (held?._localVersion || 0) + 1,
      _serverVersion: held?._serverVersion || 0,
      _syncStatus: 'pending',
      _updatedAt: Date.now(),
      _crdtDoc: crdtDoc,
    };

    const tx = this.db.transaction(['records', 'sync_queue'], 'readwrite');

    // 1. Write local record
    await tx.objectStore('records').put(record);

    // 2. Add to sync queue
    const queueItem: SyncQueueItem = {
      id: queueId(),
      collection,
      recordId: id,
      operation: held ? (existing ? 'update' : 'create') : absent,
      payload,
      attempts: 0,
      createdAt: Date.now(),
    };
    await tx.objectStore('sync_queue').add(queueItem);

    await tx.done;
    await this.persistLamport();
    return record;
  }

  /** Read a local record (instant, no network) */
  async get(collection: string, id: string): Promise<LocalRecord | undefined> {
    if (!this.db) throw new Error('LocalStore not opened');
    const record = (await this.db.get('records', [collection, id])) as LocalRecord | undefined;
    if (record?._deletedAt) return undefined; // Soft-deleted
    return record;
  }

  /** List records from a collection (local) */
  async list(collection: string): Promise<LocalRecord[]> {
    if (!this.db) throw new Error('LocalStore not opened');
    const all = (await this.db.getAllFromIndex(
      'records',
      'by-collection',
      collection,
    )) as LocalRecord[];
    return all.filter((r) => !r._deletedAt);
  }

  /** Soft delete local and add to sync queue */
  async delete(collection: string, id: string): Promise<void> {
    if (!this.db) throw new Error('LocalStore not opened');

    const tx = this.db.transaction(['records', 'sync_queue', 'offline_blobs'], 'readwrite');
    await this.dropBlobs(tx.objectStore('offline_blobs'), collection, id);

    const existing = (await tx.objectStore('records').get([collection, id])) as
      | LocalRecord
      | undefined;
    if (existing) {
      existing._deletedAt = Date.now();
      existing._syncStatus = 'pending';
      await tx.objectStore('records').put(existing);
    }

    const queueItem: SyncQueueItem = {
      id: queueId(),
      collection,
      recordId: id,
      operation: 'delete',
      payload: {},
      attempts: 0,
      createdAt: Date.now(),
    };
    await tx.objectStore('sync_queue').add(queueItem);

    await tx.done;
  }

  /** Returns all pending operations from sync queue */
  async getPendingOps(): Promise<SyncQueueItem[]> {
    if (!this.db) throw new Error('LocalStore not opened');
    return this.db.getAllFromIndex('sync_queue', 'by-created') as Promise<SyncQueueItem[]>;
  }

  /**
   * Mark an operation as completed. The record is `synced` once no other
   * operation of it waits; a deleted one then leaves the store.
   */
  async markSynced(
    queueItemId: string,
    collection: string,
    recordId: string,
    serverVersion: number,
  ): Promise<void> {
    if (!this.db) throw new Error('LocalStore not opened');

    const tx = this.db.transaction(['records', 'sync_queue'], 'readwrite');

    // Remove from queue
    await tx.objectStore('sync_queue').delete(queueItemId);

    const waits = (
      (await tx
        .objectStore('sync_queue')
        .index('by-collection')
        .getAll(collection)) as SyncQueueItem[]
    ).some((o) => o.recordId === recordId);
    const records = tx.objectStore('records');
    const record = (await records.get([collection, recordId])) as LocalRecord | undefined;
    if (record?._deletedAt && !waits) {
      await records.delete([collection, recordId]);
    } else if (record) {
      record._serverVersion = serverVersion;
      if (!waits) {
        record._syncStatus = 'synced';
        record._conflictData = undefined;
      }
      await records.put(record);
    }

    await tx.done;
  }

  /** A create goes out: until it is answered, it may have landed. */
  async markSent(queueItemId: string): Promise<void> {
    if (!this.db) throw new Error('LocalStore not opened');
    const item = (await this.db.get('sync_queue', queueItemId)) as SyncQueueItem | undefined;
    if (item) await this.db.put('sync_queue', { ...item, sentAt: Date.now() });
  }

  /** The create had landed: what waits of the record changes the row it made. */
  async markCreated(queueItemId: string): Promise<void> {
    if (!this.db) throw new Error('LocalStore not opened');
    const item = (await this.db.get('sync_queue', queueItemId)) as SyncQueueItem | undefined;
    if (item) await this.db.put('sync_queue', { ...item, operation: 'update', sentAt: undefined });
  }

  /** Mark an operation as failed (increment attempts, save error) */
  async markFailed(queueItemId: string, error: string): Promise<void> {
    if (!this.db) throw new Error('LocalStore not opened');
    const item = (await this.db.get('sync_queue', queueItemId)) as SyncQueueItem | undefined;
    if (item) {
      item.attempts += 1;
      item.lastAttemptAt = Date.now();
      item.error = error;
      item.sentAt = undefined;
      await this.db.put('sync_queue', item);
    }
  }

  /** Forget the refusals of what waits for a record, so that it is sent again. */
  async retry(collection: string, recordId: string): Promise<void> {
    if (!this.db) throw new Error('LocalStore not opened');
    const tx = this.db.transaction('sync_queue', 'readwrite');
    for (const op of (await tx.store
      .index('by-collection')
      .getAll(collection)) as SyncQueueItem[]) {
      if (op.recordId !== recordId) continue;
      await tx.store.put({ ...op, attempts: 0, lastAttemptAt: undefined, error: undefined });
    }
    await tx.done;
  }

  /** Apply data from server (via WebSocket or pull) */
  async applyServerUpdate(
    collection: string,
    id: string,
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    data: Record<string, any>,
    serverVersion: number,
  ): Promise<void> {
    if (!this.db) throw new Error('LocalStore not opened');

    const existing = (await this.db.get('records', [collection, id])) as LocalRecord | undefined;

    // Conflict detection: local has changes not yet confirmed by server.
    //
    // `_syncStatus` is the signal that survives contact with the SyncManager.
    // The version comparison alone does not: `syncNow()` and `pull()` both pass
    // `Date.now()` as the server version, because the collections API returns no
    // version column — so after the first ACK `_serverVersion` is an epoch
    // millisecond count while `_localVersion` is still a small counter, and
    // `2 > 1790144009198` is false forever. Every local edit made after that
    // first sync was overwritten in silence: status `synced`, no `_conflictData`,
    // nothing in `getConflicts()`. The unit tests missed it because they hand
    // this method versions on the same scale as the counter (1, 2, 3, 5).
    //
    // The version comparison is kept as a second signal: it still catches the
    // race where an ACK for an earlier operation marks the record synced while a
    // later one is queued.
    if (
      existing &&
      (existing._syncStatus !== 'synced' || existing._localVersion > existing._serverVersion)
    ) {
      // CRDT field-level merge if both sides have CRDT docs
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      if (existing._crdtDoc && (data as any).__crdt) {
        // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
        const remoteCrdtDoc = (data as any).__crdt as LWWDocument;
        const merged = mergeLWW(existing._crdtDoc, remoteCrdtDoc);
        const mergedData = fromDocument(merged);
        if (this.clock) {
          this.clock.update(Math.max(...Object.values(merged).map((f) => f.lamport)));
          await this.persistLamport();
        }
        existing.data = mergedData;
        existing._crdtDoc = merged;
        existing._serverVersion = serverVersion;
        existing._syncStatus = 'synced'; // CRDT merge resolved without conflict
        await this.db.put('records', existing);
        return;
      }
      // No CRDT doc — mark as conflict for manual resolution
      existing._conflictData = data;
      existing._serverVersion = serverVersion;
      existing._syncStatus = 'conflict';
      await this.db.put('records', existing);
      return;
    }

    const record: LocalRecord = {
      id,
      collection,
      data,
      _localVersion: existing?._localVersion || 0,
      _serverVersion: serverVersion,
      _syncStatus: 'synced',
      _updatedAt: Date.now(),
      // Carried over: rebuilding the record from scratch dropped the CRDT
      // document, so the next merge had nothing on the local side to merge with
      // and fell through to the manual-conflict branch.
      ...(existing?._crdtDoc ? { _crdtDoc: existing._crdtDoc } : {}),
    };

    await this.db.put('records', record);
  }

  /**
   * The server deleted a record: drop the local copy WITHOUT queueing a delete.
   * `delete()` would queue one, echoing the server's own deletion back at it.
   * What waited to be sent of it goes too: there is no row left to take it.
   */
  async applyServerDelete(collection: string, id: string): Promise<void> {
    if (!this.db) throw new Error('LocalStore not opened');
    const tx = this.db.transaction(['records', 'sync_queue', 'offline_blobs'], 'readwrite');
    await tx.objectStore('records').delete([collection, id]);
    const queue = tx.objectStore('sync_queue');
    for (const op of (await queue.index('by-collection').getAll(collection)) as SyncQueueItem[]) {
      if (op.recordId === id) await queue.delete(op.id);
    }
    await this.dropBlobs(tx.objectStore('offline_blobs'), collection, id);
    await tx.done;
  }

  /** Forget the files saved offline for a record that is going. */
  private async dropBlobs(
    blobs: {
      getAll(): Promise<OfflineBlob[]>;
      delete(id: string): Promise<void>;
    },
    collection: string,
    recordId: string,
  ): Promise<void> {
    for (const b of await blobs.getAll()) {
      if (b.collection === collection && b.recordId === recordId) await blobs.delete(b.id);
    }
  }

  /**
   * Drop every copy the server confirmed, keeping local edits not yet pushed
   * (`pending`) and unresolved `conflict`s. For a pull that restarts a
   * collection from nothing: a synced row it does not send again is gone. How many
   * went.
   */
  async dropSynced(collection: string): Promise<number> {
    if (!this.db) throw new Error('LocalStore not opened');
    let dropped = 0;
    const tx = this.db.transaction('records', 'readwrite');
    for (const r of (await tx.store.index('by-collection').getAll(collection)) as LocalRecord[]) {
      if (r._syncStatus !== 'synced') continue;
      await tx.store.delete([collection, r.id]);
      dropped++;
    }
    await tx.done;
    return dropped;
  }

  /**
   * The ids held of a collection: every one, and those the server has sent or
   * confirmed (`known`), a copy with an edit still to push included.
   */
  async heldIds(collection: string): Promise<{ all: Set<string>; known: string[] }> {
    if (!this.db) throw new Error('LocalStore not opened');
    const rows = (await this.db.getAllFromIndex(
      'records',
      'by-collection',
      collection,
    )) as LocalRecord[];
    return {
      all: new Set(rows.map((r) => r.id)),
      known: rows.filter((r) => r._serverVersion > 0).map((r) => r.id),
    };
  }

  /** Drop those of `ids` that hold nothing but the server's copy; how many went. */
  async dropSyncedIds(collection: string, ids: string[]): Promise<number> {
    if (!this.db) throw new Error('LocalStore not opened');
    const tx = this.db.transaction('records', 'readwrite');
    let dropped = 0;
    for (const id of ids) {
      const r = (await tx.store.get([collection, id])) as LocalRecord | undefined;
      if (r?._syncStatus !== 'synced') continue;
      await tx.store.delete([collection, id]);
      dropped++;
    }
    await tx.done;
    return dropped;
  }

  async getMeta<T>(key: string): Promise<T | undefined> {
    if (!this.db) throw new Error('LocalStore not opened');
    return (await this.db.get('meta', key))?.value as T | undefined;
  }

  async setMeta(key: string, value: unknown): Promise<void> {
    if (!this.db) throw new Error('LocalStore not opened');
    await this.db.put('meta', { key, value });
  }

  /** Get records with conflicts for UI resolution */
  async getConflicts(collection?: string): Promise<LocalRecord[]> {
    if (!this.db) throw new Error('LocalStore not opened');
    const all = (await this.db.getAllFromIndex(
      'records',
      'by-sync-status',
      'conflict',
    )) as LocalRecord[];
    if (collection) return all.filter((r) => r.collection === collection);
    return all;
  }

  /**
   * Resolve a conflict: `resolvedData` becomes the record. Queued is what it
   * changes in the server's copy (`server`, else the one the conflict was found
   * with), and every field an operation still waiting would write, so a value
   * given up is not sent after all.
   */
  async resolveConflict(
    collection: string,
    id: string,
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    resolvedData: Record<string, any>,
    server?: Record<string, unknown>,
  ): Promise<void> {
    if (!this.db) throw new Error('LocalStore not opened');
    const tx = this.db.transaction(['records', 'sync_queue'], 'readwrite');
    const record = (await tx.objectStore('records').get([collection, id])) as
      | LocalRecord
      | undefined;
    if (!record) return;
    const queue = tx.objectStore('sync_queue');
    const waiting = (
      (await queue.index('by-collection').getAll(collection)) as SyncQueueItem[]
    ).filter((o) => o.recordId === id);

    const payload = changedFields(server ?? record._conflictData ?? record.data, resolvedData);
    for (const key of waiting.flatMap((o) => Object.keys(o.payload))) {
      if (key in resolvedData) payload[key] = resolvedData[key];
    }
    const send = Object.keys(payload).length > 0;

    record.data = resolvedData;
    record._syncStatus = send || waiting.length > 0 ? 'pending' : 'synced';
    record._localVersion += 1;
    record._conflictData = undefined;
    await tx.objectStore('records').put(record);
    if (send) {
      await queue.add({
        id: queueId(),
        collection,
        recordId: id,
        operation: 'update',
        payload,
        attempts: 0,
        createdAt: Date.now(),
      } satisfies SyncQueueItem);
    }
    await tx.done;
  }

  /** Save an offline blob — returns a temporary ID 'local_blob_<UUID>' */
  async saveBlob(blob: Blob, collection: string, recordId: string, field: string): Promise<string> {
    if (!this.db) throw new Error('LocalStore not opened');
    const id = `local_blob_${generateUUID()}`;
    const item: OfflineBlob = {
      id,
      blob,
      collection,
      recordId,
      field,
      createdAt: Date.now(),
    };
    await this.db.put('offline_blobs', item);
    return id;
  }

  /** Returns all pending offline blobs */
  async getPendingBlobs(): Promise<OfflineBlob[]> {
    if (!this.db) throw new Error('LocalStore not opened');
    return this.db.getAll('offline_blobs') as Promise<OfflineBlob[]>;
  }

  /**
   * An offline blob is uploaded: `value` takes its place in the record and in
   * every operation still waiting, and the blob goes.
   */
  async replaceBlob(item: OfflineBlob, value: unknown): Promise<void> {
    if (!this.db) throw new Error('LocalStore not opened');
    const tx = this.db.transaction(['records', 'sync_queue', 'offline_blobs'], 'readwrite');
    const records = tx.objectStore('records');
    const record = (await records.get([item.collection, item.recordId])) as LocalRecord | undefined;
    if (record?.data[item.field] === item.id) {
      record.data[item.field] = value;
      const crdt = record._crdtDoc?.[item.field];
      if (crdt) crdt.value = value;
      await records.put(record);
    }
    const queue = tx.objectStore('sync_queue');
    for (const op of (await queue
      .index('by-collection')
      .getAll(item.collection)) as SyncQueueItem[]) {
      if (op.recordId !== item.recordId || op.payload[item.field] !== item.id) continue;
      op.payload[item.field] = value;
      await queue.put(op);
    }
    await tx.objectStore('offline_blobs').delete(item.id);
    await tx.done;
  }

  /** The server refused an offline blob: count it, and keep why. */
  async markBlobFailed(item: OfflineBlob, error: string): Promise<void> {
    if (!this.db) throw new Error('LocalStore not opened');
    await this.db.put('offline_blobs', { ...item, attempts: (item.attempts ?? 0) + 1, error });
  }

  /** Clear all local data; a closed store is opened for it and closed again. */
  async clear(): Promise<void> {
    if (!this.db) {
      await this.open();
      return this.clear().finally(() => this.close());
    }
    const tx = this.db.transaction(['records', 'sync_queue', 'meta', 'offline_blobs'], 'readwrite');
    await tx.objectStore('records').clear();
    await tx.objectStore('sync_queue').clear();
    await tx.objectStore('meta').clear();
    await tx.objectStore('offline_blobs').clear();
    await tx.done;
  }

  async close(): Promise<void> {
    this.db?.close();
    this.db = null;
  }
}
