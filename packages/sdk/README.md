# @zveltio/sdk

TypeScript SDK for Zveltio — HTTP client, Realtime WebSocket, and Local-First offline support.

## Installation

```bash
bun add @zveltio/sdk
```

## Basic Usage

```typescript
import { createZveltioClient } from '@zveltio/sdk';

const client = createZveltioClient({ baseUrl: 'https://api.myapp.com' });

// CRUD
const todos = await client.collection('todos').list();
await client.collection('todos').create({ title: 'Buy milk', done: false });
await client.collection('todos').update('id-123', { done: true });
await client.collection('todos').delete('id-123');
```

## Live TypeScript Types

Get full IntelliSense on every `.collection()` call by pointing the client at a
generated schema map. Two generators exist, and they write different files:

| Generator | What it writes | Use it for |
|-----------|----------------|------------|
| `zveltio generate-types` (CLI, [reference](https://github.com/zveltio-devs/zveltio/blob/master/docs/engine/cli.md#zveltio-generate-types-collection)) | One `<Name>Input` and one `<Name>` interface per collection; no `ZveltioSchema` map | Typing records by hand; `--from schema/` works with no engine |
| `generateTypes()` / `watchSchema()` (this package) | The same `<Name>Input` and `<Name>` interfaces, plus `CollectionName`, `CollectionTypeMap` and `ZveltioSchema` | `createZveltioClient<ZveltioSchema>()` |

**Step 1 — Generate the map** (one-shot or watch mode), with an API key or a
signed-in session that may read `GET /api/collections`:

```typescript
import { generateTypes, watchSchema } from '@zveltio/sdk';

// One-shot
await generateTypes('http://localhost:3000', './src/zveltio-types.d.ts', process.env.ZVELTIO_API_KEY);

// Watch mode: re-generates on every schema change while developing. The key
// needs the explicit scope { collection: '$schema', actions: ['read'] }.
const stop = await watchSchema('http://localhost:3000', './src/zveltio-types.d.ts', {
  apiKey: process.env.ZVELTIO_API_KEY,
});
```

**Step 2 — Import the generated alias:**

```typescript
import type { ZveltioSchema } from './zveltio-types';
```

**Step 3 — Pass it to `createZveltioClient`:**

```typescript
import { createZveltioClient } from '@zveltio/sdk';
import type { ZveltioSchema } from './zveltio-types';

const client = createZveltioClient<ZveltioSchema>({
  baseUrl: 'https://api.myapp.com',
});
```

**Step 4 — Every `.collection()` call is now fully typed:**

```typescript
// TypeScript knows the shape of each record automatically
const { records: products } = await client.collection('products').list();
//           ^-- typed as Products[] (from your generated CollectionTypeMap)

const order = await client.collection('orders').getOne('ord-123');
//    ^-- typed as Orders

// Aggregates obey the same read rules as list(): only the caller's own rows and columns
const { data } = await client
  .collection('orders')
  .aggregate({ fn: ['count', 'sum:total'], groupBy: ['status'] });
// data: [{ group: { status: 'open' }, values: { count: 3, 'sum:total': 120.5 } }, …]

await client.collection('products').create({ name: 'Widget', price: 9.99 });
//   TypeScript will error if you pass unknown fields or the wrong types
```

The file `generateTypes()` writes (`zveltio-types.d.ts`) exports the two
interfaces `zveltio generate-types --from schema/` writes for each collection
(`order_lines` becomes `Order_linesInput` and `Order_lines`; an extension's
field type is `any`), a `CollectionTypeMap` interface and the `ZveltioSchema` alias; `watchSchema()` rewrites it on every
schema change. The CLI's file (`./types/zveltio.d.ts` by default) has no map: to
use its interfaces with the client, write the map yourself, for example
`type ZveltioSchema = { products: Products; orders: Orders }`.

## Realtime

```typescript
import { ZveltioRealtime } from '@zveltio/sdk';

const rt = new ZveltioRealtime('https://api.myapp.com');
rt.connect();

const unsub = rt.subscribe('todos', (event) => {
  console.log('Event:', event.event, event.record_id);
});

// Cleanup
unsub();
rt.disconnect();
```

## Local-First Usage

Zveltio SDK supports offline-first data access with automatic background sync:

```typescript
import { createZveltioClient, SyncManager } from '@zveltio/sdk';

const client = createZveltioClient({ baseUrl: 'https://api.myapp.com' });
const sync = new SyncManager(client, {
  syncInterval: 5000,
  onConflict: (local, server) => {
    // A create whose id the server already holds: keep local 'notes', the rest from server
    return { ...server, notes: local?.notes };
  },
});

// Start: opens IndexedDB, connects WebSocket, starts periodic sync
await sync.start('https://api.myapp.com');

// All operations are instant (local-first)
const todos = sync.collection('todos');

// Create — writes locally, syncs in background
await todos.create({ title: 'Buy milk', done: false });

// List — reads from local IndexedDB (instant, works offline)
const all = await todos.list();
// each record has _syncStatus: 'synced' | 'pending' | 'conflict'

// Update — writes locally, syncs in background
await todos.update('id-123', { done: true });

// Delete — soft-deletes locally, syncs in background
await todos.delete('id-123');

// Subscribe — reactive updates (local writes + server push via WebSocket)
const unsub = todos.subscribe((records) => {
  console.log('Todos updated:', records);
});

// Check sync status
const status = await sync.getStatus();
// { pending: 2, conflicts: 0, isOnline: true }

// Handle conflicts manually
const conflicts = await todos.getConflicts();
for (const conflict of conflicts) {
  await todos.resolveConflict(conflict.id, { ...conflict.data, resolved: true });
}

// Cleanup
unsub();
await sync.stop();
```

## Svelte 5 Integration

```svelte
<script lang="ts">
  import { onDestroy } from 'svelte';
  import { useSyncCollection, useSyncStatus } from '@zveltio/sdk';

  let todos = $state<any[]>([]);
  let syncStatus = $state({ pending: 0, conflicts: 0, isOnline: true });

  const unsubTodos = useSyncCollection(sync, 'todos', (records) => {
    todos = records;
  });

  const unsubStatus = useSyncStatus(sync, (s) => {
    syncStatus = s;
  });

  onDestroy(() => {
    unsubTodos();
    unsubStatus();
  });
</script>

{#if !syncStatus.isOnline}
  <div class="alert alert-warning">Offline — changes will sync when reconnected</div>
{/if}

{#if syncStatus.pending > 0}
  <div class="badge badge-warning">{syncStatus.pending} pending</div>
{/if}

{#each todos as todo}
  <div class:opacity-60={todo._syncStatus === 'pending'}>
    {todo.title}
    {#if todo._syncStatus === 'conflict'}<span class="badge badge-error">conflict</span>{/if}
  </div>
{/each}
```

## Engine Sync Endpoints

The engine exposes two endpoints for batch sync:

- `POST /api/sync/push` — send offline operations to server
- `POST /api/sync/pull` — pull changes after your cursors

`SyncManager` sends local writes through `/api/sync/push`, which keeps the ids the device gave.
`SyncManager.pull()` uses `/api/sync/pull` and keeps its cursors in the local store. Both endpoints take a
session only: a client authenticated by an API key gets 403: its writes stay on the device, and `pull()` falls back to paging the
collections API, which cannot report deletes.

A pull returns at most 1000 rows per collection. Send `{ collections, cursors }`, merge the
response's `cursors` into yours, and pull again while `hasMore` is true. Keep `cursors` for the next
sync; a collection without one is read from its start. Cursors are opaque: there is no timestamp
position, because a timestamp cannot page through rows sharing one `updated_at` (a bulk import).

A row deleted on the server comes back as `{ operation: 'delete', data: null }`; drop your copy. Deletes are
kept for 30 days: a cursor last caught up longer ago than that, or one the engine cannot open (an older engine's, or sealed
under a rotated `BETTER_AUTH_SECRET`), gets `resync[collection] === true`, and the collection restarts
from the first row — drop your synced copies of it before applying the page. A first pull (no cursor) gets
no deletes, so start it from an empty copy.
