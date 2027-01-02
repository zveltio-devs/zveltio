# CLI Reference

The `zveltio` command-line tool for managing your Zveltio instance.

## Installation

The CLI is included in the engine package. After cloning the repository:

```bash
bun install
bun run --cwd=packages/sdk build   # the CLI imports @zveltio/sdk/codegen from the built SDK
bun run packages/cli/src/index.ts --help
```

Without the SDK build, every command (`--help` too) fails with
`Cannot find module '@zveltio/sdk/codegen'`.

Or install globally:

```bash
bun add -g @zveltio/cli
zveltio --help
```

---

## Commands

### `zveltio local`

An instance of your own on this machine, for building against. It needs Docker with Compose, and nothing else.

```bash
mkdir shop && cd shop
bunx @zveltio/cli local
```

It starts Postgres, Valkey and the engine, makes an administrator, applies `./schema`, runs the extensions of `./extensions`, deploys `./functions` and adds the records of `./seed`, then
prints where Studio is and how to sign in. Run it again after a change to one of them: the schema and the functions are brought to what
the files say, and a collection that already has records keeps them. With the images already on the machine the first start
takes about ten seconds.

| Command | What it does |
|---------|--------------|
| `zveltio local` | Starts the instance, or brings it to what the files say now |
| `zveltio local stop` | Stops it; its data stays |
| `zveltio local reset` | Deletes its data and starts over; asks first, unless `--yes` |
| `zveltio local code` | The administrator's current authenticator code |

