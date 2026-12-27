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
> is the contract. The members of the earlier model (`register(app, ctx)` routes,
> `ctx.db`, SQL migrations, hooks, services, schedules, code pages, slots) are
> kept, unchanged, in [Appendix B](#appendix-b-legacy-v1-surface) for whoever
> maintains an extension built on them. Do not use them in new work.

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
- [Appendix B: legacy v1 surface](#appendix-b-legacy-v1-surface)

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
| **engine/** | Actions, jobs, declared routes | `ZveltioExtension` from `@zveltio/sdk/extension` |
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

```bash
# Terminal 1: keep the engine running. The dev command attaches to it; it
# does not start the engine itself.
cd packages/engine && bun run dev

# Terminal 2: watch your extension.
cd zveltio-extensions/content/my-feature
zveltio extension dev
```

`zveltio extension dev` does two things:

- **Engine watch**: per-file `fs.watch` over `engine/**/*.{ts,js,sql}`. On
  change, debounces 250ms and POSTs `{ name }` to
  `http://localhost:3000/__zveltio_dev_reload`. The engine drops the
  cached module + scoped state (services, queryAlter, entityAccess, cron)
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
  under `NODE_ENV=development` or `test`; unset is production. If you see
  HTTP 404 from the dev probe, check the engine's env.

---

## 3. Anatomy of an extension

```
<category>/<name>/
├── manifest.json          # metadata, capabilities, collections, actions, jobs, routes, pages
├── schema/
│   └── collections/       # one file per declared collection
├── engine/
│   ├── index.ts           # default-exports ZveltioExtension (defineExtension)
│   ├── actions.ts         # actions and jobs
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
  "zveltioMinVersion": "1.0.0",
  "package": "@yourorg/zveltio-ext-my-feature",
  "permissions": ["database"],
  "contributes": {
    "engine": true,
    "studio": true
  },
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
| `category` | string | yes | One of: `auth`, `content`, `crm`, `finance`, `hr`, `operations`, `developer`, `compliance`, `communications`, `analytics`, `geospatial`, `ai`, `integrations`, `i18n`, `workflow`, `storage`, `ecommerce`, `projects`. |
| `description` | string | yes | One sentence. |
| `maturity` | string | no | `preview` (the default), `ready` or `proven`: how far it is, in your word. `ready` means a person did the whole job it describes, from start to end, in its screens, and an update keeps the data; `proven`, that an organization runs that work on it. Shown beside your tier in the Marketplace. It confers nothing. |
| `version` | semver | yes | Enforced strict semver. |
| `zveltioMinVersion` | semver | yes | Smallest engine version that works. |
| `zveltioMaxVersion` | semver | no | Optional upper bound. |
| `package` | string | yes | npm package name (if publishing client/). |
| `author` | string | no | "Your Name <email>". |
| `homepage` | string | no | URL. |
| `permissions` | string[] | no | **Enforced capabilities.** See §Capabilities below. Validated at load — an unknown value fails the manifest. |
| `publicRoutes` | string[] | no | Routes reachable WITHOUT a session, relative to the `/ext/<name>` mount (e.g. `["/webhook/twilio", "/public/*"]`). Everything else is fail-closed (401 for anonymous). `*` matches across `/`. See §5 "Authentication". |
| `signInProviders` | object[] | no | The ways to sign in you offer: `[{ id, label, kind, route }]`, `kind` `credentials` (`route` is a declared public `POST` taking `{ "username", "password" }` as JSON) or `redirect` (a declared public `GET` the browser is sent to). Listed at `GET /api/sign-in/providers`. See §5 "Signing a person in". |
| `apiKeyRoutes` | string[] | no | Routes an API key may call as well as a session: `"<GET\|POST\|PUT\|PATCH\|DELETE> <pattern>"`, patterns as in `publicRoutes` (e.g. `["GET /invoices", "POST /invoices"]`). The key needs the scope `$ext:<name>` with the method's action. Undeclared routes stay session-only. See §5 "Authentication". |
| `routes[].forwardCredentials` | string[] | no | Worker-isolated extensions only, on a declared route with `access: "public"`. The engine strips the caller's `Cookie`, `Authorization`, `Proxy-Authorization` and `X-API-Key` from every request it hands a worker (signature headers such as `Stripe-Signature` pass); its `host` calls are answered as the caller whatever it is handed. A public route that authenticates on its own names the ones it needs back on its own entry, so they reach that method only: `{ "method": "POST", "path": "/scim/Users", "access": "public", "handler": "createUser", "forwardCredentials": ["authorization"] }`. Any other header name, or the list on a `caller` route, fails the manifest. A request, not a grant: nothing is forwarded until an operator approves the whole map, keyed by method and path — `POST /api/marketplace/<name>/install` or `/approve-forward-credentials` with `{ "forward_credentials": { "POST /scim/Users": ["authorization"] } }` — and a version that asks for one header more forwards nothing until approved again. The top-level path-keyed `forwardCredentials` map of earlier betas is refused ([v2-candidates 7](v2-candidates.md#7-forwardcredentials-matches-a-path-for-every-method--narrowing)). |
| `peerDependencies` | object | no | Bundled INTO `engine/index.js` when `engine.bundlePeers: true`. The "install at enable time" model was retired in alpha.113 — bundling is the only path that works on the compiled binary. |
| `dependencies` | object[] | no | `[{ name: "other/extension", minVersion: "1.0.0" }]`. Must be enabled for this one to load; loads first. |
| `optionalDependencies` | object[] | no | Same shape. Integrations used when present: not installed is not a load error (its services read as `null`); installed, it loads first. |
| `contributes.engine` | bool | no | `false` for UI-only extensions. |
| `contributes.studio` | bool | no | |
| `contributes.client` | bool | no | |
| `contributes.fieldTypes` | string[] | no | List of field type IDs registered. |
| `contributes.stepTypes` | string[] | no | For workflow steps. |
| `contributes.schedules` | string[] | no | Names of cron schedules declared. |
| `i18nPrefixes` | string[] | yes, if you ship `studio/messages/` | The message-key namespaces you own, e.g. `["invoicing", "finance.invoicing"]`. See §10. |
| `studio.navGroup` | string | no | Sidebar group: `business`, `finance`, `hr`, `compliance`, … |
| `studio.pages` | object[] | no | `[{ path, label, icon, schema? }]`. One entry per Studio page. The first page's `label` names the extension in Studio's side menu: a message key of yours is shown in the reader's language, any other text as written. Its `icon` is drawn beside it: a Lucide name (`Truck`, `scan-search`) from the list in `packages/ui/src/view/icons.ts`; any other name shows a puzzle piece. |
| `studio.pages[].schema` | string | no | Path to a declarative page schema (e.g. `schemas/crm.json`), relative to the extension root. Present → the page renders from JSON (no `+page.svelte`, no per-host build). Absent → the page is a code `+page.svelte`. See §10. |
| `quotas.bundleSizeKbMax` | number | no | Default 50000. |
| `quotas.nodeModulesSizeMbMax` | number | no | Default 200. |
| `quotas.migrationsMax` | number | no | Default 100. |
| `engine.entry` | string | yes (v2) | Path to bundled JS. Default `engine/index.js`. |
| `engine.format` | `"esm"` | no | Always `esm`. |
| `engine.target` | `"bun" \| "node" \| "*"` | no | Default `"bun"`. |
| `engine.bundled` | bool | yes (v2) | Always `true` post-alpha.111. Bun compiled binary can't resolve bare specifiers at runtime, so deps must be bundled at pack time. A bundle the engine imports in its own process (its inline list, ADR 0062) that still imports a bare package, or a path outside its directory, is refused at load: that code would come from a `node_modules` no signature covers. |
| `engine.bundlePeers` | bool | no | Default `false`. Set `true` to inline the `peerDependencies` into the bundle. Required when the extension uses any peer dep — external peers don't work on the binary install. See alpha.113 in CHANGELOG. |
| `engine.isolation` | | removed | Removed (extension-api v2 entry 14): where an extension runs is the engine's choice (ADR 0062). `zveltio extension validate` refuses a manifest that declares it; an installed pack that still carries it loads, the field ignored. See §13.5 below. |
| `integrity.engineSha256` | hex64 | yes (v2) | SHA-256 of `engine/index.js`. Filled by pack; engine refuses to load a bundle whose bytes don't match. |
| `integrity.schemaSha256` | hex64 | with `collections` | Digest of every `.json` under `schema/`, sorted by path. Filled by pack; the engine refuses declared collections whose files don't match, or a manifest that declares collections without it. |
| `integrity.archiveSha256` | hex64 | no | SHA-256 of the `.zvext` archive. Optional; the registry computes and stores this on upload. Engine verifies it against the `X-Archive-Sha256` response header at install time. |
| `signature` | object | no | Filled by `zveltio extension publish`. Do not edit by hand. |

### Capabilities

`permissions` is the capability list. Anything an extension can do that the host
has to mediate is named, declared, and enforced — in the engine, when it builds
your `ctx`, not inside your own code.

| Capability | Grants |
| --- | --- |
| `db:admin` | `ctx.adminDb` — the cross-tenant database handle. Implies `tenant:enter`. |
| `tenant:enter` | Unlocks nothing since ADR 0062 step 6: `ctx.internals.withTenantIsolation` is gone with inline loading (v2 entry 20). The name stays declarable. |
| `ddl` | `ctx.internals.enqueueDDLJob` — create/alter physical tables. |
| `secrets` | `encryptSecret` / `decryptSecret`. |
| `auth:session` | `host.identity` on a declared public route — say who signed in at your provider; the engine finds or creates the account, refuses a disabled one, opens the session and audits it. It creates accounts **even while self-registration is off**: approving this capability is the operator's authorisation (engine SSO providers, which a tenant administrator configures, do not create accounts past the registration gate — ADR 0064). See §5 "Signing a person in". |
| `auth:users` | `exportUserData` — read what the engine holds about a user: a data-subject access request. Erasure is not here: the subject erases their own account with `DELETE /api/me` (ADR 0046; `deleteUser` is no longer offered, engines from 3.0.0-beta.115). Directory offboarding is `identity:provision`'s, scoped to the accounts a provider provisioned. |
| `identity:provision` | `host.identity`'s directory on a declared route (a `caller` one answers only a tenant administrator or a key one issued, ADR 0045) — `provision`, `update`, `setActive`, `remove`, `list`, `get` over the accounts your extension provisioned in the request's tenant, keyed by your own id for each (`subject`); `provision` creates accounts even while self-registration is off — approving this capability is the operator's authorisation. See §5 "Provisioning a directory". `isSingleTenantInstance` is ungated. |
| `audit:read` | Unlocks nothing since 3.0.0-beta.136: `readAuditActivity` and `countAuditActivity` are gone (v2 entry 15), and the tenant's administrator reads the trail through `GET /api/tenants/current/overview` (ADR 0065). The name stays declarable. Writing a row, `audit({ type, userId?, resourceType?, resourceId?, metadata? })`, is ungated; the trail keeps ids only (ADR 0060), so `metadata` is a flat object whose values are ids, numbers, booleans, enum-like tokens (`csv`, `invoice.paid`), `null` or lists of those — anything else (an email, a name, free text, a nested object) is refused with `audit_metadata_refused` (422) and writes no row. |
| `data:write` | `createRecord`, `updateRecord`, `deleteRecord` — write a collection record through the data API's own handlers (access check, column permissions, row policies, alters, entity access, hooks, revisions, webhooks, flows, realtime) as the caller the engine authenticated for the request `c` you pass. There is no identity parameter; outside that request they throw. An action's and a route's `host.collections` writes go through them. An action whose `writes` is not empty asks for it without listing it (ADR 0081, derived like `egress:` and `"*"`); until it is approved each write answers 500. A job's writes need no capability. |
| `data:system` | A job's run as the system inside its tenant for the collections it declares, and a declared `public` route's `host.own` and `host.enqueue` (ADR 0062, no-caller ingress). `asSystem` is gone with inline loading (v2 entry 20). |
| `notifications` | `sendNotification`. |
| `files` | A job's and an action's `host.files` — the stored files the request handed it (ADR 0032 and 0052, below); a route's `host.files` — put and delete as the caller (ADR 0034, authoring.md), inline or a worker's declared route. |
| `files:expire` | A job's `host.files.expire` — delete the tenant's stored files by folder and age, whoever uploaded them (ADR 0091, below). Separate from `files`, which never reaches a file nobody handed over. |
| `mail:send` | `host.mail.send` of a job that declares `"mail": true` — a message to any address, through the engine's own mail server and from its configured sender (ADR 0092, §9). `notifications` does not include it. |
| `documents` | An action's and a job's `host.pdf.render(html, { pageSize?, orientation?, margin? })` — the engine's renderer, the PDF's bytes back to the action (below; engines from 3.0.0-beta.147). Inline only: `generatePDF`, `generatePDFAsync`, `renderTemplate`. |
| `edge-functions` | `runEdgeFunction`. |
| `introspection` | `extensionRegistry`, `runQualityScan`. (`introspectSchema` is gone since 3.0.0-beta.140, v2 entry 16: `zveltio adopt` replaces it, ADR 0054.) |
| `cron` | Unlocks nothing: it was for `schedules()`. A scheduled job needs `data:system` (§9). The name stays declarable. |
| `field-types` | Unlocks nothing: no extension adds a field type (ADR 0062). The name stays declarable. |
| `net:<host>` | One outbound destination, e.g. `net:api.stripe.com`. |

`database`, `settings` and `network` are accepted for backwards compatibility
and grant nothing. Prefer `net:<host>` over `network`: it makes the egress list
reviewable instead of a blanket claim.

Using an undeclared capability throws at the call site, naming what to add.

**Configuration.** Read `ctx.config`, not `process.env`. In-process, the
environment is the *engine's* — database credentials, the auth secret, the
field-encryption key — and reading it goes around this contract entirely. CI
rejects `process.env` and the authority-bearing `node:*` modules in extension
code.

Your own deployment settings arrive on `ctx.config.vars`: everything the
operator set as `ZVELTIO_EXT_<YOUR_NAME>__<KEY>` (two underscores), with the
prefix stripped, and nothing else. `<YOUR_NAME>` is your extension name
uppercased with every character other than a letter or digit replaced by `_`;
the last `__` ends it, and `<KEY>` contains no `__` (ADR 0030). So
`ZVELTIO_EXT_BILLING__STRIPE_KEY` is `billing`'s `STRIPE_KEY` and
`ZVELTIO_EXT_BILLING_STRIPE__KEY` is `billing-stripe`'s `KEY`, whatever else is
installed.

The older single-underscore spelling `ZVELTIO_EXT_<YOUR_NAME>_<KEY>` is not read
(ADR 0063, v2 entry 6): it was not unique (`billing`'s `STRIPE_KEY` and
`billing-stripe`'s `KEY` were both `ZVELTIO_EXT_BILLING_STRIPE_KEY`). The engine
names each such variable at load with its delimited spelling.

```ts
// operator sets ZVELTIO_EXT_SMS__TWILIO_ACCOUNT_SID=AC123…
const sid = ctx.config.vars.TWILIO_ACCOUNT_SID;
```

Values are strings; coerce at the point of use, and treat a missing key as *not
configured* rather than defaulting to something that half-works. The object is
frozen, and another extension's keys are not in it.

Settings an **administrator** should be able to change at runtime do not belong
here — declare a collection for them, the way `ai` keeps providers in its
`ai_providers` collection. `ctx.config.vars` is
for what the deployment decides, not what the tenant decides.

Secrets you need to store go through `ctx.internals.encryptSecret` /
`decryptSecret` under the `secrets` capability. Do not hold key material: the
host has the keys, and asking it to encrypt is the whole point of the
capability.

**Consent.** The manifest *asks*; an administrator *decides*. What was approved
is recorded at install, and a later version that declares more runs **without**
the additions until an admin approves them
(`POST /api/marketplace/<name>/approve-capabilities`). The approval names the
exact set, so it can narrow as well as widen, and it applies at once: a running
extension whose effective set changed is reloaded, on every replica, under the
set on record. Widening your manifest is
not a way to widen your access. Installs predating consent tracking keep running
with what they declare. Besides `permissions`, consent covers what the manifest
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
god with step-up, audited; Studio's marketplace card has the form). The job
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
largest file. Inline jobs get the same `host.files`. Engines from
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
`pageSize` (`A4`, `A3`, `A5`, `Letter`, `Legal`), `orientation` (`portrait`,
`landscape`) and `margin` (points, 0 to 200); any other key is 400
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

### Capabilities in the types

Declare the same list to TypeScript and `ctx` is typed by it: a `ctx.internals`
member whose capability you did not declare is a compile error, rather than a
`CapabilityDeniedError` on the first request that reaches it.

```ts
import { defineExtension } from '@zveltio/sdk/extension';

export default defineExtension(['secrets', 'data:system'], {
  name: 'my-ext',
  category: 'tools',
  async register(app, ctx) {
    await ctx.internals.encryptSecret('…');   // ok — 'secrets'
    await ctx.internals.exportUserData(id);   // compile error — needs 'auth:users'
    ctx.adminDb;                              // never — needs 'db:admin'
  },
});
```

The list must equal the capabilities in manifest.json `permissions` (legacy
labels such as `database` aside): `zveltio extension validate` fails with
`CAPABILITY_NOT_IN_MANIFEST` or `CAPABILITY_NOT_IN_DEFINE` when they differ. An
extension that does not use `defineExtension` keeps the full `ctx` type, as
before. New extensions from `zveltio extension create` start with
`defineExtension([], …)` — no capabilities until you ask for one.

### The entry point

```ts
import { defineExtension } from '@zveltio/sdk/extension';
import { actions, jobs } from './actions.js';

export default defineExtension(['data:write'], {
  name: 'content/my-feature',
  category: 'content',
  actions,
  jobs,
  async register() {},
});
```

`defineExtension` takes the capabilities the manifest's `permissions` lists
and types the extension by them. Actions, jobs and declared routes, with
their manifest entries and every rule of `host`, are specified in
[authoring.md](authoring.md#actions-and-jobs--extension-api-v1) and
[authoring.md](authoring.md#declared-routes); [cookbook.md](cookbook.md)
has worked recipes. The legacy entry point (`getMigrations`, Hono routes
over `ctx.db`) is in [Appendix B](#appendix-b-legacy-v1-surface).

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

Inside a handler you can read `c.get('user')` (the gate sets it after a
successful session check).

**To make a route public**, declare it in your `manifest.json` `publicRoutes`,
relative to your mount. Only these bypass the gate:

```jsonc
{
  "name": "sms",
  "publicRoutes": [
    "/webhook/twilio"     // exact route
    // "/public/*"        // everything under /public/  (* matches across '/')
    // "/cms", "/cms/*"   // the mount root AND everything below it
  ]
}
```

A route that is public-*entry* but authorizes internally (e.g. a webhook that
verifies an HMAC, or a GraphQL endpoint that allows some queries anonymously) is
declared here too — the gate only enforces **authentication**, never
authorization. Keep your HMAC / token check in the handler.

> **Gotcha — the guard runs on the FULL path.** Inside a `subapp`-mounted
> extension, `c.req.path` is the full `/ext/<name>/…`, NOT the mount-relative
> path. A hand-rolled `if (c.req.path.startsWith('/public/'))` exemption will
> never fire. Prefer declaring `publicRoutes` in the manifest; if you must check
> in code, match the `/public/` segment anywhere (`c.req.path.includes('/public/')`).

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
DELETE `delete`, the same mapping `permissionGate` uses. A `*` collection does
not reach it. Every route you do not declare answers a key `403
EXT_SESSION_REQUIRED`, as before. On a declared route:

- **Read the caller from `c.get('user')`.** The gate sets the key principal
  there: `{ id: 'apikey:<uuid>', role: 'api_key', scopes, authorUserId }`.
  `auth.api.getSession` is `null` for a key, so a middleware of your own that
  requires a session must accept `c.get('user')` first:
  `if (c.get('user')) return next();`.
- **`ctx.checkPermission` answers the key from its scope and its issuer**:
  the action you ask must be in the `$ext:<name>` entry (or `*`), and the
  person who issued the key must hold that resource and action themselves, as
  a session would — a key never exceeds its issuer. An action you ask by name
  (`settle`) must be named in the scope. Outside the request the gate
  admitted, a key id is refused.
- **Authorship:** the key's id is not a `user` row. Record `user.authorUserId
  ?? user.id` — the person who issued the key — in a `created_by` column.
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

**Authorization** (who may do what) is still yours. Use
[`permissionGate(ctx, '<name>')`](#) for route-level RBAC, and
[`entityAccess`](#hook_entity_access) hooks for per-record checks:

```typescript
// after the gate has authenticated, enforce a role/permission:
app.use('*', permissionGate(ctx, 'my-extension'));
```

**Escape hatches.** Routes mounted on the global app via
`ctx.registerPublicRoute` (CDN links, user-deployed webhooks) live outside
`/ext/*` and the gate — they are public by construction; guard them yourself.
The gate itself cannot be switched off: a route meant to be anonymous is
declared in `publicRoutes`.

**CI enforces this.** `scripts/probe-ext-auth.ts` boots a live engine and asserts
every declared `publicRoutes` entry is actually reachable anonymously and that a
non-declared path is `401`. A forgotten declaration or a regressed gate fails the
`runtime-probe` job.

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
Works inline and worker-isolated, on engines after 3.0.0-beta.134.

### Signing a person in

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
  `not_a_member` (403). The engine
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
  not listed). A route
  `register` mounts has no `identity`, and neither does a worker-isolated route.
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
  by every method and ends the sessions; on a multi-tenant one it ends the
  membership here, and blocks sign-in only when no tenant is left in force.
  `true` undoes what your `false` did, never an administrator's block or end
  date. **`remove`** removes the membership, ends the sessions when no tenant
  is left in force, and deletes the account when nothing else holds it.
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
  anywhere else each call throws. Absent on a worker-isolated route. The directory internals
  (`provisionUser`, `listTenantUsers`, `updateUserProfile`, `setUserActive`,
  `liftOwnBan`, `addTenantMember`, `removeTenantMember`,
  `setTenantMembershipEnd`, `revokeUserSessions`) are no longer offered.
  Engines from 3.0.0-beta.114. `auth/scim` is the reference.

### Reading files at runtime

Your extension is delivered as **one bundled JavaScript file** plus the files
your own repository ships beside it. `node_modules` does not travel with it. Two
consequences, and the difference between them has already cost a shipped
feature:

**`import.meta.dir` is fine for your own files.** It stays dynamic through
bundling and resolves, on the installation, to the directory your extension was
extracted into. This is how every extension points at its migrations:

```ts
migrations: () => [join(import.meta.dir, 'migrations/001_init.sql')],
```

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
are the engine's (CEL). `ctx.events` listeners and hooks are legacy
([Appendix B](#appendix-b-legacy-v1-surface)).

## 8. Using another extension

Run its action: `host.actions.run(extension, action, input)`, with the action
named in `calls` and the extension in `dependencies` or
`optionalDependencies` (ADR 0014). Read its collections by listing them in
`reads`; the caller's grants decide. `ctx.services` is legacy.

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
- The load refuses an expression it cannot read, a scheduled job without
  `data:system`, and an input schema that refuses `{}`; `extension validate`
  checks the first two.
- A disabled, uninstalled or removed extension's schedule is dropped at its
  next occurrence. A job the clock queued and the extension then turned off
  for a tenant still runs, as any queued job does.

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
`schedules()` is legacy, and no shipped 2.x extension uses it.

## 10. Studio: views and translation

A page is a `zveltio.view/2` document under `studio/schemas/`, named by
`manifest.studio.pages[].schema`. It names collections, fields and actions;
Studio, `@zveltio/react` and any other front end draw it, and nothing is
built (ADR 0042). The format, the kinds, navigation and what
`extension validate` checks: [ui-model.md](ui-model.md). No extension code
runs in a browser; a screen that needs code is a front-end package outside
the extension. View/1 schemas, code pages, form alters and slots are legacy
([Appendix B](#appendix-b-legacy-v1-surface)).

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
(`bun run i18n:compile` in `packages/studio`).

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

Two rules follow, and `check-extension-i18n-namespaces.ts` enforces both:

- **Every key you ship falls under a prefix you declared.** A stray key belongs
  to nobody.
- **You may not ship `common.*` or `ext.*`.** That is the host's shared
  vocabulary — you may *reference* it freely (that is what it is for), but the
  merge layers extensions over core, so shipping `common.cancel` would replace
  the host's own word on every screen in the product, not just yours.

Why this suddenly matters: your catalogue no longer stays in the Studio build.
`GET /api/extensions?messages=<locale>` attaches it to your entry, so a front end
that cannot compile Paraglide — anything not our Studio — can resolve the labels
in your page schema. Those hosts merge the per-extension catalogues themselves,
last-one-wins, which is why disjointness stopped being tidiness and became
correctness.

The engine never merges them. It carries your catalogue the way it carries your
page schema: as your artefact, unread.

#### Declarative (SDUI) pages

In a schema, every user-visible string **is a key**. `title`, `subtitle`,
`label`, `placeholder`, `note`, `confirm`, `description`, `emptyText`,
`emptyTitle` and `hint` are resolved against the bundle:

```json
{ "name": "bindDN", "label": "auth.ldap.ui.bind_dn", "type": "text" }
```

The host falls back to rendering the string literally when a key is unknown, so a
typo is silent — the user just sees `auth.ldap.ui.bnid_dn` in the form. This is
exactly why the validator checks schemas: they are data, so every slot can be
verified precisely, with no source parsing and no guessing at what is prose.

#### What `validate` reports

| | |
|---|---|
| `SDUI_I18N_KEY_MISSING` | **Error.** A key-shaped string that resolves in neither your catalogue, the shared vocabulary, nor a declared dependency. The user sees the raw key. |
| `SDUI_I18N_HARDCODED` | **Warning.** Prose sitting in a slot instead of a key — it stays English in the other eight locales. |

Literals are legitimate for things that do not translate: protocol tokens
(`JSON`, `CSV`), code samples (`status=active`, a PEM block), and vendor names
(`Notion`, `Okta`). Vendor names are a curated list in the validator, because
nothing can tell `Notion` from `Furniture` automatically — send a PR to add one.

```bash
zveltio extension validate --dir path/to/your-extension
```

#### Two things that catch people out

**Untranslated does not mean English.** Several extensions shipped hardcoded
*Romanian* — `Proces Verbal`, `Alocat:`, `TVA 19%` — which a French operator saw
as Romanian. If you sweep for untranslated text by looking for English prose, you
will walk straight past it.

**Don't put literal braces in a message.** Paraglide reads `{…}` as a parameter,
so `"Hello {{record.name}}"` breaks. Pass the token as a parameter instead:

```svelte
{m['flowEdit.emailBodyPh']({ token: '{{record.name}}' })}
```

---

## 11. Testing

An action or a job is a function of `(input, host)`. `testHost` of `@zveltio/sdk/testing` is that host in memory, held to your
manifest and your collections: recipe 9 in [cookbook.md](cookbook.md). The engine's part (the permission, row rules, computed fields)
needs a real engine and Postgres; the first-party extensions run `testing/ext-harness.ts` in `zveltio-extensions` against the packed
bundle.

The rest of this section tests the legacy surface (Appendix B):
`@zveltio/sdk/testing` also provides four primitives — enough to write meaningful
unit tests for your extension without a real Postgres or auth setup:

- `createTestContext(overrides?)` — a fake `ExtensionContext` with sensible
  defaults (recording mock db, signed-in test user, no-op event bus, scoped
  registries). Override any field per test.
- `createTestApp(extension, opts?)` — spins up a Hono with your extension's
  `register()` called against it. Honors `mountStrategy`.
- `mockDb(presets?)` — proxy that records every method chain. Terminal calls
  (`.execute`, `.executeTakeFirst`, `.executeTakeFirstOrThrow`) return your
  presets or `[]` / `undefined`.
- `mockEventBus`, `mockServiceRegistry`, `mockAuth` — composable building
  blocks if you don't want the full `createTestContext`.

### Unit tests

```typescript
import { test, expect } from 'bun:test';
import { createTestContext, createTestApp, mockDb } from '@zveltio/sdk/testing';
import extension from '../index.js';

test('GET / lists items', async () => {
  // Preset the db response. Chain captures METHOD names only; args are
  // not part of the key. Use suffix matches or function presets if you
  // need argument-based differentiation.
  const db = mockDb({
    'selectFrom.selectAll.execute': [
      { id: '1', name: 'A' },
      { id: '2', name: 'B' },
    ],
  });

  const ctx = createTestContext({ db });
  const app = await createTestApp(extension, { ctx, mountSubappAt: false });

  const res = await app.request('/');
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.items).toHaveLength(2);
});

test('POST aborts when an extension hook says no', async () => {
  const ctx = createTestContext();
  // Wire a pre-write hook from outside the extension to verify the
  // extension propagates it correctly.
  (ctx.events as any).onBefore('record.beforeInsert', (e: any) => {
    e.abort('not allowed in tests');
  });

  const app = await createTestApp(extension, { ctx, mountSubappAt: false });
  const res = await app.request('/', { method: 'POST', body: '{}' });
  expect(res.status).toBe(422);
});
```

### Verifying side effects

`mockDb` records every chain call. Use that to assert your extension hits
the database with the expected shape:

```typescript
test('writes go through the dynamicInsert path', async () => {
  const db = mockDb();
  const ctx = createTestContext({ db });
  const app = await createTestApp(extension, { ctx, mountSubappAt: false });

  await app.request('/', { method: 'POST', body: JSON.stringify({ name: 'x' }) });

  const inserts = db.calls.filter((c) => c.chain.includes('insertInto'));
  expect(inserts.length).toBeGreaterThan(0);
});
```

### Custom user / auth

```typescript
import { createTestContext, mockAuth } from '@zveltio/sdk/testing';

const ctx = createTestContext({
  auth: mockAuth({ user: { id: 'alice', roles: ['admin'] } }),
});
// ctx.auth.api.getSession() returns { user: alice }.
// ctx.checkPermission always returns true in the default mock — override
// via createTestContext({ extra: { checkPermission: async () => false } })
// if you want to test the denial path.
```

### Integration tests (real Postgres)

For end-to-end coverage against actual SQL, use `withTestDb` to spin up
a real Postgres container via `@testcontainers/postgresql`.

```bash
bun add -d @testcontainers/postgresql pg @types/pg
```

The `withTestDb` callback receives a fresh Kysely instance against an
empty database — apply your migrations, run your assertions, the
wrapper tears the container down.

```typescript
// engine/tests/contacts.integration.test.ts
import { describe, it, expect } from 'bun:test';
import { withTestDb, applyMigrationFiles } from '@zveltio/sdk/testing';
import { join } from 'path';
import { glob } from 'glob';
import contactsExtension from '../index.js';

describe('contacts extension — integration', () => {
  it('createContact persists a row and fires beforeInsert hooks', async () => {
    await withTestDb(async (db) => {
      // 1. Apply migrations (engine system migrations + this extension's).
      const engineMigrations = await glob('../../packages/engine/src/db/migrations/sql/*.sql');
      const extMigrations    = await glob('./engine/migrations/*.sql');
      await applyMigrationFiles(db, [...engineMigrations, ...extMigrations]);

      // 2. Drive a real write through the extension's HTTP routes.
      const ctx = createTestContext({ db });
      const app = await createTestApp(contactsExtension, { ctx });

      const res = await app.request('/ext/contacts/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'a@b.com', name: 'Alice' }),
      });
      expect(res.status).toBe(201);

      // 3. Assert against the real SQL state.
      const rows = await db.selectFrom('zvd_contacts').selectAll().execute();
      expect(rows).toHaveLength(1);
      expect(rows[0].email).toBe('a@b.com');
    });
  });
});
```

**Options on `withTestDb`** (also available as `startTestDb({...})` for
manual lifecycle control):

| Option | Default | Notes |
|---|---|---|
| `image` | `pgvector/pgvector:pg18` | The image CI uses: PostgreSQL 18 with pgvector. |
| `database` | random per-call | DB name created inside the container. |
| `migrations` | `[]` | Optional SQL strings applied immediately after the container is ready. |
| `startupTimeoutMs` | `60_000` | Cold image pulls in CI can take longer — bump to `120_000`. |
| `reuse` | `false` | Reuse a single container across calls (new DB per test). |

**Performance**: first call pays the image-pull cost (~3-5s); subsequent
calls in the same Bun process reuse the cached image (~1-2s). Pass
`reuse: true` if you want to share one container across an entire
`describe()` block.

**Cleanup at process exit**: call `stopReusedTestDb()` once in
`afterAll` / `globalTeardown` to stop the cached container when using
`reuse: true`.

**Helper `applyMigrationFiles`**: runs each file in order, splitting on
SQL statements (handles `$$ ... $$` dollar-quoted blocks and `-- line`
/ `/* block */` comments). Use it to replay engine migrations + your
extension's own SQL.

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

1. **Engine watch** — per-file `fs.watch` over `engine/**/*.{ts,js,sql}`,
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

Migration changes (new SQL under `engine/migrations/`) still require a
reinstall: the watcher only re-imports `engine/index.ts`. Toggle the
extension off and on in `/admin/extensions` to apply a new migration.

### Sign it, once per developer

An unsigned directory never runs — not inline, not on the runner, not in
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
3. **Validate** (S4-04) — manifest schema, peerDep allow-list, migrations
   parse, destructive DDL has DOWN, bundle quota, bundle built from its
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

Every extension runs as a worker (ADR 0062); there is no in-process tier since inline loading was deleted (step 6). Zveltio offers two runtime tiers. Pick based on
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
- **No `ctx`:** `register()` is handed an app and a `ctx` that refuse every
  use, so one that registers a route or touches any `ctx` member fails the load,
  naming it. A declared route's `host` is `host.collections`, answered as the
  caller, and `host.identity`, answered by the engine exactly as on an inline
  route with that manifest `access` (same capability, route and admin checks;
  `signIn`'s session headers come back as a `Headers`). `host.own` and
  `host.enqueue` are answered by the engine as on an inline route (see
  [A webhook](#a-webhook-read-your-own-settings-enqueue-the-work)), and so is
  `host.files` (ADR 0034: put and delete as the caller, the bytes crossing
  the channel; engines after 3.0.0-beta.147)
- **Actions** (ADR 0056): served as inline. The engine mounts
  `POST /ext/<name>/actions/<action>` ahead of the worker's own routes and
  makes every check there; the worker runs the function, and each `host` call
  is answered by the host the engine built for that request — as its caller, in
  its transaction. An `ActionRefusal` crosses as its status and code
- **Transactions:** a route request or action is one database transaction,
  as inline: what its `host` calls wrote is committed when the handler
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
  its `init` (actions and routes pair, `register()` stays in the declared
  model), run once per signed bundle and engine runtime, so a broken extension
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
no manifest field for it: `engine.isolation` was removed, `zveltio extension
validate` refuses a manifest that declares it, and the registry ignores it
from an older CLI. Your **publisher tier** decides what an extension may use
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
| `migrations/*.sql` | your `engine/*.ts` sources |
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
| `extension validate` | a `peerDependency` that is not on the platform allow-list |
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

- **Don't check permissions in code**, invent verbs, or declare `resources`.
  The engine's grants, row and column rules decide (ADR 0002).
- **Don't write SQL or reach a table.** `host.collections` is the only data
  path; the legacy `ctx.db` is in Appendix B for existing extensions.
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

### "Migration failed: relation already exists"

Cause: a previous install partially applied migrations and `zv_migrations`
doesn't reflect it.

Fix: in v1.0, transactional migrations prevent this. Today (alpha.80),
manually delete the offending table and try again, or `purgeData=true` on
uninstall.

### "Route returns 404 after enable"

Cause: the extension is enabled and did not load, so none of its routes exist.

Fix: Studio's Marketplace page shows the reason (`last_load_error`), and the
engine's log has it in full. Remove the cause and enable the extension again.

### "ctx.db … is retired (ADR 0062)"

Working as intended. An extension has no SQL: `ctx.db`, `ctx.adminDb` and
`ctx.reqDb(c)` refuse on first use. Read and write collections through
`host.collections` ([authoring.md](authoring.md)).

### "Studio page is blank"

- Check the browser console for errors.
- **Tier-3 page:** confirm `manifest.studio.pages[].path` matches the URL and
  that `studio/pages/` was synced into the monorepo (`sync-extensions`) and
  committed under `packages/studio/src/routes/(admin)/…`.
- **SDUI page:** confirm `manifest.studio.pages[].schema` resolves and
  `GET /api/extensions` inlines the schema in meta.
- **Slot widget:** confirm `studio/src/contribute.ts` exists, is listed in
  `.synced.json` `contributions`, and the extension is enabled.
- There is **no** `studio/dist/bundle.js` path anymore (removed beta.15).

### "My event handler doesn't fire"

- Confirm the event name (typo check).
- Confirm the route triggering the event uses `writeWithHooks` (v1.0) — in
  alpha.80, only some routes emit events.
- Confirm your extension is enabled (`GET /api/marketplace`).

### "Schedule didn't run"

(v1.0)
- Check `zv_extension_schedule_runs` for entries with your schedule name.
- If `status='failed'`, check `error_message`.
- If no entries: confirm the schedule registered (logs at startup) and the
  cron expression is valid.

### Performance: my extension slows down requests

- Move synchronous work to a cron job.
- Profile with OTel traces — find the slow span.
- Check for N+1 queries — use `.execute()` for batches, not loops.
- Use Valkey for caching (`ctx.cache`).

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
import { ActionRefusal, defineExtension, type RouteHandler } from '@zveltio/sdk/extension';

const hook: RouteHandler = async (request, { host }) => Response.json({ ok: true });

export default defineExtension(['data:write', 'data:system'], {
  name: '<category>/<name>',
  category: '<category>',
  actions: {
    async close(input, host) {
      const { id } = input as { id: string };
      if (!(await host.collections.read('things', id))) throw new ActionRefusal(404, 'not_found', 'No such thing.');
      await host.collections.update('things', id, { open: false }, { expect: { open: [true] } });
      await host.enqueue('notify', { id });
    },
  },
  jobs: { async notify(input, host) { /* network I/O is fine here */ } },
  routes: { hook },
  async register() {},
});
```

*End of guide. Last updated: 2026-11-14.*

---

## Appendix B: legacy v1 surface

Kept for whoever maintains an extension built on the earlier model.
extension-api v1 still types these members; v2 removes them
([v2-candidates.md](v2-candidates.md)), and every first-party extension has
been ported off them. Do not use them in new work: each one's replacement is
in [authoring.md](authoring.md#legacy-surface-extension-api-v1-until-v2).
Section numbers inside refer to the guide as it was.

> **Retired (ADR 0062 d4).** Every extension runs as a worker, which has no
> SQL. `ctx.db`, `ctx.adminDb` and `ctx.reqDb(c)` stay in the v1 type, and
> each refuses on first use with `ExtensionSecurityError` ("… is retired
> (ADR 0062) …"); a worker's `register()` gets a `ctx` that refuses every use,
> so `ctx.internals`, `getMigrations()`, `schedules()` and `registerFieldTypes()`
> reach nothing (v2 entry 20). Section 6's database access below describes what
> they did; read and write collections through `host.collections` instead.

### B.1 Entry point and Hono routes

#### The entry point

```typescript
// engine/index.ts
import type { ZveltioExtension } from '@zveltio/sdk/extension';
import type { DB } from './.zveltio/db';  // (v1.0) generated by `zveltio extension types`
import { join } from 'path';
import { myFeatureRoutes } from './routes.js';
import { registerHooks } from './hooks.js';
import { registerServices } from './services.js';

