# @zveltio/react

Official React SDK for [Zveltio](https://zveltio.com) — hooks for collections, real-time, auth, storage, and offline sync.

## Installation

```bash
npm install @zveltio/react @zveltio/sdk
# or
bun add @zveltio/react @zveltio/sdk
```

## Setup

Create a client and wrap your app with `ZveltioProvider`:

```tsx
import { ZveltioProvider, createZveltioClient } from '@zveltio/react';

const client = createZveltioClient({ baseUrl: 'https://your-engine.example.com' });

export default function App() {
  return (
    <ZveltioProvider client={client}>
      <YourApp />
    </ZveltioProvider>
  );
}
```

## Hooks

### Data

```tsx
import { useCollection, useRecord } from '@zveltio/react';

function ProductList() {
  const { data, loading, error, refetch } = useCollection('products', {
    filter: { status: 'active' },
    sort: 'created_at',
    order: 'desc',
    limit: 20,
  });

  if (loading) return <Spinner />;
  if (error) return <p>{error.message}</p>;
  return (data ?? []).map((p) => <ProductCard key={p.id} product={p} />);
}

function ProductDetail({ id }: { id: string }) {
  // Re-fetches when `id` changes.
  const { data: product } = useRecord('products', id);
  return <div>{product?.name}</div>;
}
```

### Real-time

```tsx
import { useRealtime, useZveltioClient } from '@zveltio/react';

function LiveOrders() {
  const client = useZveltioClient();
  const [orders, setOrders] = useState([]);

  useRealtime(
    'https://your-engine.example.com',
    'orders',
    'insert', // 'insert' | 'update' | 'delete', or null for every event
    async (event) => {
      // `data` comes only when the engine sends it; otherwise read by `id`.
      const order = event.data ?? (await client.collection('orders').get(event.id));
      setOrders((prev) => [order, ...prev]);
    },
  );

  return <OrderList orders={orders} />;
}
```

The socket authenticates with the session cookie, so the engine must be same-site
with your app (or behind the same reverse proxy).

### Offline sync

```tsx
import { useSyncCollection, useSyncStatus } from '@zveltio/react';

function OfflineProducts() {
  const { data } = useSyncCollection('products', {
    realtimeUrl: 'https://your-engine.example.com',
    syncInterval: 30_000,
  });
  const { status, pendingCount } = useSyncStatus();

  return (
    <>
      {status === 'offline' && <Banner>Offline — {pendingCount} changes waiting</Banner>}
      {(data ?? []).map((p) => (
        <div key={p.id} style={{ opacity: p._syncStatus === 'pending' ? 0.6 : 1 }}>
          {p.name}
        </div>
      ))}
    </>
  );
}
```

Pass a `SyncManager` to `useSyncStatus(syncManager)` to see its pending queue;
without one it reports only the browser's online state.

### Auth

```tsx
import { useAuth } from '@zveltio/react';

function Header() {
  const { data, loading, login, logout } = useAuth();

  if (loading) return null;
  if (!data?.user) return <button onClick={() => login(email, password)}>Sign In</button>;
  return (
    <div>
      {data.user.email} <button onClick={logout}>Sign Out</button>
    </div>
  );
}
```

`signup(email, password, name)` is returned alongside `login` and `logout`.
`error` is set when the server could not be asked who is signed in. `data` is
`null` then too, so show the error before a sign-in form.

### Storage

```tsx
import { useStorage } from '@zveltio/react';

function FileUpload({ folderId }: { folderId?: string }) {
  const { upload, uploading, error } = useStorage();

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      const stored = await upload(file, folderId);
      console.log('Uploaded:', stored.url);
    }
  };

  return <input type="file" onChange={handleFile} disabled={uploading} />;
}
```

`list(folderId?)` and `remove(fileId)` are returned as well. The folder argument is a
folder **id**; omit it for the root.

## Page blocks

`PageBlock` draws one stored block of a `content/pages` page with the same
markup and Tailwind/daisyUI classes as `@zveltio/ui`. Pass a `sanitize` for
the HTML fields (the SDK holds no sanitiser):

```tsx
import { PageBlock } from '@zveltio/react';

<PageBlock block={block} sanitize={(html) => DOMPurify.sanitize(html)} icons={icons} />;
```

See [docs/engine/sdk.md](https://github.com/zveltio-devs/zveltio/blob/master/docs/engine/sdk.md#page-blocks).

## Links

- [Documentation](https://zveltio.com/docs)
- [GitHub](https://github.com/zveltio-devs/zveltio)
- [Core SDK](https://www.npmjs.com/package/@zveltio/sdk)
- [Vue SDK](https://www.npmjs.com/package/@zveltio/vue)

## Extension views (`view/2`)

Draws the views extensions declare (ADR 0042). See
[`docs/extensions/ui-model.md`](../../docs/extensions/ui-model.md#in-react-zveltioreact-and-vue-zveltiovue).

```tsx
import { useEffect, useState } from 'react';
import { type ExtensionPage, ExtensionView, extensionPages, useZveltioClient } from '@zveltio/react';

function Page({ path }: { path: string }) {
  const client = useZveltioClient();
  const [page, setPage] = useState<ExtensionPage>();
  useEffect(() => {
    extensionPages(client).then((all) => setPage(all.find((p) => p.path === path)));
  }, [client, path]);
  if (!page?.view.ok) return null;
  return <ExtensionView extension={page.extension} view={page.view.view} onNavigate={(id) => go(id)} />;
}
```

On a server, `loadView` then `renderToString(<ViewRenderer node={...} host={...} />)`.