| Option (`local`, `local reset`) | Default | Description |
|--------|---------|-------------|
| `-p, --port <port>` | `3000`, then the one it has | Port on this machine; it listens on `127.0.0.1` only |
| `--release <version>` | the CLI's own version | Zveltio release to run |
| `--image <image>` | the release's | Another engine image, such as one you built |
| `--schema <dir>` | `./schema` | Schema files to apply |
| `--extensions <dir>` | `./extensions` | Your own extensions to run |
| `--functions <dir>` | `./functions` | [Edge functions](#zveltio-functions) to deploy, with the values of `./functions/.env` |
| `--seed <dir>` | `./seed` | Records to add |

**The schema** is the one `zveltio schema pull` writes. Build collections in Studio, pull, commit the files, and a colleague
who runs `zveltio local` has the same ones. A step that drops something is refused, as `schema apply` refuses it: run
`zveltio schema apply --allow-destructive` with its migration, or `zveltio local reset`.

**Your own extensions** are the directories of `./extensions` with a `manifest.json`, as `zveltio extension create` writes them. Each is
packed, signed with a key made for this instance and trusted by it alone, copied in and enabled. Save a change and run `zveltio local` again:
the engine restarts with it, and the records stay. A change it refuses, such as a field dropped from a collection that has it, is told as the
engine tells it. An extension you depend on from the marketplace is installed first, with `zveltio install <name>`. Before a server runs yours, sign it
with your own key: [`zveltio extension sign`](#zveltio-extension-sign).

**The seed** is one file per collection, `customers.json`, or `10-customers.json` when the order matters. Each is a list of
records, as the data API takes them. A record may have an `id` of your choosing; it is not stored, but a relation in the same
file or a later one can use it:

```json
[{ "id": "ana", "name": "Ana" }]
```

```json
[{ "number": "A-1", "customer": "ana" }]
```

**The administrator** is `admin@example.com` with a password made for this instance. A change of configuration asks for a
second factor here as on any instance, so the account has an authenticator, and `zveltio local code` gives its code.

Everything it writes is in `.zveltio/`, which git ignores: the Compose file, the secrets, the administrator. More settings
for the engine, such as `SMTP_HOST`, go in `.zveltio/.env`. A page of yours may call it from `http://localhost`
on port 5173, 3001, 4200, 4321 or 8080; for another, put its address in `CORS_ORIGINS` there. It is not for real data: for a server, see
[installation.md](../platform/installation.md).

---

### `zveltio init [dir]`

Make a directory (default: the current one) that `docker compose up -d` starts. It holds the
release's own `docker-compose.yml` and an `.env` with a generated secret for every key that file
asks for. An existing `.env` is kept: the new values go to `.env.generated`. A directory that has
a `docker-compose.yml` is refused.

```bash
zveltio init my-project
cd my-project && docker compose up -d
```

| Option | Default | Description |
|--------|---------|-------------|
| `-p, --port <port>` | `3000` | Port to publish the engine on |
| `--release <version>` | the CLI's own version | Zveltio release to run |

To work on the engine itself, clone the repository instead:
[development.md](../platform/development.md).

---

### `zveltio dev`

Run the engine from its source, in a clone of the repository, reloading on every edit. To have an instance to build
against, use [`zveltio local`](#zveltio-local).

```bash
zveltio dev
zveltio dev --port 4000
```

| Option | Default | Description |
|--------|---------|-------------|
| `-p, --port <port>` | `PORT`, else `3000` | Port to listen on |

---

### `zveltio start`

Start Zveltio in production mode.

```bash
zveltio start
zveltio start --port 8080
zveltio start --binary ./zveltio-engine
```

| Option | Default | Description |
|--------|---------|-------------|
| `-p, --port <port>` | `PORT`, else `3000` | Port to listen on |
| `--binary <path>` | — | Path to a pre-compiled Bun binary |

---

### `zveltio status`

Check the engine at `--url`.

```bash
zveltio status
zveltio status --json
```

Anyone sees whether the engine and its database answer. Signed in as an instance
administrator (`zveltio login`), it also lists the version and every subsystem
(`GET /api/health/deep`). It exits 1 when the engine cannot be reached or
something it cannot run without is down.

---

### `zveltio deploy`

Build a Docker image of the project and push it when a registry is named.

```bash
zveltio deploy --registry ghcr.io/myorg --tag v7
zveltio deploy --registry ghcr.io/myorg --tag v7 --no-build   # push the image built before
```

| Option | Default | Description |
|--------|---------|-------------|
| `--registry <registry>` | `DOCKER_REGISTRY` | Container registry |
| `--tag <tag>` | `DEPLOY_TAG`, else `latest` | Image tag |
| `--no-push` | — | Build only |
| `--no-build` | — | Push without building |
| `--platform <platform>` | `linux/amd64` | Target platform |
| `-f, --dockerfile <path>` | `Dockerfile` | Dockerfile to build from |
| `--context <path>` | `.` | Build context |
| `--env <file>` | `.env` | File that `PORT` and `NODE_ENV` are passed from as build arguments |

---

### `zveltio migrate`

Run pending database migrations.

```bash
zveltio migrate
```

With `--database-url` (env `DATABASE_URL`) it works on the database itself, with no engine running. Without one it asks the engine at `--url`, as the `zveltio login` session of an instance administrator.

Migrations are applied in order from `packages/engine/src/db/migrations/sql/`. Already-applied migrations are skipped: a migration is pending when it has no row in `zv_schema_versions`, whatever its number, so one numbered below the last applied version still runs (with an "applied out of order" warning). `--dry-run` lists the pending files without applying them. Always run this after pulling new code or enabling new extensions.

---

### `zveltio rollback`

Roll back the last applied migration, or more of them.

```bash
zveltio rollback              # the last one
zveltio rollback --steps 3    # the last three that ran
zveltio rollback --to 150     # every one above schema version 150
```

`--to` takes a schema version, which is the number of a migration, and refuses a release such as `1.0.0-beta.150`. It works on the database itself (`--database-url`, env `DATABASE_URL`) and asks before it starts unless `--force` is given.

> Use with caution in production — rollbacks may be destructive if the migration dropped or renamed columns.

---

### `zveltio rotate-keys`

Rewrites every field value the engine sealed (encrypted and `secret` fields,
their revision copies, webhook secrets, virtual collections' source credentials, each tenant's included, the storage S3 secret, the mail server's password) under the current
`FIELD_ENCRYPTION_KEYS` key as `enc:v2:`, bound to its row, and reports what is
left under each key id. A value no listed key opens is reported, never
rewritten. Idempotent; run it again after an interruption.

```bash
zveltio rotate-keys --dry-run                  # report only
zveltio rotate-keys --database-url postgres://… [--batch 500]
zveltio rotate-keys --check-missing-tenants    # also count rows of deleted tenants
```

It also counts the ciphertext it does not rewrite (rows of missing tenants,
revision copies of fields no longer sealed, delivery and job payloads) and says
"older keys can leave the list" only when nothing is under an older key.

The npm CLI runs the engine's code from a repository checkout; on an install,
use the release binary's `zveltio rotate-keys`. Procedure and exit codes:
[security.md](../platform/security.md#zveltio-rotate-keys).

---

### `zveltio create-god`

Create a recovery override account: a `god` user, over HTTP against a running
engine. On a fresh install use the engine binary's `create-god` instead (see
[installation.md](../platform/installation.md#2-create-admin-account)): it signs
the account up through better-auth in-process and needs neither route below. This command reaches the
engine through two public routes that a default install keeps shut:

1. The account is created through `POST /api/auth/sign-up/email`, which answers
   `403 registration_disabled` unless self-registration is open. Start the engine
   with `ZVELTIO_REGISTRATION_ENABLED=true` for this one step, and restart it
   without the variable afterwards.
2. The `god` role is granted through `POST /api/permissions/bootstrap`, which
   needs `RECOVERY_TOKEN` (32+ characters) set on the engine and the same value
   passed to the CLI. Without it the account is created but stays a `member`.

```bash
RECOVERY_TOKEN=<same value as the engine> zveltio create-god --email admin@company.ro --name "Admin"
zveltio create-god --recovery-token <token> --url https://api.yourapp.com
```

Without a terminal (a provisioning script), pipe the answers one per line, in
the order asked: `yes` to the warning, then the password twice (the email and
name too, unless given as options):

```bash
printf 'yes\n%s\n%s\n' "$PW" "$PW" | RECOVERY_TOKEN=<token> zveltio create-god --email admin@company.ro --name "Admin"
```

| Option | Default | Description |
|--------|---------|-------------|
| `--url <url>` | env `ENGINE_URL`, else `ZVELTIO_URL`, else `http://localhost:3000` | Engine URL |
| `--email <email>` | *(prompted)* | Admin email |
| `--name <name>` | *(prompted)* | Admin display name |
| `--recovery-token <token>` | `RECOVERY_TOKEN` | The engine's recovery token |

The password is always prompted, so the command needs a terminal. The token is
spent by the grant: rotate `RECOVERY_TOKEN` (or unset it) afterwards. The god user
bypasses all permission checks. Day-to-day administrators are invited from Studio
by the god account, which does not need self-registration.

---

### `zveltio generate-types [collection]`

Generate TypeScript type definitions for your collections. `zveltio generate
types [collection]` is the same command with the same options.

```bash
# Generate types for all collections
zveltio generate-types

# Generate types for a specific collection
zveltio generate-types products

# Custom output path
zveltio generate-types --output ./src/types/zveltio.d.ts

# From the schema files (`zveltio schema pull`), no engine needed
zveltio generate-types --from schema/
```

| Option | Default | Description |
|--------|---------|-------------|
| `-o, --output <path>` | `./types/zveltio.d.ts` | Output file path |
| `--url <url>` | env `ENGINE_URL`, else `ZVELTIO_URL`, else `http://localhost:3000` | Engine URL. Without `--from` the command reads `/api/admin/types` as the `zveltio login` session (an API key is refused there). |
| `--from <dir>` | — | Read `<dir>/collections/*.json` instead of asking an engine. Same generator as the engine (`@zveltio/sdk/codegen`); a field type that is not a core type (an extension's) is typed `any`. |

Each collection becomes two interfaces: `<Name>Input`, its declared fields
(optional and nullable unless `required`: the API answers `null` for a field
with no value, and a write empties it with `null`; optional when the field has a `defaultValue`,
which a create that leaves the field out stores; an `enum` is the union of its
`options.values`; an `m2a` field takes only its `options.related_collections`;
`options.multiple` makes a list; a field's `description` is its comment), and `<Name>`, which
re-declares a required field with a default as always set and adds the columns
the engine writes (`id`, `created_at`, `updated_at`,
`created_by`, `updated_by`, `tenant_id`; a `status` is a field you declare). `<Name>` is the collection name with
its first letter upper-cased (`order_lines` gives `Order_linesInput` and
`Order_lines`). For a collection file
`{ "name": "products", "fields": [{ "name": "title", "type": "text", "required": true }, { "name": "price", "type": "decimal" }, { "name": "photos", "type": "file", "options": { "multiple": true } }, { "name": "state", "type": "enum", "required": true, "defaultValue": "draft", "options": { "values": ["draft", "live"] } }] }`
the file is:

```typescript
// Auto-generated by Zveltio
// Do not edit manually

export interface ProductsInput {
  title: string;
  price?: number | string | null;
  photos?: Array<{ id: string; name: string; size?: number; type?: string }> | null;
  state?: "draft" | "live";
}

export interface Products extends ProductsInput {
  state: "draft" | "live";
  id: string;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  updated_by: string | null;
  tenant_id: string;
}
```

The file has no collection map, so it does not plug into
`createZveltioClient<Schema>()` by itself: either write the map
(`type ZveltioSchema = { products: Products }`) or generate one with the SDK's
`generateTypes()` / `watchSchema()`, which write `CollectionTypeMap` and
`ZveltioSchema` ([SDK README](../../packages/sdk/README.md#live-typescript-types)).

---

### `zveltio schema pull` / `diff` / `apply` / `validate`

Schema as code ([rfc-schema-as-code.md](rfc-schema-as-code.md)): the schema as
JSON files in `./schema` (`--dir` changes it).

```bash
zveltio schema pull       # write the instance's schema to ./schema
zveltio schema validate   # check ./schema offline: no engine, no database
zveltio schema diff       # the steps apply would run; exits 1 on drift
zveltio schema apply      # run them; shows the plan and asks unless --yes
```

`pull`, `diff` and `apply` talk to the engine (`--url`, env `ENGINE_URL`, else
`ZVELTIO_URL`) as the signed-in instance administrator (`zveltio login`): the
`/api/admin` routes refuse every API key, so `ZVELTIO_API_KEY` is not used. The
engine computes the plan. `diff` and `apply` post to the engine, so they need the
step-up window; when it is closed the CLI asks for an authenticator code (`--totp
<code>`, once) and retries. With no session they stop and name `zveltio login`.

`validate [dir]` needs neither: it lists every problem as `error  <file>:
<reason>` and exits 1 when there is one, 0 otherwise. It refuses what
`POST /api/admin/schema/plan` and `/apply` refuse on any instance (the same
checks, kept equal to the engine's by a parity test, ADR 0071): malformed or
unknown files and keys, the format version, duplicate fields and roles, a
field or collection the collection API refuses (name, system column,
`ownsFile`, `on_delete`), relations, indexes, validation groups, a required
key whose relation sets it NULL, row rules (operator, value source such as
`user_id` or `static:…`), column permissions, validation entries
(an expression of `custom`, `transition` or `nlp` is compiled as the engine does),
`revokedDefaults` that are no default grant, migration files and their ops
(an op on a collection or field the files never name: no collection file has
it and no later migration names it),
and `writtenBy` or `defaultGrants`, which only an extension's file carries.
What only an instance answers is a `warning` and does not fail: a field type
that is not a core type (an extension may register it), a grant on
a collection the files do not declare, a virtual collection (apply cannot
create one), a role name apply would not create (the roles API accepts it, so a
pull may hold one). Not checked offline: a name another collection or table already
holds, rows that repeat a new unique key, a row rule's column type, and each
migration op against the state it runs on — `diff` answers those.

---

### `zveltio adopt`

Brings an existing database into managed collections: PostgreSQL, MySQL or MariaDB, SQL Server, or SQLite. It only reads the source.

```bash
export ZVELTIO_ADOPT_SOURCE='postgres://…'   # or --source, which other users of the machine can see
zveltio adopt plan     # reads the source; writes ./adopt/plan.json, the schema files and a report
zveltio adopt schema   # applies ./adopt/schema, after you have read it
zveltio adopt users    # accounts with their password hashes (Supabase, Directus)
zveltio adopt data     # copies the rows, in batches
zveltio adopt files --files <dir|s3://bucket>   # copies the files (Supabase, Directus)
zveltio adopt sync     # copies what is new, changed or deleted since the last run
```

| Option | Default | Description |
|--------|---------|-------------|
| `--source <dsn>` | `ZVELTIO_ADOPT_SOURCE` | `postgres://`, `mysql://`, `mariadb://`, `mssql://`, or `sqlite:<path>` |
| `--schema <name>` | `public` (SQL Server: `dbo`) | The schema to read |
| `--out <dir>` | `./adopt` | Where `plan` writes and the others read |
| `--url <url>` | `ENGINE_URL`, or `ZVELTIO_URL` | The engine |
| `--tenant <slug>` | | Write into this tenant (`users`, `data`, `sync`, `files`); give the same one to each |
| `--batch <n>` | `100` | Records in one request |

`plan` carries keys, required and unique columns, relations and enums; a default that is a constant, the moment of the insert, today or a
random uuid; and, from PostgreSQL, a text column's `CHECK (status IN ('a', 'b'))`, which becomes a choice of those values. `created_at` and
`updated_at` are the engine's: the source's are kept as `source_created_at` and `source_updated_at`. What the collection does not have is in the
report by name: any other default (an insert must then send a value, when the column is required) and any other CHECK, to write as a
validation rule.

`users` makes one account for each address. Two source users with the same address are one account when they have the same password hash, or
when one has no password (single sign-on) and the source confirmed the address of both; any other second one is refused, by source id. A
user the source bars comes in banned; where their address is an active account's already, their rows become that account's and, with
`--tenant`, they get no membership. Someone who is a member already keeps their role.

`schema` stops while `plan.json` holds a column whose type would change and that you have not accepted. Policies, triggers, functions and
views are listed in the report, not translated. `users`, `data`, `files` and `sync` need the `developer/byod` extension, which keeps the
map from old keys to new ones, so each may be run again. `data`, `files` and `sync` read an administrator's API key from `ZVELTIO_API_KEY`.

The data API takes 60 writes a minute, and the commands wait when they reach it. `sync` makes one for each group of rows it finds changed (at most
4096 a table), so the first one is slow: an administrator can raise the key's limit with
[`PUT /api/api-keys/:id/rate-limit`](./api-reference.md#put-apiapi-keysidrate-limit).

Until the last `sync` the source is the one that decides: `sync` writes the whole row again when any of its columns changed, over what was
edited in Zveltio since.

**Files.** `files` puts each file in its folder: of a Supabase object, its bucket and the folders in its name; of a Directus file, its
folder. A file of a public Supabase bucket stays public, at an address anyone can open. Any other file is private, seen in the library by
its owner and the administrators; `--visibility tenant` shows each to everyone in its tenant (the API key then needs `update` on `$storage`).
Directus keeps who may open a file in its permissions, which are not read: its files arrive private. Bytes are read and sent a part at a
time, so a file's size is limited only by the largest upload set in Settings. A run that is stopped goes on where it was, in the middle of a
large file too, if the next one starts within 24 hours; no file is stored twice.

**Into an extension's collection.** To bring a table into a collection that is there already, one of an extension you enabled for example,
change its `"collection"` in `plan.json` before `adopt schema`; `"field"` on a column names the field it fills, when the names differ:

```json
"tables": [{ "name": "car", "collection": "fleet_vehicles", "notes": [] }],
"columns": [{ "table": "car", "column": "km", "field": "odometer", "...": "..." }]
```

No collection is made for that table, and the links of the other adopted tables point to the one you named. The report lists every column with
no field to fill. Nothing of the table is copied when a required field would stay empty, or when only the extension's actions write the
collection. A link is copied when the table it leads to goes into the collection the field links to. `sync` changes and deletes only the
records it brought. Running `adopt plan` again writes `plan.json` anew, without these changes.

The other collections `adopt` makes are yours, not an extension's. An extension may link to one with an `m2o`, and read and write it once its
actions or jobs list it in `reads` and `writes`; it cannot declare it or show it in a view. `users` needs a `zveltio login` session of an instance administrator; `files`
also an API key of one, with `rls_bypass`, in `ZVELTIO_API_KEY`. For Supabase see
[coming from Supabase](../platform/coming-from-supabase.md).

---

### `zveltio functions`

[Edge functions](api-reference.md#edge-functions) as files, so they are reviewed and kept with the rest of your code:
`functions/<name>.ts` (or `.js`), served at `/api/fn/<name>`, and beside it an optional `functions/<name>.json`.

```bash
zveltio functions pull                          # write the engine's functions to ./functions
zveltio functions dev                           # deploy each file as you save it, to `zveltio local`
zveltio functions invoke hello --data '{"a":1}' # run one; prints what it logged and answered
zveltio functions diff --url https://app.example.com     # what deploy would change; exits 1 when something would
zveltio functions deploy --url https://app.example.com   # shows the changes and asks, unless --yes
```

There is no second runner to run them "locally": while you write one, the engine of `zveltio local` runs it, under the same
limits and the same network rules as the server will.

A file with one `handler(request, env)` goes to the engine as it is written. A function may also import other files and
packages; it then exports its handler, and the CLI builds it into one script:

```ts
import { total } from './_shared/total';

export default async function handler(request, env) {
  return { status: 200, body: { total: total(request.body.lines) } };
}
```

A file whose name starts with `_`, a folder and a `.test.ts` are not functions. `pull` never writes such a build over your
source: it says so when the engine runs something other than your file builds, and `--force` writes it.

`<name>.json` takes these keys, all optional:

| Key | Default | |
|---|---|---|
| `http_method` | `"POST"` | `GET`, `POST`, `PUT`, `PATCH`, `DELETE` or `ANY` |
| `egress` | `null` | The hosts it may reach, `["api.stripe.com"]`; `[]` is none |
| `env` | `[]` | The **names** of its variables |
| `public` | `false` | Anyone may call it, with no session and no key |
| `timeout_ms` | `30000` | |
| `is_active` | `true` | |
| `display_name`, `description` | `""` | |

The engine never shows a variable's value, so no command writes one. Give the values in a file, `--env-file prod.env`: the
ones a function names are sent. Without it each keeps the value the engine has, and a new one without a value stops the
deploy before anything is sent. `zveltio local` and `functions dev` read `./functions/.env`; keep it out of git.

A function that only the engine has is shown by `diff` and deleted only by `deploy --prune`. Names after the command limit
it to those functions. The commands run as the `zveltio login` session of a tenant's administrator, as `zveltio schema` does.

---

### `zveltio translate`

Drafts the texts a language does not have yet, for a folder of `<locale>.json` files such as an extension's
`studio/messages`. It writes only texts that are missing: one that a person wrote or corrected is never touched.

```bash
zveltio translate studio/messages                               # what is missing, per language
zveltio translate studio/messages --with "<command>"            # ask a command, 60 texts at a time
zveltio translate studio/messages --locale pt --with "<command>"  # start a language
zveltio translate studio/messages --json > ask.json             # or print the requests...
zveltio translate studio/messages --from answers.json           # ...and take the answers
zveltio translate studio/messages --read --locale ro            # you read the Romanian drafts
```

`<command>` is any program that reads the request on its input and answers with a JSON object: the command line of an
assistant, of a model on your machine, or a script of yours. The texts go wherever that command sends them; Zveltio itself
sends nothing.

The request carries a glossary, so one thing has one word. Zveltio's covers its own eight languages besides English;
`--glossary <dir>` adds yours, as `<dir>/<locale>.json`:

```json
{ "tenant": { "use": "firmă", "never": ["tenan[tț]"] } }
```

An answer that loses a `{placeholder}`, lacks a form the language needs for a number, or uses a word from `never` is not
written; the command says so and ends with code 1. `drafts/<locale>.json` lists what was drafted and nobody has read: a
text leaves the list when somebody changes it, or with `--read`.

### `zveltio login` / `zveltio logout`

Sign the CLI in to an engine as your user. The marketplace commands below need it.

```bash
zveltio login --url https://console.example.com
zveltio logout --url https://console.example.com
```

`login` asks for your email, password and, when the account has one, the code from your authenticator app. Without a terminal, pipe the answers one per line: email (unless `--email`), password, then the code. The CLI keeps the session the engine issues, never the password, in `$XDG_CONFIG_HOME/zveltio/credentials.json` (default `~/.config`, mode 0600), one per engine. The CLI sends a session over `http://` only to `localhost`; any other engine must be `https://`. Signing in again ends the previous session. `logout` ends the session on the engine and removes it from the file, and exits non-zero if the engine did not confirm.

Every marketplace change (install, enable, disable, update) then asks for a fresh authenticator code, the same confirmation the Console asks for. One code confirms one change, so `install`, which installs and then enables, asks twice. Pass the codes on the command line with `--totp 123456,654321`: this half minute's and the next one's. A terminal cannot use a passkey, so an account that confirms with a passkey only confirms each change in the browser instead: the CLI prints a short code and a link to the Console (`/admin/cli-sign-in`), opens it, and waits. Check that the code matches, then approve with your passkey or authenticator app. Each request expires after ten minutes and is used once.

`zveltio login --web` signs in the same way, through the Console, instead of asking for a password. When `ZVELTIO_CONSOLE_HOST` is set, give the console host as `--url`: the marketplace and the browser confirmation answer only there. Set `ZVELTIO_NO_BROWSER=1` to only print the link (on a server without a browser, open it on another machine).

---

### `zveltio tenant list` / `zveltio tenant create`

```bash
zveltio tenant create --slug ansvsa --name ANSVSA --admin director@example.com --read-scope subtree
zveltio tenant create --slug dsv-buzau --name "DSV Buzău" --admin buzau@example.com --parent ansvsa
zveltio tenant list --tree            # each tenant indented under its parent
zveltio tenant list --slug dsv-buzau  # empty when it does not exist yet: a seed checks before it creates
```

`/api/tenants` as the signed-in instance administrator (`zveltio login`). `create` makes the tenant with its administrator (`--admin`, an existing user, made owner); `--parent` takes an id or a slug, and you must administer the parent (god excepted). `--read-scope self|subtree|list|org` (with `--scope-list <id,…>` for `list`; `--write-scope self|subtree`, `subtree` only with `--read-scope subtree|org`) is the administrator's reach in the new tenant, not the tenant's: it re-adds them as owner with that reach, under the rules in [multi-tenancy § The hierarchy](../platform/multi-tenancy.md#5-the-hierarchy). A change asks for the authenticator code only when the session's confirmation window is closed; `--totp <code>` gives it. `list` takes `--json`.

---

### `zveltio registry login` / `logout` / `token create`

```bash
zveltio registry login                                  # a publish token, kept for `extension publish`
zveltio registry token create --scope download          # an engine's ZVELTIO_REGISTRY_DOWNLOAD_TOKEN
zveltio registry token create --scope publish --expires 90   # a CI publish token
zveltio registry logout                                 # revoke the kept token and forget it
```

Registry account tokens, minted by device flow (ADR 0069): the CLI prints a code and a link to the registry's `/cli` page, you approve there signed in to your registry account, and the CLI receives the token. The request lives ten minutes. Every token is approved in the browser; no token the CLI holds can mint another.

`login` asks for a `publish` token that expires in one year (`--expires <days|date>` to change it) and keeps it in `$XDG_CONFIG_HOME/zveltio/credentials.json` (mode 0600) under the registry's origin; signing in again revokes the token it replaces. `extension publish` uses it when neither `--token` nor `ZVELTIO_REGISTRY_TOKEN` is given. `logout` revokes it on the registry and removes it from the file, and exits non-zero if the registry did not confirm.

`token create --scope download|publish` prints the token once, alone on stdout (the prompts go to stderr), and keeps nothing. A `download` token lives at most one year (one year by default); a `publish` token never expires unless `--expires` is given. An account holds at most ten active tokens.

All three take `--registry-url` (env `ZVELTIO_REGISTRY_URL`, default `https://registry.zveltio.com`); a registry not on this machine must be `https://`. `ZVELTIO_NO_BROWSER=1` only prints the link.

---

### `zveltio install <name>`

Install an extension from the marketplace or a local path. The marketplace flow needs `zveltio login`.

```bash
# Install from marketplace
zveltio install ai

# Install your own signed extension from a local directory
zveltio install acme/invoices --path ./acme-invoices

# Force overwrite existing
zveltio install acme/invoices --path ./acme-invoices --force
```

`--path` is for an engine that reads this machine's directory; for the one of `zveltio local`, keep the extension in `./extensions` and run
`zveltio local`. It copies the directory to `<EXTENSIONS_DIR>/<name>` (`./extensions` when
`EXTENSIONS_DIR` is unset), where `<name>` is the manifest's, `category/name` or
a single segment, and must match the one given. The directory must be signed
(`zveltio extension sign`); the signature is verified before the copy and again
on the copy, against `OPERATOR_PUBLIC_KEYS_JSON` when this shell has it, else
your own key in `~/.zveltio/keys`. The engine verifies it once more at every
load, against its own `OPERATOR_PUBLIC_KEYS_JSON`. Then enable it with
`zveltio extensions enable <name>`: the marketplace lists a directory in
`EXTENSIONS_DIR` though no catalogue names it — signed, with its key; unsigned or
with a signature that does not hold, with why it cannot be enabled — and listing
it in `ZVELTIO_EXTENSIONS` instead loads it active for no tenant (`extensions
list` shows it installed, not active).

| Option | Default | Description |
|--------|---------|-------------|
| `--path <path>` | — | Install a signed directory of your own (offline) |
| `--url <url>` | env `ENGINE_URL`, else `ZVELTIO_URL`, else `http://localhost:3000` | Engine URL |
| `--force` | — | Overwrite existing extension |
| `--totp <code>` | — | Authenticator codes, one for each confirmation, with commas between (asked for otherwise) |

---

### `zveltio extensions list`

List all available and installed extensions.

```bash
zveltio extensions list
zveltio extensions list --category ai
zveltio extensions list --json
```

| Option | Default | Description |
|--------|---------|-------------|
| `--url <url>` | env `ENGINE_URL`, else `ZVELTIO_URL`, else `http://localhost:3000` | Engine URL |
| `--category <category>` | — | Filter by category |
| `--json` | — | Output as JSON |

---

### `zveltio extensions enable <name>`

Enable an installed extension (hot-loads if supported, otherwise requires restart).

```bash
zveltio extensions enable ai
```

`enable`, `disable`, `update` and `install` are step-up actions: the account must
have an enrolled second factor (an authenticator app or a passkey), on a local
development instance too. An account without one is refused with
`step_up_enrollment_required`. The CLI cannot enroll a factor: enroll it in Studio
(account settings), then run `zveltio login` again, because turning two-factor on
ends every other session, the CLI's included.

---

### `zveltio extensions disable <name>`

Disable an active extension.

```bash
zveltio extensions disable ai
```

---

### `zveltio extensions update <name>`

Update an installed extension to the version the registry serves. `extensions list` marks the ones with an update. Only an extension installed from the registry can be updated, and only forward.

```bash
zveltio extensions update crm
```

`enable`, `disable` and `update` take `--url <url>` and `--totp <code>`.

---

### `zveltio extension create <name>`

Scaffold a new extension: one declared collection, one action and one `zveltio.view/2` page.

```bash
zveltio extension create my-feature
zveltio extension create my-feature --category compliance
```

| Option | Default | Description |
|--------|---------|-------------|
| `--category <category>` | `custom` | Extension category |

Creates:

```
extensions/custom/my-feature/
├── manifest.json
├── schema/collections/<collection>.json   the declared collection
├── engine/index.ts                        the action
├── studio/schemas/my-feature.json         the view/2 page
├── studio/messages/en.json
├── package.json                           only outside a Zveltio checkout: pins @zveltio/sdk
├── .gitattributes
└── .github/workflows/ext-<category>-<name>.yml
```

Outside a checkout the scaffold pins `@zveltio/sdk` to the CLI's own version. A
pre-release CLI can name an SDK version npm does not have yet; point the
dependency at a local checkout (`"@zveltio/sdk": "file:../zveltio/packages/sdk"`)
until it is published. The package resolves to its built `dist/`, so build the
checkout first (`bun run --cwd=../zveltio/packages/sdk build`), then
`bun install` in the extension folder.

See [extensions/authoring.md](../extensions/authoring.md) for what goes in each file.

---

### `zveltio extension pack`

Bundle `engine/index.ts` into `engine/index.js` and write the `engine` and
`integrity` blocks into `manifest.json`.

```bash
cd extensions/custom/my-feature
zveltio extension pack
```

`--first-party` is ignored (it only picked the removed `engine.isolation`); `extension build`
is a deprecated alias for `pack`.

---

### `zveltio extension sign`

Sign an extension directory with your own key, so an engine that trusts the key
loads it at level 3, private: on the extension runner, never inline (ADR 0056).
Pack it first (bundled) and sign again after any change.

```bash
zveltio keys generate --id my-org-2026
zveltio extension sign --dir ./acme-invoices --key-id my-org-2026
zveltio keys export my-org-2026   # the entry for the engine's OPERATOR_PUBLIC_KEYS_JSON
```

It writes `signature.json` at the directory's root: an Ed25519 signature over
every file in the directory but a root `node_modules/` (what `bun install`
left there never runs on the runner, and `zveltio install --path` does not copy
it), its name and the tier `private`. A level-3
extension is declared model only, and `engine/migrations/*.sql` is refused. `extension publish` leaves
the root `signature.json` out of its archive. See
[signatures](../extensions/signatures.md#your-own-extensions-level-3).

---

### `zveltio extension validate`

Pre-publish checks: manifest schema, dependency allow-list, bundle quota.

---

### `zveltio extension publish`

Pack, build Studio, validate what ships, archive, sign and upload an extension to
the registry. A validation failure stops it with exit 1 before anything is
archived.

```bash
zveltio registry login                      # once; or pass --token / set ZVELTIO_REGISTRY_TOKEN
zveltio extension publish
zveltio extension publish --output ./dist   # local only: write .zvext + .sig, no upload
```

| Option | Description |
|--------|-------------|
| `--token <token>` | Registry token (env `ZVELTIO_REGISTRY_TOKEN`; else the token `zveltio registry login` kept) |
| `--registry-url <url>` | Registry base URL (env `ZVELTIO_REGISTRY_URL`) |
| `--key-id <id>` | Signing key (default: the only key in `~/.zveltio/keys/`) |
| `--output <dir>` | Local-only mode |
| `--dry-run` | Validate, pack and build; no archive, signature or upload |

Signing keys come from `zveltio keys generate`.

---

### `zveltio version`

Display the version of the CLI and of the engine, with its schema version and any
newer release. The engine tells its version to a signed-in user only, so run
`zveltio login` first.

```bash
zveltio version
```

---

### `zveltio update`

Update Zveltio to the latest version.

```bash
zveltio update
```

---

## Common Workflows

### An instance to build against

```bash
zveltio local                      # starts it; prints how to sign in
zveltio schema pull                # after building collections in Studio
zveltio generate types             # TypeScript types for them
```

### First-time setup of a server

```bash
zveltio init my-project
cd my-project
docker compose up -d
read -rs PASSWORD
printf '%s' "$PASSWORD" | docker compose run -T --rm engine create-god --email you@example.com
```

Without Docker: [installation.md](../platform/installation.md). From source:
[development.md](../platform/development.md).

### Add a new extension

```bash
zveltio login
zveltio install ai
zveltio extensions enable ai
```