const extension: ZveltioExtension<DB> = {
  name: 'content/my-feature',
  category: 'content',

  getMigrations() {
    return [
      join(import.meta.dir, 'migrations/001_init.sql'),
      join(import.meta.dir, 'migrations/002_add_indexes.sql'),
    ];
  },

  async register(app, ctx) {
    app.route('/items', myFeatureRoutes(ctx));
    registerHooks(ctx);
    registerServices(ctx);
  },

  schedules() {                     // (v1.0)
    return [{
      name: 'cleanup-stale',
      cron: '0 3 * * *',
      handler: async (ctx) => { /* ... */ },
    }];
  },

  async cleanup() {
    // Called on disable. Close connections, clear timers, etc.
  },
};

export default extension;
```

Key facts:

- `register()` is called **once per activation**. Do not register the same
  handler twice.
- `app` is a Hono router. (v1.0) it is a sub-app mounted under
  `/ext/<your-name>`. Today it is the main app — use unique paths.
- `ctx.db` is a `Kysely<DB>` (v1.0) or `any` (today). **It is TENANT-SCOPED
  (since H-12):** every query runs against the current request/job tenant's
  transaction, so the `zveltio.current_tenant` GUC is set and FORCE row-level
  security isolates your rows automatically. You no longer need `ctx.reqDb(c)`
  for isolation — `ctx.db` is safe by default in a request handler. Outside any
  tenant context (boot, migrations) it falls back to the global pool, which
  answers no tenant's rows (DR-03). Where a tenant is in scope but no
  transaction is open — the root one too — it throws instead: wrap that work in
  `ctx.internals.withTenantIsolation`. `reqDb(c)`
  remains as an explicit equivalent for handlers that already pass `c`.
- **Cross-tenant access is opt-in via `ctx.adminDb`.** For legitimately global
  work (platform-wide reporting, backup) declare the **`db:admin`** permission
  in your manifest; the engine then hands you `ctx.adminDb` (the global pool).
  Without that permission any use of `ctx.adminDb` throws — so cross-tenant
  access is always visible at review + install time. See
  `MULTI-TENANT-ENABLEMENT.md` §5.
- `cleanup()` is optional but recommended for any extension that holds
  resources (timers, sockets, file handles).

#### Routes with Hono

```typescript
// engine/routes.ts
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import type { ExtensionContext } from '@zveltio/sdk/extension';

