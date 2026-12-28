# Authoring Zveltio extensions

An extension declares **collections**, **actions** and **jobs**, the
**routes** a non-Zveltio caller needs, and **views** for its pages. The engine
creates and owns the collections, runs the actions and jobs, answers the
routes, and its rules decide who may do what (ADR 0002). This document is the
contract; read it before building one. Task recipes are in
[cookbook.md](cookbook.md), the page format in [ui-model.md](ui-model.md).

## TL;DR

- One folder per extension at `zveltio-extensions/<category>/<name>/`;
  `bunx @zveltio/cli extension create <name>` scaffolds one.
- `manifest.json` declares everything: collections, actions, jobs, routes,
  pages, capabilities (`permissions`) and dependencies.
- Data lives in collections the extension declares in `schema/collections/`.
  No SQL, no migrations, no table of your own: the engine creates them, with
  tenant isolation, grants and the data API (`/api/data/<collection>`).
- Business logic is an **action** (synchronous, as the caller, in the caller's
  transaction) or a **job** (after commit, retried). Both reach data only
  through `host.collections`, the data API with every rule applied.
- An extension carries no authorization logic: no permission checks, no
  invented verbs, no `resources`. The engine's grants, row and column rules
  decide.
- A page is a `zveltio.view/2` document in `studio/schemas/`, drawn by every
  front end. No extension code runs in a browser (ADR 0042).
- `extension pack` bundles `engine/index.js` and records integrity hashes;
  re-pack after every change under `engine/` or `schema/`, or to a file the
  engine imports from elsewhere in the extension.

## Folder layout

```
my-extension/
├── manifest.json
├── schema/
│   └── collections/
│       └── tasks.json             # one file per declared collection
├── engine/
│   ├── index.ts                   # default-exports the extension
│   ├── actions.ts                 # actions and jobs
│   └── routes.ts                  # declared route handlers, if any
└── studio/
    ├── schemas/
    │   └── my-extension.json      # a page: a zveltio.view/2 document
    └── messages/
        └── en.json                # keys this extension owns; locales filled from en
```

