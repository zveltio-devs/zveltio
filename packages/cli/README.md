# @zveltio/cli

Official CLI for [Zveltio](https://zveltio.com) — manage your Zveltio instance from the terminal.

## Installation

```bash
npm install -g @zveltio/cli
# or
bun add -g @zveltio/cli
```

Or run without installing:

```bash
bunx @zveltio/cli init
```

## Commands

### `zveltio init`

Write a `docker-compose.yml` and an `.env` with generated secrets, then start it:

```bash
zveltio init my-project
cd my-project && docker compose up -d
```

### `zveltio dev`

Start the engine in development mode with hot reload:

```bash
zveltio dev
```

### `zveltio start`

Start the engine in production mode:

```bash
zveltio start
```

### `zveltio deploy`

Build a Docker image and push it to your registry:

```bash
zveltio deploy --registry ghcr.io/your-org/your-app --tag latest
```

### `zveltio status`

Check the health of your running instance:

```bash
zveltio status
```

Signed in as an instance administrator (`zveltio login`), it lists the version and
every subsystem.

Every command that talks to an engine takes `--url`, else `ENGINE_URL`, else
`ZVELTIO_URL`, else `http://localhost:3000`.

### `zveltio migrate`

Run pending database migrations:

```bash
zveltio migrate
```

### `zveltio rollback`

Rollback the last migration batch:

```bash
zveltio rollback
```

### `zveltio update`

Update Zveltio to the latest version:

```bash
zveltio update
```

### `zveltio generate-types`

Generate TypeScript types from your collections schema (also `zveltio generate types`):

```bash
zveltio generate-types --output ./types/zveltio.d.ts   # from the engine, as the `zveltio login` session
zveltio generate-types --from schema/                  # from `zveltio schema pull` files, no engine
```

### `zveltio adopt plan` / `zveltio adopt schema`

Adopt an existing PostgreSQL, MySQL/MariaDB, SQL Server or SQLite database as managed collections (ADR 0054).

```bash
zveltio adopt plan --source postgres://user:pw@host/db --schema public --out ./adopt
zveltio adopt plan --source mysql://user:pw@host/db     # MySQL or MariaDB (mariadb:// works too); the database is the one in the URL
zveltio adopt plan --source 'mssql://user:pw@host:1433/db?trustServerCertificate=true' --schema dbo   # SQL Server (sqlserver:// works too); --schema defaults to dbo
zveltio adopt plan --source sqlite:./legacy.db
zveltio adopt schema --out ./adopt        # pulls the live schema into ./adopt/apply, lays the adopted collections over it, applies like `schema apply`
```

Prefer `ZVELTIO_ADOPT_SOURCE=postgres://…` over `--source`: argv shows in `ps` and shell history. `plan` reads the catalog only (PostgreSQL in a READ ONLY transaction) (nothing is written to the source or to Zveltio)
and writes `<out>/schema/collections/<table>.json` plus `<out>/plan.json`: per
column its source type, field type (or none), and `changes_type`/`accepted`.
Columns with no counterpart are reported, never guessed; for MySQL/MariaDB
that is every spatial type (`point`, `geometry`, ...) and any type not in the
map. A `tinyint(1)` is a boolean (a value other than 0 or 1 refuses the table),
`bigint unsigned` a `decimal`, `time` an `interval`, `char(n>1)` a `varchar`
(both need `accepted`), a zero date (`0000-00-00`) refuses the table; `DATETIME`
and `TIMESTAMP` are read as UTC. MariaDB's `JSON` is `LONGTEXT`: it maps to
`text`. A MySQL source is read in a READ ONLY transaction, by keyset pages;
`adopt users` and `adopt files` need a PostgreSQL source. Over a non-TLS
connection MySQL 8 may need `?allowPublicKeyRetrieval=true` on the URL.

A SQL Server source (`mssql://user:pw@host:port/<database>`, schema from
`--schema`, default `dbo`) is read through `tedious`, by keyset pages, every
value as text. The connection is encrypted unless the URL says
`?encrypt=false`; a server with a self-signed certificate needs
`?trustServerCertificate=true`. SQL Server has no read-only transaction: the
login should be read-only (`db_datareader`). `money`/`smallmoney` become a
`decimal`, `char(n>1)`/`nchar(n>1)` a `varchar` and
`datetimeoffset` a `datetime` (the instant is kept in UTC, the original offset
is not): each needs `accepted`. A fraction past microseconds (`time(7)`,
`datetime2(7)`, `datetimeoffset(7)` with a nonzero 7th digit) refuses the table.
`datetime`, `datetime2` and `smalldatetime` have no zone and are read as UTC; a `datetime` (ticks of 1/300 s) is rounded to the microsecond and needs `accepted`. A statement fails after `?requestTimeout=<ms>` (default 600000). `encrypt=false` prints a clear-text warning, and the report says a SQL Server copy is not point-in-time.
A `geography` column becomes a `location`: only a Point of SRID 4326 (no Z or
M) converts, exactly; any other value refuses the table. `xml` stays `xml`,
`uniqueidentifier` a `uuid` in lower case, `binary`/`varbinary`/`image`
`bytea`. Computed columns and `rowversion` are not copied; `geometry`,
`sql_variant`, `hierarchyid` are reported with no counterpart. A `float` or
`real` primary key is refused (it cannot be paged exactly). RLS policies,
triggers, functions and views are listed as manual work. `adopt schema`
refuses while a `changes_type` column (arrays, `money`) still has
`"accepted": false` in `plan.json`: edit the file to accept it.

`adopt data`, `sync`, `users` and `files` need developer/byod 2.3.0 or later
and record each run in its collection `byod_runs`: the step, the source as
`<kind>:<schema or database>` (never the URL or its credentials), start and
end, `completed`, `refused` (some rows were refused) or `failed`, and the
report (per-table counts, at most 50 refusals and their count) or the error.
Studio shows them on the BYOD page Adopt runs. A check that fails before any
write (missing plan, unreachable engine) records nothing; a run that cannot be
recorded ends with exit code 1.

### `zveltio install <name>`

Install an extension from the marketplace on the engine at `--url` (default
`http://localhost:3000`):

```bash
zveltio login
zveltio install ai
zveltio install finance/invoicing
```

### `zveltio mcp`

Serve the engine to an AI agent as an MCP server over stdio. The agent acts as
the owner of the API key: the engine's rules decide every call, as they would
for that person. Tools: `list_collections`, `list_records`, `get_record`,
`create_record`, `update_record`, `delete_record`, `run_action`, and one typed
tool per extension action the key may run (`GET /api/actions`), named
`<extension>__<action>` with `/` written `_` (`finance_invoicing__issue`) and the
action's input schema. Against an engine without `GET /api/actions` only the
fixed tools are offered. There is no DDL or SQL tool.

```json
{
  "mcpServers": {
    "zveltio": {
      "command": "zveltio",
      "args": ["mcp"],
      "env": { "ZVELTIO_URL": "https://your-instance", "ZVELTIO_API_KEY": "zvk_..." }
    }
  }
}
```

Create the key under your account (`/api/me/api-keys`) with only the scopes the
agent needs.

With `--schema <dir>` the agent can also read the schema (`read_schema`) and
propose a change to it (`propose_schema`). A proposal is written in `<dir>` as
schema files and answered with the steps it would take. It changes nothing: you
apply it with `zveltio schema apply --dir <dir>`, which shows the steps and asks.
These two tools ask the engine as the user of `zveltio login`, who must be an
administrator of the instance, and not as the owner of the key.

### `zveltio version`

Print the current CLI and engine version:

```bash
zveltio version
```

## Links

- [Documentation](https://zveltio.com/docs/cli)
- [GitHub](https://github.com/zveltio-devs/zveltio)
