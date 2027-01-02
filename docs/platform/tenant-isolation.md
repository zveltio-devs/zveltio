# Tenant isolation, door by door

A tenant sees nothing of another tenant. The rule is enforced by PostgreSQL
(`FORCE ROW LEVEL SECURITY`, keyed on the request's tenant; see
[multi-tenancy.md](multi-tenancy.md)), not by each route remembering a filter.
This page lists the ways in, the *doors*, and how each one is proved.

The proof is one test file,
`packages/engine/src/tests/harness/tenant-isolation-doors.test.ts`, which runs in
CI with the harness lane. It holds a table with one row for **every route under
the prefixes that serve tenant data**. A route added under one of those prefixes
without a row fails the suite, so a new door cannot ship unexamined.

The prefixes are `/api/data`, `/api/sync`, `/api/realtime`, `/api/ws`,
`/api/revisions`, `/api/storage`, `/files`, `/api/api-keys`, `/api/webhooks`,
`/api/flows`, `/api/saved-queries`, `/api/notifications` and
`/api/rpc`.

## How a door is probed

Two real tenants, A and B. A member of each writes rows through the API. Then
links between them are forged in the database: an A row naming a B row, the
shape an expansion or a join would leak through. Every probe runs as a member
of A and looks for B's marker in whatever comes back. The writes are checked
against the database afterwards.

A mutation check, made when the suite was written: with row-level security
switched off on one table, five of the probes fail.

## Proved in the suite

| Door | What is asserted |
|---|---|
| `GET /api/data/:collection` | List, `?search=`, `?filter=`, the total count and `?as_of=` time travel show nothing of B |
| `?filter=` on a related record (`customer.city`) | A related record of B matches nothing, whatever the operator |
| `?expand=` on list and single reads | An m2o, o2m and m2m link into B expands to nothing |
| `GET` / `PATCH` / `PUT` / `DELETE /api/data/:collection/:id` | B's row is not found, and is left unchanged |
| `POST /api/data/:collection` and `/bulk` | A create lands in the request's tenant, whatever `tenant_id` the body names |
| `PATCH` / `DELETE /api/data/:collection/bulk` | B's ids are not reached |
| `POST /api/data` (several operations) | Each is the single write it names, under the same rules; B's ids answer 404 and undo the rest |
| API key scoped to A | Reads A only, and is refused in B |
| `POST /api/sync/pull` / `push` | A pull carries nothing of B, and a push does not change B's row |
| `POST /api/sync/held` | Names no row of B; a collection the caller may not read is empty |
| `GET /api/ws`, `GET /api/realtime/stream` | A write in B reaches no socket and no stream in A, while a write in A does |
| `GET /api/realtime/connections`, `GET /api/ws/stats` | An admin of A, and an admin of the root tenant, list and count only their own tenant's streams and sockets |
| `POST /api/realtime/publish` | A publish by an admin of B, or of the root tenant, reaches no stream in A; a publish in A does |
| `GET /api/revisions/:id`, `POST …/revert` | B's revision is refused, and reverting it changes nothing |
| Record comments (read, write, delete) | B's comments are not read; A cannot write into, or delete from, B's |
| `GET /api/storage/:id/signed-url`, `/transform` | No URL and no image for B's file |
| `GET` / `POST /api/storage/folders` | B's folders are not listed; a folder lands in its own tenant, never under B's folder |
| `PATCH` / `DELETE /api/storage/folders/:id` | B's folder is a 404, not renamed or deleted |
| `POST /api/storage/upload` | An upload lands in the request's tenant, or in a unit of the uploader's write scope it names in `tenant_id`; naming B is refused (403 `unit_not_writable`), and so is B's folder id |
| `GET /files/*` | B's private object is refused to A's session, and to A's signature replayed on B's key. A public object is public to anyone, so a session adds nothing |
| `POST /api/saved-queries`, `PUT` / `DELETE /:id`, `POST /:id/run`, `/execute` | A saved query lands in A; B's cannot be changed, deleted or run from A; an execution reads no B row |
| `POST /api/rpc/:fn` | A function (security invoker) called from A reads A's rows and none of B's |

## Proved by a dedicated test

Each of these test files creates a row in another tenant and asserts that it is
absent or refused:

