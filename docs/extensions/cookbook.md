# Zveltio Extension Cookbook

Task-oriented recipes. Every snippet is modelled on a **shipped extension**
(linked per recipe), not pseudocode. The contract behind them is
[authoring.md](authoring.md); the page format is [ui-model.md](ui-model.md).

> **The one rule that matters:** an extension declares collections and
> actions; the engine creates and owns the collections and its rules decide
> who reads and writes them (ADR 0002). Your code never writes SQL, never
> checks a permission and never opens a table. It reaches data through
> `host.collections`, which is the data API as the caller.

---

## 1. Scaffold a new extension

```bash
zveltio extension create my-thing --category business
```

Writes `manifest.json` (a collection, an action, a page),
`schema/collections/my_thing_items.json`, `engine/index.ts` with the action,
and `studio/schemas/my-thing.json`, a `zveltio.view/2` page. Then:

```bash
zveltio extension pack --dir extensions/business/my-thing      # engine/index.js + integrity hashes
zveltio extension validate --dir extensions/business/my-thing  # manifest, collections, view, messages
```

**Pack after every change under `engine/` or `schema/`, or to a file the engine
imports from elsewhere in the extension (`../client/icons.ts`).** The engine loads the
packed `engine/index.js` and checks `integrity.engineSha256` and
`integrity.schemaSha256`; a schema file edited after pack refuses the
extension at load. `pack` prints `✓ pack complete` whether or not anything
changed: check the hashes moved.
`integrity.sourceSha256` records those sources; `extension validate` reports
`BUNDLE_OLDER_THAN_SOURCE` when one changed after pack.

---

## 2. Extension anatomy