No `studio/dist/`, no per-extension `vite.config.ts` or `package.json`, no
`studio/pages/*.svelte` (code pages and slot widgets are being retired,
ADR 0042; a screen that needs code is a front-end package outside the
extension, see [ui-model.md](ui-model.md#a-screen-that-needs-code)).

### Building against a checkout of the SDK

Outside the monorepo, `extension create` writes a `package.json` that pins
`@zveltio/sdk` to the CLI's version. When that version is not on npm (a
pre-release, or your own checkout), link the SDK from a checkout instead of
running `bun install`:

```bash
# in the zveltio checkout
bun install && bun --cwd=packages/sdk run build && bun --cwd=packages/cli run build
# in the extension folder
mkdir -p node_modules/@zveltio
ln -s /path/to/zveltio/packages/sdk node_modules/@zveltio/sdk
bun /path/to/zveltio/packages/cli/dist/index.js extension pack
```

The SDK's own dependencies (`hono`, `kysely`) come from the checkout's
`node_modules`, beside the linked SDK: `extension pack` resolves them from the
importing file, as `bun build` does.

## `manifest.json`

`@zveltio/sdk` ships the manifest's JSON Schema as
`@zveltio/sdk/manifest/schema.json`, generated from the schema the engine
parses. Point your editor at it with
`"$schema": "./node_modules/@zveltio/sdk/schemas/extension-manifest.schema.json"`
at the top of `manifest.json`. It checks shapes only; cron syntax, egress
hosts, capability names and views are checked when the engine loads the
extension.

```json
{
  "name": "business/tasks",
  "displayName": "Tasks",
  "category": "business",
  "description": "What this extension does, in one sentence.",
  "version": "1.0.0",
  "zveltioMinVersion": "3.0.0-beta.121",
  "package": "@zveltio/ext-tasks",
  "permissions": ["data:write"],
  "collections": ["tasks"],
  "actions": [{ "name": "close", "permission": { "resource": "tasks" },
                "input": { "type": "object", "required": ["id"],
                           "properties": { "id": { "type": "string" } } },
                "reads": ["tasks"], "writes": ["tasks"] }],
  "studio": { "pages": [{ "path": "/admin/tasks", "label": "Tasks", "icon": "Check",
                          "schema": "schemas/tasks.json" }] },
  "contributes": { "engine": true, "studio": true }
}
```

- **`name`** must equal the path slug exactly (e.g. `finance/accounting`): its segments are the last folders of the extension's path, whatever the repository folder is called. Mismatches fail `extension validate` and registry sync.
- **`zveltioMinVersion`** uses naive semver (`major.minor.patch`); pre-release suffixes like `-beta.X` are tolerated. Name the first engine that has every member you use; this document gives the version for each.
- **`permissions`** lists the capabilities the extension uses (`data:write`, `data:system`, `files`, `auth:session`, …); an administrator approves them at install. `defineExtension([...], …)` takes the same list and types `ctx` by it.
- **`peerDependencies`** are **bundled into `engine/index.js`** at pack time, not installed on the target, and must be on the platform allow-list (`PEERDEP_NOT_ALLOWED` otherwise). A dependency that reads its own files at runtime cannot work: `node_modules` does not ship.
- **`contributes.engine: false`** marks an extension with no code: collections and views only.

## Collections — declared, created by the engine

An extension's data lives in collections it declares; the engine creates them.
List them in `manifest.json` and ship one file per name, in the
[schema-as-code](../engine/rfc-schema-as-code.md) collection format (the format
`zveltio schema pull` writes):

```json
"collections": ["tasks"]
```

```json
// schema/collections/tasks.json
{
  "name": "tasks",
  "displayName": "Tasks",
  "translations": { "ro": { "displayName": "Sarcini" } },
  "fields": [
    { "name": "title", "type": "text", "label": "Title", "required": true,
      "translations": { "ro": { "label": "Titlu" } } },
    { "name": "status", "type": "enum", "label": "Status", "options": { "values": ["todo", "done"] },
      "translations": {
        "en": { "values": { "todo": "To do", "done": "Done" } },
        "ro": { "label": "Status", "values": { "todo": "De făcut", "done": "Gata" } }
      } }
  ]
}
```

- Name what a person sees where it is declared: `displayName`, each field's
  `label` and each choice, with `translations` in every language you support
  (ADR 0073). Forms, filters, badges and the data browser draw these; without
  them they draw the stored names. A view needs a field `label` only where it
  should read differently there. First-party extensions name everything in
  Studio's nine languages (`check-collection-labels.ts` in zveltio-extensions).

- The engine creates them when an instance administrator enables the extension
  (or when it loads with them not yet applied), never at install, and records
  the extension as their owner. Until then a firm cannot activate it.
- A name that already belongs to a collection the extension does not own
  refuses the whole set; nothing is created.
- A later version's additions (a field, a rule, a relation) are applied when it
  is enabled. A type change into the same column type keeps every value: among
  `text`, `textarea`, `richtext`, `email` and `url`, or between `json` and
  `file` (ADR 0047), and a text field → `secret` (ADR 0024). A drop, a rename
  or any other type change is refused for now.
- The instance's own schema export leaves the extension's collections out: they
  belong to its package.
- Their fields, relations and settings are the extension's: an operator's change
  through `/api/collections`, `/api/relations`, Studio or a schema file
  answers 409. Row rules, column permissions, validation rules and grants an
  operator adds stay: a load adds, changes and removes only the entries the
  extension's own files declared, judged against what its previous apply
  declared.
- Uninstalling keeps them, with their rows and rules. A purge
  (`uninstall?purgeData=true`) drops every collection the extension owns, with
  its junction tables and every rule naming it — grants in every domain, revoked
  defaults, row rules, column permissions, validation — and the operator's own
  fields on it. While an operator's collection holds a key into one of them (an
  m2o), the purge answers 409 naming the field and drops nothing: a purge never
  changes a collection the extension does not own.
- A collection's file may declare one row rule, the owner-only one:
  `"rowRules": [{ "role": "tenant_member", "field": "created_by", "op": "eq", "value": "user_id" }]`
  (any role, or `*`). Each caller then reads and writes only the rows they
  created; `created_by` is written by the engine, never by the caller. It only
  narrows. Any other rule (`neq`, another column, a `static:` value) is refused
  at load: business separation is the operator's, through `/api/admin/rls`
  (ADR 0058 amendment, ADR 0016). A later version that changes the rule's role
  replaces it; the operator sees it with every other row rule.
