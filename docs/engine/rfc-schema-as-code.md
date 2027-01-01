# RFC: schema as code

Status: **proposed**, 2026-10-04. Roadmap item R5. It builds on the owner's
format decisions of 2026-10-04: JSON files plus migrations, one file per
collection, a plan before apply.

## 1. Problem

Today a Zveltio schema lives only in the database. Collections, fields,
relations, row rules and permissions are made in Studio or through the API,
and they are stored in `zvd_collections`, `zvd_relations`, `zvd_rls_policies`,
`zvd_column_permissions`, `zv_validation_rules`, `zv_roles` and
`zvd_permissions`.

As a result, a team cannot:

- review a schema change in a pull request;
- reproduce production's schema on a laptop or in CI;
- promote a change from staging to production other than by clicking it again.

Schema branches diffed and merged inside one database and did not leave it;
they were removed (ADR 0049), and schema as code is now the one way the schema
changes.

The comparable products have this:

- Directus: `schema snapshot` / `schema apply`;
- PocketBase: it writes a JS migration for every change made in its UI;
- Supabase: `db diff`.

Zveltio should keep "click in Studio and it works" and also give the git
workflow.

## 2. Goals and non-goals

**Goals.**

- `zveltio schema pull` writes the live schema to files. `zveltio schema diff`
  compares the files with an instance. `zveltio schema apply` makes the
  instance match the files.
- The files are the review surface, so their diffs must be minimal and stable.
- A fresh database plus `apply` reproduces the instance's schema exactly. The
  existing installed-schema snapshot gate checks this (acceptance, §9).
- Every change goes through the code path Studio uses today: the DDL queue,
  `applyTenantRLS` and the policy reconcile. There is no second DDL
  path.

**Non-goals.**

- Data rows, including seed data, are not exported. A seed mechanism can come
  later, separately.
- Secrets are not exported.
- Tenant-specific state is not exported: memberships, per-tenant roles and
  per-tenant permission rows.
