# Building on Zveltio: the reference for AI agents

One page for an agent that builds an application on a Zveltio instance: a
template of collections, roles and data, applied as code. Each section names the
source of truth for what it says (a document or a file in this repository), so a
claim can be checked rather than trusted. Known limitations an agent will hit are listed
where they bite and again at the end.

Checked against `3.0.0-beta.139`. The version is in
[`packages/engine/package.json`](../packages/engine/package.json); what changed
between betas is in [`CHANGELOG.md`](../CHANGELOG.md). A beta that breaks
something lists each break under `### Breaking`, right below its version
heading; the entry itself is headed `Changed (BREAKING)`.

Before you conclude the engine lacks something, read §11: most of what an
application asks for (events, history, search, numbering, status workflows) is
already there. This page is for building *on* the engine. To change the engine itself, read
[`AGENTS.md`](../AGENTS.md).

## 1. The model in five lines

- The engine is headless (Bun + Hono + PostgreSQL 18). Everything is HTTP under
  `/api`; Studio (`/admin`) is one client of it.
- An application is **collections** (tables the engine creates and owns),
  **roles** with grants, **validation rules**, and the **data** in them. There
  is no SQL and no migration you write by hand.
- Tenancy is enforced by Postgres RLS. A request acts in one tenant
  (`X-Tenant-Slug`, else the subdomain, else the default tenant;
  `lib/tenancy/tenant-manager.ts` `resolveTenantFromRequest`).
- Changing configuration (schema, roles, tenants, users…) needs a **signed-in
  session with an open step-up window**. An API key can read and write data,
  never configuration (§5).
- Business logic that the format cannot hold goes into extension actions and
  jobs ([`extensions/authoring.md`](extensions/authoring.md)), not into the
  template.

## 2. A template is a `schema/` directory

Spec: [`engine/rfc-schema-as-code.md`](engine/rfc-schema-as-code.md) §3–§6.
Parser and the refusals it makes: `packages/engine/src/lib/schema-artifact/plan.ts`
(`read`) and `apply.ts`.

```
schema/
  zveltio-schema.json      # { "format": 3 } — required
  roles.json               # global roles and grants — required
  collections/<name>.json  # one per collection
  migrations/<id>.json     # renames, drops, type changes only
```

The engine reads exactly these paths. Unknown paths and keys are refused, not
ignored. The fastest way to learn the exact shape is to make one collection in
Studio and run `zveltio schema pull`: the files it writes are canonical (sorted
keys, defaults omitted).

### `collections/<name>.json`

```json
{
  "name": "inspections",
  "fields": [
    { "name": "code", "type": "text", "required": true, "unique": true },
    { "name": "status", "type": "enum", "options": { "values": ["draft", "done"] } },
    { "name": "unit", "type": "m2o", "options": { "related_collection": "units" } }
  ],
  "relations": [
    { "name": "inspections_unit", "type": "m2o", "field": "unit", "target": "units",
      "onDelete": "SET NULL" }
  ],
  "rowRules": [
    { "role": "inspector", "field": "created_by", "op": "eq", "value": "user_id" }
  ],
  "validation": [
    { "field": "code", "rule": "pattern", "config": { "pattern": "^[A-Z]{2}-" },
      "message": "Code starts with the county code" }
  ]
}
```