| Doors | Test |
|---|---|
| `/api/api-keys` list, create, revoke | `api-keys-tenant-isolation.test.ts`; as a tenant administrator, `tenant-admin-api-keys.test.ts` |
| `/api/webhooks` list, create, read, change, delete, rotate; the dispatcher | `webhooks-tenant-isolation.test.ts` |
| `/api/flows` list, create, read, change, delete, run, runs, steps, dead letters (list, retry) | `flows-tenant-isolation.test.ts` |
| `/api/saved-queries` list, read | `saved-queries-import-tenant-isolation.test.ts` |
| `/api/storage` list, read, delete | `storage-tenant-isolation.test.ts` |
| `/api/storage/uploads` create, read, send, give up | `uploads-resumable.test.ts` |
| `/api/revisions` list | `revisions-tenant-isolation.test.ts` |
| `/api/realtime/broadcast` | `realtime-channel-routes.test.ts` |
| Presence on a record (`record:<collection>:<id>`) | `realtime-presence.test.ts` |
| `POST /api/notifications/broadcast` | `tenant-membership-validity.test.ts` |

## Satellites follow the row's read set

A row's history (`/api/revisions`, `?as_of=` on a record and on a list), its
comments and its sync deletes are read by whoever reads the row, no wider:
a `subtree` parent reads a child's, every unit of the tree reads a
`readReach: "tree"` collection's, a sibling of a `member` collection reads none
(ADR 0075 decision 2). The read adds `tenant_id =` only when the collection's
read set is one unit, and the tables' policy decides otherwise; for tree
collections that is `tenant_tree_read` (multi-tenancy.md §5). Proved by
`collection-tree-reach-satellites.test.ts`.

They are written in the row's unit too (decision 1): when another unit writes a
row (a sibling on a `writeReach: "tree"` collection, a `list` reader from
another tree), the row's revision, change event (webhooks, flows, realtime,
`record.*`), cache invalidation, validation rules and comments are the row's
unit's, and the revision names the writer's unit in `actor_tenant_id`. A
comment on another unit's row needs write access to it; reading it is not
enough (403). The
engine writes them in a statement-scoped unit window on the request's own
transaction, which extension code never runs in. Same file. Migration 144
moved the ones written before (decision 7), so purging a unit removes its rows'
satellites and nothing of another unit's rows'. Proved by
`migration-144-satellites-backfill.test.ts`.

## Shares beside reach and tree

Reach (`read_scope`, `readReach`) and the tree are wide: per person for every
collection, or every unit at once. A share (ADR 0080) is narrow: one collection
of one owner unit opened to one grantee unit of the same tree, `read` or
`read_write`, with an optional expiry. It widens which units a grantee reads,
never which rows or columns (Casbin, row rules and masked columns of the
grantee still apply), and is not transitive: a person reading the grantee from
another unit does not inherit it. Mechanics: `multi-tenancy.md` §5; routes:
`api-reference.md`; Studio shows each share on the unit and a badge on the
shared collection. Any member of the grantee unit may read what is shared with
it (`GET /api/tenants/:id/shared-with-me`, names only, not who made the share);
making, changing and listing a unit's own shares stay with its administrators.

## Not a tenant door

- **Per user.** The notification inbox and push-token routes serve only the
  caller's own rows.
- **No tenant data.** The rate-limit and preview middlewares under `/api/data/*`
  and `/api/sync/*` have no handler. `/api/ws/info` describes the endpoint. The
  VAPID key is the instance's public key. `/api/api-keys/self` returns the
  presenting key itself.
- **Instance administrators only.** The RPC registry
  (`GET` / `POST /api/rpc`, `PATCH` / `DELETE /api/rpc/:id`).
- **No data read.** `POST /api/saved-queries/preview-url` builds a URL string
  from its body.

## Probes that found a hole

Every door now has a probe. Reading the code was not enough: each of these
looked tenant-scoped and was not, until its probe was written (all 2026-10-05):

- the API-key rate-limit `DELETE` had no tenant check;
- `PATCH` / `DELETE /api/insights/panels/:id` and the panel figures of
  `/api/insights/stats` reached other tenants' panels;
- `GET /api/realtime/connections` and `GET /api/ws/stats` listed and counted
  every connection on the instance for any tenant admin;
- `POST /api/storage/upload` (`folder_id`) and `POST /api/storage/folders`
  (`parent_id`) accepted another tenant's folder: PostgreSQL checks a foreign
  key outside row-level security.