- Extension-owned schema is not exported. An extension declares its collections
  in this format in its own package (`schema/collections/<name>.json`, see
  [authoring](../extensions/authoring.md#collections--declared-created-by-the-engine));
  the engine records it as their owner (`zvd_collections.owner_extension`) and
  plans its files against what it owns only. Of row rules, an extension's file
  may hold only `created_by eq user_id` (ADR 0058 amendment). Validation rule groups (§4.1) were
  the one extension table exported (`developer/validation`'s); the engine owns
  them since migration 111.
- There are no unmanaged collections to leave out: BYOD adopts a database into
  managed collections (ADR 0054), and migration 140 adopted the old ones.

## 3. Layout

```
schema/
  zveltio-schema.json          # format version + $schema URL; nothing else
  collections/<name>.json      # one per collection
  roles.json                   # roles and their global permissions
  migrations/<id>.json         # only for changes state cannot express
```

The directory defaults to `./schema`, and `--dir` changes it.

Each file carries `"$schema": "https://zveltio.com/schema/v1/<kind>.json"`
(`lib/schema-artifact/export.ts`). The URL names the file kind; no JSON Schema
is published at it yet, and the engine serves none. The checks an editor would
get from one run offline as `zveltio schema validate` (the SDK's
`validate/schema-files.ts`, kept equal to the engine's by
`schema-validate-parity.test.ts`, ADR 0071).

## 4. File contents

### 4.1 `collections/<name>.json`

The file holds everything that belongs to one collection:

```json
{
  "$schema": "https://zveltio.com/schema/v1/collection.json",
  "name": "posts",
  "displayName": "Posts",
  "icon": "file-text",
  "routeGroup": "private",
  "fields": [
    { "name": "title", "type": "text", "required": true },
    { "name": "author", "type": "m2o", "options": { "related_collection": "authors" } }
  ],
  "indexes": [{ "fields": ["author", "title"], "unique": true }],
  "relations": [
    { "name": "posts_author", "type": "m2o", "field": "author",
      "target": "authors", "onDelete": "SET NULL" }
  ],
  "rowRules": [
    { "role": "editor", "field": "created_by", "op": "eq", "value": "user_id" }
  ],
  "columnPermissions": [
    { "role": "viewer", "column": "internal_note", "read": false, "write": false }
  ],
  "fieldPermits": [{ "field": "author", "permit": "link_unreadable" }],
  "validation": [
    { "field": "title", "rule": "maxLength", "config": { "value": 120 },
      "message": "Title is too long" },
    { "field": "title", "rule": "pattern", "config": { "pattern": "^[A-Z]" },
      "message": "Title starts with a capital" }
  ],
  "validationGroups": [
    { "name": "title_either", "field": "title", "logic": "OR",
      "rules": [{ "rule": "maxLength", "config": { "value": 120 } },
                { "rule": "pattern", "config": { "pattern": "^[A-Z]" } }] }
  ]
}
```

- An unknown key is refused, in the file and in every entry of its lists.
- A `validation` entry needs `field`, `rule` and `message`, the text a person
  sees when a value is refused.
- A `validationGroups` entry joins rules that `validation` already holds: each
  of its `rules` must stand there too, with the same `field`, `rule` and
  `config`. That entry carries the `message`.
- Field order is kept as declared, because it is the order Studio shows.
  Every other array is sorted by its natural key: relations by `name`, index
  by `fields`, rules by `(role, field)`.
- **Engine-added columns are not listed**: `id`, `tenant_id`, `status`,
  `created_at` and the rest. They are implied by the format version.
- **Relations live in the source collection's file.** For an m2m, the
  junction table is derived and not listed. A relation field names its target
  in `options.related_collection` (`lib/data/ddl-manager.ts`); an earlier draft
  of this RFC wrote `options.related`, which the engine does not read.
- **A row rule's `value`** is where the compared value comes from
  (`filter_value_source`, [authorization](authorization.md)): `user_id`,
  `user_email`, `user_role` (the caller's) or `static:<value>`. Anything else,
  such as the `$user.id` of an earlier draft, is refused by `plan`, `apply`
  and `zveltio schema validate`.
- **`translations`** (ADR 0073), on the collection and on a field, holds the
  labels in other languages by locale: `{ "ro": { "displayName": "Postări" } }`
  on a collection, `{ "ro": { "label": "Titlu", "values": { "draft": "Ciornă" } } }`
  on a field (`values`: a choice's label by its stored value, only on a field
  with `options.values`, every key one of them). A locale is a BCP 47 language
  and optional region in canonical case (`ro`, `pt-BR`); texts are at most 200
  characters, a `description` 2000. `plan`, `apply` and `zveltio schema
  validate` refuse anything else, naming the key. It is a create key and an
  alterable key on both levels: a field's changes as `alter field
  (translations)`, a collection's as `set translations`. Pull writes it only
  when it holds a locale, and a file that leaves it out has none: removing it
  clears it (unlike the settings below, which keep the instance's value).
- **`readReach` / `writeReach`** (ADR 0074), on the collection, `"member"`
  or `"tree"`: every unit of the request's tenant tree reads the rows, and with
  `writeReach` also updates them in place. `writeReach: "tree"` without
  `readReach: "tree"` is refused by `plan`, `apply` and `zveltio schema
  validate`. Pull writes a value only when it is `tree`, and a file that leaves
  one out means `member`: removing it narrows the collection (unlike the
  settings below). `plan` shows both as one step, "set readReach member → tree:
  widens reading to every unit of the tree" (or "narrows reading to each
  reader's own reach"), and `apply` refuses it with the column when an existing
  unique key would collide across units. An extension's collection files cannot
  carry either.
- **`fieldPermits`** (ADR 0102) names the fields an administrator permits to
  link records their writer cannot read
  ([authorization](authorization.md#permit-a-field-to-link-records-its-writer-cannot-read)).
  `plan`, `apply` and `zveltio schema validate` refuse a field that does not
  exist or makes no links. The permit `open_file` (ADR 0106) lets records open
  the file they own in the field
  ([collections](collections.md#files-a-record-opens)), and is refused on a field
  without `ownsFile`. Pull writes the list only when it holds one, and a
  file that leaves it out has none: removing it takes the permits back. An
  extension's collection file may not carry it.
- **Validation rules are the instance's.** A tenant's own rule (migration 092)
  is tenant state and stays out, as do tenant-scoped grants.
- **Validation groups** (`zvd_validation_rule_groups`, the engine's since
  migration 111, instance-wide since 091) are keyed by `name`,
  unique per collection. A group stores its members as rule ids, which no other
  instance shares, so the file names each member by its rule's key instead:
  `rule` and `config`, on the group's `field`. Apply resolves each key to that
  instance's rule id, after the `validation` entries are written. Refused before
  anything changes: a member no `validation` entry of the file answers, a group
  name twice, and groups on an instance without the extension's table. A key two
  instance rules share is refused when its group is written. Format 1 carried no
  groups (an export silently lost them, so a pull applied elsewhere left every
  rule of the field required); format 2 is the first with them, and a format-1
  file is refused, since planning it would remove every group.

### 4.2 `roles.json`

```json
{
  "$schema": "https://zveltio.com/schema/v1/roles.json",
  "roles": [
    { "name": "editor", "description": "Writes posts",
      "permissions": [{ "resource": "posts", "actions": ["create", "read", "update"] }] }
  ]
}
```

- The file holds only `zvd_permissions` rows with domain `*`, the global
  grants.
- Rows scoped to one tenant id, every `g` (user→role) row, and a grant made
  to one user (its subject a user id) are tenant state and stay out; a plan
  never revokes them.
- The engine's default grants (`DEFAULT_ROLE_GRANTS`: `tenant_member` and
  `tenant_viewer` on every non-sensitive resource, plus `tenant_member`
  `execute` on extension resources) are implied, like the engine columns:
  `permissions` never lists one.
- A default an operator revoked (through the permissions API or the Studio
  matrix, kept in `zv_default_grant_revocations`, migration 086) is listed in
  the role's `revokedDefaults`, in the same shape as `permissions` and only
  for default grants:

  ```json
  { "name": "tenant_member",
    "revokedDefaults": [{ "resource": "posts", "actions": ["update"] }] }
  ```

  The plan shows `revoke default posts update` for an entry the instance does
  not have, and apply revokes it through the enforcer and records it, also on
  a collection the same files create. An entry the instance has and the file does not is
  `restore default`: apply grants it again, which clears the revocation. Since
  format 3; a format-2 file, which cannot say it, is refused rather than read
  as "restore every revoked default".
- A grant, a restored default or a revoked default on an object the instance
  will not have — not `*`, an engine object, a registered extension's
  `$ext:<name>`, a collection it keeps or one the files create — has no op,
  so apply refuses the plan before any step runs (ADR 0002 step 5). An
  extension's collections exist once it is installed: install it, then apply.
- The roles the defaults go to (`tenant_member`, `tenant_viewer`) are implied
  too: a plan never creates or removes them. Absent from the file, such a role
  has no grants and no revoked defaults.
- `admin`, `tenant_admin` and `tenant_owner`, which may do everything, stay as
  they are when the file does not name them. `pull` always names them, one
  that lost its grants with `"permissions": []`.

### 4.3 No `settings.json`

An earlier draft put an allowlist of schema-wide engine settings (default
locale, field-encryption toggles) in a `settings.json` file. It was not built:
the engine does not read the file, `pull` does not write it, the CLI does not
send it, and there is no `SCHEMA_SETTINGS` allowlist. Instance settings are set
through `/api/settings` ([configuration](../platform/configuration.md)).
Collection settings (`icon`, `routeGroup`, `isPermissioned`, …) live in the
collection's file (§4.1).

Environment-specific values are not schema either: they stay environment
variables. **Decision: no per-environment overlay in v1.** We will revisit it
if a real case appears.

### 4.4 `migrations/<id>.json`

A migration exists only for what a diff of two states cannot express without
guessing:

| Change | Why state is not enough | Op |
|---|---|---|
| Rename a field or collection | It looks like drop + add, which loses data | `renameField`, `renameCollection` |
| Type change that needs a conversion | The cast is a choice | `changeFieldType` (`to` a field type; the cast is the engine's closed table, see below) |
| Drop a field or collection | A drop must be intended, not inferred from absence | `dropField`, `dropCollection` |
| Remove a role | Users holding it lose access | `dropRole` |

```json
{ "id": "20261004T120000-rename-title",
  "ops": [{ "op": "renameField", "collection": "posts", "from": "title", "to": "headline" }] }
```

- **Ops, not SQL.** A schema file is applied by a tenant admin as often as by
  a god, and the collection API deliberately never gives a tenant admin SQL.
  Arbitrary SQL is not an engine tool at all (`/api/admin/sql` was removed,
  ADR 0058): an operator runs it with a database client and credentials of
  their own.
- **No free `USING`.** `changeFieldType` converts through `resolveConversion`
  (`lib/data/field-type-conversions.ts`), the closed table Studio's type change
  already uses: same-family casts, `NULLIF(col, '')` for text → number, and a
  refusal for anything it does not list. A file chooses the target type, never
  the expression. (Decided 2026-10-05; the earlier draft named a `using` list.)
- **`renameCollection` is not supported yet.** The engine has no collection
  rename anywhere (table, relations, junctions, grants, rules); a file that
  names it is refused. Until then a rename is a new collection plus a copy.
- Ids sort by time, so concurrent branches rarely collide. Two migrations with
  the same id are an error.
- The checksum is over the file's canonical form (§5), so reformatting a file
  is not a change to it.
- Each op is a no-op when its effect is already there, and a migration is
  recorded after its last op. An apply that fails part-way through one runs it
  again from the top; earlier migrations stay recorded.
- **A directory carries its history.** An instance that does not hold what an
  op acts on (its collection, field or role) — a fresh database, or one made
  from the files before the field existed — has nothing for it to do: the op
  is recorded without running and is not destructive (there is no data to
  lose), so a fresh database plus `apply` works with the migrations in the
  directory (§2). Such an op is refused only when the files never name what it
  acts on: no collection file has it and no later migration names it (a
  collection a later `dropCollection` drops, a field a later op renames or
  drops). An instance that holds it runs it as before.
- A built-in role (one with no `zv_roles` row) cannot be dropped: the next
  boot would seed it back.
- Applied migrations are recorded in a new table, `zv_schema_migrations`
  (`id`, `checksum`, `applied_at`, `applied_by`), so that `apply` runs each one
  once. An applied migration whose file has changed is refused, the same rule
  as the engine's own migrations.

## 5. Determinism

`pull` and Studio's writer use one serializer (`lib/schema-artifact/serialize.ts`):

- keys sorted, except `$schema` and `name`, which come first;
- arrays sorted as in §4.1;
- 2-space indentation, `\n` line endings, a trailing newline;
- default values omitted (for example `required: false`), so adding a new
  optional property to the format does not rewrite every file.

A CI gate runs `pull` twice on the fixture instance and requires byte-identical
output.

## 6. Commands

| Command | What it does |
|---|---|
| `zveltio schema pull` | Writes the files from a live instance. Removes the files of collections that no longer exist. Never writes migrations. |
| `zveltio schema diff` | Prints the plan `apply` would run, without changing anything. Exits 0 when there is nothing to do, so CI can fail on drift. |
| `zveltio schema apply` | Runs pending migrations first, in id order, then the state diff. **Shows the plan and asks**, unless `--yes`. A destructive step without a matching migration refuses, with or without `--allow-destructive`. |

The plan reads like `terraform plan`:

```
+ comments  create collection (4 fields)
- drafts    drop collection   (destructive)
+ posts     add field summary (text)
~ posts     alter field author (indexed)
```

- **Destructive** means `dropField`, `dropCollection`, `changeFieldType` or a
  removed role (`dropRole`). Each needs both a migration and
  `--allow-destructive`. A narrowed column permission is not on the list: it
  loses no data, narrowing is the point of the change, and the plan already
  shows it for review.
- Single-field indexes are not steps of their own: they follow from a field's
  `unique` and `indexed` flags, so they show as `alter field`. A composite
  key (`indexes`, two or more fields, `unique: true` only, built as
  `UNIQUE (tenant_id, …)`) is its own `add`/`remove unique index` step; a
  non-unique composite index is refused. Such an alter runs as
  `PATCH /api/collections/:name/fields/:field` runs it (`alterField`): the
  index or key is built `CONCURRENTLY`, a unique key over rows that already
  repeat a value within a tenant is refused (409) and leaves no index behind,
  and `defaultValue` sets or drops the column default. A relation field's
  `unique`, `indexed`, `defaultValue` and `options` have no op; nor does
  `encrypted`, which would rewrite every row.
- **Additions apply straight from the diff**: fields, indexes, relations,
  rules, permissions, roles and settings.
- **Relations are created the way `POST /api/relations` creates them**
  (`createRelation`): the foreign key or junction table, and the fields that
  stand for them, with the file's own field definitions. A field a new
  relation creates is not added by itself, and the relations run after every
  collection exists, so a relation may point at a collection the same apply
  creates. A collection whose every field is a relation's (a table holding
  only a foreign key, or two that point at each other) is created with no
  field, and its relations add them; a file with no field at all is still
  refused. Rules, permissions, validation and field order run after them,
  because they can name a relation's field. A relation already holding its
  field is updated as `PATCH` updates it (name, actions, metadata).
- **A setting the file leaves out keeps the instance's value.** Creating a
  collection fills defaults (`icon`, `routeGroup`, `sort`…); a hand-written
  file without them would otherwise show drift forever. `pull` writes every
  setting, so a pulled file still says everything.
- **No request transaction.** `/api/admin/schema` is in `TXN_SKIP_PREFIXES`
  with `/api/collections`: the DDL runs on the pool, and a
  CONCURRENTLY index build would otherwise wait on its own request.
- **Plan.** `diff` sends the files to `POST /api/admin/schema/plan`, which
  compares them with the instance's own export and returns the steps. It
  changes nothing.
- **Execution.** `apply` calls a new god-only route, `POST /api/admin/schema/apply`,
  with the files' content. The engine validates the content, computes the plan
  itself, and runs it through the same `DDLManager` and DDL-queue calls the
  collection routes use. A column is added in place on a table of any size
  (ADR 0041 removed the ghost copy). It computes the plan with the same function as `/schema/plan`.
- **Locking.** `apply` holds one advisory lock (`db/advisory-lock.ts`), so two
  CI jobs cannot interleave.

## 7. Studio and the dev loop

- **In dev** (`NODE_ENV=development` or `test` and `ZVELTIO_SCHEMA_DIR` set), every
  committed schema change also writes the affected files, the way PocketBase
  does. A rename or drop made in Studio also writes its migration. That is the
  only reliable moment to capture the intent.
  - **How** (`lib/schema-artifact/dev-writer.ts`): a middleware ahead of the
    tenant transaction rewrites the directory with `exportSchema` after every
    successful non-`GET` request (data writes under `/api/data/` excepted), and
    `announceSchemaChange` does the same when a queued DDL job commits. Unchanged
    files are not touched; collection files without a collection are removed,
    as `pull` removes them.
  - **Migrations** come from the routes that know the intent: `PATCH
    …/fields/:field` (`changeFieldType` under the old name, then `renameField`,
    in one file), `DELETE …/fields/:field` (`dropField`), `DELETE
    /api/collections/:name` (`dropCollection`) and `DELETE /api/admin/roles/:id`
    (`dropRole`). Each is written after its commit and recorded in
    `zv_schema_migrations` with the checksum `apply` computes, so applying the
    directory back to the same database plans nothing. The id carries
    milliseconds (`20261005T134800-123-renamefield-posts-title-headline`): two
    changes in one second keep their order.
  - `POST /api/admin/schema/apply` writes no migration: its migrations are
    already files.
- **In production** Studio does not write files. `pull` is how changes made
  there get back into git.
- **Schema branches** were removed (ADR 0049): the branch is a git branch of
  the files.

## 8. Types

- `zveltio generate-types --from schema/` builds the SDK types from the files,
  with no running engine.
- The existing `--url` path stays.
- Both paths share one generator, so they cannot disagree. This is the R7
  dependency.
- **Done (step 5):** the generator is `emitCollectionTypes` in
  `@zveltio/sdk/codegen`. The engine passes its field-type registry; `--from`
  passes `CORE_FIELD_TS_TYPES`, which a unit test keeps equal to the core
  registry. Only an extension's field type differs: `any` from the files.

## 9. Acceptance

1. Take an instance with collections, every relation kind, indexes, row rules,
   column permissions, validation rules and custom roles. Run `pull`, then
   `apply` on a fresh database. The installed-schema snapshot
   (`scripts/schema-snapshot.ts`) of the two must be equal.
2. `pull` → `apply` → `pull` gives byte-identical files.
3. Renaming a field without a migration produces a plan that refuses
   (drop + add). With the migration, the data survives.
4. A tenant admin cannot reach `POST /api/admin/schema/apply`. A file that names a
   tenant id is refused.

## 10. Delivery

| Step | Content | Size |
|---|---|---|
| 1 | Serializer + `GET /api/admin/schema/export` + `schema pull` + determinism gate + JSON Schemas | M |
| 2 | Plan computation (`POST /api/admin/schema/plan`) + `schema diff` | M |
| 3a | `apply` for additions: create collection, add field, collection settings, create role, global grant. Any other step refuses the whole plan | M |
| 3b | Rules, column permissions, validation rules, field order, role descriptions and revokes (part 1); `zv_schema_migrations` + migration ops, destructive steps (part 2); relations, field `required` and descriptive keys (`label`, `description`, `options`), the acceptance test (part 3). Still refused: `encrypted` and a relation field's `options` | L |
| 3c | `unique`, `indexed`, `defaultValue` on an existing field (also on `PATCH …/fields/:field`) | S |
| 4 | Studio dev-mode writer (including rename/drop migrations) | M |
| 5 | `generate-types --from` (with R7) | S |

Each step ships alone. Step 1 is already useful as a reviewable backup.

## 11. Decisions taken in this RFC

The owner delegated these on 2026-10-04:

- **No per-environment overlay** in v1; environment values stay environment
  variables (§4.3).
- **Migrations are ops, not SQL** (§4.4).
- **Extension collections are out** of the artifact (§2).
- **Relations live in the source collection's file**, and junctions are
  derived (§4.1).
- **Global permissions only** in `roles.json`. Per-tenant grants and
  memberships are tenant state (§4.2).
- **The engine computes the plan.** The CLI only ships files and renders the
  answer, so there is one implementation of "what changes" (§6).
