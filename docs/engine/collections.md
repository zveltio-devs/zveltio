# Dynamic Collections

Create database tables without writing SQL using Zveltio's dynamic collection system.

## Overview

A **collection** is a database table managed through the API. You define the schema (fields), and Zveltio creates the table, generates CRUD endpoints, and keeps everything in sync — no migrations to write.

> **Schema changes on live tables.** Adding a field alters the table in place (ADR 0041): PostgreSQL adds a column, with or without a constant default, as a catalog change, so even a large table blocks for milliseconds. A `unique` field's key is built with `CREATE UNIQUE INDEX CONCURRENTLY` and then attached, so the table keeps taking writes while it is built (longest write stall measured at a million rows: about 60 ms, against 400 ms when the index was built under the lock); rows that already repeat a value refuse the field, and the add leaves nothing behind. Changing a relation's `onDelete`/`onUpdate` re-creates its foreign key `NOT VALID` and checks the rows afterwards with `VALIDATE CONSTRAINT`, which readers and writers do not wait on; a check that fails puts the previous key back. A relation over a column that already exists (an o2m's `target_field`, a `uuid` field made a relation) gets its key the same way; rows that point at no parent, or a column that is not a `uuid`, refuse the relation and leave neither key nor relation behind. A field whose default is volatile (`gen_random_uuid()`, `uuid_generate_v4()`) makes PostgreSQL rewrite the table: about 14 s per million rows, during which the collection does not answer — add such a field outside busy hours, or add it without a default and fill it in batches. Changing a field's type (`PATCH /api/collections/:name/fields/:field` with `new_type`, a job: see below) also alters the column in place: a conversion PostgreSQL cannot do as a catalog change (number to text, text to number, and most others) rewrites the table under an exclusive lock, about 10 s per million rows, during which the collection does not answer reads or writes. The engine does not offer a batched or shadow-column retype (ADR 0041); retype a large table outside busy hours, or add a new field, fill it in batches, and drop the old one.

## Creating a Collection

```json
POST /api/collections
{
  "name": "products",
  "fields": [
    { "name": "title",       "type": "text",     "required": true },
    { "name": "price",       "type": "number",   "required": true },
    { "name": "description", "type": "richtext" },
    { "name": "in_stock",    "type": "boolean",  "defaultValue": true }
  ]
}
```

The response is `202 Accepted` with a `job_id`. Table creation is async — poll `GET /api/collections/:name` until `status: "ready"`.

### Long schema changes are jobs

Creating a collection, changing a field's type (`PATCH
/api/collections/:name/fields/:field` with `new_type` or `expression`) and `POST
/api/admin/schema/apply` with a plan that has steps take time that grows with
the table, so none of them runs inside the request: each answers `202` with a
`job_id`. A change the engine refuses is refused first, with its 4xx, and
nothing is queued. Poll `GET /api/collections/jobs/:job_id`:

- `job.status` `pending` or `running`: poll again;
- `completed`: `job.result` is what the route would have answered — `{ success,
  field, actions }` for a field change, `{ format, steps }` for an apply;
- `failed`: `job.error` says why. A failed field change changed nothing; a
  failed apply keeps the steps before the one that failed, and the next apply
  carries on from there.

A field change or an apply runs once and is never retried, so polling is safe
and a second request is a second change. A `PATCH` without either, and an apply whose plan is
empty, answer `200` at once. `zveltio schema apply` and the Studio wait for
the job themselves.

The engine adds `id`, `created_at`, `updated_at`, `created_by`, `updated_by`
and `tenant_id` to every table; no field may take those names. Nothing else is
added: a collection that needs a `status` declares it, usually as an `enum`
(`"options": { "values": ["open", "closed"] }`). A collection created before
migration 085 keeps the `active | draft | archived` `status` column it was
given, registered by 085 as such a field.

An access rule names an object that exists: `*`, an engine object (`admin`,
`data`, `$edge`), a registered extension's `$ext:<name>`, or an existing
collection; the database refuses any other (migration 116). So a new collection
starts with its default grants and nothing else, and dropping a collection
deletes all its rules and revoked defaults, in every tenant.

### Labels in other languages

`displayName`, `singularName`, `description` and a field's `label` and
`description` are one string, in the instance's own language. `translations`
carries the others, keyed by locale, on the collection and on each field
(ADR 0073):

```json
{
  "name": "tickets",
  "displayName": "Tickets",
  "translations": { "ro": { "displayName": "Tichete", "singularName": "Tichet" } },
  "fields": [
    {
      "name": "state",
      "type": "enum",
      "label": "State",
      "options": { "values": ["open", "done"] },
      "translations": {
        "ro": { "label": "Stare", "values": { "open": "Deschis", "done": "Rezolvat" } },
        "en": { "values": { "open": "Open", "done": "Done" } }
      }
    }
  ]
}
```

- A collection's entry takes `displayName`, `singularName`, `description`; a
  field's takes `label`, `description` and `values`, a choice's label by its
  stored value. A choice's label in the instance's own language is `values`
  under that language's locale.
- A locale is a BCP 47 language with an optional region, in its canonical
  case: `ro`, `en`, `pt-BR`, `es-419`. Every text is at most 200 characters, a
  collection's `description` 2000, a field's 1000 (as its own).
- A `values` key must be one of the field's `options.values`, and only a field
  with `options.values` has `values`: a renamed or removed choice drops its
  labels in the same change.
- Anything else is refused, not ignored: `400`, with `errors[].pointer` at the
  offending key (`/fields/1/translations/ro/values/closed`).

`POST /api/collections` and `POST /api/collections/:name/fields` take it;
`PATCH /api/collections/:name` with `translations` replaces the collection's
map and `PATCH /api/collections/:name/fields/:field` a field's (`{}` removes every one); a schema file carries it on both levels (see
`rfc-schema-as-code.md`). `GET /api/collections[/:name]` and the readable-collections list `GET /api/data` return it as written
(`{}` when a collection has none).

The engine never picks a language: no `Accept-Language`, no localized answer.
The front end chooses the locale and falls back from `translations[locale]` to
the untranslated key, then to the field's name. A front end that ignores
`translations` still shows the instance's text.

### Reach across a tenant tree

On an instance whose tenants form a tree, a collection is read by each person
within their own reach (`read_scope`) by default. Two properties widen it for
one collection (ADR 0074):

```json
{ "name": "operators", "readReach": "tree", "writeReach": "tree", "fields": [ … ] }
```

- `readReach: "tree"` — every unit of the request's tree reads the rows,
  whatever its `read_scope`; another tree on the same instance does not.
- `writeReach: "tree"` — any unit of the tree also updates them in place.
  Inserts stay on the own unit, deletes with the unit that holds the row, and
  `tenant_id` never changes. Refused (`422`) without `readReach: "tree"`.
- `unique` on such a collection is instance-wide, `UNIQUE (<col>)`. A change of
  `readReach` rebuilds the keys and is refused (`409`, naming the column) when
  rows already repeat a value across units.

`POST /api/collections` takes both, `PATCH /api/collections/:name` changes
them (a value left out keeps the stored one), and `GET /api/collections[/:name]`
returns them as `read_reach` and `write_reach` (`member` by default). A schema
file carries `readReach` / `writeReach` (`member` is left out), `zveltio schema
plan` says what a change widens or narrows, and an extension's collection
cannot declare them. Studio sets both when it creates a collection and in the
collection's Settings tab, which lists the unique fields that become
instance-wide and the records that stand in the way.
Casbin, row rules and column permissions still apply. The whole model, files and realtime included:
[multi-tenancy § A collection that reads the whole tree](../platform/multi-tenancy.md#a-collection-that-reads-the-whole-tree-adr-0074).

## Field Types

| Type | SQL type | Description | Options |
|------|----------|-------------|---------|
| `text` | `TEXT` | Short text | — |
| `textarea` | `TEXT` | Long plain text | — |
| `richtext` | `TEXT` | HTML rich text (Tiptap) | — |
| `number` | `NUMERIC` | Integer or decimal | — |
| `integer` | `BIGINT` | Whole numbers | — |
| `float` | `DOUBLE PRECISION` | Floating point | — |
| `smallint` | `SMALLINT` | Whole numbers from -32768 to 32767 | — |
| `real` | `REAL` | Single-precision floating point | — |
| `decimal` | `NUMERIC` | Exact decimal, any precision | — |
| `money` | `NUMERIC` | Exact amount without a currency, read, written and totalled as a `decimal`. Keep the currency in a field of its own, such as an `enum` | — |
| `boolean` | `BOOLEAN` | true / false | — |
| `date` | `DATE` | A day without a time, written and read as `YYYY-MM-DD` | — |
| `datetime` | `TIMESTAMPTZ` | An instant, read as ISO 8601 in UTC (`2026-12-28T10:30:00.000Z`) | — |
| `email` | `TEXT` | Validated email address | — |
| `url` | `TEXT` | Validated URL | — |
| `uuid` | `UUID` | UUID v4 | — |
| `json` | `JSONB` | Any JSON value, stored and read back as sent (a string stays a string) | — |
| `file` | `JSONB` | A stored file, `{id, name, …}` | `multiple` (hold a list) |
| `image` | `JSONB` | An image, `{url, name, …}` | — |
| `enum` | `TEXT` | Constrained string values | `values` (the list of allowed strings) |
| `tags` | `TEXT[]` | Array of strings | — |
| `color` | `TEXT` | Hex color code | — |
| `phone` | `TEXT` | Phone number | — |
| `slug` | `TEXT` | URL-safe slug | — |
| `password` | `TEXT` | Hashed password field | — |
| `secret` | `TEXT` | Write-only, encrypted; read back only by the owning extension through `host.collections` (ADR 0024), for the rows the caller reads (a subtree reader's child rows included, ADR 0075) | — |
| `reference` | `UUID` | Foreign key to another collection | `related_collection`, `on_delete`, `on_update` |
| `m2o` | `UUID` | Many-to-one relation | `related_collection`, `on_delete`, `on_update` |
| `o2m` | — | One-to-many (virtual) | `related_collection`; `related_field`, the key in that collection, `<collection>_id` when left out |
| `m2m` | — | Many-to-many (junction table) | `related_collection` |
| `m2a` | `JSONB` | Links to records of several collections: see [Links to several collections](#links-to-several-collections) | `related_collections` (left out: any) |
| `location` | `point` | `{lat, lng}` point, GiST-indexed; no PostGIS | — |
| `geometry` | `GEOMETRY` | PostGIS geometry, written and read as GeoJSON (a write also takes PostGIS text, `POINT(26.1 44.4)`) | — |
| `vector` | `vector(N)` | pgvector embedding; `near` lists the most similar records (ADR 0082) | `dimensions` (1 to 16000, default 1536; fixed when the field is created) |
| `computed` | by `result` | A value the engine works out from the record's other fields: see [Computed fields](#computed-fields) | `expression`, `result` (`number` by default) |

A field also takes `required`, `unique`, `indexed` and `defaultValue`,
beside `type` and not in `options`. `GET /api/collections/field-types` lists
every type, the less common Postgres ones (ranges, `inet`, `interval`, `bytea`)
included. For a limit on a value (a length, a range), add a validation rule.

`defaultValue` is written the way a record sends the field: a list for `tags`,
`{ "lat", "lng" }` for `location`, base64 for `bytea`. `now()`, `current_date` and
`gen_random_uuid()` are computed for each new record. A `password` or `secret` field takes no
default, because Postgres would store it in plain text.

A number that a JSON number cannot hold exactly (an integer past 2^53, a
decimal past about 16 digits) is answered as a string of its digits; send it
back the same way. Every other number is a JSON number.

A value of another kind than the field's is refused, naming the field, never
converted: a word in a number field, a fraction in a whole number one, `"yes"` in
a `boolean`, a number in a `date`. Text that holds a number (`"5"`), and `"true"`,
`"false"`, `"1"` or `"0"` in a `boolean`, are read as what they say.

`encrypted: true` is accepted only on a field whose column is `text`: the
engine seals strings into it. On any other column (a number, a date, JSON) the
field is refused when it is declared, and so is a retype that would carry the
flag onto such a column. A `secret` field is always sealed and takes no flag.

### Computed fields

A `computed` field holds what its formula gives from the other fields of the same record (ADR 0089):

```json
{ "name": "total", "type": "computed", "options": { "expression": "round(quantity * price, 2)", "result": "number" } }
```

PostgreSQL works the value out on every write, whatever wrote the record, and stores it. So it is read, filtered, sorted,
aggregated, indexed, exported and kept in revisions as a field of its `result`: `number`, `text`, `boolean`, `date` or
`datetime`. Nobody writes it: a request that sends a value for it is answered `422` with code `computed_field`.

A formula is written in CEL, the language of validation rules, with the fields' names:

| Kind | Operators and functions |
|------|-------------------------|
| Numbers | `+ - * / %`, `abs`, `floor`, `ceil`, `round(x, decimals)`, `min`, `max` |
| Texts | `a + b` joins, `lower`, `upper`, `trim`, `size`, `string(x)`, `a.contains("x")`, `a.startsWith("x")`, `a.endsWith("x")` |
| Dates | a date `+` or `-` a number of days, a date `-` a date (days), `date("2026-12-31")`, `year`, `month`, `day`; `hours(from, to)` between two date-times |
| Conditions | `== != < <= > >=`, `&&`, `\|\|`, `!`, `condition ? a : b`, `status in ["paid", "sent"]` |
| Empty values | `x == null`, `coalesce(x, 0)` takes the first value that is not empty |

- An empty field makes the result empty, and so does a division by zero. Write `coalesce(discount, 0)` where empty means zero.
- There is no "now": the value is stored, so it can only depend on the record.
- A formula reads numbers, texts, choices, booleans, dates and date-times. It does not read a relation, JSON,
  a password, an encrypted field or another computed field; write that field's formula out instead.
- It has at most 1024 characters, and one that does not parse, names a field that does not exist, or gives another kind
  than `result` is refused when the field is declared, with a message that says why.
- A computed field takes `unique` and `indexed`, but not `required`, `defaultValue`, `encrypted` or a validation rule.
- It shows what it is made from: hide it too from a role that may not see one of the fields it reads.

`PATCH /api/collections/:name/fields/:field` with `expression` changes the formula. Every record is worked out again, so
it is a job, answered `202` like a retype. `result` is fixed when the field is made. A field a formula reads can be renamed,
and the formula follows; deleting it or changing its type is refused (`409`) until the formula stops reading it. Adding a
computed field, or changing its formula, rewrites the table, during which the collection does not answer.

### Links to several collections

An `m2a` field links a record to records of different collections, such as a comment about an invoice or about a client
(ADR 0090):

```json
{ "name": "about", "type": "m2a", "options": { "related_collections": ["invoices", "clients"] } }
```

Its value is a list of links, in order, written whole; `null` or `[]` empties it:

```json
{ "title": "Call back", "about": [{ "collection": "invoices", "id": "…" }, { "collection": "clients", "id": "…" }] }
```

- A link to a collection the field does not name, or to a record that does not exist or that the writer may not read, is
  refused with `422` at its place (`/about/1`). Only links the record does not hold yet are asked about
  ([Authorization](./authorization.md#a-link-needs-a-target-its-writer-can-read)).
- `?expand=about` adds `about_expanded`, a list of `{ collection, id, record }`. Each record is read through its own
  collection's permissions, row rules and column rules; one the caller may not read is left out, and its link stays in `about`.
- `?filter={"about":{"contains":{"collection":"invoices","id":"…"}}}` finds the comments of one invoice, served by an index.
  Without the `id` it finds those about any invoice. `about[contains]=invoices:<id>` says the same, and `null` and
  `not_null` find records without links and with some.
- No foreign key can point at several tables. A deleted record leaves its links behind: `about_expanded` leaves them out,
  and a write that sends one back unchanged is accepted, while a new one is refused.
- Studio and the App pick the collection, search its records and add or remove links. A link whose record is deleted, or
  that the person may not read, has no name there and stays until they remove it.
- It takes `required` (at least one link), but not `unique`, `defaultValue` or `encrypted`.

`PATCH /api/collections/:name/fields/:field` with `related_collections` changes what may be linked (`null`: any); the
links already held stay. The field is not a relation: `POST /api/relations` makes `m2o`, `o2m` and `m2m` only.

### Files a record opens

A `file` field declared `"ownsFile": true` owns the files it holds. An administrator may also let its records open them, one
field at a time: `GET /api/data/:collection/:id/files/:field` then answers with the file to whoever may read the record, a
visitor too where the `public` role may read the collection ([API](api-reference.md#get-apidatacollectionidfilesfield)).

- Off by default. An instance administrator turns it on with the button on the field in the collection's **Schema** tab, or with
  the permit `open_file` ([`POST /api/admin/field-permits`](api-reference.md#field-permits), or `fieldPermits` in the schema
  file). Giving it and taking it back are in the audit log, and the next request answers by it.
- It is refused (422) on a field that does not own its files: anyone could name a stranger's file there.
- On a collection an extension owns, the administrator gives it too. The extension's files cannot carry it, and its updates
  leave it as it was. It follows the field when it is renamed, and goes when the field or the collection is dropped.
- A file kept private (`visibility: "personal"`) stays its uploader's, and an API key needs `$storage` `read`.

## API Endpoints

Once a collection is created, all CRUD endpoints are available automatically:

```
GET     /api/data/:collection           — List records
POST    /api/data/:collection           — Create record
GET     /api/data/:collection/:id       — Get record
PATCH   /api/data/:collection/:id       — Update record
PUT     /api/data/:collection/:id       — Replace record
DELETE  /api/data/:collection/:id       — Delete record (hard; its revisions stay)
GET     /api/revisions?collection=&record_id= — Revision history
```

And schema endpoints:

```
GET     /api/collections                — List all collections
POST    /api/collections                — Create collection
GET     /api/collections/:name          — Get schema
PATCH   /api/collections/:name          — Update schema (add/modify fields)
DELETE  /api/collections/:name          — Drop collection
```

## Filtering

Pass a `filter` query param as a JSON object:

```
GET /api/data/products?filter={"category":"electronics","price":{"gt":100}}
```

Supported filter operators:

| Operator | Description |
|----------|-------------|
| *(none)* | Equals |
| `neq` | Not equal |
| `gt` / `gte` | Greater than / or equal |
| `lt` / `lte` | Less than / or equal |
| `in` / `not_in` | In / not in a list |
| `contains` | Contains the text (aliases `like`, `ilike`) |
| `not_contains` | Does not contain the text (empty fields included) |
| `starts_with` / `ends_with` | Starts / ends with the text |
| `null` / `not_null` | Is empty / is not empty |
| `near` | `location` only: within `radius` metres of `{lat, lng}` |
| `within` | `location` only: inside `{minLat, minLng, maxLat, maxLng}` |

Text operators are case-insensitive and literal: `%` and `_` are plain characters.

A value is read as the column's type: `5` and `"5"` find the same text or number.
One the column cannot read (`"soon"` on a date) answers 400. An `xml`, `tsvector`
or `geometry` field takes only the text operators and `null`; `tags` take no `in`.

Every condition must hold. For "any of these", put filter objects in `_or`
(`{"_or":[{"state":"open"},{"total":{"gt":900}}]}`); see the
[data API reference](api-reference.md) for groups inside groups. A condition can ask about
the record a relation points at: `{"customer.city":"Cluj"}`.

In Studio, the **Filter** button of a collection's Data tab builds the same
filter: one row per condition (a field, one of the operators its type declares,
a value), and whether all or any of them must hold. The filter is in the page's
address, so a filtered table can be bookmarked or sent to a colleague, who sees
the records their own permissions allow.

## Sorting & Pagination

```
GET /api/data/products?sort=price&order=asc&limit=20&page=3
```

## Relationships

A `m2o` field holds one record of another collection:

```json
{
  "name": "products",
  "fields": [
    {
      "name": "category_id",
      "type": "m2o",
      "options": { "related_collection": "categories" }
    }
  ]
}
```

A write that sets an `m2o` or `reference` field asks that its writer may read the record it points at, as a
`GET` of that record would. One they may not read answers as one that does not exist: 422
`foreign_key_violation` at the field. A link sent back unchanged is not asked about, and neither is `null`.
An administrator may permit one field to link records its writer cannot read.
See [A link needs a target its writer can read](./authorization.md#a-link-needs-a-target-its-writer-can-read).

For many-to-many, Zveltio creates a junction table automatically:

```json
{ "name": "tags", "type": "m2m", "options": { "related_collection": "tags" } }
```

The junction (`zvd_jnc_<source>_<target>`) holds one row per link: its key is
`UNIQUE (<source>_id, <target>_id)`, and both columns cascade when either row is
deleted, so the relation records `onDelete: CASCADE`; an `onDelete` sent for an m2m is ignored. A
relation from a collection to itself names the target column
`related_<collection>_id`. A key column is an identifier of at most 63
characters, so the collection names of an m2m are at most 60 characters (52 for
a relation to itself); a longer one is refused (422). The
links are governed by the source collection: its reach and its permissions
(`read` to read them, `update` to change them), enforced by the table.

An m2m field is a value of the source row: every answer that carries the row
(list, single, the answer of a write, sync pull, and the `data` of revisions
and change events) holds it as `string[]`, the target ids in link order
(creation order). It costs one grouped query per m2m field per answer, never
one per row. A column permission that hides the field hides it here too, and
a field whose relation joins through a table the engine did not make is left
out. `?as_of=` returns the set the revision stored; a revision written before
links were recorded in revisions has no such key, so the field is absent.
Filter the source by its links with `tags[eq]`, `tags[in]`, `tags[null]` and
`tags[not_null]` (see the data API reference); "rows linked to X" is that
filter, there is no field on the target.
`?expand=tags` adds `tags_expanded`, the target rows in link order, each under
the target collection's own read rules: a target the caller cannot read is left
out of `tags_expanded`, and its id stays in `tags`.

The field is written with its row, on `POST`, `PUT`, `PATCH`, the bulk routes,
sync push, a revision's revert and `host.collections`:

- `"tags": ["<id>", …]` replaces the set (duplicates collapse; `[]` or `null`
  clears it); the ids are linked in the order sent;
- `"tags": { "add": [...], "remove": [...] }` changes it (either key optional;
  an id in both is a 422 at `/tags/remove/<i>`);
- leaving the key out leaves the links as they are, `PUT` included.

A link change is an update of the row: `updated_at` and `updated_by` move (a
`PATCH` with only `tags` is a write, not a 404), `record.beforeUpdate` sees the
field in the patch, the revision's `data` and `delta` hold the set the write
left, and one change event goes out per write, not per link. Writing the field
asks what writing the row asks: `create` or `update` on the collection, its row
rules, and the column's write permission (403 otherwise). A caller who may
create but not update sets the links of the row they create. A target id must
name a record that the writer may read, else 422 `foreign_key_violation` at
`/tags/<i>` or `/tags/add/<i>`, the same as for one that does not exist; a link
the row holds already, or a removed one, is not asked about
([Authorization](./authorization.md#a-link-needs-a-target-its-writer-can-read)).
`required: true` means at least one link after the
write (422 at `/tags`). The links live in their row's unit: a row of another
unit (a `writeReach: "tree"` sibling, a `write_scope: "subtree"` person) gets
them written there. A field whose relation joins through a table the engine
did not make is refused (422 `relation_not_served`), and an update's `expect`
cannot name an m2m field (400 `expect_unsupported`). A delete's revision keeps
the links the row held.

Related records can be expanded in queries using the `expand` parameter:

```
GET /api/data/products?expand=category_id
GET /api/data/customers?expand=invoices
```

The second brings the records that point at each customer; see
[Expanding relations](./api-reference.md#expanding-relations).

## Validation

Add validation rules at field level or using the Validation Rules engine:

```json
{
  "name": "email",
  "type": "email",
  "required": true,
  "unique": true
}
```

`unique` means unique within a tenant: the key is `UNIQUE (tenant_id, <field>)`,
so two tenants can each store the same email. A collection that still has an
older tenant-wide key is widened by the engine in the background at every boot.
The exception is a key that a foreign key references, which is kept and named in
a boot warning.

For complex business rules, create rules in Studio (**Developer → Validation
Rules**) or with `POST /api/validation/rules` — tenant admins; an instance
admin's rules bind every tenant, a tenant admin's only their own. They are
enforced on every write, and each rule can carry test cases
(`/api/validation/rules/:id/test-cases`), judged by the same check as a write. Every rule on a
field must hold, unless a group (`/api/validation/groups`, `logic: "OR"`, an instance admin's) says
that one of its rules is enough. The page has both: **Tests** beside a rule, and **New group**.
**Export** writes the listed rules to a JSON file and **Import** (`POST /api/validation/rules/import`, one collection a
request) adds those of a file, to the collections it names or to another one; a rule already there is left out, and each
refused one says why. Groups and test cases are not in the file.

| `rule_type` | `rule_config` |
|---|---|
| `min`, `max` | `{ "value": 10 }` |
| `minLength`, `maxLength` | `{ "value": 3 }`, a whole number |
| `range` | `{ "min": 1, "max": 10 }` |
| `pattern` | `{ "pattern": "^RO" }`, a JavaScript regular expression |
| `nlp`, `transition` | `{ "expression": "value > 10" }`, in CEL |
| `required`, `email`, `url` | none |

`min`, `max` and `range` judge numbers in every numeric field, `money` included, sent as
a number or as text; on a text field they judge nothing. `url` takes any absolute
address except `javascript:`, `vbscript:` and `data:`, and so does the `url` field type.

A rule whose config lacks what its type needs, or whose field the collection does
not have, answers `400`. A rule judges the fields a write sends: to demand that a
field is sent, set `required` on the field itself.

A `transition` rule constrains how a field's value may change. Its CEL
`expression` sees `value` (being written) and `previous` (stored before this
write, `null` on create), for example a status that starts as `draft` and may
only move to `sent` or `cancelled`:

```
previous == null ? value == 'draft'
  : (previous == 'draft' ? value in ['sent', 'cancelled'] : value == previous)
```

Create, `PATCH`, `PUT` and bulk `PATCH` judge it against the stored row, locked
for the rest of the write. Sync reads no stored row, so a
write through them that sets the field is refused; write it through the data
API. A transition rule on an `encrypted` field refuses every write to it: both
values are ciphertext. A transition rule is never part of a rule group: each
must hold.

A rule the engine cannot evaluate — an expression that does not parse or
refers to anything but `value` (and `previous` in a `transition` rule), an `nlp` rule with no expression, a rule type
the engine does not implement — refuses every write that sets its field, with
422 `<field>: a validation rule on this field cannot be evaluated`. The log
names the rule and the reason. Fix the rule or set `is_active = false`.

## Changing the schema safely

Schema branches were removed (ADR 0049); `/api/schema/branches` answers 410.
Keep the schema as files in git and change it there: `zveltio schema pull`
writes the instance's schema to files, a branch in git holds the change,
`zveltio schema validate` checks the files with no engine (in CI or before
a push), `zveltio schema diff` shows the steps against an instance, and
`zveltio schema apply` applies them — to a staging instance first, then to
production. See [rfc-schema-as-code.md](rfc-schema-as-code.md).

## Time Travel

Query historical data by passing an `as_of` timestamp:

```
GET /api/data/products?as_of=2026-01-15T10:00:00Z
```

Returns the state of records as they existed at that point in time, using revision history. `GET /api/revisions?collection=products&record_id=…` lists one record's changes, for tenant administrators.

## Virtual Collections

A virtual collection serves records from an external HTTP API instead of a table. An
instance administrator creates one with `POST /api/collections`, which answers `201` at
once, since there is no table to make:

```json
{
  "name": "products",
  "source_type": "virtual",
  "fields": [{ "name": "title", "type": "text" }],
  "virtual_config": {
    "source_url": "https://shop.example.com/api",
    "auth_type": "bearer",
    "auth_value": "…",
    "list_endpoint": "/products",
    "get_endpoint": "/products/:id",
    "list_path": "$.items",
    "id_field": "sku",
    "field_mapping": { "title": "name" }
  }
}
```

| Key | Default | Meaning |
|-----|---------|---------|
| `source` | `shared` | `shared`: one source for the whole instance, given here. `tenant`: each tenant has its own, see below |
| `source_url` | required | `http(s)` address the paths below follow. A private or metadata address is refused when it is called |
| `auth_type`, `auth_value` | `none` | `bearer` (token), `api_key` (sent as `X-API-Key`) or `basic` (`user:password`) |
| `list_endpoint`, `get_endpoint` | none, `/:id` | Paths of the list and of one record |
| `list_path` | `$.data` | Where the array is in the list's answer |
| `id_field` | `id` | The source's name for the record's id |
| `field_mapping` | `{}` | Field of the collection to field of the source |
| `supported_operators` | all | Filter operators the source knows; any other is refused |
| `pagination_style`, `max_page_size` | `page`, `100` | `page` and `per_page`, or `offset` and `limit` |

`PUT /api/collections/:name/virtual` replaces `virtual_config`, and `fields` when given. A
credential left out is kept while the source stays on the same server; for another one it
must be given again. `POST /api/collections/virtual-test` tries a source and stores nothing.

Fields that need a column, a file or another table (relations, `file`, `image`, `password`,
`secret`, `vector`, `encrypted`, `unique`) are refused, and so are `readReach` and
`writeReach`. Nobody but an administrator reaches one until a role is given it, after a
restart too: a table's default grants are not given on it. A `shared` source and its
credential are one for the whole instance: every unit allowed to read the collection reads
the same records.

Its records go by the ids the source gives them, numbers and text included: the field the
source calls `id_field` is served, filtered and sorted as `id`. A create may name its `id`:
the source is asked first, and an id it already holds is refused (`409`, `unique_violation`),
since many sources would write over that record. So the source must answer for one record,
with `404` or `410` when it has none: on any other error the create is refused and nothing is sent. They are written one at a
time (`/bulk` answers 400). A write is held to the field types,
`required` and the validation rules before the source is asked. It then starts the webhooks,
flows and realtime events of the collection in the unit that wrote, with the declared fields
the source answered; a change made at the source itself starts none. An event that cannot be
queued is logged and the write still succeeds, because the source has already made it.

Each write keeps a revision, in the unit that wrote, which `GET /api/revisions` lists and
`POST /api/revisions/:id/revert` takes the record back to. A change made at the source itself
leaves none, so `?as_of=` answers `400`. An administrator whose own row rules narrow the
collection sees the history of one named record at a time (`record_id`), and only while the
source still shows them that record.

Where a row rule, an extension's check or a transition rule was judged on the record, only
that version of it is written over. The engine sends the source its `ETag` back as
`If-Match`, or, where it gives none, reads the record again just before the write and compares
its declared fields, which leaves the time of one request. A record that changed meanwhile answers `409 record_changed`, and
nothing is written.

`PUT` changes only the fields it names, as `PATCH` does. The source's credential
(`virtual_config.auth_value`) is sealed under `FIELD_ENCRYPTION_KEY`, never read back, and
rewritten by `rotate-keys`. It is not sent on when the source redirects to another server. An
error of the source answers `502 virtual_source_failed` with its status alone: the text a
source sends with it may repeat the credential, so it is never passed on.

### A source per tenant

With `"source": "tenant"` the instance administrator says what a record looks like and each
tenant's administrator says where that tenant's records are (ADR 0088). `source_url`,
`auth_type` and `auth_value` are then refused in `virtual_config`:

```json
{
  "name": "products",
  "source_type": "virtual",
  "fields": [{ "name": "title", "type": "text" }],
  "virtual_config": { "source": "tenant", "list_endpoint": "/products", "list_path": "$.items" }
}
```

In Studio, the form of a virtual collection has the switch "Each tenant has its own source", and
the same screen shows a tenant's administrator the collections that take one, which of them have
none yet, and a form for the address and the credential. A stored credential is never shown.

Under `/api/tenants/current/virtual-sources`, for the administrator of the request's tenant
only, a change inside the step-up window and audited with the source's server alone:

| Call | Answer |
|------|--------|
| `GET /` | `{ collections: [{ name, display_name, has_source }] }`, the collections that take a source per tenant |
| `GET /:collection` | `{ source: { source_url, auth_type, updated_by, updated_at } }`, or `{ source: null }` |
| `PUT /:collection` `{ source_url, auth_type?, auth_value? }` | The source as saved. A credential left out is kept while the source stays on the same server |
| `POST /:collection/test`, the same body | `{ ok: true, total }`, or `{ ok: false, error }`: the engine asks the source for one record and stores nothing. A credential left out is the stored one, on the same server |
| `DELETE /:collection` | `{ success: true }` |

`source_url` is served back, so it takes no user, password, query or fragment: a credential
goes in `auth_value`. A collection that is not one of these answers `404`, whatever it is.

A request reads and writes the source of the tenant it acts in, whoever makes it: a member,
a visitor, an API key, an extension's action or a job. Where that tenant has none, a list, a
read and a write answer `409 virtual_source_missing`. The default tenant is a tenant like the
others. A unit does not use its parent's source, and a parent that reads its units reads only
its own: to see everybody's records, ask in each unit. A create that names another unit in
`tenant_id` answers `403 unit_not_writable`.

`source` changes from `tenant` to `shared` only when no tenant has a source left
(`409 virtual_source_in_use`). A source goes with its tenant and with its collection.