const ItemSchema = z.object({
  name: z.string().min(1),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export function myFeatureRoutes(ctx: ExtensionContext) {
  const router = new Hono();

  router.get('/', async (c) => {
    const items = await ctx.db
      .selectFrom('zv_content_my_feature_items')
      .selectAll()
      .execute();
    return c.json({ items });
  });

  router.post('/', zValidator('json', ItemSchema), async (c) => {
    const data = c.req.valid('json');
    const row = await ctx.db
      .insertInto('zv_content_my_feature_items')
      .values({ ...data, created_at: new Date() })
      .returningAll()
      .executeTakeFirstOrThrow();
    return c.json({ item: row }, 201);
  });

  return router;
}
```


### B.2 Database, hooks, services, cron

### 6. Database access & migrations

#### Writing migrations

Migrations are plain SQL files numbered sequentially. Each file is one
migration. The engine wraps each file in a transaction.

```sql
-- migrations/001_init.sql

CREATE TABLE zv_content_my_feature_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_my_feature_items_name ON zv_content_my_feature_items (name);

-- DOWN
DROP TABLE IF EXISTS zv_content_my_feature_items;
```

The `-- DOWN` marker separates the UP and DOWN sections. The UP runs on
install; the DOWN runs on full uninstall (with `purgeData=true`) (v1.0).

#### `-- NO TRANSACTION`

Your pending migrations normally run as **one transaction**: the extension
either installs or it does not, with nothing half-applied in between. Keep it
that way unless you have the specific problem below.

The problem is adding an index to a table that already has rows — a migration
you ship in version 4 for a table created in version 1. `CREATE INDEX` locks
that table against writes for the length of the build, which is nothing on a
small table and an outage on a customer's `zvd_invoices`. The fix is
`CONCURRENTLY`, and Postgres refuses that inside a transaction block.

Mark such a migration and it runs on its own, outside the transaction:

```sql
-- NO TRANSACTION
DROP INDEX IF EXISTS idx_my_items_name;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_my_items_name
  ON zv_content_my_feature_items (name);
```

Migrations before and after it still batch into their own transactions — the
chain is cut, not abandoned.

Three things this costs you, all of them consequences of the same fact:

- **Nothing rolls back.** If the third of five statements fails, the first two
  stay. Write every statement so it survives running twice; the migration is
  only recorded once all of it succeeds, so a failed run is retried whole.
- **Earlier segments are already committed** when a later one fails. An
  extension can end up on an intermediate version and must be able to reach the
  next one from there.
- **A failed `CONCURRENTLY` leaves an INVALID index behind**, and
  `IF NOT EXISTS` will happily skip re-creating it. That is why the example
  drops first.

Index at creation time while the table is empty whenever you can. This marker
is for the case where you no longer can.

#### Table naming rules

| Prefix | Purpose | Who owns |
|---|---|---|
| `zv_<extname>_*` | Internal extension tables | Your extension only |
| `zvd_*` | User-facing data tables (collections) | All extensions can read; writes via DDLManager |
| `zv_*` (other prefixes) | System tables | Engine only — extensions **cannot** access |

The extension context proxy enforces this at runtime: `ctx.db.selectFrom('zv_secrets')`
throws.

#### Reading user collections (`zvd_*`)

User data tables are accessible by any extension. Use `ctx.queryAlter` (v1.0)
to attach filters globally rather than inline.

#### Modifying schema at runtime (DDL Manager)

If your extension creates user-facing collections dynamically (like
`forms`), use the DDL Manager:

```typescript
// (v1.0) import { DDLManager } from '@zveltio/sdk/ddl';
// (today) const { DDLManager } = await import('@zveltio/engine-ddl');

await ctx.DDLManager.createCollection({
  name: 'zvd_my_thing',
  fields: [
    { name: 'id', type: 'uuid', primary: true },
    { name: 'title', type: 'text', required: true },
  ],
});
```

This bypasses the static migration system — it creates tables on demand based
on user input. Necessary for any extension where the schema is user-defined.

#### Generating types from migrations

```bash
zveltio extension types
```

Generates `.zveltio/db.d.ts` from your `engine/migrations/*.sql` files. The
output is a Kysely-friendly `export interface ExtensionSchema { ... }` with
one entry per `CREATE TABLE` you've declared, columns mapped to TypeScript:

```typescript
// .zveltio/db.d.ts  (auto-generated — do not edit)
export interface ExtensionSchema {
  zv_my_items: {
    id: string;                       // UUID
    name: string;                     // TEXT
    metadata: Record<string, unknown>; // JSONB
    created_at: Date;                 // TIMESTAMPTZ
  };
}
```

Add `.zveltio/` to your `.gitignore` (the monorepo's `.gitignore` already
covers it). Re-run after every migration edit.

##### Wiring the types into your extension

Pass the schema as a generic to `ZveltioExtension<DB>`. The engine threads
it through `ctx.db: Kysely<DB>` so `selectFrom(...)` autocompletes table +
column names and `tsc` flags typos:

```typescript
import type { ZveltioExtension } from '@zveltio/sdk/extension';
import type { ExtensionSchema as DB } from './.zveltio/db.js';
import { join } from 'path';
import { myFeatureRoutes } from './routes.js';

const extension: ZveltioExtension<DB> = {
  name: 'category/name',
  category: 'category',
  mountStrategy: 'subapp',

  getMigrations() {
    return [join(import.meta.dir, 'migrations/001_init.sql')];
  },

  async register(app, ctx) {
    // ctx.db is Kysely<DB>. The table name is checked against your schema.
    const rows = await ctx.db
      .selectFrom('zv_my_items')
      .select(['id', 'name'])
      .execute();

    app.route('/', myFeatureRoutes(ctx));
  },
};

export default extension;
```

Migrating an existing extension to typed `ctx.db` is opt-in — the default
`DB = any` means extensions that don't pass a generic keep compiling
exactly as before.

---

### 7. Hooks: pre-write, post-write, query-alter, entity-access

Hooks let you intercept and modify engine behavior. They are the most
powerful primitive in the extension contract.

#### Pre-write hooks

Reject or transform writes **before** they hit the database. Use
`ctx.events.onBefore(...)` (note: **`onBefore`**, not `on` — pre-hooks are a
separate API because they are async and share a mutable payload).

```typescript
// engine/hooks.ts
import type { ExtensionContext } from '@zveltio/sdk/extension';

export function registerHooks(ctx: ExtensionContext) {
  ctx.events.onBefore('record.beforeInsert', async (e) => {
    if (e.collection !== 'contacts') return;

    // Reject
    if (typeof e.data.email !== 'string' || !e.data.email.includes('@')) {
      e.abort('Invalid email');
    }

    // Transform — subsequent hooks AND the data layer see the patched values
    e.mutate({
      email: (e.data.email as string).toLowerCase().trim(),
      created_via: 'api',
    });
  });

  ctx.events.onBefore('record.beforeUpdate', async (e) => {
    if (e.collection !== 'contacts') return;
    e.mutate({ updated_at: new Date().toISOString() });
  });

  ctx.events.onBefore('record.beforeDelete', async (e) => {
    if (e.collection !== 'contacts') return;
    // beforeDelete payload exposes the existing row via `e.record` and only
    // supports abort (no mutate — there's nothing to transform on a delete).
    if (e.record.protected) {
      e.abort('Cannot delete a protected contact');
    }
  });
}
```

Key semantics:
- Handlers run **sequentially in registration order** (extensions register
  hooks during `register()`, which runs in topological dependency order).
- `mutate(patch)` shallow-merges into the in-flight payload — for `beforeInsert`
  it targets `data`; for `beforeUpdate` it targets `patch`. Subsequent handlers
  see the merged result.
- A hook runs **after** the field pipeline, and what it merges is written as
  given. The payload already passed column-level write access, type
  validation, the collection's validation rules (`transition` rules
  included) and field encryption; values a hook adds or replaces go through
  none of them. A hook is trusted engine-side code (only in-process
  extensions can register one; the runner refuses `events.onBefore`), so it
  owns what it writes: store the shape the column expects, and encrypt with
  `ctx.internals.maybeEncrypt` before writing to an `encrypted: true` field.
- `abort(reason)` throws `AbortHookError`. The data layer catches it and
  returns HTTP 422 `code` `EXT_HOOK_ABORTED` with the reason as `detail` (the
  data API body a `ctx.internals` write receives keeps `reason` too). No row is
  written. In a bulk write the abort refuses the whole batch: 422
  `bulk_refused`, the row listed as `{ "pointer": "/records/<i>", "detail":
  <reason>, "code": "EXT_HOOK_ABORTED" }`, and no row of the batch written.
- A handler that throws anything other than `AbortHookError` becomes a 500.

**Hook scope** — what triggers pre-hooks:

| Source | beforeInsert | beforeUpdate | beforeDelete |
|---|---|---|---|
| `POST /:collection` (HTTP) | ✓ | — | — |
| `PUT/PATCH/DELETE /:collection/:id` (HTTP) | — | ✓ / ✓ / ✓ | ✓ |
| `POST /:collection/bulk` etc. (HTTP) | per-row ✓ | per-row ✓ | per-row ✓ |
| `ctx.db.insertInto('zvd_*').values(...).execute()` | ✓ | — | — |
| `ctx.db.updateTable('zvd_*').set(...).where('id', '=', X).execute()` | — | ✓ | — |
| `ctx.db.deleteFrom('zvd_*').where('id', '=', X).execute()` | — | — | ✓ |
| `ctx.db.updateTable/deleteFrom` with bulk WHERE | — | skip + warn | skip + warn |
| Raw ``ctx.db.executeQuery(sql`...`)`` | — | — | — |

For extension-internal writes, the hook payload's `userId` is set to
`system:<your-extension-name>` so post-write hooks can tell user-driven
changes from extension-driven ones.

**Why bulk updates/deletes skip hooks**: a `WHERE tenant_id = X` may touch
thousands of rows. Firing per-row hooks would be slow and surprising
(rows that didn't exist when the hook author wrote the rule could match).
Pre-fetch ids in a `selectFrom` and loop with single-row writes if you
need per-row semantics.

**Raw SQL bypasses hooks**: ``ctx.db.executeQuery(sql`INSERT INTO ...`)``
goes around the Kysely builder and so around the hook layer. Use the
Kysely builder for hooked writes.

#### Post-write hooks (today + v1.0)

React after the write committed.

```typescript
ctx.events.on('record.created', async (e) => {
  if (e.table === 'zvd_orders') {
    await sendOrderConfirmation(e.data);
  }
});
```

Failure in a post-write handler **does not** roll back the write. Use this
for side effects only (emails, webhooks, search indexing).

#### Query alter

Attach `WHERE` clauses to queries against a table — globally, without
modifying any route handler.

```typescript
ctx.queryAlter.register({
  table: 'zvd_contacts',
  alter(qb, user) {
    if (user.isGod) return qb;
    return qb.where('tenant_id', '=', user.tenantId);
  },
});
```

Use cases:
- Tenant isolation.
- Soft-delete filtering (hide rows where `deleted_at IS NOT NULL`).
- GDPR / column-level redaction.

Ownership + lifecycle:
- Each `register({...})` call is automatically tagged with your extension's
  name. When your extension is disabled or hot-reloaded, all your alters
  are removed by the loader — you do not call `unregisterAll()` yourself
  unless you explicitly want to retract an alter at runtime.
- Multiple extensions can register alters for the same table; they chain
  in registration order.

**Scope**: every read goes through the engine's one read gate
(`readScope`), which applies row policies, your alters, entity access and
column permissions together.
- Applied in SQL to: the list endpoint `GET /:collection` (offset and cursor
  pages), single-record `GET /:collection/:id`, relations expanded with
  `?expand=`, offline sync pull (`/api/sync/pull`), and saved-query execution
  (`/api/saved-queries/execute` and `/:id/run`). The before-row reads in
  PUT/PATCH/DELETE and the bulk handlers also apply it, so a row that your
  alter hides cannot be updated or deleted by guessing its ID.
- Rows without a query cannot take an alter. This covers time-travel
  snapshots (`?as_of=`, list and single) and realtime events (WebSocket and
  SSE). If your alter changes the query for the requesting user, or throws,
  the engine refuses rather than serving rows that the live read would hide:
  - `?as_of=` answers **403**.
  - A WebSocket subscription is **denied**.
  - An SSE stream drops that collection. It answers **403** when no other
    collection is left.
  A subscription that is already open ends at the next permission sweep.
  To let users you exempt keep time travel and realtime, return `qb`
  untouched for them.
- UPDATE / DELETE Kysely calls (the actual mutation step) don't receive the
  alter. They trust the `id` lookup, which IS alter-filtered, so the net
  effect is the same in practice. The same holds for offline sync push.

#### Entity access

Per-record authorization beyond role-based. Use this when the access
decision depends on the row itself (owner, status, time of day) rather
than just the user's role.

```typescript
ctx.entityAccess.register({
  table: 'zvd_payroll',
  async check(record, user, op) {
    // op: 'view' | 'update' | 'delete'
    if (user.roles.includes('hr')) return 'allow';
    if (op === 'view' && record.user_id === user.id) return 'allow';
    return 'deny';
  },
});
```

Semantics:
- Any extension's `'deny'` blocks access (first deny wins, short-circuits).
- Default is `'allow'` — if no extension registers a check for a table,
  the standard role/RLS chain remains in charge.
- Checks may be async; the data layer awaits them.
- Cleanup on unload is automatic (scoped registration).

HTTP behavior in single-record routes:
- `GET /:collection/:id` returns **404** on deny (hides existence).
- `PUT/PATCH/DELETE /:collection/:id` returns **403** on deny (the
  client already knows the row exists from prior context).

**Scope**: every read goes through the engine's read gate.
- `view` is checked on every read path: single-record `GET`, the list
  endpoint (live and `?as_of=`), `?expand=`, offline sync pull, saved-query
  execution, and realtime events (WebSocket and SSE). Denied rows are
  dropped.
- The check runs after the query, so a list's `total` still counts denied
  rows. For filtering large lists, prefer `queryAlter`: it is cheaper, runs
  in SQL, and the count agrees with the rows.
- On realtime, events wait for their check in write order, so a slow check
  delays later events on that subscription. A check that throws drops the
  event. On a request, a check that throws fails the request.
- `update` / `delete` are checked on `PUT`, `PATCH`, `DELETE` and the bulk
  handlers.

---

### 8. Services: publishing and consuming

Inter-extension function calls. Drupal's services container.

#### Publishing

```typescript
// engine/services.ts
export function registerServices(ctx: ExtensionContext) {
  ctx.services.register('crm/contacts.lookup', async (email: string) => {
    return ctx.db
      .selectFrom('zvd_contacts')
      .selectAll()
      .where('email', '=', email)
      .executeTakeFirst();
  });

  ctx.services.register('crm/contacts.search', async (query: string, limit = 20) => {
    return ctx.db
      .selectFrom('zvd_contacts')
      .selectAll()
      .where('name', 'ilike', `%${query}%`)
      .limit(limit)
      .execute();
  });
}
```

#### Consuming

```typescript
// In another extension
const contact = await ctx.services.get('crm/contacts.lookup')?.('jane@example.com');
if (!contact) return c.json({ error: 'Not found' }, 404);
```

#### Best practices

- **Names are `<your extension>.<name>`.** `ctx.services.register` refuses any
  other name, so no extension can answer another's callers.
- **Declare whose services you call.** If you call `crm/contacts.lookup`, add
  `{ "name": "crm/contacts" }` to `dependencies` (you cannot work without it)
  or `optionalDependencies` (you can). `ctx.services.get` throws for a service
  whose owner is in neither — the same rule the broker applies to a
  worker-isolated extension. The loader sorts both kinds topologically.
- **Use `services.get(name)` defensively** — it returns `null` when the
  provider is not installed or disabled. Handle gracefully or fail loudly.
- **Versioning**: when you change a service signature, bump your extension's
  `version` (major) and update consumers.

---

### 9. Cron jobs

Declare scheduled tasks directly on your extension. The engine's cron
runner picks them up after `register()` returns and polls every 30 s.

```typescript
const ext: ZveltioExtension<DB> = {
  name: 'communications/mail',
  category: 'communications',
  async register(app, ctx) { /* ... */ },
  schedules() {
    return [
      {
        name: 'send-daily-digest',
        // Specify ONE timing field:
        at: { hour: 8, minute: 0 },           // daily at 08:00 (server timezone)
        // intervalMs: 6 * 60 * 60 * 1000,    // …or every 6 hours
        retry: { maxAttempts: 3, backoffMs: 5000 },
        async handler(ctx, runId) {
          const recipients = await ctx.db.selectFrom('zvd_users')
            .selectAll()
            .where('digest_enabled', '=', true)
            .execute();

          for (const user of recipients) {
            await ctx.services.get('mail.send')?.({
              to: user.email,
              template: 'daily-digest',
              data: { /* ... */ },
            });
          }
        },
      },
    ];
  },
};
```

Timing options (pick ONE per schedule):
- **`intervalMs`** — re-runs every N milliseconds.
- **`at: { hour, minute }`** — runs once a day at HH:MM (server's local
  timezone).
- **`cron: 'expr'`** — reserved for cron-expression support. **Not yet
  supported** — schedules using it are logged as skipped at register
  time. Use `intervalMs` or `at` instead.

Tenancy — `perTenant: true`:
- Without it the handler runs **once, with no tenant**: `ctx.db` falls back to
  the pool with no tenant set, and a table under tenant RLS answers nothing and
  refuses writes (the root tenant's rows only where the operator opted out with
  `ZVELTIO_FAIL_CLOSED_TENANT=0`). Fine for work that touches no tenant data.
- With it the handler runs once per **active** tenant where the extension is
  active, each inside that tenant's transaction, so `ctx.db` (and permission
  checks) answer for that tenant. A tenant that turned the extension off is
  skipped. One tenant's failure does not stop the others; the run is then
  recorded failed, naming the tenants, and a retry runs every tenant again — so
  the handler must be safe to repeat.
- There is no caller in a schedule, so the handler is an actor with no identity
  (ADR 0040): collection permissions answer as for any extension work with no
  caller (`data:system` and `asSystem` give collections), and a row rule on
  `user_id`, `user_email` or `user_role` keeps no row. A schedule cannot read or
  write rows such a rule protects; enqueue a job as the user who owns them, or
  scope the rule to the roles it is meant for. The same holds for a listener
  and for your own `ctx.internals.withTenantIsolation`.

Retry policy:
- `retry.maxAttempts` (default 1): how many total attempts per fired run.
- `retry.backoffMs` (default 1000): delay between attempts.
- Intermediate failures → row in `zv_extension_schedule_runs` with
  `status='failed'`. Final failure → `status='dlq'` (admin can replay).

Persistence:
- Every fired run inserts a row in `zv_extension_schedule_runs`:
  `started_at`, `finished_at`, `status`, `attempt`, `error_message`. Query
  this table to audit / debug.

**Scope today** (deliberately limited):
- **Single-engine only.** Multiple engine replicas will each run the same
  schedule — distributed coordination is a follow-up.
- **`singleton: true`** on a schedule is accepted in the type but not yet
  enforced cross-instance.
- **OTel `trace_id`** is reserved in the table but the runner does not yet
  emit it.

Hot-reload:
- On `extension dev`, edited schedules are re-registered automatically when
  the extension reloads. The old entries are dropped first to avoid
  duplicates.

---


### B.3 Studio pages, form alters, slots

### 10. Studio: pages, field types, form alters, slots

There are **two ways** to ship an extension's Studio UI. Pick by the shape of
the page:

| | Declarative (SDUI schema) — **preferred** | Code page (bespoke) |
|---|---|---|
| You ship | `studio/schemas/<slug>.json` | `studio/pages/**/+page.svelte` |
| Rendered by | trusted generic host components | your compiled Svelte |
| Install cost | **zero build toolchain** (data, not code) | Studio rebuild / release-time bake |
| Use for | list+form, multi-tab, settings, cards, master-detail | editors, canvases, maps, kanban, chat, file browsers, live timers, composers |

Most CRUD/settings pages are declarative. Reach for a code page only when the UI
needs a genuinely bespoke widget the schema vocabulary can't express.

#### The page belongs to the extension

Whichever form you pick, the page lives in the extension and is declared in its
manifest. The engine must not carry a hand-written page for an extension
feature, for a reason that is easy to state and was learned the hard way: an
extension is optional, so anything the engine holds on its behalf ships to
people who will never install it — and, worse, becomes a second implementation
that drifts.

`scripts/check-extension-page-ownership.ts` enforces this. It allows exactly one
thing in `packages/studio/src/routes/(admin)` that talks to `/ext/*`: a
**generated snapshot**, byte-identical to the extension page it came from.
`scripts/sync-extensions.ts` produces it, and it is committed so a release build
— which has no `zveltio-extensions` sibling — still ships a working admin.

Anything else is one of three faults, and the gate names which:

- **ORPHAN** — no extension declares this path. Somebody wrote an extension's UI
  in the engine, or the extension declares a different path and this is a second
  route for the same feature.
- **STALE** — the snapshot has fallen behind its source. Until it is synced the
  engine ships an older screen than the extension does. This is not theoretical:
  the media library's committed copy drifted onto i18n keys belonging to
  `storage/cloud` and `communications/mail`.
- **SHADOWS** — the extension ships a declarative schema for this path and a code
  page sits on top of it. The schema never renders, and nobody maintaining it can
  tell.

Two routes for one feature is the failure this prevents. BYOD had exactly that:
a 223-line page in the engine at `/introspect`, a `/byod` route redirecting to
it, and an extension page calling endpoints that did not exist. The engine's
copy was the only working one, and the extension's had been broken since it
shipped, because nothing looked.

#### Declarative pages (SDUI schema) — preferred

An extension page is a JSON file referenced from the manifest. The engine inlines
it into `/api/extensions` at load (`embedPageSchemas`), and the Studio catch-all
route renders it with `SchemaPage`/`SettingsPage` — **no per-host build, no
third-party JS in the admin**.

**1. Author** `studio/schemas/<slug>.json`. Two archetypes:

```jsonc
// list + form (PageSchema). One resource → a single table; many → tabs.
{
  "sduiSchema": 1,
  "title": "crm.title",                 // i18n key (resolved via m[key]()) or literal
  "subtitle": "crm.subtitle",
  "newLabel": "common.new",             // header "+ New" button → opens active resource's form
  "resources": [
    {
      "id": "contacts",
      "label": "crm.tab.contacts",
      "icon": "Users",
      "dataSource": "/ext/crm/contacts",  // GET; array read from dataPath
      "dataPath": "data",
      "search": { "fields": ["first_name", "email"] },   // client-side; or { "param": "q" } server-side
      "columns": [
        { "key": "first_name", "label": "crm.col.name", "join": { "keys": ["first_name", "last_name"], "sep": " " } },
        { "key": "email", "label": "crm.col.email" },
        { "key": "status", "label": "common.col.status", "type": "badge",
          "badge": { "colors": { "active": "badge-success" }, "labels": { "active": "crm.status.active" } } },
        { "key": "value", "label": "crm.col.value", "type": "currency", "currency": { "codeKey": "currency" } }
      ],
      "rowActions": [
        { "id": "delete", "icon": "Trash2", "variant": "text-error", "label": "common.delete",
          "method": "DELETE", "endpoint": "/ext/crm/contacts/{id}", "confirm": "ext.confirmDelete" }
      ],
      "form": {
        "endpoint": "/ext/crm/contacts",
        "fields": [
          { "name": "first_name", "label": "crm.form.firstName", "required": true, "colSpan": 1 },
          { "name": "email", "label": "crm.col.email", "type": "email", "colSpan": 1 }
        ]
      }
    }
  ]
}
```

```jsonc
// settings (SettingsSchema) — a singleton config page, not a list.
{
  "kind": "settings",
  "sduiSchema": 1,
  "title": "acme.sso.title",
  "dataSource": "/ext/acme/sso/config",   // GET the config object
  "dataPath": "config",
  "saveEndpoint": "/ext/acme/sso/config",  // POST to save
  "info": [                                  // read-only rows w/ copy button; {ENGINE_URL} token
    { "label": "acme.sso.ui.metadata_url", "value": "{ENGINE_URL}/ext/acme/sso/metadata" }
  ],
  "sections": [
    { "title": "acme.sso.section.idp", "fields": [
      { "name": "enabled", "label": "acme.sso.enable", "type": "boolean", "colSpan": 2 },
      { "name": "cert", "label": "acme.sso.ui.cert", "type": "textarea", "rows": 5, "mono": true, "colSpan": 2 }
    ] }
  ],
  "actions": [ { "id": "test", "label": "acme.sso.testConnection", "endpoint": "/ext/acme/sso/test" } ]
}
```

**2. Reference it** from `manifest.json`:

```jsonc
"studio": {
  "navGroup": "business",
  "pages": [
    { "path": "/admin/crm", "label": "CRM", "icon": "Users", "schema": "schemas/crm.json" }
  ]
}
```

**3. Don't ship a `+page.svelte`** for that slug — the catch-all route owns it.
Schemas live in `studio/schemas/` (not `studio/pages/`), so the sync step ignores
them automatically.

**Vocabulary** (full reference: [SDUI-SCHEMA-REFERENCE.md](../ui/sdui.md);
source of truth: [`packages/studio/src/lib/sdui/types.ts`](../../packages/studio/src/lib/sdui/types.ts)):
- **Resources**: single or multi-tab; per-resource `dataSource`/`dataPath`/`search`/`filters`/`pagination`/`stats`.
- **Columns** `type`: `text` · `mono` · `date` · `currency` (`code` or `codeKey`) · `badge` (`colors`+`labels`) · `relation` (id→label from another endpoint) · `boolean` (✓/—). Plus `secondary` (two-line cell), `join`, `template` (`{ENGINE_URL}`/`{field}` tokens), `classWhen` (conditional CSS), `editable` (inline select/text PATCH on change).
- **Row/detail actions**: `kind` `call`|`edit`|`download` (opens cookie-authed endpoint in a new tab), `method`, `endpoint` (`{id}`/`{field}` tokens), `visibleWhen`, `confirm`, `body` (`{field}` tokens, `{a-b}` subtraction).
- **Form fields** `type`: text/email/tel/number/date/select/relation/boolean/password/textarea/json/file. Plus `required`, `colSpan` (1|2), `default` (incl. `"today"`), `placeholder`, `options`, `relation`, `visibleWhen` (conditional fields), `accept` (file).
- **Form `submit`**: default = JSON POST/PATCH; `{ "kind": "download" }` = GET endpoint → querystring → new tab; `{ "kind": "upload" }` = multipart POST. Escape hatches: `repeatable` (line items) + `computed` (sums).
- **Layouts**: `layout: "cards"` (+`card:{title,badge,subtitle}`); `master` (+`detailActions`) = left selector list → detail table templated `{masterId}`.
- **Stats**: KPI tiles above the table.

i18n: every string is an `m[key]()` lookup with literal fallback — same Paraglide
keys as code pages (see i18n note below). A malformed/future-version schema renders
a friendly error panel (see `validateSchema`), never a white screen.

#### Code pages (bespoke / Tier-3) + i18n

> **Being retired (ADR 0042).** Do not add new code pages; see [ui-model.md](ui-model.md).

For UIs the schema can't express (editors, canvases, maps, kanban, AI chat, file
browsers, live timers, message composers), ship `studio/pages/+page.svelte` under
the extension repo. At install/sync time these are copied into Studio's route tree
(`packages/studio/src/routes/(admin)/…`). In page code, import Studio libs
via `$lib/…` (same as core pages).

**All user-visible strings must use Paraglide** — see [§10.5 Translating your
extension](#105-translating-your-extension) for the rules, the shared vocabulary
and what `validate` enforces.

**Layout:** use `ExtensionPageShell`, `ExtensionDataPanel`, and `ConfirmModal`
instead of ad-hoc headers / `confirm()`. See
`packages/studio/src/lib/components/extension/README.md`.

**Sidebar grouping:** set `studio.navGroup` in `manifest.json` (`business`,
`finance`, `hr`, …). Extension labels in the nav come from the manifest
`displayName` / page `label` (not translated).

#### Pages

Tier-3 pages live under **`studio/pages/`** and become real SvelteKit routes
after `sync-extensions` copies them into `packages/studio/src/routes/(admin)/…`.
Declare the URL in `manifest.studio.pages[].path` (e.g. `/admin/my-feature`).

```svelte
<!-- studio/pages/+page.svelte -->
<script lang="ts">
  import { api } from '$lib/api.js';

  let items = $state<unknown[]>([]);
  $effect(() => {
    api.get('/ext/content/my-feature/items').then((r) => {
      items = r.items ?? [];
    });
  });
</script>

{#each items as item}
  <div>{item.name}</div>
{/each}
```

Prefer **SDUI** (`manifest.studio.pages[].schema` → JSON under `studio/schemas/`)
when the UI is CRUD-shaped — zero Studio build, same delivery model as first-party
extensions. See [authoring.md](authoring.md).

**Do not** use `registerRoute()` from a runtime bundle — that was the removed v1
IIFE path (`studio/dist/bundle.js`, deleted beta.15).


#### Form alters (S3-02)

Mutate any registered Studio form before it renders. Same shape as
Drupal's `hook_form_alter`.

```typescript
import { registerFormAlter } from '@zveltio/sdk/studio';

registerFormAlter('core:user-edit', (form, ctx) => {
  // Add a field after an existing one. Anchor by name.
  form.addField({
    after: 'email',
    field: {
      name: 'preferred_language',
      type: 'select',
      options: ['en', 'ro', 'fr'],
      label: 'Preferred language',
    },
  });
  // Hide without removing — server-side defaults still apply.
  form.hideField('legacy_pin');
  // Append a validator. Return null if valid, an error string otherwise.
  form.addValidator('phone', (value) => {
    return typeof value === 'string' && value.startsWith('+') ? null : 'Must start with +';
  });
  // Move fields to the front of the form.
  form.reorder(['name', 'email']);
});
```

Hooks receive `(form, ctx)`. `ctx` is whatever the form host passes —
typically `{ user, mode }`. Throwing hooks are isolated: the rest still
run. Multiple alters on the same form id run in registration order, so
two extensions can layer changes.

Well-known form IDs (live — extension hooks fire against these):
- `core:user-invite` — admin "Invite User" modal

More core forms wire through SchemaForm incrementally. Until your target
form is migrated, the hook is harmless (registers fine, just never fires).

> Form-alter only works on forms whose renderer is built on
> `<SchemaForm formId="..." schema={...} bind:values />`. SchemaForm
> calls `studioApi.applyFormAlters(formId, schema, ctx)` internally.
> Custom hand-rolled forms can opt in by calling
> `studioApi.applyFormAlters` themselves before rendering their field
> list.

#### Slots (S3-03)

Inject components into named composition points scattered through
Studio. Slot hosts declare a slot once with `<Slot name="...">`;
extensions fill it via **`studio/src/contribute.ts`** (compile-time sync —
not a runtime bundle).

```typescript
// studio/src/contribute.ts — synced to $lib/ext/<name>/contribute.ts
import { registerContributionSlot } from '$lib/extension-api.svelte.js';
import RevenueWidget from './components/RevenueWidget.svelte';

const OWNER = 'content/my-feature'; // manifest.name

export function activate(): void {
  registerContributionSlot(OWNER, 'dashboard.widgets', {
    component: RevenueWidget,
    priority: 10,
    visible: (ctx) => Array.isArray((ctx.user as { roles?: string[] })?.roles)
      && ctx.user.roles.includes('finance'),
    props: { initialRange: '30d' },
  });
}
```

List targeted slots in `manifest.contributes.slots` (metadata). The admin
layout loads `activate()` only when the extension is **enabled**.

`@zveltio/sdk/studio` still exports **`sortSlotContributions`**, form-alter
helpers, and **`SlotContribution`** types for unit tests — not the compile-time
registration entry point above.

The component receives `props` AND any keys the host passes as `ctx`.
For `dashboard.widgets` the host passes `{ user }`, so the widget can
declare `let { user, initialRange } = $props()`.

If no extension targets the slot the markup collapses to nothing —
hosts can declare slots liberally without empty-state worries.

Well-known slots (live):
- `dashboard.widgets` — top of the admin dashboard. `ctx: { user }`.
- `dashboard.hero` — featured area above the stat cards (e.g. AI greeting,
  what-changed feed). `ctx: { user, stats }`.
- `dashboard.suggestions` — below the stat cards (recommendations, anomaly
  alerts). `ctx: { user, stats, collections }`.
- `sidebar.bottom` — admin sidebar, above the footer. `ctx: { user, collapsed }`.
- `topbar.left` / `topbar.center` / `topbar.right` — slim top-bar above
  `<main>`. Desktop top-bar **renders only** when one of these slots has
  content (otherwise no chrome cost). Mobile header always renders and
  embeds these slots inline. `ctx: { user, viewport: 'mobile' | 'desktop' }`.
- `page.assist` — floating-position slot inside every `<main>` for FAB-style
  contextual assistants. `ctx: { user, pathname }`.
- `settings.tabs` — Settings page tab bar (extension tabs render after core).
  `ctx: { user, activeTab }`.
- `account.sections` — `/admin/account` page sections. `ctx: { user }`.
- `collection-detail.header` — under the collection name on
  `/admin/collections/<name>`. `ctx: { user, collection }`.
- `collection-detail.actions` — next to the header primary action.
  `ctx: { user, collection, activeTab }`.

**For first-class integrations** (the `ai` extension, observability
dashboards, etc.), prefer these slots over routing into a separate page
— they bring extension UX into the user's existing flow rather than
making them context-switch.

> Slot hosts are added incrementally. Adding one is a one-line change in
> the host page (`<Slot name="..." ctx={...} />`). The list above grows
> as core pages adopt the pattern.

### B.4 Best practices of the legacy surface

#### Do (legacy)

- **Declare manifest dependencies.** If you call another extension's service,
  list it. Topological load order saves headaches.
- **Use `ctx.db` (Kysely)** — types, parameter binding, refactoring safety.
- **Wrap your routes in a sub-router** before mounting, so `app.route(...)` is
  clean.
- **Use `cleanup()`** for any resource you hold.
- **Generate types** with `zveltio extension types` after every migration.
- **Use `ctx.services.get()` defensively** — providers may be disabled.
- **Write integration tests** for every route. Unit tests for hooks.
- **Bump the manifest version on every repack**, not only on a feature change.
  The registry refuses the same version with different bytes, so a rebuilt
  bundle without a bump is rejected at sync — see §13.6.
- **Prove a test catches the defect.** Break the code it guards, confirm *that*
  test fails and the others do not, then restore. A test written after a fix
  and never seen red has not been shown to test anything.

#### Do (legacy)n't

- **Don't use raw ``sql`...` ``** unless you absolutely must. Kysely is type-safe;
  raw SQL is not, and it bypasses query-alter hooks.
- **Don't reach engine tables.** `ctx.db` checks every statement it runs as
  compiled — a Kysely builder from any entry point (`with()` and
  `selectNoFrom()` included) with any `sql` fragment inside it, raw SQL
  (``sql`…`.execute(ctx.db)``, `ctx.db.executeQuery(…)`), and the handle
  `ctx.db.transaction()` passes its callback. The refusal comes when the query
  executes, not when it is built. A statement may name only
  collections (`zvd_*`), your own `zv_<name>_*` namespace, and tables your
  migrations create. `user`, `session`,
  `account`, the engine's `zv_*` / `zvd_*` metadata, `information_schema` and
  `pg_catalog` are refused. So is every statement that is not a query or DML:
  `ctx.db` runs one `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `WITH`,
  `VALUES`, `TABLE` or `SET TRANSACTION` per call, and refuses DDL, `TRUNCATE`,
  `GRANT`/`REVOKE`, `COMMENT`, `SET`/`RESET`, `COPY`, `DO`, `CALL`, `LOCK`,
  `LISTEN`/`NOTIFY`, `SELECT … INTO`, a second statement after `;`, transaction
  control (`SAVEPOINT` included — group statements with `ctx.db.transaction()`),
  and calls to `set_config`, `setval`, `pg_notify`, session advisory locks, the
  server's file and connection functions, and functions that take a query as a
  string (`query_to_xml`, `ts_stat`, `crosstab`). Schema belongs in your
  migrations and `ctx.DDLManager`; engine data in `ctx.internals`.
- **Don't store secrets in `manifest.json`.** It is shipped to every installer.
  Use `zv_settings` (encrypted at rest).
- **Don't share state across `register()` calls.** It is called once but may
  be called again on hot-reload. Use `ctx`, not module-level globals.
- **Don't block the event loop.** Long sync work belongs in a cron job or
  background task.
- **Don't `setInterval`.** Declare `schedule` on a job instead (§9): once per
  occurrence across replicas, per tenant, stopped with the extension.
- **Don't pin Hono/Zod/Kysely to a version of your own.** They *are* bundled
  into your artifact — that is the delivery model, and `bundlePeers: true` is
  the only valid configuration — but their types cross the boundary into the
  engine, so the version must match its lockfile **exactly**.
  `check-dep-lockstep` enforces it. A skew does not fail cleanly: TypeScript
  stops deduplicating the two copies and floods unrelated extensions with
  `TS2345`.
- **Don't depend on `EXTENSIONS_DIR` paths**, and don't expect a dependency to
  find its own data files at runtime. `import.meta.dir` is correct for files
  your extension ships (migrations); a bundled dependency's `__dirname` is
  frozen to the packing machine. See §5, *Reading files at runtime* — this shape
  of defect passes every local test.
- **Don't return something that only looks like the thing you promised.** A
  batch label endpoint returned `Buffer.concat` over separate PDFs with a
  comment saying a real merge was still to be done: right content type,
  plausible size, opens — and shows only the first page. If you cannot do the
  work, fail; a plausible artifact is worse than an error.
- **Don't write Studio code that touches `window.__zveltio` directly.** Use
  `@zveltio/sdk/studio` imports (v1.0).

---


### B.5 Legacy reference card


```typescript
// engine/index.ts
import type { ZveltioExtension } from '@zveltio/sdk/extension';
import type { DB } from './.zveltio/db';

const ext: ZveltioExtension<DB> = {
  name: '<category>/<name>',
  category: '<category>',
  getMigrations() { return [/* paths */]; },
  async register(app, ctx) {
    // Routes
    app.get('/x', async (c) => c.json({ ok: true }));
    // Hooks
    ctx.events.on('record.beforeInsert', async (e) => { /* ... */ });
    // Services
    ctx.services.register('<name>.thing', async () => { /* ... */ });
    // Query alters
    ctx.queryAlter.register({ table: 'zvd_x', alter: (qb, u) => qb });
    // Entity access
    ctx.entityAccess.register({ table: 'zvd_x', check: async () => 'allow' });
  },
  schedules() {
    return [{ name: 'x', cron: '*/5 * * * *', handler: async () => {} }];
  },
  async cleanup() { /* ... */ },
};

export default ext;
```

```typescript
// studio/src/contribute.ts (optional — dashboard/settings slot widgets)
import { registerContributionSlot } from '$lib/extension-api.svelte.js';
import MyWidget from './components/MyWidget.svelte';

export function activate(): void {
  registerContributionSlot('category/name', 'dashboard.widgets', {
    component: MyWidget,
    priority: 5,
  });
}
```

Form alters that mutate core Studio surfaces at runtime still use
`window.__zveltio`, installed by the admin layout.
