# Offline Sync — CRDT and Electric SQL

Zveltio's SDK ships two offline-sync strategies. Pick at construction time:

```ts
import { createOfflineProvider } from '@zveltio/sdk/offline';

// Default — CRDT (works against vanilla engine, no extra services)
const sync = await createOfflineProvider({ engineUrl: 'http://localhost:3000' });

// Opt-in — Electric (needs an Electric service the engine can reach)
const sync = await createOfflineProvider({
  engineUrl: 'http://localhost:3000',
  provider: 'electric',
  tables: ['contacts'],
});
const stop = sync.subscribe('contacts', (rows) => render(rows)); // now, and after each change
```

Both providers implement the same `OfflineProvider` interface — apps migrate from one to the other by changing the `provider` field, with no rewrite of the data layer.

## Picking a provider

| Concern | CRDT | Electric |
|---|---|---|
| Extra services | None | Electric 1.x + a replication slot |
| Direction | Read and write (push/pull) | Read only; writes go through the data API and stream back |
| Replication latency | ~1s (polled) | Long-poll: a change arrives as it commits |
| Rules applied | The engine's read gate | The same gate, compiled into the shape (below) |

The CRDT path is the default because it works against any engine deployment without operator action. Electric fits live views (dashboards, lists other people edit) when the operator is willing to run an extra service.

## How Electric is served

Electric 1.x speaks the HTTP Shape API and reads Postgres as a role that bypasses RLS. So clients never talk to it: Electric has no published port, and every request to it carries `ELECTRIC_SECRET`, which only the engine holds. A client asks the engine:

```
GET /api/electric/v1/shape?collection=contacts&offset=-1
GET /api/electric/v1/shape?collection=contacts&offset=<o>&handle=<h>&live=true&cursor=<c>
```

with a session or an API key, as the data API takes them. The engine then decides the shape itself:

| Shape part | Decided from |
|---|---|
| `table` | The collection, after the caller's Casbin `read` on it (API keys: their scopes). |
| `where` | `tenant_id IN (<the tenants this request reads>)` — the request tenant, a consolidating parent's subtree, or no clause for god, whose reach is every tenant — AND every row rule (`getRlsFilters`), with values as Electric params. |
| `columns` | The table's columns minus those column permissions hide, `search_vector`/`search_text`, and encrypted fields (ciphertext the client cannot use). |

The client may send only `collection`, `offset`, `handle`, `live`, `cursor`, `replica` and `log`; `table`, `where`, `columns`, `params`, `secret` or a `subset__*` query answers `400 electric.param_refused`. The shape is rebuilt on every request, and Electric binds a handle to its shape: a handle used with a different shape — another caller's, or this caller's after a rule or grant changed — answers `409 electric.must_refetch`, and the SDK syncs again from offset `-1`. A revoked `read` answers `403` on the next poll.

### When a collection cannot be served

| Status | Code | Why |
|---|---|---|
| 503 | — | `ELECTRIC_URL` / `ELECTRIC_SECRET` unset. |
| 409 | `electric.unfilterable` | An extension query alter or entity-access rule decides this caller's rows in code, a row rule cannot be expressed, or the collection is virtual. Use CRDT for it, except for a virtual one, which does not sync. |
| 409 | `electric.columns` | The caller may not read the primary key. |
| 409 | `electric.untenanted` | The table has no `tenant_id`. |
| 409 | `electric.reach_too_wide` | The request reads more than 100 tenants (Electric refuses a request line over ~10 KB). |
| 502 | `electric.upstream` | Electric refused the shape; its message stays in the engine log, since it can quote the WHERE. |

Responses are `Cache-Control: private, no-store`: the same URL is a different shape for another caller, so no shared cache may hold one.

## Operator setup — Electric

```bash
openssl rand -hex 32   # → ELECTRIC_SECRET in .env
docker compose -f docker-compose.yml -f docker-compose.electric.yml up
```

The overlay runs Electric 1.x on the internal network with no published port and sets `ELECTRIC_URL=http://electric:3000` and `ELECTRIC_SECRET` on the engine. Postgres needs `wal_level=logical` (the stack's `db` service has it). Electric manages its own publication and replication slot, and sets `REPLICA IDENTITY FULL` on a table the first time a shape asks for it; nothing is enabled per collection. Its database user needs `REPLICATION`, must own the tables (or be a superuser) and must bypass RLS (superuser or `BYPASSRLS`): the tables are `FORCE ROW LEVEL SECURITY`, and without a tenant setting their policy shows Electric no tenant's rows (the default tenant's, where `ZVELTIO_FAIL_CLOSED_TENANT=0`) — the shape would sync empty or incomplete, never wider.

An Electric taken down for good must have its slot dropped — `SELECT pg_drop_replication_slot('electric_slot_default')` — or Postgres retains WAL for it without limit. The `zveltio_electric` publication and `zv_electric_enable_table` helpers from migration 001 belong to the 0.12 integration and are unused.

## Falling back to CRDT

The SDK throws `ElectricUnavailable` (with the engine's code and reason) when a shape is refused at creation, and its live loop retries with backoff after a refusal. Switching the client to `provider: 'crdt'` needs no engine change.

## Limits & known gaps

- **Read only.** `push()` on the Electric provider throws; write through the data API.
- **A change of rules takes effect at the next poll.** A long-poll already waiting (up to Electric's `ELECTRIC_LONG_POLL_TIMEOUT`) completes under the shape it started with.
- **Values arrive as Electric serialises them** (text for numbers, Postgres timestamp text), not through the field-type serialisers the data API applies.

## The App without a connection

The App's workspace (`/app`) opens without a connection and shows the records it showed last. A service worker
(`packages/client/src/service-worker`) keeps the App's files and the engine's answers to the workspace's reads:

- With a connection, every read still comes from the engine. A kept answer is used only when the engine cannot be reached.
- Its scope is `/app`. Public pages are never kept, nor are the answers of `/api/auth`, `/api/admin`, a list of API keys or
  anything the engine marks `no-store`.
- Signing out, changing unit and a session the engine has ended each delete the kept answers. They belong to one person: when
  someone else signs in, by any method, they and the local store are deleted before the workspace opens.
- A record added, changed or deleted without a connection is kept in the browser, shown in the lists and forms, and sent when
  the engine answers again. The bar at the top counts what waits. A new record is sent under an id the App made, so one whose
  answer was lost is not made twice.
- The engine judges a kept write when it arrives: the rules, the required fields and the validation as they are then. What it
  refuses stays in the browser with the reason, and the person corrects it, sends it again or gives it up. A change sends only
  the fields that were changed, over whatever others wrote meanwhile.
- Kept writes belong to one person and one unit. Signing out or changing unit sends them first, and asks before losing any that
  could not be sent.
- A file, a change to several records at once, an extension's action and a virtual collection still need a connection.
- A browser runs a service worker over https or on `localhost` only.