- Field types: [`engine/collections.md` § Field Types](engine/collections.md#field-types).
  The running engine's list, extensions' types included, is
  `GET /api/admin/field-types`. Check the `enum` option keys there or in a
  pulled file before writing them by hand.
- Do not list `id`, `tenant_id`, `created_at`, `created_by` and the other
  engine columns; the format implies them.
- `unique` is unique within a tenant (`UNIQUE (tenant_id, field)`); on a
  collection with `readReach: "tree"`, across the instance (`UNIQUE (field)`).
- Reach across a tenant tree (ADR 0074): `"readReach": "tree"` lets every unit
  of the request's tree read the collection, whatever the person's
  `read_scope`; `"writeReach": "tree"` (only with `readReach: "tree"`) lets any
  unit of the tree also update its rows in place. Leave both out for the
  default, `member`. Example, a register every county reads and corrects:
  `{ "name": "operators", "readReach": "tree", "writeReach": "tree", "fields": [ … ] }`.
  Recipe and rules: §11 and
  [`platform/multi-tenancy.md` § A collection that reads the whole tree](platform/multi-tenancy.md#a-collection-that-reads-the-whole-tree-adr-0074).
- A relation field names its target in `options.related_collection`
  (`lib/data/ddl-manager.ts`; `options.related` is not read), and the
  relation itself is listed in the source collection's `relations`. It may
  point at a collection the same apply creates.
- `rowRules`: each names the `role` it holds for; `value` is `user_id`, `user_email`, `user_role` or
  `static:<value>` (RFC §4.1); anything else, `"$user.id"` included, is
  refused. An extension's own files may hold only the owner-only rule
  `created_by eq user_id`, optionally with a `role` (`apply.ts`
  `planExtensionSchema`, ADR 0058). Who sees which tenant's rows is tenancy,
  not a row rule.
- Validation rule types (`lib/validation-engine.ts`): `required`, `min`, `max`,
  `minLength`, `maxLength`, `pattern`, `range`, `email`, `url`, `custom` (a CEL
  expression over `value`), `nlp`, and `transition` (CEL over `value` and
  `previous`). Semantics: [`engine/collections.md` § Validation](engine/collections.md#validation).
  A rule the engine cannot evaluate refuses every write to its field.
- Labels in other languages: `translations`, keyed by locale (`ro`, `en`,
  `pt-BR`), on the collection (`displayName`, `singularName`, `description`)
  and on a field (`label`, `description`, and `values`: a choice's label by its
  stored value, every key one of the field's `options.values`). Example:
  `"translations": { "ro": { "label": "Stare", "values": { "draft": "Ciornă", "done": "Gata" } } }`.
  Ship every language the template supports in the file that defines the
  field, so a renamed choice and its labels change together. The engine
  returns it as written and never picks a language; the front end does
  ([`engine/collections.md` § Labels in other languages](engine/collections.md#labels-in-other-languages), ADR 0073).

### `roles.json`

```json
{
  "roles": [
    { "name": "inspector", "description": "Writes inspections",
      "permissions": [{ "resource": "inspections", "actions": ["create", "read", "update"] }] }
  ]
}
```

- Global grants only. Assigning a role to a user, a tenant's own grants and a
  member's reach (`read_scope`) are instance state: set them through the API
  (§4), not in the files. What a single collection reaches across the tree
  (`readReach` / `writeReach`) is schema, in the collection file (§2).
- `tenant_member` and `tenant_viewer` get default grants on every collection
  (`DEFAULT_ROLE_GRANTS`); never list them. To take one away, use the role's
  `revokedDefaults` (RFC §4.2).
- A grant on a collection the instance will not have refuses the whole plan.

### `migrations/<id>.json`

Only for what a diff cannot infer: `renameField`, `changeFieldType`,
`dropField`, `dropCollection`, `dropRole`. `renameCollection` is refused (no
engine support yet). A destructive step needs its migration **and**
`allowDestructive`. RFC §4.4.

### There is no `settings.json`

The engine does not read one and the CLI does not send it (RFC §4.3). Instance settings are set through `/api/settings` (configuration,
§5).

## 3. Plan and apply

| What | HTTP | CLI |
|---|---|---|
| Export the instance as files | `GET /api/admin/schema/export` | `zveltio schema pull` |
| What would change | `POST /api/admin/schema/plan` `{ files }` → `{ format, steps }` | `zveltio schema diff` (exit 1 on drift) |
| Make it so | `POST /api/admin/schema/apply` `{ files, allowDestructive }` | `zveltio schema apply [--yes] [--allow-destructive]` |

`files` is an object of `path → file content as a string`, the same paths as
the directory. Routes: `packages/engine/src/routes/admin/system-routes.ts`.

- A file that does not parse is `400` and names the file and the reason
  (`SchemaFileError`).
- A plan holding a step apply cannot run is `409` with the `steps`; nothing
  changed.
- Otherwise apply is a job: `202 { steps, job_id }`. Poll
  `GET /api/collections/jobs/:jobId` until `status` is `completed` or `failed`.
  Steps before a failed one stay applied; applying again carries on.
- Apply holds one advisory lock, so two applies do not interleave.

All three routes are under `/api/admin`: an **instance administrator's
session** is required, and `plan` and `apply` (POST) also need the step-up
window (§5).

The CLI `schema pull`, `diff` and `apply` run as the `zveltio login` session
(an API key is refused by `/api/admin`, and the CLI does not send it); `apply`
asks for an authenticator code when the step-up window is closed (`--totp
<code>` gives it). With no session they stop and say `zveltio login`.

`zveltio schema validate [dir]` checks the directory with no engine: every
refusal the plan and apply would make on any instance, listed at once, exit 1
(ADR 0071). What only an instance can answer is a warning: a non-core field
type, a grant on an object the files don't declare. So is a
field key the engine does not read (`requierd`).

## 4. Data, tenants and actions

Reference: [`engine/api-reference.md`](engine/api-reference.md) (sections
Data CRUD, Bulk Operations), [`platform/multi-tenancy.md`](platform/multi-tenancy.md).

- `GET|POST /api/data/:collection`, `GET|PATCH|PUT|DELETE /api/data/:collection/:id`.
  List takes `page`, `limit` (≤ 500), `sort`, `order`, `filter` (JSON, e.g.
  `{"price":{"gt":50}}`), `search`, `cursor`, `count=none`
  (`lib/data/query-parse.ts`). An unknown filter field or operator is `400`,
  never ignored.
- `POST|PATCH|DELETE /api/data/:collection/bulk`: at most 500 records, all or
  nothing (`422 bulk_refused` lists every refused row).
- `POST /api/data/:collection?on=<unique field>` (and `/bulk?on=`): creates the
  record, or updates the one with that value. Safe to repeat.
- `POST /api/data` `{ operations: [...] }`: up to 100 creates, updates, upserts and
  deletes of several collections in one transaction; `{"$ref":"<as>"}` is the id of a
  record an earlier operation wrote.
- `id` is the engine's; a seed cannot choose it. Make seeding idempotent by a
  natural key (a `unique` field) and `?on=` that field.
- Auth: a session cookie, or an API key (`zvk_…`) as `Authorization: Bearer` or
  `X-API-Key`. A key acts with its scopes **and** its issuer's current
  permissions, never more.
- Tenants: `POST /api/tenants` `{ slug, name, admin_user_email, parent_id? }`,
  `GET /api/tenants?slug=`, `POST /api/tenants/:id/members`
  `{ user_email, role, read_scope?, scope_list?, write_scope? }`. A unit's own administrator:
  `POST /api/tenants/current/children`, within `child_limit`. These are configuration:
  session + step-up. CLI: `zveltio tenant create|list` (handles step-up).
  `read_scope` (`self`, `list`, `subtree`, `org`) is a person's reach over
  every collection at once; a collection declared `readReach: "tree"` is read
  by the whole tree regardless (§2). Give counties `self` and the root
  `subtree`, and widen only the collections that must be shared.
  `write_scope: "subtree"` (only with `read_scope` `subtree` or `org`) lets a
  parent correct its children's data rows (ADR 0075: update and delete from
  slice 7b; insert from 7c, naming the child in the body's `tenant_id`).
- Extension actions the caller may run: `GET /api/actions` (ADR 0029).

## 5. Step-up: what a configuration change needs

Sources of truth: ADR 0010 and the code in
`packages/engine/src/routes/step-up.ts`, `lib/step-up.ts`,
`middleware/config-step-up.ts` and `middleware/config-routes.ts`. Prose:
[`engine/api-reference.md` § Step-up](engine/api-reference.md#step-up-post-apiauthstep-upoptions-post-apiauthstep-upverify).

- **What counts as configuration** (`CONFIG_PREFIXES`): any non-GET request
  under `/api/admin`, `/api/api-keys`, `/api/backup`, `/api/collections`,
  `/api/edge-functions`, `/api/flows`, `/api/marketplace`, `/api/permissions`
  (not `/bootstrap`), `/api/relations`, `/api/settings`, `/api/tenants`,
  `/api/users`, `/api/validation`, `/api/webhooks`, and the function registry
  under `/api/rpc`. Data (`/api/data`, `/api/sync`, `POST /api/rpc/:fn`,
  storage) is not.
- **An API key never configures.** It has no session to step up: `403`.
- **A session needs its window open.** `POST /api/auth/step-up/verify`
  `{ action, code }` with a TOTP code (or `{ action, response }` with a passkey
  assertion) opens it for **300 s** from then, not extended by use
  (`CONFIG_WINDOW_SECONDS`). Adding a passkey or a TOTP opens it too. Without it: `403` `code: step_up_required`,
  `errors.action: "config"` — step up for `config` and resend. With no factor
  enrolled: `403 step_up_enrollment_required`.
- **Per-action tokens** (extensions, sign-in factors): `verify` also returns a
  token good for 120 s and one request, sent as `X-Zveltio-Step-Up`.

A script that configures an instance therefore: signs in
(`POST /api/auth/sign-in/email`; with TOTP enrolled, the two-factor step),
keeps the session, and on `step_up_required` asks a person for a fresh code,
calls `verify` for `config`, and retries. One code serves 5 minutes of
changes. The CLI implements this in `packages/cli/src/lib/engine-session.ts`.

> **Known limitation — an unattended agent cannot configure.** By design (ADR 0010) no
> credential holds a step-up window, so every configuration run needs a person
> with an authenticator nearby.

Enroll TOTP in Studio on `/account` (Authenticator app; after `3.0.0-beta.139`),
or through the API: `POST /api/auth/two-factor/enable` `{ password }` returns the
`totpURI`; then `POST /api/auth/two-factor/verify-totp` `{ code }`. Over a bare IP
a passkey cannot be registered (WebAuthn needs a domain).

## 6. Types

`zveltio generate-types` ([`engine/cli.md`](engine/cli.md#zveltio-generate-types-collection)):

- `--from schema/` builds the types from the files, **with no engine**. Same
  generator as the engine (`emitCollectionTypes`, `@zveltio/sdk/codegen`); an
  extension's field type becomes `any`.
- Without `--from` it reads `GET /api/admin/types` as the `zveltio login`
  session (§3); `--from` needs no engine and no session.
- It writes `<Name>Input` and `<Name>` per collection, and no collection map.
  `createZveltioClient<ZveltioSchema>()` takes the map that the SDK's
  `generateTypes()` / `watchSchema()` write (`packages/sdk/README.md`).

## 7. A local engine

[`platform/development.md`](platform/development.md),
[`platform/installation.md`](platform/installation.md).

- `docker compose up -d db cache` starts PostgreSQL 18 (pgvector) and Valkey
  from `docker-compose.yml`; `.env.example` is the template for `.env`.
- `zveltio dev` only runs the engine with `--watch` from a checkout
  (`packages/cli/src/commands/dev.ts`). It does **not** start Postgres or
  Valkey and loads no seed data.
- `zveltio create-god` makes the first administrator.
- With `NODE_ENV=development` and `ZVELTIO_SCHEMA_DIR` set, every schema change
  made in Studio is written back to that directory, migrations included
  (RFC §7). This is the quickest way to draft a template by hand and read the
  files it produces.

## 8. Errors

`packages/engine/src/lib/problem.ts`. Every non-2xx under `/api` and `/ext` is
`application/problem+json` (RFC 9457):

```json
{ "type": "about:blank", "title": "Unprocessable Entity", "status": 422,
  "code": "validation_failed", "instance": "/api/data/x", "traceId": "…",
  "errors": [{ "pointer": "/code", "detail": "Code starts with the county code" }] }
```

- Branch on `status` and `code`; `detail` is for people.
- Each failure in the request is one `errors` entry `{ pointer, detail, code? }`
  (ADR 0072, `toFieldErrors` in `lib/problem.ts`). `pointer` is an RFC 6901
  JSON Pointer into the request body: `/title`, `/records/3/title` for row 3 of
  a bulk write, `/ids/1` for a bulk delete, `""` for the body as a whole. The
  same shape for the write pipeline, a zod-refused body and a database refusal.
- A database refusal has its slug in `code` (`unique_violation`,
  `foreign_key_violation`, `not_null_violation`) and, when the database names
  the field, an entry pointing at it.
- `step_up_required`, a moved route's 410, realtime `denied` and
  `user.email_taken` carry an object in `errors` instead (api-reference.md,
  "Errors").
- Step-up refusals: §5.

## 9. MCP for data, and for proposing a schema

`zveltio mcp` (ADR 0027, `packages/cli/src/commands/mcp.ts`) serves the
instance over MCP on stdio, as the owner of `ZVELTIO_API_KEY` (`ZVELTIO_URL`
for the engine). Tools: `list_collections`, `list_records`, `get_record`,
`create_record`, `update_record`, `delete_record`, `run_action`, plus one typed
tool per action the key may run. There is **no DDL or SQL tool, by
decision**, and a key gets no step-up: an agent builds the template as files
(§2) and a person applies it (§3, §5).

`zveltio mcp --schema <dir>` adds two tools that follow the same rule.
`read_schema` answers the schema files: those in `<dir>`, or the instance's when
it holds none. `propose_schema` takes the files to change, checks them as
`zveltio schema validate` does, writes them in `<dir>` and answers the steps.
The instance changes only when a person runs `zveltio schema apply --dir <dir>`.
Both ask as the user of `zveltio login`, an administrator of the instance.

## 10. Known limitations, in one list

| Limitation | Where |
|---|---|
| No credential lets an unattended agent configure (by design) | §5 |
| No JSON Schema is published for the schema files (the `$schema` URL names the kind only): check them with `zveltio schema validate` | §2 |
| `zveltio dev` brings no Postgres, Valkey or seed | §7 |
| A `transition` rule cannot tell roles apart: who may move a status is a column grant, per role, not per transition | §11 |

## 11. What already exists: look here before asking for a capability

An application need, and where the engine or a first-party extension already
answers it. Check this table, then the linked page, before you report something
as missing; report a gap only with the row it falls short of.

| Need | Already there | Reference |
|---|---|---|
| Events to other systems (ERP, payments, mail) | Webhooks: queued in the write's own transaction (a write that rolls back sends nothing; one that commits delivers after a crash), at least once, HMAC-SHA256 `X-Zveltio-Signature`, retries with backoff, dead-letter list | [`engine/webhooks.md`](engine/webhooks.md) |
| Live updates in a client | `GET /api/realtime/stream` (SSE), per collection, record or filter | [`engine/api-reference.md` § Realtime](engine/api-reference.md#realtime) |
| Who changed what, when; a record's history | Revisions: `GET /api/revisions?collection=…&record_id=…` (tenant administrators); a list `as_of` a timestamp; session callers only (keys are refused) | [`engine/collections.md` § Time Travel](engine/collections.md#time-travel) |
| Full-text search under the caller's rights | List `search` (`websearch_to_tsquery` on `search_vector`, fuzzy match where `pg_trgm` is on), same RLS as the list | [`engine/api-reference.md` § GET /api/data/:collection](engine/api-reference.md#get-apidatacollection) |
| Totals and grouped figures for reports | `GET /api/data/:collection/aggregate`, same `filter`/`search` as the list | [`engine/api-reference.md`](engine/api-reference.md#get-apidatacollectionaggregate) |
| A status that may only move along allowed paths | `transition` validation rule (CEL over `value` and `previous`), judged against the locked stored row | recipe below; [`engine/collections.md` § Validation](engine/collections.md#validation) |
| Who may see or change one field | `columnPermissions` in the collection file (`role`, `column`, `read`, `write`) | §2; [`rfc-schema-as-code.md`](engine/rfc-schema-as-code.md) |
| A form or a webhook that links a record its writer cannot read | `fieldPermits` in the collection file (`field`, `permit: "link_unreadable"`); without it the link is refused as if the record did not exist | [`engine/authorization.md`](engine/authorization.md#permit-a-field-to-link-records-its-writer-cannot-read) |
| Numbered documents per template and year, no number lost on a failed issue | `content/documents`: `PREFIX-YEAR-0001`, number taken and document recorded in one transaction, concurrent issues serialised (2.0.3); templates rendered to PDF by `content/document-templates` | [`extensions/catalog.md` § content](extensions/catalog.md#content) |
| A register shared across units, the rest kept per unit | `readReach: "tree"` (every unit of the tree reads it) and `writeReach: "tree"` (every unit updates it in place) on that collection only; the others keep each person's `read_scope` | recipe below; [`platform/multi-tenancy.md` § A collection that reads the whole tree](platform/multi-tenancy.md#a-collection-that-reads-the-whole-tree-adr-0074) |
| Import and export CSV / JSON / NDJSON | `data/import`, `data/export`, through the data API as the caller | [`extensions/catalog.md` § data](extensions/catalog.md#data) |
| e-Factura, e-Transport, SAF-T (Romania) | `compliance/ro/*` extensions | [`extensions/catalog.md`](extensions/catalog.md#compliancero--romanian-regulatory) |
| Logic the format cannot hold | Extension actions and jobs, run as the caller under the engine's rules | [`extensions/authoring.md`](extensions/authoring.md) |

The full extension list is [`extensions/catalog.md`](extensions/catalog.md).

### Recipe: a register shared across a tree of units

Any group of units that shares master data and keeps its operations apart: a
holding and its subsidiaries (shared customers and suppliers, own invoices), a
retail network (shared catalogue, own stock), a national authority and its
regional offices. The example below is the last shape: counties read one
register of operators and the national code lists, and do not read each
other's inspections. Tenants: the root, each county a child of it
(`parent_id`); counties' members `read_scope: "self"`, the root's `subtree`.
Then, per collection, in its file:

| Collection | `readReach` | `writeReach` | Behaviour |
|---|---|---|---|
| `operators` | `tree` | `tree` | Every county reads every operator and updates it in place (an address change is reported where the operator happens to be). A county inserts on its own unit; a row is deleted only by the unit that holds it; `tenant_id` never changes on update. `unique` (`cui`) is across the instance. |
| `work_sites` | `tree` | — | Every county reads them; a county adds a work site (its own row) to an operator another county registered, and only that county edits it. |
| `activity_codes`, `legislation` | `tree` | — | Written by the root, read by every county. |
| `inspections`, `samples`, `sanctions` | — | — | The county and the root (`subtree`), not the other counties. |

Grants, row rules and `columnPermissions` still apply on top: every county may
update an operator's address while only a role the root's staff hold writes its
`cui` (a column grant is per role, not per unit). A file held by an `ownsFile` field of an operator is readable by every
county while the operator holds it; a file field without `ownsFile` keeps its
files to the uploading unit (`zveltio schema diff` and `zveltio schema validate`
warn). `zveltio schema diff` lists each widening before you apply it.

### Recipe: a status workflow (state machine)

A request, an order or an inspection is a status field with allowed moves.
Three pieces, all in the template:

1. The field: `{ "name": "status", "type": "enum", "options": { "values": ["draft", "submitted", "approved", "rejected"] } }`.
2. The allowed moves, a `transition` rule in the collection's `validation`:

   ```json
   { "field": "status", "rule": "transition",
     "config": { "expression": "previous == null ? value == 'draft' : (previous == 'draft' ? value == 'submitted' : (previous == 'submitted' ? value in ['approved', 'rejected'] : value == previous))" },
     "message": "Not an allowed status change" }
   ```

3. Who may move it: `columnPermissions` on `status` per role. A `transition`
   rule sees only the values, not the caller, so "only a manager approves" is
   either a column grant (the manager role writes `status`, the author does
   not), or a separate field the manager alone writes (`approved_by`,
   `decision`) next to a status the author moves.

What happens on a move (a mail, an ERP call) is a webhook on `update` of that
collection whose receiver acts when `status` changed, or an extension action.
Sync reads no stored row, so a write through them that sets
a field with a `transition` rule is refused: move the status through the data
API.