- `"defaultGrants": false` in a collection's file withholds it from the default
  role grants, at creation and at every boot: an internal collection only the
  extension's actions and jobs reach. It replaces `sensitiveResources` for
  declared collections, and cannot change after creation yet. A later version
  that leaves the key out keeps what the collection was created with: left out
  is not `true`, so a collection created with `false` still gets no default
  grant. Keep `"defaultGrants": false` in every version's file anyway, so a
  fresh install creates it the same way.
- `"writtenBy": "actions"` on a field, or on the collection (every field, create
  and delete), makes the extension's own actions and jobs the only writers,
  through `host.collections`. Any other write — the data API (single, bulk,
  `PUT`, delete), sync, `ctx.internals.*Record`,
  another extension's action — answers 409 `written_by_actions`, for god and
  API keys too. `GET /api/data` marks such a field `readonly`, so a generated
  form does not offer or send it. `ctx.db` may not write such a collection at all, the owner's
  included (no SQL crosses from a worker at all). On create a flagged field takes its
  declared default. A delete anywhere whose foreign keys would cascade into a
  flagged collection, or set a flagged field to null, answers the same 409 —
  decided on the key, so such a parent is deleted only by the owner's actions.
  Declare `onDelete: "RESTRICT"` on a flagged key (an m2o defaults to
  `SET NULL`) unless that is what you want.
  A flag on fields only does not stop deleting a whole record: any caller with
  `delete` on the collection still may. Flag the collection when deleting must
  go through an action too. The key is owned structure: an operator cannot set
  or remove it (422), a
  new version's file adds or removes it, and it is in `schemaSha256`. It
  narrows; the action's write still runs as its caller, under the collection's
  permissions, row and column rules.
- `"ownsFile": true` on a field of type `file` makes the row own the stored
  files the field holds (ADR 0061). A write puts a file id in such a field only
  when its writer could delete that file: its uploader, a tenant admin, or the
  file the same request just stored (`host.files.put`). Otherwise it answers 403
  `file_not_claimable`, the same whether the file is missing or someone else's.
  From then on the engine deletes the file when the row is deleted (single or
  bulk) or when the field stops holding it, with no further check: the row's
  own rules decided who may delete or change it. The file row goes in the
  write's transaction, its bytes after the commit. This holds for the data API
  and `host.collections`; `ctx.db` and sync refuse a value for
  such a field. A delete outside the data API and sync (a foreign
  key's cascade, extension SQL), dropping the field, or a writer who may not
  read the field leaves the file in place: never deleted wrongly, only kept.
  Two rows may hold one file, and the uploader can still delete it through the storage API.
  The row's rules decide for a parent unit too: a `subtree` writer (ADR 0075
  d9) who clears or overwrites the field on a child unit's row removes that
  row's file, whoever uploaded it (owner, 2026-12-13). The flag is set
  when the field is created; a later version cannot turn it on for an existing
  field.
  `GET /api/data` marks such a field `ownsFile`, and a form offers only to
  upload: any other `file` field also takes a file stored before.
- A required m2o field's key column is NOT NULL. A relation entry may leave out
  what the engine fills in (`targetField`, `onDelete` `SET NULL`, `onUpdate`
  `CASCADE`, `metadata`) — but a required key cannot be `SET NULL`, written or
  left out: deleting its parent would fail, so the file is refused. Say
  `CASCADE`, `RESTRICT` or `NO ACTION`.
- `"indexes": [{ "fields": ["project_id", "user_id"], "unique": true }]` is a
  unique key over two or more fields, per tenant like a field's own `unique`
  (`UNIQUE (tenant_id, project_id, user_id)`). A repeat answers 409
  `unique_violation`. Only unique indexes are supported; one field's key is its
  `unique` flag.
- `zveltio extension pack` records `integrity.schemaSha256`, a digest of every
  `.json` under `schema/`. Each load recomputes it and refuses the extension
  when a file changed after pack, or when a manifest that declares collections
  has no digest. Re-pack after editing a schema file; a Studio-only extension is
  packed for this alone.
- A Studio-only extension (`contributes.engine: false`) declares collections on
  the same terms.
- A view names the collections its extension declares, never an address. The data
  API authorizes the signed-in user as for any other request.

## Actions and jobs — `extension-api v1`

Business logic belongs in **actions** (synchronous, inside the caller's request
transaction) and **jobs** (asynchronous, run after that transaction commits).
Declare both in `manifest.json` and export their implementations from the
extension; the engine refuses an extension whose two lists differ.