The whole of [`crm`](https://github.com/zveltio-devs/zveltio-extensions/blob/master/crm):

```
crm/
├── manifest.json                 # collections, actions, the page
├── schema/collections/
│   ├── contacts.json             # the engine creates and owns each one
│   ├── deals.json
│   └── crm_activities.json
├── engine/
│   ├── index.ts                  # default-exports the extension
│   └── actions.ts                # business logic (an extension with jobs adds jobs.ts)
└── studio/
    ├── schemas/crm.json          # the page, a zveltio.view/2 document; deal.json, contact.json
    └── messages/en.json          # the keys the page owns
```

```ts
// engine/index.ts
import type { ZveltioExtension } from '@zveltio/sdk/extension';
import { crmActions } from './actions.js';

const extension: ZveltioExtension = {
  actions: crmActions, // the engine serves the collections
};

export default extension;
```

---

## 3. Store data: declare a collection

List it in the manifest and ship one file in the
[schema-as-code](../engine/rfc-schema-as-code.md) format:

```json
"collections": ["widgets"]
```

```json
// schema/collections/widgets.json
{
  "name": "widgets",
  "fields": [
    { "name": "name", "type": "text", "required": true },
    { "name": "status", "type": "enum", "defaultValue": "draft",
      "options": { "values": ["draft", "active"] } }
  ]
}
```

When an administrator enables the extension the engine creates the table with
its tenant isolation, grants and data API routes (`/api/data/widgets`).
Studio, the SDKs and your page all read and write it there, under the
collection's permissions, row and column rules. No migration, no RLS policy,
no route. Field types, relations, `unique`, `indexes`, `defaultGrants` and
`writtenBy` are in [authoring.md](authoring.md#collections--declared-created-by-the-engine).

---

## 4. Enforce a business rule: an action

A rule a form could get around (an activity is done once) is an action, not a
field edit. From
[`crm/engine/actions.ts`](https://github.com/zveltio-devs/zveltio-extensions/blob/master/crm/engine/actions.ts):

```json
"actions": [{
  "name": "completeActivity",
  "permission": { "resource": "crm_activities" },
  "input": { "type": "object", "required": ["id"], "additionalProperties": false,
             "properties": { "id": { "type": "string", "format": "uuid" } } },
  "reads": ["crm_activities"], "writes": ["crm_activities"]
}]
```

```ts
import { ActionRefusal, type ExtensionAction } from '@zveltio/sdk/extension';

const completeActivity: ExtensionAction = async (input, host) => {
  const { id } = input as { id: string };
  const a = await host.collections.read('crm_activities', id);
  if (!a) throw new ActionRefusal(404, 'activity_not_found', 'No such activity.');
  if (a.done_at) throw new ActionRefusal(409, 'already_done', 'This activity is already done.');
  // `expect` re-checks it on the locked row: a concurrent call gets 409.
  return host.collections.update(
    'crm_activities', id,
    { done_at: new Date().toISOString() },
    { expect: { done_at: [null] } },
  );
};
```

`POST /ext/crm/actions/completeActivity` runs it. The engine checks the caller holds
`execute` on `crm_activities` and that the body matches `input`, then runs it
as the caller, in the request transaction. `ActionRefusal` answers that 4xx;
any other throw answers 500; both roll back. To make the action the only way
to write a field, flag it `"writtenBy": "actions"` in the collection file.

### A rule over several rows

"No two bookings of a room overlap" is about rows that `expect` cannot name: two
requests at once both look, both find the hour free, and both insert. Give the
parent row a counter and take a turn on it first. The update holds the parent until
the transaction ends, so the next request waits, then fails its `expect` and looks
again. The parent collection has `"turn"`, an `integer` field with
`"defaultValue": 0` and `"writtenBy": "actions"`; the action lists it in `reads`
and `writes`:

```ts
import { type ActionHost, ActionRefusal, type ExtensionAction } from '@zveltio/sdk/extension';

type Room = { id: string; turn: number };

async function takeTurn(host: ActionHost, id: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const room = await host.collections.read<Room>('rooms', id);
    if (!room) throw new ActionRefusal(404, 'room_not_found', 'No such room.');
    try {
      await host.collections.update('rooms', id, { turn: Number(room.turn) + 1 }, { expect: { turn: [room.turn] } });
      return;
    } catch (err) {
      if ((err as { code?: string }).code !== 'precondition_failed' || attempt === 10) throw err;
    }
  }
}

const book: ExtensionAction = async (input, host) => {
  const b = input as { room_id: string; starts_at: string; ends_at: string };
  await takeTurn(host, b.room_id); // from here on this request is alone with the room
  const { records } = await host.collections.list('bookings', {
    filter: { room_id: b.room_id, starts_at: { lt: b.ends_at }, ends_at: { gt: b.starts_at } },
    limit: 1,
  });
  if (records.length > 0) throw new ActionRefusal(409, 'taken', 'The room is already booked then.');
  return host.collections.insert('bookings', b);
};
```

Take the turn before you look, never after. The same shape keeps a total under a
limit or hands out numbers. `operations/appointments` and `operations/pos` use it.
`read<T>` and `list<T>` take the record's type, which nothing checks when the
action runs; `zveltio generate types --from schema` writes one per collection.

---

## 5. Do slow work after the write (email, PDF, a remote call)

An action runs inside the caller's transaction, so it does no network I/O.
It enqueues a **job**, which runs after the transaction commits and retries:

```json
"actions": [{ "name": "completeActivity", "...": "...", "enqueues": ["sendSummary"] }],
"jobs": [{ "name": "sendSummary", "input": { "type": "object" },
           "reads": ["crm_activities"], "retry": { "limit": 3 } }]
```

```ts
// engine/actions.ts
async completeActivity(input, host) {
  // ... the write, as in recipe 4 ...
  await host.enqueue('sendSummary', { id });
},
```

```ts
// engine/jobs.ts: the jobs, default-exported by name. Never in engine/index.ts.
import type { ExtensionJob } from '@zveltio/sdk/extension';

const sendSummary: ExtensionJob = async (input, host) => {
  const a = await host.collections.read('crm_activities', (input as { id: string }).id);
  // ...
};

export default { sendSummary };
```

`zveltio extension pack` builds `engine/jobs.js` from it. The engine runs each
job in a process of its own, which opens no socket and reads no file: a job
reaches what `host` gives it, and `host` gives it the network only when the
manifest asks for it.

The enqueue joins the action's transaction: a refused action leaves no job.
A job needs `data:system` and acts as the extension, over the collections its
`reads`/`writes` name. Modelled on
[`communications/mail`](https://github.com/zveltio-devs/zveltio-extensions/blob/master/communications/mail)
(the `send` job).

### Call an external service

List the hosts in the job's `egress`, as `host` or `host:port`, without a
scheme, a path or a wildcard:

```json
"jobs": [{ "name": "pushOrder", "input": { "type": "object", "required": ["id"],
             "properties": { "id": { "type": "string" } } },
           "reads": ["orders"], "writes": ["orders"],
           "egress": ["api.example.com"],
           "retry": { "limit": 5 }, "timeoutSeconds": 120 }]
```

```ts
// engine/jobs.ts
import type { ExtensionJob } from '@zveltio/sdk/extension';

const pushOrder: ExtensionJob = async (input, host) => {
  const { id } = input as { id: string };
  const order = await host.collections.read('orders', id);
  if (!order || order.remote_id) return; // a retry finds it done
  const res = await host.fetch!('https://api.example.com/orders', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': id },
    body: JSON.stringify({ total: order.total }),
  });
  if (!res.ok) throw new Error(`api.example.com answered ${res.status}`); // retried
  const { id: remote } = (await res.json()) as { id: string };
  await host.collections.update('orders', id, { remote_id: remote }, { expect: { remote_id: [null] } });
};

export default { pushOrder };
```

- `host.fetch` takes what `fetch` takes. A run makes at most 50 requests, six
  at a time, each with at most 1 MiB up, 5 MiB down and 30 seconds. A redirect
  may go only to a host that is allowed too, and a private address is refused.
- What was sent cannot be rolled back, so such a job has **no transaction of its
  own**: each `host.collections` call commits by itself. Write the job so that a
  second run is harmless: read first, `expect` on the update, an idempotency
  key toward the service.
- An administrator approves each host, never the install. Until then the
  request fails with `api.example.com waits for approval`. In Studio it is on the
  extension's card in the Marketplace; by API, with the whole set you approve:

```bash
POST /api/marketplace/<name>/approve-capabilities
{ "capabilities": ["data:system", "egress:api.example.com"] }
```

### Write under a lock, then send

A job with `egress` or `mail` has no transaction, so it cannot write several
records together. Split it: one job writes, and queues the one that sends
(ADR 0107).

```json
"jobs": [
  { "name": "closeDay", "input": { "type": "object" }, "schedule": "0 20 * * *",
    "reads": ["shifts"], "writes": ["shifts", "reports"], "enqueues": ["mailReport"] },
  { "name": "mailReport", "input": { "type": "object" }, "mail": true,
    "reads": ["reports"], "writes": ["reports"] }
]
```

```ts
const closeDay: ExtensionJob = async (_input, host) => {
  const report = await host.collections.insert('reports', { status: 'due' });
  // ... close each shift ...
  await host.enqueue('mailReport', { id: report.id });
};
```

`closeDay` is one transaction: when it fails, its writes and the queued job are
both gone. The other way round, a job with `egress` or `mail` queues at once,
and a retry queues again.

**When the operator chooses the host** (a bank, a mail provider, a server of
their own), declare a slot instead of a host:

```json
"jobs": [{ "name": "pushOrder", "...": "...", "egressSlots": ["provider"] }]
```

```ts
const [authority] = await host.egress!.slot('provider');
if (!authority) return; // nobody bound it yet: the feature is off
const res = await host.fetch!(`https://${authority}/orders`);
```

The operator approves the extension's capabilities first and then binds the
slot, in Studio or with
`POST /api/marketplace/<name>/bind-egress-slot`
`{ "slot": "provider", "authorities": ["api.example.com"], "private": false }`.
Both calls are the administrator's, confirmed with a second factor. In a test,
`testHost({ fetch, slots: { provider: ["api.example.com"] } })` stands for the outside.

---

## 6. Use another extension's logic

Don't copy another extension's rule, and don't write its collections: run its
action. Name the extension in `dependencies` (or `optionalDependencies`) and
the action in `calls`:

```json
"dependencies": [{ "name": "finance/invoicing", "minVersion": "2.0.0" }],
"actions": [{ "name": "settle", "...": "...", "calls": ["finance/invoicing.recordPayment"] }]
```

```ts
await host.actions.run('finance/invoicing', 'recordPayment', { invoice_id, amount });
```

The engine checks the caller holds the called action's permission, validates
its input and runs it in the same transaction. An absent optional dependency
answers 404. Reading another extension's collection needs no code at all: list
it in `reads`, and the caller's grants decide.

---

## 7. Add an admin page: a view

The page is data, drawn by Studio, `@zveltio/react` or any other front end
(ADR 0042). Point the manifest page at it and write a `zveltio.view/2`
document, modelled on
[`crm/studio/schemas/crm.json`](https://github.com/zveltio-devs/zveltio-extensions/blob/master/crm/studio/schemas/crm.json):

```json
"studio": { "pages": [{ "path": "/admin/crm", "label": "CRM", "icon": "Users",
                         "schema": "schemas/crm.json" }] }
```

```json
{
  "spec": "zveltio.view/2",
  "id": "crm.activities",
  "title": "crm.tab.activities",
  "type": "list",
  "collection": "crm_activities",
  "fields": ["subject", { "field": "kind", "display": "badge" }, "due_at", "deal_id"],
  "sort": "due_at",
  "search": true,
  "create": true,
  "edit": true,
  "rowActions": [{
    "action": "completeActivity", "label": "crm.btn.done",
    "input": { "id": { "$record": "id" } },
    "when": [{ "field": "done_at", "op": "null" }]
  }]
}
```

Names, not addresses: a collection the extension declares, its fields, its
actions. `extension validate` refuses a field the collection does not have,
an action the extension does not declare and a label key missing from
`studio/messages/en.json` (`common.*` keys come from the host). Kinds beyond
`list` (`detail`, `form`, `split`, `tabs`, `board`, `map`, …) are in
[ui-model.md](ui-model.md). No Svelte, no build.

---

## 8. Expose a public route

Most extensions need none: an operator grants the `public` role `read` on a
collection and `GET /api/data/<collection>` serves it (ADR 0017). A route is
for a response the data API cannot give, like a sitemap. Declare it and
export a plain function, as
[`content/pages`](https://github.com/zveltio-devs/zveltio-extensions/blob/master/content/pages/engine/sitemap.ts)
does:

```json
"routes": [{ "method": "GET", "path": "/sitemap.xml", "access": "public", "handler": "sitemap" }]
```

```ts
import type { RouteHandler } from '@zveltio/sdk/extension';

export const sitemap: RouteHandler = async (request, { host }) => {
  const { records } = await host.collections.list('page_publications', { limit: 500 });
  return new Response(toSitemap(records), { headers: { 'content-type': 'application/xml' } });
};
```

```ts
// engine/index.ts
routes: { sitemap },
```

On a `public` route `host.collections` reads as the tenant's `public` role and
cannot write: until an operator grants `public` read on the collection, the
read is refused, never rows. Public means **the whole internet**: return only
what the grant allows. An inbound webhook is a public route that enqueues a
job; see [authoring.md](authoring.md#inbound-webhooks-a-public-route-enqueues-a-job-writes).

---

## 9. Test an action

`testHost` keeps records in memory and reads your manifest and your collections, so the test meets what the engine would say. A numeric field is a number in what it answers, as in the data API's answers, and text only where a number would lose a digit (past about 15 of them); `t.rows(...)` shows it as your code wrote it:

```ts
import { expect, it } from 'bun:test';
import { testHost } from '@zveltio/sdk/testing';
import { invoicingActions } from './actions.js';
import jobs from './jobs.ts'; // the source: './jobs.js' is the packed file

const invoicing = (rows = {}) =>
  testHost({ dir: new URL('..', import.meta.url), actions: invoicingActions, jobs, rows });

it('does not send an invoice twice', async () => {
  const t = invoicing({ invoices: [{ id: 'i1', status: 'sent' }] });
  await expect(t.action('sendInvoice', { id: 'i1' })).rejects.toMatchObject({ status: 409 });
  expect(t.rows('invoices')[0]).toMatchObject({ status: 'sent' });
});
```

- **Held to the manifest:** a collection it does not list in `reads` or `writes`, a job not in `enqueues`, an action not in `calls`
  and an input its schema refuses all fail, as they would installed.
- **Held to the collections:** defaults, `required`, `unique` and unknown fields. A list is 20 records, the newest first, unless you say
  otherwise: `sort` without `order` is **descending**. Text sorts by character code, capitals first; a real database sorts it by
  the locale it was created with.
- **A throw undoes** what the action wrote and queued. `t.queued`, `t.runQueued()`, `t.mail` and `t.stored` are what it left behind.
- `with: [{ dir, actions }]` adds the extensions it calls, on the same records; `beforeWrite` lets another request's write land
  first, to try `expect`; `fetch` and `slots` stand for the outside of a job with `egress`.

Its lists and writes are compared with the real data API in the engine's own tests. What it does not answer needs a real engine:
who may do what, row rules, computed fields, the type of a value, `search`, `expand` and filters through a relation. First-party
extensions run `testing/ext-harness.ts` in `zveltio-extensions` for that, against the packed bundle and Postgres.

---

## 10. Publish to the registry

```bash
zveltio extension validate --dir <dir>   # manifest, collections, view, messages
zveltio extension pack --dir <dir>       # bundle + integrity hashes
zveltio extension publish --dir <dir>    # pack, validate, archive, sign, upload
```

The engine installs extensions from **registry.zveltio.com**, never from a repo
checkout. Community extensions run worker-isolated (the engine's choice, never the
manifest's; [marketplace-policy.md](marketplace-policy.md) §2);
actions and `host.collections` work the same there.

---

## Common mistakes

| Symptom | Cause |
| --- | --- |
| Your change doesn't take effect | Stale `engine/index.js`: re-run `zveltio extension pack`. |
| The extension refuses to load after a schema edit | `schemaSha256` no longer matches `schema/`: re-pack. |
| An action answers 403 | The caller lacks `execute` on the action's `permission.resource`, or `host.collections` was refused as the data API refuses that caller. |
| Writing a field answers 409 `written_by_actions` | The field or collection is `writtenBy: "actions"`: only your actions and jobs write it. |
| Writing a file field answers 403 `file_not_claimable` | The field is `ownsFile: true`: hand it only a file the caller uploaded, or one the same request stored. |
| `validate` fails `VIEW_REFERENCE` | The view names a field, action or view the extension does not declare. |
| An operator's edit to your collection answers 409 | Its fields belong to your package: change the collection file and ship a new version. |
