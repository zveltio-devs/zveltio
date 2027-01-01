# Zveltio Extension Developer Guide

> **Audience**: anyone building an extension for the Zveltio Business OS — the
> Zveltio team and third-party developers alike. There is no second, internal
> guide: the official extensions in `zveltio-extensions` are held to exactly the
> rules written here, and the gates in §13.6 judge every extension the same way,
> whoever wrote it.
>
> **Companion documents**:
> - [`cookbook.md`](cookbook.md) — **task-oriented recipes**
>   ("how do I send an email on insert?", "how do I add an admin page without
>   writing Svelte?"). Start here if you learn by doing; this guide is the
>   reference behind it.
> - [`authoring.md`](authoring.md) — contract reference (the
>   *what*).
> - the platform roadmap (some
>   features described here land in v1.0).
>
> **The model (ADR 0002, ADR 0039, ADR 0042).** An extension declares
> collections, actions, jobs, routes and views; the engine creates and owns the
> collections, and its rules decide who may do what. [authoring.md](authoring.md)
> is the contract, and the whole of it: an extension module exports
> its actions, jobs and routes, and has no `register(app, ctx)`, no SQL, no
> migrations, hooks, services, code pages or slots.

---

## Table of contents

1. [Mental model](#1-mental-model)
2. [Quick start](#2-quick-start)
3. [Anatomy of an extension](#3-anatomy-of-an-extension)
4. [The manifest](#4-the-manifest)
5. [Writing engine code](#5-writing-engine-code)
6. [Data: declared collections](#6-data-declared-collections)
7. [Reacting to writes](#7-reacting-to-writes)
8. [Using another extension](#8-using-another-extension)
9. [Scheduled work](#9-scheduled-work)
10. [Studio: views and translation](#10-studio-views-and-translation)
11. [Testing](#11-testing)
12. [Local development loop](#12-local-development-loop)
13. [Publishing](#13-publishing)
14. [Best practices & anti-patterns](#14-best-practices--anti-patterns)
15. [Troubleshooting](#15-troubleshooting)

---

## 1. Mental model

A Zveltio extension is a **package of declarations and business logic** for
a running engine. It declares collections, and the engine creates them with
tenant isolation, grants and the data API. It declares actions and jobs, and
the engine runs them as the caller (an action) or after commit (a job), with
`host.collections` as their only data path. It declares the few routes a
non-Zveltio caller needs, and views that every front end draws.

You are **not** writing a server, a schema migration or an authorization
layer. The engine owns HTTP, authentication, transactions, tenancy,
permissions, row and column rules, audit and observability; your extension
carries no permission checks (ADR 0002).

The closest analogy is a **Drupal module**, but declarative first: the data
model and the pages are data, and code is only the business rules.

### Three contract surfaces

| Surface | What you contribute | Where |
|---|---|---|
| **schema/** | Collections the engine creates and owns | `schema/collections/*.json`, manifest `collections` |
| **engine/** | Actions and declared routes in `index.ts`, jobs in `jobs.ts` | `ZveltioExtension` and `ExtensionJob` from `@zveltio/sdk/extension` |
| **studio/** | Pages as `zveltio.view/2` documents, their messages | `studio/schemas/*.json`, `studio/messages/en.json` |

Any subset is valid: an extension with only collections and views has no
engine code (`contributes.engine: false`).

---

## 2. Quick start

### Prerequisites

- Bun 1.3+
- A running Zveltio engine (local or remote) with admin access
- `@zveltio/cli` installed: `bun add -g @zveltio/cli`

### Create a new extension

```bash
cd zveltio-extensions/
zveltio extension create my-feature --category content
# scaffolds at ./extensions/content/my-feature/
```

Outside a project (no `package.json` above the folder) the scaffold also writes
a `package.json` depending on `@zveltio/sdk` at the CLI's version: run
`bun install` there before `extension pack`. Inside one, that project's root
installs it. `validate` checks the manifest `name` against as many trailing
folders as it has segments (`content/my-feature`), whatever the repository
folder is called.

What gets generated (the shape of `crm`):
```
content/my-feature/
├── manifest.json                     # collections, actions, the page
├── schema/collections/
│   └── my_feature_items.json         # the engine creates and owns it
├── engine/
│   └── index.ts                      # the markDone action
├── studio/
│   ├── schemas/my-feature.json       # the page, a zveltio.view/2 document
│   └── messages/en.json              # the keys the page owns
└── package.json                      # only outside a project

.github/workflows/ext-content-my-feature.yml  # at the repository root
```

GitHub reads workflows only from `.github/workflows/` at the repository root,
so the CI workflow goes there (the nearest folder above holding `.git`, else
the folder you ran the command in), one file per extension, never over an
existing one. It runs `extension validate` and `extension pack` in the
extension's folder, installs where the `package.json` is, and runs only when
that folder or the workflow changes.

### Run in development

With Docker and nothing else, from the folder that holds `extensions/`:

```bash
zveltio local   # starts Zveltio with your extension packed, signed and enabled
```

Run it again after a change; it takes a few seconds and keeps the records
([cli.md](../engine/cli.md#zveltio-local)). In a checkout of the engine you can
have each save reloaded instead:

```bash
# Terminal 1: keep the engine running. The dev command attaches to it; it
# does not start the engine itself.
cd packages/engine && bun run dev

# Terminal 2: watch your extension.
cd zveltio-extensions/content/my-feature
zveltio extension dev
```

`zveltio extension dev` does two things:

- **Engine watch**: per-file `fs.watch` over `engine/**/*.{ts,js}`. On
  change, debounces 250ms and POSTs `{ name }` to
  `http://localhost:3000/__zveltio_dev_reload`. The engine drops the
  cached module
  and re-imports with a cache-buster — your next request hits the new
  code without an engine restart. A directory with an operator
  `signature.json` is first packed and signed again with the key that signed
  it (`zveltio extension pack`, `zveltio extension sign`): the engine verifies
  the signature at every load, so an unsigned edit would be refused.
- **Studio preview**: a view needs no build. *Developer → View preview*
  (`/admin/developer/views`) draws a `view/2` document as you type, on your
  own data and permissions.

Open `http://localhost:3000/admin/my-feature` to see your Studio page.

Flags:

```bash
zveltio extension dev --url http://localhost:3001    # custom engine URL
zveltio extension dev --name communications/mail     # if cwd lacks manifest
zveltio extension dev --no-studio                    # engine watch only
```

Limits (intentional):

- **The engine must already be running and have the extension active.**
  Reload re-imports the source; it doesn't enable a never-loaded
  extension. Toggle in Studio's `/admin/extensions` first.
- **Collection changes need a re-pack and a disable/enable.** The watcher
  only re-imports `engine/index.ts`; the engine applies a changed
  `schema/collections/` file (checked against `schemaSha256`) when the
  extension is enabled.
- **Endpoint is dev-only.** `POST /__zveltio_dev_reload` is mounted only
  under `NODE_ENV=development` or `test`; unset is production, and so is the
  engine of `zveltio local`. `extension dev` stops at once when the endpoint is
  not there: check the engine's env.

---

## 3. Anatomy of an extension

```
<category>/<name>/
├── manifest.json          # metadata, capabilities, collections, actions, jobs, routes, pages
├── schema/
│   └── collections/       # one file per declared collection
├── engine/
│   ├── index.ts           # default-exports a ZveltioExtension
│   ├── actions.ts         # actions
│   ├── jobs.ts            # default-exports the jobs by name, if any
│   ├── routes.ts          # declared route handlers, if any
│   └── lib/               # internal helpers
└── studio/
    ├── schemas/           # pages: zveltio.view/2 documents
    └── messages/en.json   # keys this extension owns
```

### Naming rules

- Folder path under `zveltio-extensions/` becomes the canonical extension
  name. `content/my-feature/` ↔ `manifest.name = "content/my-feature"`.
- Actions answer at `/ext/<name>/actions/<action>`; declared routes under
  `/ext/<name>/`.
- Collection names are instance-wide: two extensions cannot declare the same
  one (the second is refused). Prefix a generic name with the extension's
  (`my_feature_items`). The engine names the table; you never do.

---

## 4. The manifest

Minimal valid manifest (v2 — what `zveltio extension pack` produces):

```json
{
  "name": "content/my-feature",
  "displayName": "My Feature",
  "category": "content",
  "description": "What this extension does, in one sentence.",
  "version": "1.0.0",
  "zveltioMinVersion": "3.0.0-beta.155",
  "package": "@yourorg/zveltio-ext-my-feature",
  "permissions": [],
  "contributes": { "engine": true },
  "engine": {
    "entry": "engine/index.js",
    "format": "esm",
    "target": "bun",
    "bundled": true,
    "bundlePeers": false
  },
  "integrity": {
    "engineSha256": "<filled by pack>"
  }
}
```

You don't write the `engine` and `integrity` blocks by hand — run
`zveltio extension pack` and the CLI bundles `engine/index.ts` → `engine/index.js`,
computes the SHA-256, and patches these blocks in place.

### All fields

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes | Must match folder path. |
| `displayName` | string | yes | Shown in marketplace + Studio nav. |
| `category` | string | no | Any word; `custom` when left out. The first-party ones are filed under `auth`, `content`, `crm`, `finance`, `hr`, `operations`, `developer`, `compliance`, `communications`, `analytics`, `geospatial`, `ai`, `integrations`, `i18n`, `workflow`, `storage`, `ecommerce`, `projects`. |
| `description` | string | yes | One sentence. |
| `maturity` | string | no | `preview` (the default), `ready` or `proven`: how far it is, in your word. `ready` means a person did the whole job it describes, from start to end, in its screens, and an update keeps the data; `proven`, that an organization runs that work on it. Shown beside your tier in the Marketplace. It confers nothing. |
| `version` | semver | yes | Enforced strict semver. |
| `zveltioMinVersion` | semver | yes | Smallest engine version that works. |
| `zveltioMaxVersion` | semver | no | Optional upper bound. |
| `package` | string | yes | npm package name (if publishing client/). |
| `author` | string | no | "Your Name <email>". |
| `homepage` | string | no | URL. |
| `permissions` | string[] | no | **Enforced capabilities.** See §Capabilities below. Validated at load — an unknown value fails the manifest. |
| `signInProviders` | object[] | no | **Experimental:** may change in a new version of Zveltio ([why](authoring.md#what-stays-stable-extension-api-v2)). The ways to sign in you offer: `[{ id, label, kind, route }]`, `kind` `credentials` (`route` is a declared public `POST` taking `{ "username", "password" }` as JSON) or `redirect` (a declared public `GET` the browser is sent to). Listed at `GET /api/sign-in/providers`. See §5 "Signing a person in". |
| `apiKeyRoutes` | string[] | no | Routes an API key may call as well as a session: `"<GET\|POST\|PUT\|PATCH\|DELETE> <pattern>"`, where `*` in the pattern matches any run of characters (e.g. `["GET /invoices", "POST /invoices"]`). The key needs the scope `$ext:<name>` with the method's action. Undeclared routes stay session-only. See §5 "Authentication". |
| `routes[].forwardCredentials` | string[] | no | Worker-isolated extensions only, on a declared route with `access: "public"`. The engine strips the caller's `Cookie`, `Authorization`, `Proxy-Authorization` and `X-API-Key` from every request it hands a worker (signature headers such as `Stripe-Signature` pass); its `host` calls are answered as the caller whatever it is handed. A public route that authenticates on its own names the ones it needs back on its own entry, so they reach that method only: `{ "method": "POST", "path": "/scim/Users", "access": "public", "handler": "createUser", "forwardCredentials": ["authorization"] }`. Any other header name, or the list on a `caller` route, fails the manifest. A request, not a grant: nothing is forwarded until an operator approves the whole map, keyed by method and path — `POST /api/marketplace/<name>/install` or `/approve-forward-credentials` with `{ "forward_credentials": { "POST /scim/Users": ["authorization"] } }` — and a version that asks for one header more forwards nothing until approved again. The top-level path-keyed `forwardCredentials` map of earlier betas is refused ([v2-candidates 7](v2-candidates.md#7-forwardcredentials-matches-a-path-for-every-method--narrowing)). |
| `peerDependencies` | object | no | Bundled INTO `engine/index.js` when `engine.bundlePeers: true`. The "install at enable time" model was retired in alpha.113 — bundling is the only path that works on the compiled binary. |
| `dependencies` | object[] | no | `[{ name: "other/extension", minVersion: "1.0.0" }]`. Must be enabled for this one to load; loads first. |
| `optionalDependencies` | object[] | no | Same shape. Integrations used when present: not installed is not a load error (its services read as `null`); installed, it loads first. |
| `contributes.engine` | bool | no | `false` for UI-only extensions. |
| `i18nPrefixes` | string[] | yes, if you ship `studio/messages/` | The message-key namespaces you own, e.g. `["invoicing", "finance.invoicing"]`. See §10. |
| `studio.navGroup` | string | no | Sidebar group: `business`, `finance`, `hr`, `compliance`, … |
| `studio.pages` | object[] | no | `[{ path, label, icon, schema? }]`. One entry per Studio page. The first page's `label` names the extension in Studio's side menu: a message key of yours is shown in the reader's language, any other text as written. Its `icon` is drawn beside it: a Lucide name (`Truck`, `scan-search`) from the list in `packages/ui/src/view/icons.ts`; any other name shows a puzzle piece. |
| `studio.pages[].schema` | string | no | Path to a declarative page schema (e.g. `schemas/crm.json`), relative to the extension root. Present → the page renders from JSON (no `+page.svelte`, no per-host build). Absent → the page is a code `+page.svelte`. See §10. |
| `quotas.bundleSizeKbMax` | number | no | Default 50000. |
| `quotas.nodeModulesSizeMbMax` | number | no | Default 200. |
| `engine.entry` | string | yes (v2) | Path to bundled JS. Default `engine/index.js`. |
| `engine.format` | `"esm"` | no | Always `esm`. |
| `engine.target` | `"bun" \| "node" \| "*"` | no | Default `"bun"`. |
| `engine.bundled` | bool | yes (v2) | Always `true` post-alpha.111. Bun compiled binary can't resolve bare specifiers at runtime, so deps must be bundled at pack time. A bundle the engine imports in its own process (its inline list, ADR 0062) that still imports a bare package, or a path outside its directory, is refused at load: that code would come from a `node_modules` no signature covers. |
| `engine.bundlePeers` | bool | no | Default `false`. Set `true` to inline the `peerDependencies` into the bundle. Required when the extension uses any peer dep — external peers don't work on the binary install. See alpha.113 in CHANGELOG. |
| `engine.isolation` | | removed | Where an extension runs is the engine's choice (ADR 0062). See §13.5 below. |
| `integrity.engineSha256` | hex64 | yes (v2) | SHA-256 of `engine/index.js`. Filled by pack; engine refuses to load a bundle whose bytes don't match. |
| `integrity.schemaSha256` | hex64 | with `collections` | Digest of every `.json` under `schema/`, sorted by path. Filled by pack; the engine refuses declared collections whose files don't match, or a manifest that declares collections without it. |
| `integrity.sourceSha256` | hex64 | no | Hash of the source the bundle was built from. Filled by pack; `extension validate` reports a bundle that is older than its source. |
| `$schema` | string | no | For your editor: where the manifest's JSON Schema is. |
| `author` | string | no | Shown in the Marketplace for an extension you sign with your own key. |

**Any other key is refused** (ADR 0108), at every level of the manifest, and so
is a key that was removed: `extension pack` and `extension validate` stop, and
the engine does not load the extension. The error names the key and what to do:
`unknown key "permision": take it out, or correct its spelling`. Only what is
inside an action's or a job's `input`, and the package names in
`peerDependencies`, are yours to choose.

### Capabilities

`permissions` is the capability list. Anything an extension can do that the host
has to mediate is named, declared, and enforced — in the engine, when your code
calls `host`, not inside your own code.

| Capability | Grants |
| --- | --- |
| `auth:session` | **Experimental.** `host.identity` on a declared public route — say who signed in at your provider; the engine finds or creates the account, refuses a disabled one, opens the session and audits it. It creates accounts **even while self-registration is off**: approving this capability is the operator's authorisation (engine SSO providers, which a tenant administrator configures, do not create accounts past the registration gate — ADR 0064). See §5 "Signing a person in". |
| `identity:provision` | `host.identity`'s directory on a declared route (a `caller` one answers only a tenant administrator or a key one issued, ADR 0045) — `provision`, `update`, `setActive`, `remove`, `list`, `get` over the accounts your extension provisioned in the request's tenant, keyed by your own id for each (`subject`); `provision` creates accounts even while self-registration is off — approving this capability is the operator's authorisation. See §5 "Provisioning a directory". `isSingleTenantInstance` is ungated. |
| `data:write` | The writes of an action's and a `caller` route's `host.collections`, through the data API's own handlers (access check, column permissions, row policies, revisions, webhooks, flows, realtime) as the caller the engine authenticated. There is no identity parameter. An action whose `writes` is not empty asks for it without listing it (ADR 0081, derived like `egress:` and `"*"`); until it is approved each write answers 500. A job's writes need no capability. |
| `data:system` | A job's run as the system inside its tenant for the collections it declares, and a declared `public` route's `host.own` and `host.enqueue` (ADR 0062, no-caller ingress). |
| `files` | A job's and an action's `host.files` — the stored files the request handed it (ADR 0032 and 0052, below); a route's `host.files` — put and delete as the caller (ADR 0034, authoring.md). |
| `files:expire` | A job's `host.files.expire` — delete the tenant's stored files by folder and age, whoever uploaded them (ADR 0091, below). Separate from `files`, which never reaches a file nobody handed over. |
| `mail:send` | `host.mail.send` of a job that declares `"mail": true` — a message to any address, through the engine's own mail server and from its configured sender (ADR 0092, §9). |
| `documents` | An action's and a job's `host.pdf.render(html, { pageSize?, orientation?, margin? })` — the engine's renderer, the PDF's bytes back to the action (below; engines from 3.0.0-beta.147). |

These are all of them. A name that opened nothing was removed (v2 entry 24):
`db:admin`, `tenant:enter`, `ddl`, `secrets`, `auth:users`, `audit:read`,
`notifications`, `edge-functions`, `introspection`, `cron`, `field-types`,
`database`, `settings`, `network`, `storage` and `net:<host>`. `pack` and `validate` refuse
a manifest that lists one, and the engine does not load it; the error says what
to take out. A job's hosts are its `egress`.

Using an undeclared capability throws at the call site, naming what to add.

**Configuration.** An extension reads no environment: its process has none of
the engine's, and CI rejects `process.env` and the authority-bearing `node:*`
modules in extension code. Settings live in a collection the extension
declares, the way `ai` keeps providers in `ai_providers`: an administrator
changes them at runtime, each organization has its own, and a key or a password
is a field of type `secret` (ADR 0024), which the engine encrypts.

**Consent.** The manifest *asks*; an administrator *decides*. What was approved
is recorded at install, or at the first enable when there was no install (an
extension of your own, copied to the server), and a later version that declares more runs **without**
the additions until an admin approves them
(`POST /api/marketplace/<name>/approve-capabilities` with
`{ "capabilities": ["data:write", "egress:api.example.com"] }`). The approval names the
exact set, so it can narrow as well as widen, and it applies at once: a running
extension whose effective set changed is reloaded, on every replica, under the
set on record. Widening your manifest is
not a way to widen your access. Installs predating consent tracking keep running
with what they declare until they are enabled again, which records it.
`zveltio local` approves what your own new version adds, except its `egress`. Besides `permissions`, consent covers what the manifest
implies: a job's `egress` authorities (each approved on its own, never at
install) and an action listing `"*"` in `reads` / `writes`
(`collections:any:read` / `collections:any:write`, "any collection the person
running it can read/write", ADR 0047), recorded at install like `permissions`.
Neither can be listed in `permissions`. `"*"` is **first-party only** (ADR 0053
decision 5): any other extension listing it, a worker-isolated one included,
is refused at load, and its `lastLoadError` says why; list each collection the
action reads or writes instead.

**Hosts the operator chooses** (ADR 0026). A job that talks to a host you
cannot name in advance — an AI provider's base URL, a tenant's REST API —
declares a slot instead of an authority: `"egressSlots": ["provider"]`. The
operator binds it (`POST /api/marketplace/<name>/bind-egress-slot` with
`{ "slot": "provider", "authorities": ["api.example.com"], "private": false }`,
god with step-up, audited; Studio's marketplace card has the form). The
extension's capabilities are approved first: without a recorded consent the
binding answers 409. The job
reads the binding with `await host.egress.slot('provider')`: `[]` means unbound,
so treat the feature as off. `host.fetch` then reaches exactly the bound
authorities. A private or loopback address (a local Ollama) only when the
operator marked the binding `private`; cloud metadata never, and a redirect
from a private authority never leaves it. A rebinding applies to the next fetch.
A slot name belongs to the extension: every job that declares `provider`
shares its one binding.

**A TCP stream** (ADR 0026 amendment): IMAP, SMTP and other protocols that are
not HTTP. Declare the slot as `{ "name": "mail", "kind": "tcp" }` in
`egressSlots`; the operator binds it like any slot, but each authority carries
its port (`imap.example.com:993`). The job never holds a socket: the engine
opens it and relays the bytes.

```ts
const s = await host.egress.connect('mail', { host: 'imap.example.com', port: 993, tls: 'implicit' });
await s.write('a1 CAPABILITY\r\n');
const greeting = await s.read(); // Uint8Array, at most 64 KiB; null once the server closed
await s.close();
```

`tls` is `implicit` (TLS from the start), `starttls` (plaintext until the job
calls `await s.startTls()` after the protocol's `STARTTLS` exchange; refused
while the server's plaintext is unread) or `none`. The certificate is always
verified against `host`. A run opens at most 4 streams and moves at most
64 MiB over them; what it writes no longer counts against the run's 16 MiB
channel (ADR 0031). A stream idle for 60 s is closed;
every stream closes when the run ends. A rebinding applies to the next
`connect`, not to a stream already open. Engines from 3.0.0-beta.109.

**Stored files** (ADR 0032). A job reaches only the stored files its user
hands it, in the action request, and the extension never names them. The
caller adds `$files` beside the action's input:

```ts
// POST /ext/<ext>/actions/send — Studio, an API key, an MCP client
{ "draftId": "…", "$files": { "read": ["<file id>", "…"] } }
// POST /ext/<ext>/actions/download
{ "partId": "…", "$files": { "write": { "name": "report.pdf", "maxBytes": 2400000 } } }
```

A view's action button sends it with `files` (`{ "read": { "$record": "attachments" } }`
hands the ids of a `file` field's files; see [ui-model.md](ui-model.md)).

The engine takes `$files` out before your input schema sees the body and checks
it as the caller before your action runs: each `read` id must be a file they
may read through `/api/storage/:id` (else 404), at most 32 uuids (else 400);
`write.name` may be any type (one outside the inline types is served only as a
download, as an upload is) and `maxBytes` at most 32 MiB (413); a member key
also needs `$storage` `read` for `read` and `create` for `write` (403). A refused call runs no code and queues nothing.
The action's audit row records the ids and the name. The type is `ActionFiles`.

The action hands the grant to exactly one job, and never sees or picks an id:

```ts
const id = await host.enqueue('send', { draftId }, { files: true });
// the job's id — also the id of the file the job may `put`
```

`{ files: true }` throws when the request carried no `$files`, for a second
job in the same call, once the action used `host.files` itself (below), and in
an action run by another action
(`host.actions.run`, which refuses `$files` in its input with 400). A public
route's job and a job enqueued without it have no files.

```ts
const f = await host.files.get(fileId); // { id, name, contentType, size, bytes }, or null
const saved = await host.files.put(bytes); // stored under the granted name; saved.id is the job id
```

`get` reads only a granted id (any other throws 403 `file_not_granted`, even
your user's own file), and is asked again on every call as your user would be
asked by `/api/storage/:id` now: a file trashed, moved or made private since,
or an API key revoked, expired or narrowed since, reads as `null`. `put` stores
the one file of `write`, once (a second throws 409): private, recorded as your
user's own upload (`created_by`, and the key that called, if any), counted
against their quota (413 over it, 413 past `maxBytes`). A retried job's `put`
answers the file an earlier attempt stored, so a job with egress, whose calls
commit one by one, never stores it twice; in a job with no egress a failed run
takes the file and its bytes with it. There is no listing. Both calls also need
`files` (403 `capability_required`). A call moves at most
32 MiB and a run 64 MiB, `put` and `get` together; the bytes cross the channel
as base64 apart from its 16 MiB, so budget `memoryMb` at about five times your
largest file. Engines from
3.0.0-beta.109.

**A job may delete files by age** (ADR 0091), for a retention rule:

```ts
const { ids, more } = await host.files.expire({
  folder: 'Scans/2025', // names from the top; its subfolders are not reached
  olderThanDays: 365, // 1 or more, counted from the upload
  extension: 'pdf', // optional
});
```

It needs `files:expire` and nothing from a user, so a scheduled job (§9) has it.
It deletes every uploader's files of the job's own tenant, at most 500 a call,
oldest first; `more` says to call again. Rows go in the job's transaction and
their bytes once it commits, so a failed run deletes nothing. A folder the tenant
does not have throws 404 `folder_not_found`. A record that shows a deleted file
keeps its reference, so point a rule at a folder no record takes its files from.
Engines after 3.0.0-beta.150.

**An action may use the grant itself** (ADR 0052) instead of handing it to a
job: an import that reads the uploaded CSV and writes its rows in the request
transaction, an export that stores the one file it built and answers its id.

```ts
const csv = await host.files.read(fileId); // { id, name, contentType, size, bytes }
const out = await host.files.put(bytes, { contentType: 'text/csv' }); // under write.name
return { file: out.id };
```

`await host.files.share(fileId)` lets everyone in the tenant read a handed file, and answers its name, type and size, for an action such as "Publish": only its
uploader or a tenant administrator may, else 403 `file_refused`. A record that owns the file then opens it to whoever may read
the record, a visitor included, where an administrator opened that field ([API](../engine/api-reference.md#get-apidatacollectionidfilesfield)). Engines after 3.0.0-beta.155.

`read` takes only an id of `read` (any other throws 403 `file_not_granted`, even
your caller's own file). The engine holds the bytes whole: one action reads at most
the `max_upload_size_mb` setting (one upload's worth, 50 MB by default) in all, 413
`file_too_large` past it. `put` stores the one file of `write`, once (409 for a
second): private, your caller's own upload, counted against their quota (413
over it, 413 past `maxBytes`); `contentType` is used only when neither the bytes
nor the name say what the file is. Both act as your caller through
`/api/storage`'s checks, in the request transaction: if the action then fails,
the file and its bytes go with it. The grant has one consumer: an action that
used `host.files` cannot also `enqueue(…, { files: true })`, nor the other way
round. Every call throws 403 `file_not_granted` when the request carried no
`$files`, and in an action another action ran. Needs `files`. Engines from
3.0.0-beta.123.

**A PDF from an action** (ADR 0062 step 5): `host.pdf.render(html, options)`,
with the `documents` capability, renders HTML through the engine's renderer and
resolves to the PDF's bytes; it stores nothing. Hand the document to the caller
the way an export does: put it in the request's `$files.write` and answer its id.

```ts
const pdf = await host.pdf!.render(html, { pageSize: 'A4', orientation: 'portrait', margin: 40 });
const out = await host.files!.put(pdf, { contentType: 'application/pdf' });
return { file: out.id };
```

The renderer lays out the HTML's text and fetches nothing: headings, paragraphs,
list items and tables. A table takes the width of the page; its columns get their
widths from their text, which wraps in its cell. `colspan` and `rowspan` count, a cell
is bold as a `th` or when all of it is in `b` or `strong`, and `align="right"` or
`"center"` (or `text-align` in the cell's own `style`) places it. First rows made of
`th` only are the header: underlined, and drawn again on each page. A table inside a
cell is drawn as text. Other CSS, images and the `<head>` are left out. Its font has the Latin, Greek and Cyrillic letters; a
character it cannot draw, such as a Chinese one, fails the render with `pdf_failed`
and is named in it, rather than leaving a gap in the document. Options are
`pageSize` (`A4`, `A3`, `A5`, `Letter`, `Legal`, or `80mm`: a till printer's roll, one
page as long as its text, always portrait, from the version after 3.0.0-beta.156), `orientation` (`portrait`,
`landscape`) and `margin` (points, 0 to 200; left out, 60, on the roll 12); any other key is 400
`invalid_input`, more than 5 MB of HTML 413, a failed render 502 `pdf_failed`,
no `documents` 403 `capability_required`. Engines from 3.0.0-beta.147.

`put(bytes, { tenantId })` stores the file in another unit, with the rule
`POST /api/storage/upload`'s `tenant_id` has (ADR 0075 decision 9): absent or
your caller's own unit stores it there, as always; a unit of your caller's write
set (`write_scope: "subtree"`) stores it in that unit, its bytes counted there,
so that unit's rows may own it (a row inserted with that `tenant_id`, or one
already there);
any other unit, whoever asks, throws 403 `unit_not_writable` and stores nothing.
The engine decides from your caller's assignment; the extension only names the
unit. Anything but a string throws. Engines from 3.0.0-beta.145.

---

## 5. Writing engine code

### The entry point

```ts
import type { ZveltioExtension } from '@zveltio/sdk/extension';
import { actions } from './actions.js';

const extension: ZveltioExtension = { actions };
export default extension;
```

The module exports what runs and nothing else: `actions` and `routes`,
each a function by the name the manifest gives it. Jobs are the default export of
`engine/jobs.ts`, by name too. The name, the category and
the capabilities are the manifest's. Actions, jobs and declared routes, with
their manifest entries and every rule of `host`, are specified in
[authoring.md](authoring.md#actions-and-jobs) and
[authoring.md](authoring.md#declared-routes); [cookbook.md](cookbook.md)
has worked recipes.

An engine up to 3.0.0-beta.154 refuses a module without `register`, a member that
no longer exists: set `zveltioMinVersion` to 3.0.0-beta.155 or newer.

### Authentication — the fail-closed `/ext/*` gate

**Every route under `/ext/<your-extension>/*` requires an authenticated session
by default.** The engine mounts a fail-closed gate
(`middleware/extension-auth-gate.ts`) BEFORE your routes: an anonymous request to
any route you have not explicitly declared public gets `401` before it ever
reaches your handler. So a route you forget to guard is *safe by omission*, not
*exposed by omission* — the inverse of the old model, where a missing check
silently exposed the route (real holes shipped that way).

An anonymous caller gets the same `401` whether the extension is installed or
not, and whether the firm has it on or off: a public route of an extension the
firm turned off answers `401` too, as an absent extension does. A different
answer would list a firm's modules to anyone, which `GET /api/extensions` hides
on purpose (ADR 0047). A signed-in caller gets `404` for an absent or turned-off
extension and for a path no route serves.

**To make a route public**, declare it with `"access": "public"` in the
manifest's `routes`. The gate enforces **authentication**, never what the
request means: a webhook checks its sender's signature in the handler (see
[A webhook](#a-webhook-read-your-own-settings-enqueue-the-work)).

```jsonc
"routes": [
  { "method": "POST", "path": "/webhook/twilio", "access": "public", "handler": "twilio" }
]
```

**To let a program call a route with an API key**, declare it in
`apiKeyRoutes` as `"<METHOD> <pattern>"`:

```jsonc
{
  "name": "finance/invoicing",
  "apiKeyRoutes": ["GET /invoices", "GET /invoices/*", "POST /invoices"]
}
```

The key must hold `{ "collection": "$ext:<name>", "actions": [...] }` with the
action the method maps to — GET `read`, POST `create`, PUT/PATCH `update`,
DELETE `delete`. A `*` collection does
not reach it. Every route you do not declare answers a key `403
EXT_SESSION_REQUIRED`, as before. On a declared route:

- **The route acts as the key**: its `host.collections` writes and reads need
  the collections in the key's scopes too, and a key never exceeds the person
  who issued it.
- The request runs in its tenant's transaction with the key as the RLS actor
  (`zveltio.user_id = apikey:<uuid>`), as on the data API. A row rule's
  `user_id` and `user_email` resolve to the key's issuer (ADR 0028).

**Manifest `actions` need no `apiKeyRoutes` entry.** `POST /actions/<action>`
admits a key holding `$ext:<name>` with the action's declared permission action
(`execute` unless the manifest names another) — not `create`. Its writes go
through the data API as the key, so each collection the action writes must be
in the key's scopes as well: `execute` opens the action, not its collections.

`execute` on `$ext:<name>` is a wildcard: it runs every action of that
extension whose permission action is `execute`. To keep a key to one action,
name the action in the entry: `{ "collection": "$ext:finance/invoicing",
"actions": ["send"] }` runs `send` and no other action
([v2 entry 2](v2-candidates.md#2-api-key-execute-is-per-extension--breaking-shipped)).
The issuer must still hold the action's own permission. A name spelled like a
key verb (`read`, `create`, `update`, `delete`, `write`, `execute`, `*`) never
names an action: such an action is reached through its permission action only.
A name no installed action carries opens nothing, so a key may name an action
of an extension installed later.

A declaration changes the published package, so raise the manifest version;
a handler change also needs a repack.

**Who may do what is not yours to check**: the caller's grants, the row rules
and the column permissions bind each `host.collections` call (ADR 0002). The
gate cannot be switched off.

### A webhook: read your own settings, enqueue the work

A webhook (a payment provider, an SMS carrier, a SAML assertion) reaches a
declared route with `access: "public"`: there is no caller. Such a route reads
the collections **your extension declares** as the extension itself, through
`host.own`, and queues the job that does the writing, through `host.enqueue`
(ADR 0018, ADR 0062). That is all it may do:

- `host.own.read(collection, id)` and `host.own.list(collection, query)` read
  as the extension, an actor with no identity: a row rule on `user_id` admits
  no row, a `static:` rule binds. A `secret` field comes back in plaintext
  (ADR 0024) to this public handler, which anyone on the internet can call: use
  it to check the signature and never put it, or the record holding it, into
  the response.
- Writes are refused (403 `ext_public_route_read_only`): store the event in
  the job. Another extension's collection or an engine table is refused (403
  `ext_not_own_collection`), even one a job lists in `reads`. A `caller` route
  has no `host.own`: it reads as its caller through `host.collections`.
- It needs an approved `data:system`, as `host.enqueue` does.
- Every read, and every refused collection, is audited
  (`extension.route.read`: the declared route pattern, never the URL sent; the
  collection; the outcome; the ids returned, never a value). The row is written
  after the request settles, so it survives a failed request, and it is best
  effort, as the enqueue's audit is: a failed audit write does not fail the
  request.
- `host.collections` on a public route still reads as the tenant's `public`
  role (ADR 0020): use it for what an anonymous visitor may see (a sitemap).

```typescript
export const stripeWebhook: RouteHandler = async (request, { host }) => {
  const raw = await request.text();
  const { records } = await host.own!.list('billing_settings', { limit: 1, count: 'none' });
  const secret = String(records[0]?.stripe_webhook_secret ?? '');
  if (!secret) return Response.json({ error: 'not configured' }, { status: 503 });
  const event = await verify(raw, request.headers.get('stripe-signature') ?? '', secret);
  if (!event) return Response.json({ error: 'bad signature' }, { status: 400 });
  await host.enqueue!('applyEvent', event); // the job names /webhook/stripe in fromPublicRoutes
  return Response.json({ received: true });
};
```

Replay is yours to stop: the job skips an event id it has already stored.
On engines after 3.0.0-beta.134.

### Signing a person in

> **Experimental.** `signIn`, `signInRefused` and `signInProviders` are outside
> what extension-api v2 keeps stable, and may change in a new version of Zveltio
> ([what stays stable](authoring.md#what-stays-stable-extension-api-v2)).

An identity provider (a directory, an SSO service) proves who someone is; the engine
signs them in (ADR 0039). Declare the provider and the public route that starts
it, and hold `auth:session`:

```jsonc
{
  "permissions": ["auth:session"],
  "routes": [{ "method": "POST", "path": "/login", "access": "public", "handler": "login" }],
  "signInProviders": [{ "id": "directory", "label": "Directory", "kind": "credentials", "route": "/login" }]
}
```

```ts
export const login: RouteHandler = async (request, { host }) => {
  const { username, password } = await request.json();
  const person = await checkAtProvider(username, password).catch(() => null);
  if (!person) {
    await host.identity!.signInRefused({ provider: 'directory', identifier: username, reason: 'bad credentials' });
    return Response.json({ error: 'Authentication failed' }, { status: 401 });
  }
  try {
    const { user, headers } = await host.identity!.signIn({
      provider: 'directory', subject: person.dn, email: person.mail, name: person.cn,
    });
    return Response.json({ user }, { headers });
  } catch (err) {
    const { status = 500, message } = err as { status?: number; message: string };
    return Response.json({ error: message }, { status });
  }
};
```

- `signIn` finds the account by `email` (case-insensitively) or creates a
  verified, passwordless one. An existing account the tenant has no claim to —
  god, an instance administrator, another tenant's administrator — throws
  `account_exists` (403); a disabled one `account_disabled` (403); a person the
  tenant does not admit — a withdrawn member, or outside the default tenant
  anyone who is not its member, whom no account is created for —
  `not_a_member` (403). An account whose address nobody confirmed yet may be a
  stranger's: your sign-in confirms it and ends its password, linked providers and
  API keys, or, where it has a passkey or TOTP, asks for that factor first
  ([authentication](../engine/authentication.md#an-address-somebody-else-registered-first)). The engine
  opens the session, ends the person's other sessions once the request commits,
  and writes `auth.login_success` with the provider and a keyed hash of the
  subject (`subject_hash`), never the subject itself.
- `headers` carry the session: `Set-Cookie`, and `set-auth-token` for a caller
  that sent no session cookie (a native or server client, as for the engine's
  own sign-in). Answer with them.
- `signInRefused` writes `auth.login_failed` for a refusal at your provider; a
  refusal by the engine is already audited. `identifier` is what the person
  typed, never a secret; the trail keeps a keyed hash of it (`identifier_hash`),
  the same for every attempt with that identifier in the tenant. `reason` is
  kept as given: name no person in it.
- Only on a declared `public` route, of an extension holding `auth:session`,
  for a `provider` it declares; anywhere else each call throws (without an
  approved `auth:session`, `capability_required`, 403, and the providers are
  not listed).
  There is no way to open a session for a user id of your choosing.
- Engines from 3.0.0-beta.113.

### Provisioning a directory

A foreign system that manages people — an identity provider speaking SCIM, a
directory sync — keeps the accounts it provisioned through `host.identity`
(ADR 0039 decision 9). Hold `identity:provision` and call it from a declared
`caller` route the foreign system reaches with an engine API key (ADR 0045):
list the route in `apiKeyRoutes`, and a tenant administrator issues the system
a key holding `$ext:<your name>` for the route's action, which it sends as
`Authorization: Bearer zvk_…`. The engine checks the key before your handler
runs (401 nobody or another tenant's key, 403 a key without the scope), and
the directory answers only a caller whose author administers the running
tenant — the signed-in person, or the person who issued the key (`admin`, as
the engine's own users routes); anyone else is `admin_required` (403). Your
route checks nothing:

```json
"routes": [{ "method": "POST", "path": "/v2/Users", "access": "caller", "handler": "createUser" }],
"apiKeyRoutes": ["POST /v2/Users"]
```

```ts
export const createUser: RouteHandler = async (request, { host }) => {
  const body = await request.json();
  try {
    const account = await host.identity!.provision!({
      subject: crypto.randomUUID(), // your id for the account, kept by the engine
      email: body.userName,
      name: body.displayName,
      active: body.active !== false,
    });
    return Response.json({ id: account.subject, active: account.active }, { status: 201 });
  } catch (err) {
    const { status = 500, code, message } = err as { status?: number; code?: string; message: string };
    if (status >= 500) throw err;
    return Response.json({ code, error: message }, { status });
  }
};
```

- **You reach only the accounts you provisioned,** in the tenant the request
  runs in. The engine keeps the link between each account and your extension;
  another provider's account, another tenant's, a member an administrator
  invited — each is `no_such_user` (404) to `update`, `setActive` and
  `remove`, `null` to `get`, and absent from `list`.
- **`provision` creates a new account only**, verified and passwordless, makes
  it a `member` of the running tenant and links it. An address that already has
  an account — whoever holds it — is `account_exists` (409): an existing
  account joins a tenant by invitation, which proves control of the address.
- **`setActive(subject, false)`**: on a single-tenant instance it blocks sign-in
  by every method, ends the sessions and stops push notifications on every
  device; on a multi-tenant one it ends the
  membership here, and blocks sign-in only when no tenant is left in force.
  `true` undoes what your `false` did, never an administrator's block or end
  date. **`remove`** removes the membership, ends the sessions and stops push
  notifications when no tenant is left in force, and deletes the account when nothing else holds it.
- A membership the business ended (or that has not started) is read and
  removed, not changed: `update` and `setActive` throw `not_in_force` (403). An
  account that is no longer this tenant's alone (a member elsewhere, an instance
  admin) keeps its profile: `update` throws `user_not_owned` (403).
- Each call is a whole act in the request's transaction, and the engine writes
  its audit entry (`identity.provisioned`, `identity.updated`,
  `identity.active_set`, `identity.removed`) with `ext:<your name>` as the
  actor, and on a `caller` route the principal that called (`caller`:
  `apikey:<id>` or the user id). A refusal throws with `code` and `status`;
  caught, the request still commits what earlier calls wrote — throw it on to
  roll the request back.
- Only on a declared route of an extension holding an approved
  `identity:provision` (else `capability_required`, 403): a `caller` route as
  above, or a `public` route that authenticates its caller itself (ADR 0039);
  anywhere else each call throws.
  Engines from 3.0.0-beta.114. `auth/scim` is the reference.

### Reading files at runtime

Your extension is delivered as **one bundled JavaScript file** plus the files
your own repository ships beside it. `node_modules` does not travel with it. Two
consequences, and the difference between them has already cost a shipped
feature:

**`import.meta.dir` is fine for your own files.** It stays dynamic through
bundling and resolves, on the installation, to the directory your extension was
extracted into, so a file shipped beside the bundle is read with
`Bun.file(join(import.meta.dir, 'templates/letter.html'))`.

**A dependency that reads its own files at runtime will not work.** The bundler
replaces `__dirname` inside a CommonJS dependency with the absolute path it
resolved *on the machine that packed the extension*, and that dependency's data
files are not in the bundle and not in the archive. The result runs correctly
for the author and fails for every installation — the worst shape of defect,
because local testing confirms it.

This is not hypothetical. `operations/traceability` generated its PDF labels
with `pdfkit`, which loads font metrics with
`readFileSync(__dirname + "/data/Helvetica.afm")`. The shipped bundle contained:

```js
var __dirname = "/home/<the packer>/zveltio-extensions/node_modules/pdfkit/js";
```

Labels printed on exactly one machine in the world. It was repaired by moving to
`pdf-lib`, which carries its font metrics inside the library.

**The rule:** choose dependencies that work from memory. Before adopting one,
grep it for `__dirname`, `__filename` and `readFileSync` — if it loads data from
its own package directory, it cannot be bundled into an extension. `scripts/
check-bundle-build-paths.ts` fails the build if a packed bundle carries a path
like the one above, but it can only tell you afterwards; the library choice is
where this is decided.

---

## 6. Data: declared collections

An extension's data lives in collections it declares in
`schema/collections/` and lists in the manifest's `collections`. The engine
creates them when the extension is enabled, owns their structure, applies a
later version's additions, and serves them through the data API with the
tenant's grants, row rules and column permissions. There is no migration,
no table name and no SQL in an extension. Field types, relations, unique
indexes, `defaultGrants`, `writtenBy` and what a purge removes:
[authoring.md](authoring.md#collections--declared-created-by-the-engine).

## 7. Reacting to writes

A rule that must hold on a write is an **action** that makes the write
(`ActionRefusal` refuses it; `expect` re-checks a field on the locked row).
Work that follows a write (an email, a PDF, a remote call) is a **job** the
action enqueues: it runs after commit and is retried. Recipes 4 and 5 in
[cookbook.md](cookbook.md). Validation and transition rules on a collection
are the engine's (CEL).

## 8. Using another extension

Run its action: `host.actions.run(extension, action, input)`, with the action
named in `calls` and the extension in `dependencies` or
`optionalDependencies` (ADR 0014). Read its collections by listing them in
`reads`; the caller's grants decide, and one of an optional extension that is
not installed answers 404.

## 9. Scheduled work

A job declares a clock with `schedule`: five cron fields (minute, hour,
day of month, month, day of week; `*`, `n`, `a-b`, `a,b` and `/step`), in
UTC (ADR 0048 decision 1, from 3.0.0-beta.126).

```json
"jobs": [{
  "name": "syncAll", "input": { "type": "object", "additionalProperties": false },
  "reads": ["mail_accounts"], "writes": ["mail_accounts"],
  "schedule": "*/5 * * * *"
}]
```

- At each occurrence the engine enqueues the job once in every active tenant
  where the extension is active: not in a tenant that turned it off, not in a
  suspended one, nowhere while it is disabled. One transaction queues every
  tenant's job or none.
- The job has no caller and no author, with input `{}`: it acts as the
  extension within its `reads` and `writes`, and a row rule on a caller value
  keeps no row for it (ADR 0040). Its run records
  `enqueuedBy: "ext:<name>:schedule"`.
- With `"scheduleFor": "mail_accounts"` beside `schedule`, the job runs once per
  person who created rows of that collection in the tenant, with that person as
  its author (ADR 0093): what it stores is theirs, and their row rules bind it.
  Of the named collection it reaches only their rows, an administrator's run
  too. A row nobody created, a blocked account and a person no longer in the
  tenant get no run. The collection is one the extension declares and the job
  reads.
- Several replicas enqueue each occurrence once. After downtime the job runs
  once to catch up, not once per missed occurrence; a schedule written in the
  middle of a minute runs that minute's occurrence at once.
- An occurrence that comes while the database cannot answer, or on a replica
  that has not loaded the extension yet, is tried again for about five minutes,
  on any replica, and still queues each run once. Of several occurrences waiting
  for the extension, only the latest is made.
- The load refuses an expression it cannot read, a scheduled job without
  `data:system`, and an input schema that refuses `{}`; `extension validate`
  checks the first two.
- A disabled, uninstalled or removed extension's schedule is dropped at its
  next occurrence. A job the clock queued and the extension then turned off
  for a tenant still runs, as any queued job does.

**Run it now** while you write it, instead of waiting for the clock:

```bash
zveltio extension run-job syncAll                    # from the extension's folder
```

It makes one occurrence: one run per tenant (or per person, with `scheduleFor`),
input `{}`, the same `enqueuedBy`. The schedule itself does not move. Like
`extension dev`, it needs an engine started with `NODE_ENV=development`, and
takes `--url`, `--name` and `--dir`.

**A job may send mail** (ADR 0092), so what the clock did reaches someone
outside: an invoice it issued, with its PDF. Declare `"mail": true` on the job
and `mail:send` (and `documents` for the PDF) in `permissions`:

```ts
const claim = await host.collections.update('invoices', id, { email_status: 'sending' }, { expect: { email_status: ['due'] } });
const content = await host.pdf.render(html); // as an action's
await host.mail.send({
  to: ['client@example.com'], // 1 to 10 bare addresses
  subject: 'Invoice 7',
  text: 'Attached is invoice 7.',
  replyTo: 'office@firm.example', // the sender is always the configured one
  attachments: [{ filename: 'invoice-7.pdf', contentType: 'application/pdf', content }],
});
```

It goes through the mail server set in Settings or `SMTP_HOST`. A sent message
cannot be rolled back, so each host call of such a job has its own transaction,
as with egress, and `timeoutSeconds` may go to 900: claim the record before
sending and write the outcome after, or a retry sends twice. A run sends at most
50 messages, each with at most 5 attachments and 10 MiB of them, and its audit
row counts them (`mailed`). Errors to write on the record: 409
`mail_not_configured`, 502 `mail_failed` with the server's answer, 400
`invalid_input`, 413 `payload_too_large`, 403 `capability_required`.

A job, not an action: a clock has no caller. A clock someone else keeps (system
cron, the platform's scheduler) still calls a declared public route that
enqueues the job (ADR 0018), or a flow with a `cron` trigger and a `webhook`
step does, where the engine's URL is a public address.

## 10. Studio: views and translation

A page is a `zveltio.view/2` document under `studio/schemas/`, named by
`manifest.studio.pages[].schema`. It names collections, fields and actions;
Studio, `@zveltio/react` and any other front end draw it, and nothing is
built (ADR 0042). The format, the kinds, navigation and what
`extension validate` checks: [ui-model.md](ui-model.md). No extension code
runs in a browser; a screen that needs code is a front-end package outside
the extension.

### Field types

A collection file uses the engine's field types; an extension adds none of its
own, on the server or in the Studio. How a value is shown is the view's part:
the column formats and inputs in [ui-model.md](ui-model.md).

### 10.5. Translating your extension

Zveltio ships **nine locales** — `en`, `ro`, `fr`, `de`, `es`, `it`, `nl`, `pl`,
`hu` — and the Studio is fully translated in all of them. An extension that
ships English-only text is visibly a bolt-on, so `zveltio extension validate`
checks this and CI runs it.

#### Where the keys live

```
your-extension/
  studio/
    messages/
      en.json   ro.json   fr.json   de.json   es.json
      it.json   nl.json   pl.json   hu.json
```

One file per locale, **all nine, with identical key sets**. `en` is the source
of truth for which keys exist. Namespace your keys with your extension id,
dotted: `finance/quotes` → `finance.quotes.*`.

```json
{
  "finance.quotes.title": "Quotes",
  "finance.quotes.form.validUntil": "Valid until"
}
```

Studio merges every extension's catalogue with its own at build time
(`bun run i18n:merge` in `packages/studio`).

You can write the English file alone and have the rest drafted:

```bash
zveltio translate studio/messages --locale ro,fr,de,es,it,nl,pl,hu --with "<command>"
```

`<command>` is any program that reads a request on its input and answers in JSON. The request
carries Zveltio's glossary, so your extension says "collection" the way Studio does; `--glossary`
adds your own terms. A text that is there is never touched, and `studio/messages/drafts/` lists the
drafts nobody has read yet. See [the CLI page](../engine/cli.md#zveltio-translate).

#### Three rules, and the reason for each

**1. Reuse the shared vocabulary instead of minting a key.** `common.*` and
`ext.*` are the host's generic words — Save, Cancel, Status, Name, Price,
Currency, "Delete this item?" — and you may use them without shipping them.
Nobody needs a thirtieth private key for "Save". The full list is
[`packages/sdk/src/validate/shared-message-keys.ts`](../../packages/sdk/src/validate/shared-message-keys.ts);
if a genuinely generic word is missing, add it to `messages/core/` in the host
rather than privately.

**2. Never use another extension's keys.** `crm.form.currency` resolves on your
machine because the Studio bundle is the union of every installed extension. Ship
your extension to a host without `crm` and the user sees the raw key. If you
genuinely depend on another extension, declare it in `manifest.dependencies` —
then its keys are legitimately yours to use, the same rule the endpoint check
already applies.

**3. Never rely on the host's core catalogue for your own text.** An extension
whose translations live in the host renders correctly only on a host that already
knows about it. That is not a property an installable extension can have, and it
is fatal for a third-party one.

#### A text that counts

"{count} files" is wrong for one file, and Romanian says "5 fișiere" but "20 de fișiere". Write
a form for each kind of number a language has:

```json
"quotes.selected": {
  "declarations": ["local countPlural = count: plural"],
  "match": {
    "countPlural=one": "{count} quote selected",
    "countPlural=*": "{count} quotes selected"
  }
}
```

Romanian and Polish also need `countPlural=few`. This works for the texts a page of yours
calls with a number. A label in a view is one text, so keep it free of numbers. The engine sends
such labels to front ends other than Studio, and leaves out the texts with forms.

#### Your catalogue is yours, and it travels

Declare the namespaces you own in `manifest.i18nPrefixes`:

```json
{ "i18nPrefixes": ["invoicing", "finance.invoicing"] }
```

**Declared, never derived from your directory.** `finance/invoicing` owns
`invoicing.*` — path and namespace do not correspond, and a rule that assumed
they did was written once and reverted before commit for flagging 106 correct
keys. It is a **list** because a top-level prefix is not exclusive either:
`finance.*` is written by six extensions. Claim your namespace at whatever depth
you actually use.

Two rules follow. `check-extension-i18n-namespaces.ts` checks both for the first-party
extensions, and the engine leaves out of its answer any key that breaks one, so
its label shows as the key itself:

- **Every key you ship falls under a prefix you declared.** A stray key belongs
  to nobody.
- **You may not ship `common.*` or `ext.*`.** That is the host's shared
  vocabulary — you may *reference* it freely (that is what it is for), but the
  merge layers extensions over core, so shipping `common.cancel` would replace
  the host's own word on every screen in the product, not just yours.

Why this suddenly matters: your catalogue no longer stays in the Studio build.
`GET /api/extensions?messages=<locale>` attaches it to your entry, so a front end
without Studio's message files — anything not our Studio — can resolve the labels
in your page schema. Those hosts merge the per-extension catalogues themselves,
last-one-wins, which is why disjointness stopped being tidiness and became
correctness.

The engine never merges them. It carries your catalogue as your artefact, without
the keys that are not yours.

#### Views

In a view, every user-visible string **is a key**: `title`, `label` and `confirm`
are resolved against the bundle:

```json
{ "field": "bind_dn", "label": "auth.ldap.ui.bind_dn" }
```

The host falls back to rendering the string literally when a key is unknown, so a
typo is silent — the user just sees `auth.ldap.ui.bnid_dn` in the form. This is
exactly why the validator checks views: they are data, so every slot can be
verified precisely, with no source parsing and no guessing at what is prose.

#### What `validate` reports

| | |
|---|---|
| `VIEW_REFERENCE` | **Error.** Also a key-shaped string that resolves in neither your catalogue nor the shared vocabulary. The user sees the raw key. |

```bash
zveltio extension validate --dir path/to/your-extension
```

#### Two things that catch people out

**Untranslated does not mean English.** Several extensions shipped hardcoded
*Romanian* — `Proces Verbal`, `Alocat:`, `TVA 19%` — which a French operator saw
as Romanian. If you sweep for untranslated text by looking for English prose, you
will walk straight past it.

**Don't put literal braces in a message.** `{…}` is a parameter. `{{record}}` is left as
it is written, but `{{record.name}}` is easier to read, and to translate, as a parameter:

```svelte
{m['flowEdit.emailBodyPh']({ token: '{{record.name}}' })}
```

---

## 11. Testing

An action or a job is a function of `(input, host)`. `testHost` of `@zveltio/sdk/testing` is that host in memory, held to your
manifest and your collections: recipe 9 in [cookbook.md](cookbook.md). The engine's part (the permission, row rules, computed fields)
needs a real engine and Postgres; the first-party extensions run `testing/ext-harness.ts` in `zveltio-extensions` against the packed
bundle.

### Running tests

```bash
bun test           # all tests
bun test --watch   # watch mode
bun test routes    # only files matching "routes"
```

---

## 12. Local development loop

### The `dev` command

```bash
# Terminal 1 — keep the engine running.
cd packages/engine && bun run dev

# Terminal 2 — watch your extension.
cd zveltio-extensions/content/my-feature
zveltio extension dev
```

Two concurrent loops:

1. **Engine watch** — per-file `fs.watch` over `engine/**/*.{ts,js}`,
   debounced 250ms. On change, POSTs `{ name }` to
   `<engine>/__zveltio_dev_reload`. The engine clears the cached module +
   scoped state (services, queryAlter, entityAccess, cron schedules) and
   re-imports via the existing cache-buster query string. Next request
   hits the new code; no engine restart.
2. **Studio watch** — runs `bun run dev` inside `studio/`. Vite handles
   browser HMR; the CLI just keeps the process alive. Skip with
   `--no-studio` when you're only touching backend code.

The endpoint is mounted only under `NODE_ENV=development` or `test` — an
unset `NODE_ENV` is production (ADR 0058). If `zveltio extension dev` exits
with "Engine returned 404 on `/__zveltio_dev_reload`", restart the engine with
`NODE_ENV=development` (`bun run dev` and `zveltio dev` set it).

A changed collection (`schema/collections/`) still needs the extension turned
off and on in `/admin/extensions`: the watcher only re-imports the code.

### Sign it, once per developer

An unsigned directory never runs — not on the runner, not in
development or test (ADR 0056 amendments 2026-11-18 and 2026-11-21). Your own extension loads at level 3
on a key you trust: `zveltio keys generate --id <id>` once, its public half
(`zveltio keys export <id>`) on the engine's `OPERATOR_PUBLIC_KEYS_JSON`, then
`zveltio extension pack` and `zveltio extension sign --dir . --key-id <id>`
after each change before enabling or reloading it. The steps are in
[signatures](signatures.md#your-own-extensions-level-3). A checkout of the
first-party extensions is signed with a development registry key instead
(`bun scripts/sign-as-registry.ts <dir> --key-id <id>`, ADR 0056 amendment
2026-11-21): [signatures](signatures.md#a-first-party-source-checkout).

### Where extension files live (`EXTENSIONS_DIR`)

The engine resolves the extension base directory in priority order:

1. **`EXTENSIONS_DIR`** — explicit env var (recommended for monorepo dev)
2. **`./extensions/`** under the process CWD
3. **Sibling `../zveltio-extensions`** when that folder exists
4. **`./extensions/`** as the default install target

Clone the official extensions repo next to the monorepo, or set:

```bash
export EXTENSIONS_DIR=/path/to/zveltio-extensions
```

**Do not treat `packages/engine/extensions/` as source code.** That path is
gitignored and holds marketplace install artifacts. Stale copies (e.g. an old
`crm` without `GET /ext/crm/briefing`) override nothing — but if you symlink or
set CWD oddly, you can accidentally load the cache instead of the sibling repo.
When in doubt, set `EXTENSIONS_DIR` explicitly and clear the cache.

`ZVELTIO_EXTENSIONS_PATH` loads an **additional** tree of extensions (CI uses
this). Day-to-day dev should use `EXTENSIONS_DIR`.

### Studio dev vs embedded Studio

**Embedded (simplest):** build Studio and copy into the engine:

```bash
# from zveltio repo root
bun run studio:build && bun run studio:embed
# open http://localhost:<PORT>/admin  (same origin — no CORS)
```

**Split dev (Vite HMR):** run `bun run dev` in `packages/studio` and point API
calls at the engine:

```bash
VITE_ENGINE_URL=http://localhost:3400 bun run dev   # match engine PORT
```

Add Studio origins to the engine's `CORS_ORIGINS` (e.g.
`http://localhost:5173`). Without `VITE_ENGINE_URL`, Studio defaults to
`window.location.origin` (`:5173`) and API requests go to the wrong host.

### Debugging

- Engine logs to stdout with OTel trace IDs. Match a trace across services in
  Grafana / Jaeger (if observability stack is up).
- Studio runs in the browser — open devtools. The `window.__zveltio_debug`
  object exposes the loaded extension list.
- Set `EXT_LOG_LEVEL=debug` for verbose extension loader output.

---

## 13. Publishing

### Pre-publish checklist

1. Run `zveltio extension validate` — must exit 0.
2. Bump `manifest.version` per semver.
3. Run tests: `bun test`.
4. Update your `README.md` and `CHANGELOG.md`.

### Keypair setup (one-time)

The CLI signs every archive with an Ed25519 keypair stored locally. Generate
one before your first publish:

```bash
zveltio keys generate --id my-publisher-key
```

The id is letters, digits, `.`, `_` and `-`. The private half lands in `~/.zveltio/keys/<id>.json` (mode 0600 on POSIX,
user-only ACL on Windows). The public half prints once — paste it into the
engine's `REGISTRY_PUBLIC_KEYS_JSON` env (self-hosted installs) or hand it to
the registry admin. Back up the private file: losing it means re-keying every
extension you publish.

To list existing keys:

```bash
zveltio keys list
```

To print the public entry again later:

```bash
zveltio keys export my-publisher-key
```

### Publishing

```bash
# Full flow: pack → build → validate → archive → sign → upload to registry.
zveltio registry login        # once: approve a publish token in the browser
zveltio extension publish
```

What happens in order:

1. **Pack** — `zveltio extension pack`: the engine bundle and the manifest's
   engine + integrity blocks. Skip with `--no-pack` (or `--no-build`).
2. **Build** — runs `bun run build` inside `studio/` if present. Skip with
   `--no-build`.
3. **Validate** (S4-04) — manifest schema, peerDep allow-list,
   collections and views, no SQL migration, bundle quota, bundle built from its
   source. Same checks as `zveltio extension validate`, run on what pack and
   the build left, which is what ships. A failure stops the publish with exit
   1: nothing is archived, signed or uploaded. Skip with `--no-validate`
   (only when re-publishing an emergency hotfix; not recommended).
4. **Archive** — `tar -czf` of the extension folder's regular files, leaving
   out every name starting with `.` at any depth (`.env`, `.npmrc`, `.git/`,
   `.zveltio/`, `.DS_Store`: a developer's machine, never the extension),
   `node_modules/`, `dist/`, leftover `*.zvext` files and the root
   `signature.json`. A symbolic link stops the publish.
5. **Sign** — Ed25519 over `sha256(archive)`. Picks the only key in
   `~/.zveltio/keys/` automatically, or `--key-id <id>` to override. The
   resulting `<archive>.sig` envelope mirrors what the engine's
   `verifySignature` expects (S1-01).
6. **Upload** — multipart `POST` to
   `<registry-url>/api/v1/extensions/publish` with the bearer token. Default
   registry URL: `https://registry.zveltio.com` (override via
   `--registry-url` or `ZVELTIO_REGISTRY_URL`).

### Local-only mode

For CI, air-gapped deploys, or manual review, skip the upload and write the
artifacts locally:

```bash
zveltio extension publish --output ./dist
# → ./dist/<name>-<version>.zvext
# → ./dist/<name>-<version>.zvext.sig
```

The `.zvext` is a plain `.tar.gz`. The `.sig` is the JSON envelope. Upload
both to your registry of choice — the engine's `downloadExtension` fetches
the `.sig` as a sibling of the archive URL.

### Dry-run

To exercise the pipeline without producing an archive (e.g., to assert that
`extension validate` would pass in CI):

```bash
zveltio extension publish --dry-run
```

Runs validate + build, then exits cleanly. No archive, no signature, no
upload.

### Token sources

The registry token is read in this order:

1. `--token <token>` on the command line.
2. `ZVELTIO_REGISTRY_TOKEN` environment variable (CI: mint one with
   `zveltio registry token create --scope publish`).
3. The token `zveltio registry login` kept for that registry.

Missing token → CLI exits with a hint to use `--output` for local-only
shipping.

### Today's caveat

The upstream `registry.zveltio.com/api/v1/extensions/publish` endpoint is
still being implemented. Until it lands, `--output <dir>` is the practical
path: build + sign locally, then upload the resulting `.zvext` + `.sig` to
any HTTPS host you control. The engine's `downloadExtension` already
verifies the signature regardless of where the archive is served from, so
self-hosted registries work today.

### Version policy

- **Patch**: bug fixes, no API change. Auto-approved.
- **Minor**: backwards-compatible additions. Auto-approved.
- **Major**: breaking changes. Manual review.

Republishing the same version is forbidden.

---

## 13.5. Isolation tiers (be honest about what you ship)

Every extension runs as a worker (ADR 0062); Zveltio offers two runtime tiers. Pick based on
**who wrote the code** and **what they're trusted with**, not based on
performance hopes.

### Tier 1 — `worker` (every extension, ADR 0062)

The extension runs in a process of its own — on the extension runner in
production, a child of the engine elsewhere. It is declared model only: the
host forwards each declared route and action over a channel and answers the
`host` calls they make.

- **Performance:** ★★★★ — +0.5–2 ms per route hit (one IPC hop), and one
  more per `host` call
- **Crash isolation:** ✅ — an uncaught exception in worker code
  doesn't take the engine down. alpha.122 added auto-respawn with
  exponential backoff + heartbeat-based hang detection; five crashes in ten
  minutes disable it (ADR 0056)
- **Memory isolation:** ⚠️ partial — a separate process, bounded by the
  runner's limits (`RLIMIT_AS` caps virtual memory, not RSS; the cgroup is what
  protects the engine). The engine does not measure its RSS.
- **DB credentials:** ✅ — worker never sees `DATABASE_URL`, and no SQL
  crosses: the host refuses every `db` statement a worker sends (RFC
  extension-model-v3 decision 2); data goes through `host.collections`
- **`host` only:** A declared route's `host` is `host.collections`, answered as the
  caller, and `host.identity`, answered by the engine exactly as on any
  route with that manifest `access` (same capability, route and admin checks;
  `signIn`'s session headers come back as a `Headers`). `host.own` and
  `host.enqueue` are answered by the engine as for any route (see
  [A webhook](#a-webhook-read-your-own-settings-enqueue-the-work)), and so is
  `host.files` (ADR 0034: put and delete as the caller, the bytes crossing
  the channel; engines after 3.0.0-beta.147)
- **Actions** (ADR 0056): the engine mounts
  `POST /ext/<name>/actions/<action>` ahead of the worker's own routes and
  makes every check there; the worker runs the function, and each `host` call
  is answered by the host the engine built for that request — as its caller, in
  its transaction. An `ActionRefusal` crosses as its status and code
- **Transactions:** a route request or action is one database transaction,
  so what its `host` calls wrote is committed when the handler
  answers, rolled back when it throws, times out (30 s) or the worker dies
- **Fails alone** (ADR 0056):
  - *Timeout.* A route or action that has not answered within
    the request's hard timeout (30 s) answers `504 extension.timeout`; the
    statement running on its request's connection is cancelled
    (`pg_cancel_backend`, only while that connection is still in the same
    transaction), so the request rolls back and every lock it held is released
    at the timeout.
  - *Concurrency.* One extension serves at most a quarter of the pool's
    connections' worth of requests at once (`DB_POOL_MAX / 4`, at least 1); a
    request's nested calls into it count once. One more answers
    `503 extension.busy` with `Retry-After: 1` before it reaches the worker. Its
    job-runner jobs take every runner slot but one
    (`ZVELTIO_JOB_RUNNER_CONCURRENCY - 1`, at least 1).
  - *Hangs.* When a route or action times out, the engine pings its process;
    no answer within 2 s (a loop holds its event loop) and the process is
    killed and respawned. The log line names the call, the extension and its
    key: `crash 1/5: hang: action "x" ran past its 30000ms deadline …; killed`.
    A process that only waits (on the engine, a timer) answers and is kept.
  - *CPU.* On bare metal each extension's unit gets 10% of one core
    (`CPUQuota=10%`, `CPUWeight=10`; an operator raises it with `systemctl edit
    zveltio-ext-runner@<instance>`), 20% for the first 250 ms after a cold
    start (ADR 0062 F26). In a container its process runs at nice 10,
    within the runner container's limit (ADR 0062, F20).
  - *Crashes.* An exit, a missed heartbeat, a hang or a failed respawn counts as a
    crash. Five within ten minutes and the extension is disabled: not
    respawned, its routes and actions answer `503 extension.disabled` with the
    reason, and health shows it. Disable and enable it again (or restart the
    engine) once it is fixed. A call whose worker died under it answers
    `503 extension.unavailable`.
  - *Logs.* Every error, timeout, refusal past the limit and crash is logged as
    `[ext:<name> key=<signing key id>]`: the operator key its signature verified
    against, else the registry key of the archive kept with its files, `absent`
    for an unsigned one.
  - *Record.* The disable writes an `extension.crash_disabled` audit row, and
    the marketplace list (`GET /api/marketplace`, `zveltio extensions list`)
    shows it not running, with the reason as its `last_load_error`. It is not
    kept as disabled: a restart starts it again.
- **Started on use, stopped when idle** (ADR 0062 d3): the engine verifies a
  worker at load — its signature, its bundle, a runner that can serve it, and
  its `init` (actions and routes pair with the manifest), run once per signed bundle and engine runtime, so a broken extension
  is still refused at load — mounts its routes and actions, and starts no
  process. Its first call starts it and waits for it (one start for every
  caller arriving meanwhile): an action over HTTP or from another extension's
  `host.actions.run`, a declared route, public (webhook) routes included, and on
  the runner a job, whose queue wakes its unit only when a job waits. A request
  the engine refuses (no session, no permission, switched off for the firm)
  starts nothing. Measured cold on a 2 vCPU systemd host: ~0.5-0.6 s per
  extension under the unit's default CPU cap (~0.13-0.25 s without it), most of
  it the runner unit's start (ADR 0062 step 2b). After its idle timeout (5 minutes; the operator's setting) with no
  call, route request or job run in it, the engine stops it — the whole runner
  unit on systemd — as the state `idle`: no crash is counted, nothing is
  respawned, its crash history is kept, and health and the marketplace list
  show `idle`. A stop the engine did not order (an OOM kill, `systemctl stop`)
  is still a crash. Heartbeats run only while it runs. An operator keeps an
  extension **always on** (started at load, never idle-stopped) or changes its
  idle timeout with `PUT /api/marketplace/<name>/runtime` or the Studio's
  Configure dialog; the manifest has no say. `finance/invoicing` and
  `operations/pos` default to always on. Correctness never depends on it: every
  call reaches the extension through the engine, which starts it first.
- **Limitations:** no streaming responses (body buffered); no services or
  event listeners (a change event is a job, ADR 0035)
- **Declared model only** (ADR 0056 d1, amendment 2026-11-21; RFC
  extension-model-v3 phase D slice 4): a registry-signed community extension
  (level 2) and an operator-signed one (level 3) — every extension that runs on
  the runner, since an unsigned one never runs, in tests too — declare
  collections, actions, jobs and routes. The host answers only a declared
  route's or action's `host` calls; any other frame — SQL, a service, an
  event, forged or not — runs nothing; only the manifest's `routes` are
  served; `engine/migrations/*.sql` refuses the load
- **Who runs here:** every extension, first-party included. Its signed level is 0 (registry signature that states
  the first-party tier: may list `"*"`, ADR 0053 d5, ADR 0062 d2), 2 (registry
  signature, any other tier) or 3 (operator key)

Nothing to set: the engine decides. It
must be bundled (`engine.bundled: true`, which `zveltio extension pack` does).

Inspect runtime state at `GET /api/admin/extensions/health`:

```json
{
  "engine_rss_mb": 412,
  "engine_heap_used_mb": 187,
  "extensions": [
    { "name": "crm", "isolation": "inline", "status": "running" },
    {
      "name": "third-party-thing",
      "isolation": "worker",
      "status": "running",
      "recentCrashes": 1,
      "concurrencyLimit": 10,
      "keyId": null,
      "workerGeneration": 3,
      "lastCrashAt": "2026-05-31T12:14:02.000Z",
      "inFlightRequests": 2,
      "totalRequests": 1847,
      "routes": 7
    }
  ]
}
```

`status` is `running`, `crashed` (between a crash and its respawn) or
`disabled` (with `disabledReason`); `recentCrashes` counts the last ten
minutes; `inFlightRequests` and `totalRequests` count routes, actions and
service calls made in a request. A disabled extension also fails the
`extensions` check of `GET /api/health/deep`.

### How the tier is decided

Where an extension runs is the engine's choice (ADR 0062 d1): every extension
runs as a worker, whatever the tier. There is
no manifest field for it: `engine.isolation` was removed, and a manifest that
has it is refused. Your **publisher tier** decides what an extension may use
(level 0 may list `"*"`), never where it runs.

| Publisher tier | How you get it |
|----------------|----------------|
| `first-party`  | Zveltio team (the official extensions) |
| `verified`     | Enrolled by a marketplace admin after review of your identity / track record |
| `community`    | Default for any newly enrolled publisher |

The registry stores your tier against your signing key
(`allowed_publishers.tier`) and exposes it at
`GET /api/dev/publisher/self`.

#### Before your first publish

```bash
# 1. Generate + export your signing key, email it for enrollment
zveltio keys generate
zveltio keys export <keyId>   # → marketplace@zveltio.com

# 2. Check what tier you've been granted
curl -H "Authorization: Bearer $ZVELTIO_REGISTRY_TOKEN" \
  https://registry.zveltio.com/api/dev/publisher/self   # → { "tier": "...", "allows_inline": ... }

# 3. Pack
zveltio extension pack

# 4. Publish
ZVELTIO_REGISTRY_TOKEN=zvt_… zveltio extension publish
```

### Tier 2 — subprocess / WASM (not implemented)

True OS-level RSS isolation, OOM-kill per extension, sandboxed
filesystem and network would require either subprocess workers
(`Bun.spawn` with stdin/stdout JSON-RPC) or WASM extensions. Both
are large investments: subprocess adds fork + serialization cost
to every query (estimated 5–10× slower for chatty workloads); WASM
needs a complete ABI redesign (~6 months of work) before existing
extensions could migrate.

The honest position: until there's evidence of a third-party
extension actively abusing memory or trying to exfiltrate
credentials, Tier 2 stays a "future if needed" item. Don't
oversell Tier 1 as a sandbox — `worker` mode is crash isolation +
credential separation, not OS sandboxing.

---

## 13.6. What actually ships, and the gates that check it

Read this once before your first publish. Most of the expensive mistakes in this
codebase came from a wrong mental model of what the installation receives.

### What the installation receives

| Ships | Does not ship |
|---|---|
| `engine/index.js` — one bundled file, with every dependency inlined | `node_modules`, in any form |
| `schema/`, `studio/` | your `engine/*.ts` sources |
| `manifest.json`, `studio/` schemas | anything a dependency expects to find beside itself |

`scripts/sync-to-registry.mjs` builds the archive and excludes `node_modules`
explicitly. There is no install step on the target that fetches your
dependencies — the bundle is the delivery.

### Version bumps are not optional

The registry **refuses the same version with different bytes**. Any repack — a
one-character source change, a dependency bump, a rebuild on a different Bun
version — needs the manifest version raised in the same change. `extension pack`
updates `integrity.engineSha256` but deliberately does **not** touch the
version: that is your decision to make, not a side effect of building.

### The gates your extension will meet

These run on every pull request. They exist because each of them was written
after something shipped broken, so the message usually tells you what happened
the first time.

| Gate | Refuses |
|---|---|
| `check-bundle-sources` | a committed bundle that does not match the source beside it — someone edited the source and did not repack |
| `check-bundle-build-paths` | a bundle carrying the packing machine's filesystem layout (see §5, *Reading files at runtime*) |
| `check-embedded-deps-fresh` | a bundle whose inlined `hono`/`zod`/`kysely`/`@hono/zod-validator` is not the engine's locked version |
| `check-dep-lockstep` | a pin in `package.json` that does not match the engine's lockfile exactly |
| `extension validate` | a `peerDependency` that is not on the platform allow-list; a collection file the engine would refuse at load, such as a validation rule it does not know. A field key it does not read is a warning |
| `check-extension-authorization` | a route with no authorization decision |
| `check-harness-stubs` | a guard whose test exercises a stub instead of the guard |

**The allow-list is a real gate, not a formality.** A dependency the platform has
not accepted fails with `PEERDEP_NOT_ALLOWED`. Adding one is a pull request
against `packages/engine/src/lib/peer-deps-allowlist.ts` — and against the CLI's
inline copy, which a drift test keeps in step with it.

### Choosing a dependency

Ask, in this order:

1. **Does the engine already ship it?** `pdf-lib`, `zod`, `kysely` and `hono`
   are already in the product. Using what the host uses costs nothing.
2. **Does it work from memory?** See §5 — anything that reads its own package
   directory at runtime cannot be bundled.
3. **Is it on the allow-list?** If not, expect to justify it.

---

## 14. Best practices & anti-patterns

### Do

- **Put every rule the engine can hold in the declaration**: required fields,
  `unique` and `indexes`, relations with `onDelete`, validation and
  transition rules, `writtenBy: "actions"` for a field only your actions may
  write. Code is for the rule a declaration cannot state.
- **Make each business rule an action**, and re-check what it depends on with
  `expect` on the locked row.
- **Enqueue a job for slow or remote work**; never do network I/O in an
  action.
- **Declare dependencies** for every extension whose action you run, and treat
  an optional one as absent until it answers.
- **Bump the manifest version on every repack**, not only on a feature change.
  The registry refuses the same version with different bytes, so a rebuilt
  bundle without a bump is rejected at sync — see §13.6.
- **Prove a test catches the defect.** Break the code it guards, confirm *that*
  test fails and the others do not, then restore. A test written after a fix
  and never seen red has not been shown to test anything.

### Don't

- **Don't check permissions in code** or invent verbs. The engine's grants, row
  and column rules decide (ADR 0002).
- **Don't write SQL or reach a table.** `host.collections` is the only data
  path.
- **Don't add a route a Zveltio client calls.** A front end calls the data
  API, an action or the file API; a route is for a caller that is not one.
- **Don't ship UI code.** A page is a view; a screen that needs code is a
  front-end package outside the extension (ADR 0042).
- **Don't store secrets in `manifest.json`.** It is shipped to every installer.
  Use a `secret` field in a collection (ADR 0024).
- **Don't block the event loop or `setInterval`.** Long work is a job.

## 15. Troubleshooting

### "Extension failed to load: cannot find module 'X'"

Cause: a `peerDependency` you forgot to declare, or the engine's shim list
doesn't include the package.

Fix: add the package to `manifest.peerDependencies`. Re-install via the
marketplace UI or `POST /api/marketplace/<name>/install`.

### "Route returns 404 after enable"

Cause: the extension is enabled and did not load, so none of its routes exist.

Fix: Studio's Marketplace page shows the reason (`last_load_error`), and the
engine's log has it in full. Remove the cause and enable the extension again.

### "Studio page is blank"

- Check the browser console for errors.
- **View:** run `zveltio extension validate`. The engine does not serve a page
  that is no valid `zveltio.view/2`, and its log says why.

### "The scheduled job didn't run"

- `extension validate` reports a schedule it cannot read.
- The job needs an approved `data:system`, and the extension enabled and on in
  the organization. Its runs are in the job queue's list in Studio.

### Performance: my extension slows down requests

- Move slow work to a job.
- Profile with OTel traces — find the slow span.
- Check for a read per row: `host.collections.list` with a filter answers many rows at once.

---

## Appendix: minimal reference card

```jsonc
// manifest.json (excerpt)
{
  "name": "<category>/<name>",
  "permissions": ["data:write"],
  "collections": ["things"],
  "actions": [{ "name": "close", "permission": { "resource": "things" },
                "input": { "type": "object", "required": ["id"] },
                "reads": ["things"], "writes": ["things"], "enqueues": ["notify"] }],
  "jobs": [{ "name": "notify", "input": { "type": "object" }, "reads": ["things"] }],
  "routes": [{ "method": "POST", "path": "/hook", "access": "public", "handler": "hook" }],
  "studio": { "pages": [{ "path": "/admin/<name>", "label": "Things", "schema": "schemas/things.json" }] }
}
```

```typescript
// engine/index.ts
import { ActionRefusal, type RouteHandler, type ZveltioExtension } from '@zveltio/sdk/extension';

const hook: RouteHandler = async (request, { host }) => Response.json({ ok: true });

const extension: ZveltioExtension = {
  actions: {
    async close(input, host) {
      const { id } = input as { id: string };
      if (!(await host.collections.read('things', id))) throw new ActionRefusal(404, 'not_found', 'No such thing.');
      await host.collections.update('things', id, { open: false }, { expect: { open: [true] } });
      await host.enqueue('notify', { id });
    },
  },
  routes: { hook },
};
export default extension;
```

```typescript
// engine/jobs.ts
import type { ExtensionJob } from '@zveltio/sdk/extension';

const notify: ExtensionJob = async (input, host) => { /* host.fetch, once the job lists `egress` */ };

export default { notify };
```

*End of guide. Last updated: 2026-12-28.*
