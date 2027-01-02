# Extensions

Zveltio ships a headless engine. **Extensions** are what turn it into a business
system — CRM, invoicing, HR, e-commerce, compliance, mail. They are plugins, not
forks: an operator installs them, they add collections, business actions and
admin pages, and they can be disabled again.

There are **54 official extensions**. See the [catalog](catalog.md) for
the full list.

---

## How an extension reaches your instance

Extensions are installed from the registry, not from a git checkout:

```
zveltio-extensions repo  →  CI publishes  →  registry.zveltio.com  →  your engine
```

From the Studio, go to **Marketplace**, pick an extension, and install. From the
command line:

```sh
zveltio extensions list
zveltio extensions install <name>
zveltio extensions enable <name>
zveltio extensions disable <name>
```

Installs verify an **Ed25519 signature**, always. Additional trusted signers go
in `REGISTRY_PUBLIC_KEYS_JSON`, and your own extensions are signed with a key on
`OPERATOR_PUBLIC_KEYS_JSON`. An unsigned extension never runs, whatever its name
([signatures](signatures.md#what-the-signature-decides-u3)).

Installing an extension shows you what it is asking for — its declared
permissions — and records your consent. An extension cannot quietly acquire a
capability it did not declare.

---

## What an extension can add

| Contribution | What it is |
|---|---|
| **Collections** | Declared as files; the engine creates and owns them, with the data API, tenant isolation and grants |
| **Actions** | Business logic run as the caller, in the caller's transaction: a button, `POST /ext/<name>/actions/<action>`, another extension |
| **Jobs** | Work after a commit, or on a cron schedule, retried |
| **Routes** | Under `/ext/<name>/`, for a caller that does not speak Zveltio (a payment provider's webhook, a scanner) |
| **Pages** | `zveltio.view/2` documents in the admin sidebar, drawn by each front end; no extension code runs in a browser |

An extension carries no authorization logic. The engine's grants, row rules and
column permissions decide who may read a record or run an action, as for a
collection you made yourself.

---

## Routes and authentication

An extension's routes live under `/ext/<name>/`, and they are **fail-closed at
the engine**: a valid session is required unless the extension's manifest
declares the route public. An extension author who forgets gets a 401, not an
exposure.

Older documentation describes `/api/<name>` routes for extensions. That is out
of date — capabilities that used to live in core and moved out keep their old
`/api/*` path only as a **410 Gone** response carrying the new address:

| Old path | Now |
|---|---|
| `/api/approvals` | `/ext/workflow/approvals` |
| `/api/export` | `/ext/data/export` |
| `/api/import` | `/ext/data/import` |
| `/api/media` | `/api/storage` (engine); tags, favorites and collections: `/api/data/media_*` (content/media) |
| `/api/templates` | the `templates/*` extensions, installed through `/api/marketplace`; their data is `/api/data/<collection>` |

---

## Isolation

Every extension, the official ones included, runs outside the engine: in
production on the extension runner, in a process of its own under a uid that
cannot read the engine's files or environment, with no database connection and
no network. When no runner answers, the extension is refused, not run in the
engine. It reaches data only by asking the engine, which applies the caller's
rules, and a job reaches only the hosts its manifest names and you approved.

The runner is an operating-system boundary, not an adversarially-tested
sandbox — install community extensions with the same judgement you would apply
to any third-party code running on your server.

Tenant isolation is guaranteed by the **engine**, not by each extension: an
extension's collections are the engine's, under the same row-level security as
your own. See [multi-tenancy](/multi-tenancy).

---

## Configuration

An extension keeps its settings in a collection it declares, so an
administrator changes them at runtime and each organization has its own. A
field of type `secret` is encrypted at rest.

---

## What is *not* an extension

These are engine core, and documentation claiming otherwise is out of date:
collections, storage, webhooks, realtime, audit, notifications, automation
flows, backup, saved queries, and tenants. Insights was removed (ADR 0051)
and schema branches too (ADR 0049); `/api/insights` and `/api/schema/branches`
answer 410.

`developer/views` and `content/page-builder` were merged into
[`content/pages`](catalog.md) and no longer exist as separate
extensions.

---

## Building your own

```sh
zveltio extension create <name>
```

Then read the [Developer Guide](developer-guide.md) — mental model,
manifest, collections, actions and jobs, views, testing and publishing —
and the [Cookbook](cookbook.md) for worked recipes. Submission rules are
in the [Marketplace Policy](marketplace-policy.md).

Extension admin pages are **data**: you ship a JSON document and each front end
draws it with its own trusted components. That means no build step for your UI,
and no third-party JavaScript in anyone's admin.