```json
"actions": [{
  "name": "markPaid",
  "permission": { "resource": "transactions" },
  "input": { "type": "object", "required": ["id"], "properties": { "id": { "type": "string" } } },
  "reads": ["transactions"], "writes": ["transactions"],
  "enqueues": ["sendReceipt"]
}],
"jobs": [{ "name": "sendReceipt", "input": { "type": "object" },
           "reads": ["transactions"], "retry": { "limit": 3 } }]
```

```ts
import { ActionRefusal, defineExtension, todayIn } from '@zveltio/sdk/extension';

export default defineExtension(['data:write', 'data:system'], {
  name: 'my-ledger', category: 'business', mountStrategy: 'subapp', register: async () => {},
  actions: {
    async markPaid(input, host) {
      const { id } = input as { id: string };
      const tx = await host.collections.read('transactions', id);
      if (!tx) throw new ActionRefusal(404, 'transaction_not_found', 'No such transaction.');
      if (tx.status !== 'open') throw new ActionRefusal(409, 'not_open', 'Already settled.');
      // `expect` re-checks the status on the locked row: a concurrent call gets 409.
      await host.collections.update('transactions', id,
        { status: 'paid', paid_date: todayIn(host.timezone) },
        { expect: { status: ['open'] } });
      await host.enqueue('sendReceipt', { id });
      return { id };
    },
  },
  jobs: {
    async sendReceipt(input, host) {
      // A job reaches only its own `reads`/`writes`, not the action's.
      const tx = await host.collections.read('transactions', (input as { id: string }).id);
      // network I/O is fine here
    },
  },
});
```

- `POST /ext/<name>/actions/<action>` runs the action: the caller must hold
  `permission`, and the body must match `input`.
- `GET /api/actions` lists the actions the caller may run, each with its
  `input` schema, so an SDK, a Studio picker or `zveltio mcp` can offer them
  typed. It asks the same check the action route does.
- `permission.resource` names a collection the extension's actions or jobs
  read or write. Once that collection exists, the engine grants
  `tenant_member` `execute` on it (revocable in the role editor), and dropping
  the collection removes the grant. A `resources` entry is still accepted, but
  it is v1 legacy ([v2 candidate 3](v2-candidates.md)).
- `host.collections` is the only data path. It is the data API as the caller
  (a job: as the extension, scoped to its `reads`/`writes`), with permissions,
  RLS, column rules, hooks and audit. No SQL. A refused write throws with the
  data API's status and `code`, and the request fails with it.
