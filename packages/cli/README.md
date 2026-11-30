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

Scaffold a new Zveltio project with a `docker-compose.yml` and `.env`:

```bash
zveltio init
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
# Engine: running  v1.0.0
# Database: connected
# Cache: connected
# Uptime: 3d 14h 22m
```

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

Generate TypeScript types from your collections schema:

```bash
zveltio generate-types --output ./types/zveltio.d.ts
```

### `zveltio adopt plan` / `zveltio adopt schema`

Adopt an existing PostgreSQL or SQLite database as managed collections (ADR 0054).

```bash
zveltio adopt plan --source postgres://user:pw@host/db --schema public --out ./adopt
zveltio adopt plan --source sqlite:./legacy.db
zveltio adopt schema --out ./adopt        # pulls the live schema into ./adopt/apply, lays the adopted collections over it, applies like `schema apply`
```

Prefer `ZVELTIO_ADOPT_SOURCE=postgres://…` over `--source`: argv shows in `ps` and shell history. `plan` reads the catalog only (PostgreSQL in a READ ONLY transaction) (nothing is written to the source or to Zveltio)
and writes `<out>/schema/collections/<table>.json` plus `<out>/plan.json`: per
column its source type, field type (or none), and `changes_type`/`accepted`.
Columns with no counterpart are reported, never guessed; RLS policies,
triggers, functions and views are listed as manual work. `adopt schema`
refuses while a `changes_type` column (arrays, `money`) still has
`"accepted": false` in `plan.json`: edit the file to accept it.

### `zveltio extension install <id>`

Install an extension from the Zveltio marketplace:

```bash
zveltio extension install @zveltio/ai
zveltio extension install @zveltio/crm
```

### `zveltio mcp`

Serve the engine to an AI agent as an MCP server over stdio. The agent acts as
the owner of the API key: the engine's rules decide every call, as they would
for that person. Tools: `list_collections`, `list_records`, `get_record`,
`create_record`, `update_record`, `delete_record`, `run_action`, and one typed
tool per extension action the key may run (`GET /api/actions`), named
`<extension>__<action>` with `/` written `_` (`finance_invoicing__issue`) and the
action's input schema. Against an engine without `GET /api/actions` only the
fixed tools are offered. There is no schema, DDL or SQL tool.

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

### `zveltio version`

Print the current CLI and engine version:

```bash
zveltio version
```

## Links

- [Documentation](https://zveltio.com/docs/cli)
- [GitHub](https://github.com/zveltio-devs/zveltio)