- An action whose `writes` is not empty asks for `data:write` by that fact
  (ADR 0081): the engine derives it, shows it at install like any capability,
  and the action writes once an administrator has approved it. You need not
  list it in `permissions`; listing it changes nothing. A job's writes need no
  capability. Until it is approved, every `insert`, `update` or `delete` through
  `host.collections` throws and the action answers 500 while its reads work.
  Engines before the release carrying ADR 0081 do not derive it: an extension
  whose `zveltioMinVersion` is older still lists `data:write` itself (the
  first-party repository's `check-action-write-capability` gate requires it).
- `"*"` in an action's `reads` or `writes` reaches any collection, still only
  as the caller (ADR 0047): a collection the caller holds no grant on is
  refused as the data API refuses it, and their row and column rules hold. `reads: ["*"]`
  grants no write. Install consent shows it as `collections:any:read` /
  `collections:any:write` ("any collection the person running it can
  read/write"); a version that starts listing `"*"` runs without it until an
  administrator approves. A job cannot list `"*"` (the manifest is refused),
  and `"*"` does not widen a route. Engines from the release carrying ADR 0047;
  an older engine reads `"*"` as a collection named `*` and refuses every call.
  **First-party only** (ADR 0053 decision 5): an extension whose tier the
  publisher-tier gate did not verify as first-party is refused at load when an
  action lists `"*"`, and that includes every worker-isolated extension, whose
  tier is never looked up. List each collection instead
  ([v2 candidate 9](v2-candidates.md)).
- `host.collections.catalog()` answers what `GET /api/data` answers the
  caller: `{ collections }`, every collection they may read, each with only
  the fields they may see (a field they read but cannot write is `readonly`),
  from that route's own handler, so the same grants and column rules decide.
  Only an action whose `reads` lists `"*"`, with the `collections:any:read`
  consent; in any other action, in a job and on a route it throws. A worker
  action gets the same answer. For a schema of what the caller may reach, such
  as an OpenAPI or Postman export returned as `{ file }`. Absent on engines
  before 3.0.0-beta.135.
- `throw new ActionRefusal(status, code, message)` answers the caller with that
  4xx. Any other throw answers 500. Both roll back what the action wrote.
- A worker-isolated extension has actions too
  (ADR 0056): the function runs in its process, and the engine decides
  everything around it as for an inline one — the permission, the input, the
  declared collections, the caller, the request transaction its writes land in,
  the audit row. Each `host` member is a call the engine answers with the host
  it built for that run; an `ActionRefusal` answers its status and code.
  Engines after 3.0.0-beta.124; an older one refuses to load such an extension.
  It fails alone: past the request's 30 s timeout it answers 504 and its
  request's statement is cancelled and rolled back; past its concurrency limit
  a call answers 503 `extension.busy`; five crashes in ten minutes disable the
  extension ([developer guide](developer-guide.md), "Fails alone").
- A worker-isolated extension's jobs run in the job runner, from
  `engine/jobs.ts`, which default-exports them by name
  (`export default { sendReceipt }`); `extension pack` bundles it to
  `engine/jobs.js` (no `Bun.*`, no `node:` built-ins) and records
  `integrity.jobsSha256`. Jobs in the module's own `jobs` refuse the load. A job
  that declares egress runs there too, from the same file, whatever the
  extension's isolation. Each run is a fresh Bun process that the kernel lets
  open no socket, read no file and start no process (ADR 0062 d6): everything
  goes through `host`. A Linux kernel with Landlock is required; elsewhere (an
  older kernel, macOS) the jobs wait in their queues and do not run, and
  `GET /api/admin/extensions/health` says why (`runner_jobs_wait`).
  **On macOS, jobs of a worker-isolated extension (and any job that declares
  egress) do not run on the engine started on the Mac itself.** To run them
  locally, run the engine on Linux, or in the repository's dev container
  (`.devcontainer`) or with `docker compose -f docker-compose.yml -f
  docker-compose.dev.yml up --build`: these run on Docker's Linux VM, whose kernel must
  list `landlock` in `cat /sys/kernel/security/lsm` (check it inside the
  container; `runner_jobs_wait` is `null` when jobs run). Actions, routes and
  inline jobs are unaffected.
- A job acts as the extension, beyond its caller: an extension with jobs lists
  `data:system` in `permissions` (and in `defineExtension`), or `host.enqueue`
  refuses with 500.
- A job may declare `"schedule": "*/5 * * * *"` (five cron fields, UTC; ADR
  0048 decision 1): at each occurrence the engine enqueues it once in every
  active tenant where the extension is active, with input `{}`, no caller and
  no author, across replicas, and once to catch up after downtime. Its input
  schema must accept `{}`. Engines from 3.0.0-beta.126; an older one ignores
  the field. Details in the [developer guide](developer-guide.md), §9.
- An extension on the extension runner — signed by the registry as community
  (level 2) or with an operator key (level 3, ADR 0056 and its amendment
  2026-11-21) — is declared model only: collections, actions, jobs and declared
  routes; its `register()` may use neither its app nor its `ctx` (no imperative
  routes, no `ctx.db`, `ctx.services` or `ctx.events`), and raw SQL migrations
  are refused ([signatures](signatures.md#your-own-extensions-level-3)).
- `host.actions.run(extension, action, input)` runs an action of an extension
  this one depends on (ADR 0014), so its invariant stays in the owner's code
  instead of a copy in another bundle. The calling action lists it in `calls`
  (`"calls": ["finance/invoicing.recordPayment"]`), and that extension must be
  in `dependencies` or `optionalDependencies` (absent, it answers 404). The engine checks the caller holds the called action's
  `permission`, validates `input`, and runs it in the same transaction; its
  writes count as the called extension's, so a `writtenBy: "actions"` field of
  that extension accepts them. A refusal it throws reaches the caller. An action
  run this way cannot run another. Optional member: absent before 3.0.0-beta.94.
- A job may catch a refused write and go on: what it wrote before stays, also
  when PostgreSQL itself refused (a date that is none, a unique key). Catch it
  where one bad document must not hold back the others, and store what was wrong.
- `host.timezone` is the tenant's IANA zone. Use `todayIn(host.timezone)` for
  "today", never `new Date().toISOString().slice(0, 10)`.
- A route has `host.collections` too (ADR 0025): `ctx.host(c).collections`,
  inline and worker-isolated, over the collections the manifest declares
  (`collections`) and those its actions and jobs read or write — `"*"` excepted
  (ADR 0047): an action's wildcard does not widen a route. It acts as the
  caller — the signed-in user, or the `public` role on a public route, which
  reads only — and its writes need `data:write` and carry no action mark.
  A route has no `ctx.internals` (every extension runs as a worker, ADR 0062),
  so it acts as its caller, except through `host.own` on a declared `public`
  route: there the collections the extension owns are read (never written) as
  the extension, an actor with no identity, each read audited
  (`extension.route.read`), and `host.enqueue` queues its jobs (ADR 0062,
  no-caller ingress). Work with no caller at all (a job with no author) is an
  actor with no identity: a row rule on `user_id`, `user_email` or `user_role`
  keeps no row for it, with `data:system` too (ADR 0040). To write a user's
  row, do it in that user's request (an action or a route) or in a job that
  user enqueued. Secrets of a collection the extension owns come back decrypted
  either way.
- An inline route also has `ctx.host(c).files` (ADR 0034, `files` capability):
  `put(name, bytes, { folderId?, tenantId? })` stores a private file of the caller
  (`tenantId`: in that unit, as an action's `host.files.put` takes it, Engines
  from 3.0.0-beta.145) and
  `delete(id)` deletes one, exactly as `/api/storage` would for that user or API
  key (a key needs `$storage` `create` / `delete`), always as the caller. A throw from the route rolls back a put with its bytes; a
  delete's bytes go once the request commits. A public route has no files.
  Engines from 3.0.0-beta.110; a worker-isolated extension's declared routes
  get the same `host.files`, answered by the engine, from the engine after
  3.0.0-beta.147.
- A declared public route of an extension holding `auth:session` also has
  `host.identity` (ADR 0039): `signIn({ provider, subject, email, name })`
  signs in the person your provider vouched for — the engine finds or creates
  the account, refuses a disabled one, opens the session, audits it and hands
  back the headers to answer with; for five minutes that session is a recent
  sign-in, as an OAuth one is (step-up's first-factor rule, `DELETE /api/me`) — and `signInRefused({ provider, identifier,
  reason })` audits a refusal at the provider. The manifest's
  `signInProviders` names each provider and the route that starts it; the
  engine lists them at `GET /api/sign-in/providers`. Engines from
  3.0.0-beta.113. See the developer guide, "Signing a person in".
- A declared route of an extension holding `identity:provision` also has
  `host.identity`'s directory (ADR 0039 decision 9) — a `public` route, or a
  `caller` route whose caller's author administers the tenant (a tenant
  administrator, or an API key one issued; ADR 0045): `provision`,
  `update`, `setActive`, `remove`, `list` and `get` over the accounts the
  extension provisioned in the request's tenant, each keyed by the extension's
  own `subject`; the engine keeps the link, enforces `active`, audits each act
  with the extension as actor, and refuses everything else as not found.
  Engines from 3.0.0-beta.114. See the developer guide, "Provisioning a
  directory".

### Inbound webhooks: a public route enqueues, a job writes

A webhook from a payment provider has no user, so it cannot run an action, and
a collection flagged `writtenBy: "actions"` refuses a route's own write. The
route verifies the signature, stores the raw event, and enqueues a job; the job
writes through `host.collections` (ADR 0018).

```json
"routes": [{ "method": "POST", "path": "/webhooks/stripe", "access": "public", "handler": "stripeWebhook" }],
"jobs": [{
  "name": "applyEvent", "input": { "type": "object" },
  "writes": ["payments"], "fromPublicRoutes": ["/webhooks/stripe"]
}]
```

```ts
export const stripeWebhook: RouteHandler = async (request, { host }) => {
  const raw = await request.text();
  if (!verifySignature(raw, request.headers.get('stripe-signature'))) {
    return Response.json({}, { status: 401 });
  }
  await host.enqueue!('applyEvent', JSON.parse(raw));
  return Response.json({ received: true });
};
```

- The route must be one the job names in `fromPublicRoutes`: each entry names
  one declared public route (or a legacy `publicRoutes` entry), without `*`,
  so another public handler cannot queue the job. A `caller` route, a request
  kept from another call, or a call left running after the answer throws.
  [`billing`](https://github.com/zveltio-devs/zveltio-extensions/blob/master/billing/engine/routes.ts)
  is the shipped example (it also claims each event id once).
- The enqueue joins the request transaction: a handler that throws afterwards
  leaves no job. The job runs in the request's tenant.
- Needs `data:system`, as every job does; `input` must match the job's schema.
  The job has no author (`created_by` stays null); its run records
  `enqueuedBy: "ext:<name>:route"`, and each enqueue is audited as
  `extension.job.enqueued` on the same transaction.
- A provider retries and an attacker replays: store the event id, and skip an
  id already stored, before enqueueing.
- The tenant is the request's: `X-Tenant-Slug`, the tenant's subdomain, or the
  default tenant. A provider that calls one URL for every tenant lands in the
  default tenant.
- Optional member: absent before 3.0.0-beta.97.

### Public pages: a public route reads as the `public` role

A public route (a sitemap, a published page) reads with the same members a
session route uses, and reads as the anonymous visitor of `GET /api/data`
(ADR 0017, ADR 0020): the tenant's `public` role, its grants, row rules and
column permissions. The request is charged once to the anonymous read rate
limit; refused, the read throws the 429, which is the route's answer unless
the handler catches it.

```ts
export const sitemap: RouteHandler = async (request, { host }) => {
  const { records } = await host.collections.list('page_publications', { limit: 500 });
  return new Response(toSitemap(records as Row[]), { headers: { 'content-type': 'application/xml' } });
};
```

A refused read throws with the data API's status, which is the route's answer
unless the handler catches it.

- `public` holds nothing until an operator grants it `read` on the collection:
  until then the read answers 403, never rows. The extension cannot grant it.
- It is the visitor's read whoever the visitor is: a signed-in one reads as
  `public` too, never as themselves, and a stale cookie does not refuse it.
- Reads only: a write through `host.collections` throws in a public route. A
  request kept from another call, or a read left running after the answer,
  throws.
- Before 3.0.0-beta.99 both members threw in a public route.

### The v1 contract is frozen

These exports of `@zveltio/sdk/extension` are `extension-api v1`, frozen on
2026-10-19 (3.0.0-beta.84): `ActionHost`, `JobHost`, `HostCollections`,
`UpdateExpect`, `DataApiReadQuery`, `ExtensionAction`, `ExtensionJob`,
`ZveltioExtension.actions`/`jobs`, `ActionRefusal`, `ACTION_REFUSAL`,
`RefusalStatus`, `todayIn`, and the manifest's `actions` and `jobs` blocks.

v1 grows additively: a new optional member, a new host method, a wider union, a
new manifest key with a default. Removing or renaming something, making an
argument required or narrowing a type is a v2 change, and only a v2 entry makes
one: each lands on master as its own breaking change, with the first-party
extensions ported first and a `Breaking` CHANGELOG entry (ADR 0063, beta only).
When v2 is cut before GA, this frozen copy becomes v2 and v1 is removed. What v2 should change, and the additive stopgaps v1 grew meanwhile,
are listed in [v2-candidates.md](v2-candidates.md).

The frozen copy is `packages/sdk/extension-api/v1.d.ts`. CI runs
`bun run check:extension-api`, which fails when the live types stop accepting
what that copy promises. Never edit `v1.d.ts` to make the check pass.

## Declared routes

A route exists only for a caller that is not a Zveltio client: an identity
provider, a payment provider's webhook, a crawler (ADR 0039). Whatever a
front end calls is the data API, an action or the file API. Declare each
route and export its handler, a plain function over the web-standard
`Request` and `Response`:

```json
"routes": [{ "method": "POST", "path": "/webhook/stripe", "access": "public", "handler": "stripeWebhook" }]
```

```ts
import type { RouteHandler } from '@zveltio/sdk/extension';

export const stripeWebhook: RouteHandler = async (request, { params, host }) => {
  // host.collections, host.enqueue, host.files as for any route (see above)
  return Response.json({ received: true });
};
```

- `access` is `public` (anyone) or `caller` (the engine authenticates the
  request as usual). The engine owns mounting, path parameters, body limit,
  rate limit and tenant resolution; a path that is not declared does not
  exist, and an anonymous request to one answers 401 (ADR 0047).
- The handler is exported in the extension's `routes` object under the name
  the manifest gives (`routes: { stripeWebhook }`); the two lists must match.
- It works the same inline and worker-isolated. `publicRoutes` is still read
  and deprecated. Engines from 3.0.0-beta.110.

## Pages: views

A page is `manifest.studio.pages[].schema` naming a `zveltio.view/2` document
under `studio/schemas/`. It names collections, fields and actions, never
URLs; Studio, `@zveltio/react` and any other front end draw it, and nothing
is built when the extension is enabled. The format, the kinds and what
`extension validate` checks are in [ui-model.md](ui-model.md). A view's
labels are keys in `studio/messages/en.json`; `common.*` keys come from the
host and are not repeated.

## `engine/index.ts` — the entry point

```ts
import { defineExtension } from '@zveltio/sdk/extension';
import { actions, jobs } from './actions.js';
import { stripeWebhook } from './routes.js';

export default defineExtension(['data:write', 'data:system'], {
  name: 'business/tasks',          // must match manifest.json
  category: 'business',
  actions,
  jobs,
  routes: { stripeWebhook },
  async register() {},             // nothing to mount
});
```

1. Import from `@zveltio/sdk/extension` only (types and `ActionRefusal`,
   `todayIn`, `defineExtension`) and, for a file, from
   [`@zveltio/sdk/xlsx`](../engine/sdk.md#excel-and-zip-files-zveltiosdkxlsx).
   Never import engine source or another
   extension: run its action (`host.actions.run`) instead.
2. `name` must equal `manifest.json` `name` exactly.
3. The capability list must equal the manifest's `permissions`
   (`extension validate` compares them).

## Legacy surface (extension-api v1, until v2)

v1 still carries the model this document replaced, so extensions built on it
keep loading. Do not use it in a new extension or a new version: every
first-party extension has been ported off it, and v2 removes it
([v2-candidates.md](v2-candidates.md)).

| Legacy | Use instead |
|---|---|
| `getMigrations()` and SQL with hand-written tenant RLS | declared collections (`schema/collections/`) |
| `register(app, ctx)` mounting Hono routes; `publicRoutes`; `ctx.registerPublicRoute` | the data API, an action, or a declared route |
| `ctx.db`, `ctx.reqDb(c)`, `ctx.DDLManager` | `host.collections` |
| `ctx.checkPermission`, `requireAdmin` helpers, `resources`, invented verbs | the action's `permission`; the engine's grants and rules |
| `ctx.events.on('record.*')` listeners | an action that enqueues a job |
| `ctx.services` | `host.actions.run` with `calls` and a dependency |
| `ctx.internals.*` (first-party only) | the members above; what remains is listed in the developer guide |
| `studio/pages/+page.svelte`, `studio/src/contribute.ts` slot widgets, view/1 (`sduiSchema: 1`) | a `zveltio.view/2` view; code as a front-end package |

The developer guide documents the legacy members for whoever maintains such
an extension.

## How the engine resolves extensions at runtime

Extensions are downloaded as ZIPs from `registry.zveltio.com` and extracted
to `<EXTENSIONS_DIR>/<name>/`. `extension pack` bundles everything the engine
code imports into `engine/index.js` (`engine.bundlePeers: true` is the only
valid configuration), and the loader imports that artifact directly;
`node_modules` is excluded from the published archive. Each load checks
`integrity.engineSha256` and `integrity.schemaSha256` and refuses an
extension whose files changed after pack.

An unbundled extension (a `.ts` entry loaded from disk, the legacy path) still
gets the four core packages provisioned in `<EXTENSIONS_DIR>/node_modules/`
and its `peerDependencies` installed with `bun add` at activation; both need
Bun on `PATH`, which `install/install.sh` handles.

## How pages are served

A view page is inlined into `GET /api/extensions` and drawn by the host at
request time: enabling the extension is enough, nothing is built or copied.
Engine routes and actions are hot-swapped on enable; the browser needs a
refresh to show newly activated pages. `POST /api/marketplace/:name/enable`
never builds; its response keeps `studio_rebuild: "skipped"` and
`studio_pages_prebuilt: true` for compatibility.

Code pages synced into Studio at release are being retired (ADR 0042, slice 8
deletes the bake).
