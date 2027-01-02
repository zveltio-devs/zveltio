# AGENTS.md

Guidance for AI coding agents working in this repository. Read this before
touching code. `CONTRIBUTING.md` and the docs under `docs/` carry more detail;
this file is the map.

## Project overview

**Zveltio** is a headless BaaS/CMS (Bun + Hono + PostgreSQL) that becomes a
self-hosted SaaS through signed, sandboxed extensions. Current version:
`3.0.0-beta.64` (source of truth: `packages/engine/package.json`). Licence: engine, Studio and client AGPL-3.0-only; SDKs, CLI and UI kit MIT (`LICENSING.md`).

- The **engine** is headless: dynamic collections, auth (Better-Auth), RBAC
  (Casbin), row-level multi-tenancy enforced by Postgres RLS, REST/RPC API,
  realtime (WebSocket + LISTEN/NOTIFY), storage, audit trail, automation flows,
  webhooks, edge functions, AI providers, and a plugin runtime.
- The **Studio** is a SvelteKit 5 admin UI served by the engine at `/admin`
  (embedded build; the engine is framework-agnostic — everything is REST/WS).
- **Extensions** are plugins, not forks: TypeScript engine extensions mounting
  routes at `/ext/<name>/`, plus Svelte 5 Studio extensions. Signed with
  Ed25519, verified at install. First-party extensions live in a **separate
  repo** (`zveltio-extensions`, conventionally cloned as a sibling directory
  `../zveltio-extensions`) — not in this tree.

## Repository layout

Bun workspaces + Turborepo monorepo. Packages under `packages/*`:

| Package | Path | Purpose |
|---|---|---|
| `@zveltio/engine` | `packages/engine` | The server. All core logic, routes, tests. |
| `@zveltio/studio` | `packages/studio` | SvelteKit 5 admin UI (embedded into engine). |
| `@zveltio/client` | `packages/client` | End-user facing SvelteKit app (portals etc.). |
| `@zveltio/sdk` | `packages/sdk` | Public SDK. Subpath exports: `./extension`, `./codegen`, `./validate`, `./testing`, `./publish`, `./build`, `./studio`, `./ddl`, `./rpc`, `./offline`, `./view` (+ `./view/schema.json`). **API-stable surface** — do not break it. |
| `@zveltio/react` / `@zveltio/vue` | `packages/sdk-react`, `packages/sdk-vue` | Thin framework bindings over the SDK. |
| `@zveltio/cli` | `packages/cli` | `zveltio` binary (commander): install, extension init/publish/validate. |

Other top-level directories:

- `scripts/` — repo-level gate/check/maintenance scripts run via `bun run` (see
  Quality gates below). `scripts/sql/` holds SQL helpers.
- `e2e/` — Playwright end-to-end specs (`e2e/tests/*.spec.ts`).
- `bench/` — reproducible performance suite (see `bench/README.md`).
- `docs/` — the unified documentation, in five chapters: `platform/`,
  `engine/`, `studio/`, `ui/`, `extensions/`. Start at `docs/README.md`.
  This directory is the product specification. Internal engineering material —
  plans, decision records, defect backlogs and review state — is kept outside
  this repository.
- `quality-gates/` — JSON baselines for ratchet-style checks (lint warnings,
  `any` counts, coverage, ambient authority, etc.). Do not edit these by hand
  to make a failing gate pass.
- `docker-compose.yml` (+ `.dev`, `.ai`, `.electric` variants) — full runtime
  stack: Postgres, PgDog pooler, Valkey, SeaweedFS storage, Prometheus,
  Grafana, engine.
- `charts/zveltio/` — Helm chart. `install/` — bare-metal/Proxmox installer
  scripts. `release/` — built binaries + checksums.

### Engine internals (`packages/engine/src/`)

- `index.ts` — Hono app assembly, middleware order, boot sequence.
- `routes/` — HTTP routes (`/api/*`); `routes/admin/` for admin endpoints.
  Core routes are registered via `registerCoreRoutes` in `routes/index.ts`.
- `lib/` — domain modules: `data/` (collections, DDL), `tenancy/` (RLS,
  tenant manager, request-scoped DB), `extensions/` (loader, runtime),
  `flows/` (automation), `runtime/`, `storage/`, `security/`, plus the worker
  extension host (`worker-extension-*.ts`).
- `db/` — Kysely setup, migrations (`db/migrations/`), `migrate.ts`
  (`bun run db:init`), auto-migrate, generated schema.
- `middleware/` — auth gates, tenant resolution, rate limiting.
- `field-types/` — core field type registry.
- `tests/` — `unit/`, `integration/`, `harness/`, `stress/`, `fixtures/`.
- `extensions/` — **gitignored runtime install cache**, NOT extension source.
  See footguns below.

## Tech stack

- **Runtime: Bun 1.4+** (package manager pinned to `bun@1.4.4`). Not Node.
- **Language:** TypeScript 5.4+, ESM throughout (`"type": "module"`).
- **Web:** Hono 4.13+ (typed RPC, `@hono/zod-validator`). The pin is exact and
  shared with `zveltio-extensions`: hono is BUNDLED into every extension
  artifact and into the worker runtime source, so bumping the version in
  `node_modules` does not reach them. `check:embedded-deps-fresh` reads the
  version out of the built artifacts; `check-dep-lockstep` keeps the two repos
  together. A security release needs a repack, not a bump.
- **Database:** PostgreSQL 18 with pgvector (both CI and `docker-compose.yml`
  pin `pgvector/pgvector:pg18`), and only 18: the engine refuses an older
  server before any migration (`db/postgres-version.ts`); Kysely query builder; PgDog connection pooler
  in deployments; pg-boss job queue; squawk for DDL linting.
- **Auth/Z:** Better-Auth 1.7+ (sessions, OAuth, passkeys, 2FA) + Casbin
  policies + Postgres FORCE RLS keyed on a per-transaction GUC.
- **Cache/realtime:** Valkey 8 (Redis-compatible). **Required, not optional**
  — a production boot without `VALKEY_URL` is refused by the required set
  (`REQUIRED_VARIABLES`, `lib/startup-guards.ts`). Without it the permission and identity caches
  degrade in silence: `isGodUser` and `resolveUserRole` hit the database on
  every request, and a revoked grant reaches only the replica that revoked it.
  One instance can run without it, declared with `ZVELTIO_SINGLE_INSTANCE=1`:
  instances heartbeat in `zv_instances` and only the newest serves
  (`lib/runtime/single-instance.ts`).
- **Frontend:** SvelteKit 2 + Svelte 5 runes, Tailwind 4 + daisyUI,
  Layerchart/D3, TipTap.
- **Tooling:** Biome 2 (lint+format), Turborepo, Vitest (studio/client),
  `bun test` (engine), Playwright (e2e), Stryker (mutation), OpenTelemetry.

## Build and dev commands

Prereqs: Bun ≥ 1.3.13, PostgreSQL 18 with pgvector, Valkey 8. All commands from
repo root unless noted.

```sh
bun install
cp .env.example .env          # fill required secrets; see .env.example comments
docker compose up -d db cache # or the full stack / infra-only compose

bun run dev                   # turbo: engine with --watch (and other dev targets)
bun run build                 # turbo build all packages
bun run typecheck             # turbo typecheck all packages
bun run check                 # biome check (lint + format, read-only)
bun run check:fix             # biome check --write

# Studio embedded into the engine (required for /admin to work):
bun run studio:build && bun run studio:embed
```

Per-package (run inside the package dir):

- `packages/engine`: `bun run dev` (hot reload), `bun run build`,
  `bun run build:binary` (compiled binary), `bun run db:init` (create/migrate
  dev DB), `bun test`.
- `packages/studio`: `bun run dev` (Vite on :5173; set `VITE_ENGINE_URL`
  for split dev), `bun run build`.
- `packages/sdk`, `sdk-react`, `sdk-vue`: `bun run build` (tsc/bun build),
  `bun run typecheck`.

Native binaries are built with `bun run build:binary` (Bun `--compile`);
`Dockerfile` is a multi-stage build (frontend → engine binary).

## Testing

Three test systems, plus e2e:

- **Engine unit tests** — `bun test` via Bun's test runner:
  `cd packages/engine && bun run test:unit` (`src/tests/unit/`).
  Coverage: `bun run test:unit:coverage`; gate: root `bun run coverage:gate`.
- **Engine harness tests** — `cd packages/engine && bun run test:harness`
  (boot engines against a real Postgres). **Require
  `TEST_DATABASE_URL`** — CI uses
  `postgresql://postgres:postgres@localhost:5432/zveltio_test` with `pg_trgm`
  and `vector` extensions. One-shot local setup: `scripts/setup-test-db.sh`
  (Debian/Ubuntu, needs sudo).
- **Engine integration tests** — `cd packages/engine && bun run test:integration`
  (start an out-of-process engine; need a database and, per CI, a
  user granted the `god` role for admin routes).
- **Studio/client component tests** — Vitest:
  `cd packages/studio && bun run test`.
- **E2E** — Playwright from repo root: `bun run test:e2e`
  (config `playwright.config.ts`; specs in `e2e/tests/`). `bun run test:e2e:ui`
  for the UI runner.
- Root `bun run test` runs `turbo run test` across packages. Turbo's
  `passThroughEnv` in `turbo.json` already forwards `TEST_DATABASE_URL`,
  `DATABASE_URL`, `BETTER_AUTH_SECRET`, `VALKEY_URL`, `S3_*`, etc. — if tests
  can't see env vars, check that list, not the test code.

Run tests on Linux, macOS, or WSL2. **Do not run `bun test` on native
Windows** — Bun's symlinked package store causes spurious `EACCES` failures
there (documented Bun limitation, not a project bug).

Mutation testing (security-focused): `cd packages/engine && bun run
test:mutation` (Stryker). Benchmarks: see `bench/README.md`
(`bench/runner.ts`, `bench/soak.ts`).

## Code style guidelines

Enforced by Biome (`biome.json`) and code review (`CONTRIBUTING.md`):

- **Format:** 2-space indent, 100-char line width, LF, single quotes,
  trailing commas, semicolons, arrow parens always. Run `bun run check:fix`
  before pushing.
- **`noExplicitAny` is an error** outside tests; a ratchet script
  (`bun run any:ratchet`) tracks the baseline in
  `quality-gates/any-baseline.json`. New `any` fails the gate.
- **Runtime is Bun, not Node.** Use `Bun.file`, `Bun.spawn`, `Bun.write` —
  not `fs`/`child_process`.
- **Database access via Kysely only** — no raw SQL string concatenation; use
  the `sql` template tag for parameterised queries. Custom gates enforce this
  (`check:raw-sql`, `sql:backticks`, `sql:numeric-arith`).
- **Studio uses Svelte 5 runes** (`$state`, `$derived`, `$effect`). No legacy
  stores in new code.
- **Auth guard on every admin route** — copy the pattern from an existing
  route under `packages/engine/src/routes/admin.ts`. Privileged routes must
  call `auditLog()` (enforced by `scripts/audit-regression-check.ts`).
- **Comments explain *why*, not *what*; one line.** If a comment isn't
  surprising, delete it. This codebase's existing comments are a good model
  (they often record which past bug a line prevents).
- **New dependencies: default answer is no.** The engine intentionally has
  ~10 direct deps. Inline small helpers; open a discussion for anything big.
- No new patterns when an existing one works; three similar uses justify a
  helper, one doesn't.

## Quality gates (repo-specific, run before pushing)

The root `package.json` defines a `prepush` chain — this is the local contract
for a pushable tree:

```sh
bun run prepush
# = check:schema + check:table-owners + check:schema-snapshot
#   + check:atomic-writes + check:pooldb-txn + check:tenant-on-pool
#   + check:shared-keys + scripts/import-boundaries.ts + check:raw-sql
#   + sql:backticks + check:no-nul + any:ratchet + lint:ratchet
#   + format:check + typecheck
```

**`bun run check` is not the CI `Lint` job, and `prepush` is not either.**
`check` is biome alone — it runs no gate at all. `prepush` runs fifteen of them
and still leaves nine that CI's `Lint` job runs:

```sh
bun run lint          catch:fabricated      sql:jsonb
bun run ext:ambient   check:env-documented  ext:i18n-ownership
bun run check:ext-i18n-ns ../zveltio-extensions
DATABASE_URL=… TEST_DATABASE_URL=… bun run audit:gates
```

`audit:gates` is the one that costs a CI round to learn, because three of its
cases plant a violation only a database can see. Without `DATABASE_URL` those
cases report `FAILED FOR THE WRONG REASON` and the run is not evidence — build a
scratch database, migrate it, and expect **47/47**. A local 45/47 means you did
not give it a database, not that two gates are broken.

**A branch that REMOVES an `any` suppression lowers the baseline in the same
branch** (`bun run any:ratchet --update`). The baseline counts by file, so two
branches conflict only when they change the same file. A decrease nobody recorded
passes, and leaves room for as many new suppressions in that file. This is the
one direction in which editing a `quality-gates/*.json` baseline is correct:
down, never up.

Notable custom gates (all in `scripts/`, all run via `bun run <name>` from
root):

- `check:schema` — regenerates SDK schema types and fails on drift.
- `check:schema-snapshot` / `check:ext-snapshot` / `check:studio-embed` —
  freshness checks for generated artifacts (installed-schema snapshot,
  extension snapshot, embedded Studio build). If you change the schema, Studio
  build, or extension contracts, regenerate rather than editing snapshots.
- `check:atomic-writes`, `check:pooldb-txn`, `check:tenant-on-pool` —
  transaction/tenant-safety invariants.
- `check:shared-keys`, `ext:i18n-ownership` — i18n message-key consistency
  between engine, Studio, and extensions.
- `catch:fabricated`, `ext:ambient`, `ext:seam` — extension-boundary and
  error-handling honesty checks.
- `release:gate:dry` — dry-run of the full release gate.
- `audit:gates` — the meta-gate, and the one to know about: it plants a
  violation into each gate and fails if the gate stays green. `check-gate-
  coverage` then refuses a gate that CI runs without such a proof, so a new
  gate needs a case in `scripts/audit-gates.ts`, not just a CI step.

Many generated files exist (embedded migrations, worker runtime source, Studio
dist). Regenerate them with the corresponding `gen:`/`check:` scripts; never
hand-edit (Biome's ignore list in `biome.json` is a good indicator of what's
generated).

## Database, migrations, multi-tenancy

- Schema changes ship as SQL migrations under
  `packages/engine/src/db/migrations/sql/` (numbered `NNN_name.sql`), embedded
  into the binary via `bun run gen:migrations` **from `packages/engine`** (it is
  a package script, not a root one; regenerates `db/migrations/embedded.ts`).
  `zveltio start` auto-migrates. squawk lints
  DDL safety in CI (`migrate-safety.yml`).
- `db/migrations/baseline/062_ga_baseline.sql` replaces 001–061 (the chain of
  v3.0.0-beta.79): a fresh database runs only it, a database with the whole chain
  records it, a partial chain is refused ("upgrade to v3.0.0-beta.79 first"),
  rollback below it is refused. It is GENERATED (`scripts/gen-baseline.ts`), never
  edited; `tests/harness/baseline-equivalence.test.ts` proves both paths build the
  same database. New migrations go in `sql/` as 063+, as before.
- A migration that alters `zv_audit_log` does it **before** it writes any audit row:
  each row leaves a deferred trigger pending until COMMIT, and Postgres refuses DDL on
  a table with pending trigger events (55006). Migrations 129 and 130 are the example.
- Collections are dynamic — routine user schema changes need no code-side
  migration; the DDL manager lives in `packages/engine/src/lib/data/`.
- **Tenant isolation is Postgres-enforced**: FORCE RLS keyed on a
  per-transaction GUC; tenant-scoped transactions switch to a plain
  `zveltio_rls` role. The engine's own DB role must not be `SUPERUSER` or
  `BYPASSRLS` in multi-tenant deployments — read
  `docs/platform/multi-tenancy.md` before touching tenancy. Do not "fix" it with
  a blanket `ALTER ROLE … NOSUPERUSER` (breaks `CREATE EXTENSION`); §0.1 there
  explains the right shape.
- CI sets `DB_POOL_MAX=10` at workflow level because CI boots many engines
  against one Postgres. Left unset, the engine does NOT use a fixed default: it
  reads the server's `max_connections` and sizes the pool from it, falling back
  to `DEFAULT_DB_POOL_MAX = 40` only when it cannot read them (see
  `packages/engine/src/db/index.ts`). Keep `pool_max × engines ≤
  max_connections` in mind when adding test jobs.

## Extension system

- Extensions declare collections, actions, jobs and routes under `/ext/<name>/`
  in the manifest; the engine creates and owns the collections and decides
  every call by its own rules (ADR 0002) — an extension ships no SQL, no
  migration and no authorization logic. Their UI is `view/2` data only, drawn
  by each front end (ADR 0042, `docs/extensions/ui-model.md`). Migrations,
  hooks, cron and Svelte code pages are the legacy v1 surface
  (`docs/extensions/developer-guide.md` Appendix B).
- Community extensions run **worker-isolated**: a process of their own speaking
  the runner protocol (`ZVELTIO_EXT_TRANSPORT`) — in production the extension
  runner, under a uid of its own (`lib/ext-runner.ts`; the release compose,
  `install.sh` and, for one-container platforms, the image's root entrypoint
  `docker/zveltio-entrypoint.sh` ship it), elsewhere a child of the engine under its uid. There is
  no in-thread worker. Production refuses `process` and refuses the extension
  when no runner answers. No SQL crosses from them: data goes through
  `host.collections` (the worker roles were retired in migration 136).
- Extension dev loop, manifest v2 schema, and publishing:
  `docs/extensions/developer-guide.md` (§12 covers the local loop).
  Scaffold with `zveltio extension create <name>`.
- The SDK extension surface (`ZveltioExtension`, `@zveltio/sdk/extension`,
  manifest v2, marketplace flow, worker isolation contract) is **API-stable in
  beta — do not break it**. Engine internals and Studio layout may move.

## Common footguns (bite contributors regularly)

- **`packages/engine/extensions/` is a runtime install cache, not source.** It
  is gitignored. Set `EXTENSIONS_DIR=/absolute/path/to/zveltio-extensions` in
  `.env` (or clone that repo as `../zveltio-extensions`). Resolution order:
  `EXTENSIONS_DIR` → `./extensions/` (CWD) → sibling repo. To reset: stop
  engine, delete `packages/engine/extensions/*`.
- **`studio-dist/` is resolved relative to CWD.** If `/admin` shows "Setup
  Required", run `bun run studio:build && bun run studio:embed` from repo root.
- **Split dev CORS:** Studio on :5173 + engine elsewhere needs
  `CORS_ORIGINS=http://localhost:5173,...` and
  `VITE_ENGINE_URL=http://localhost:<PORT>` (see
  `packages/studio/src/lib/config.ts`).
- **Hono matches paths exactly and resolves in registration order.** Static
  routes registered after same-method `:param` routes get shadowed —
  `scripts/route-collision-check.ts` gates this.
- `/api/thing/` (trailing slash) 308-redirects to `/api/thing` — intentional.
- `.env` is required and gitignored; `.env.example` is the template. Compose
  refuses to start with empty required secrets — intentional, not a bug.

## Security considerations

- **Vulnerabilities: do NOT open public issues.** Email `security@zveltio.com`;
  policy in `docs/platform/security-model.md`. (There is no root `SECURITY.md` — if
  you add one, GitHub will surface it in the repo's Security tab, which is
  where a researcher looks first.)
- Secrets come from `.env` / env vars only. `BETTER_AUTH_SECRET` signs session
  cookies **and** keys field encryption — rotating it invalidates sessions and
  breaks encrypted secrets. `FIELD_ENCRYPTION_KEY` is separate.
- Tenant/RLS rules: never bypass the request-scoped DB
  (`createRequestScopedDb`) for tenant data; the tenancy gates above exist
  because regressions here are cross-tenant data leaks.
- Extension installs verify Ed25519 signatures, always; an unsigned directory
  never runs, inline or on the runner. Extra signers go in
  `REGISTRY_PUBLIC_KEYS_JSON`; an operator's own extensions are signed with a
  key on `OPERATOR_PUBLIC_KEYS_JSON` (`docs/extensions/signatures.md`). No
  `NODE_ENV` is an exception: a `zveltio-extensions` checkout a dev or test
  engine loads is signed first (`bun scripts/sign-as-registry.ts <dir>
  [--key-id <id>]`); an in-process harness test with unsigned inline fixtures
  uses `_setInlineForTests`. A worker fixture is never unsigned: sign it with
  `signAsOperator` (`packages/engine/src/testing/operator-signed.ts`), as the
  override no longer lets a worker in.
- Edge functions run in a separate process per invocation with a minimal env,
  a kernel memory ceiling (`EDGE_MEMORY_LIMIT_MB`) and a wall-clock kill. There
  is no in-process mode; `EDGE_SANDBOX_MODE` is ignored. A function that lists
  its hosts in its `egress` column (migration 061) runs on the extension runner where
  third-party extensions do, and its `fetch` crosses to the engine
  (`lib/edge-functions/egress.ts`); one that lists none stays the engine's
  child unless `ZVELTIO_EDGE_TRANSPORT=runner`.
- The extension runner is an OS boundary (uid, cgroup, network), not an
  adversarially-tested sandbox — treat untrusted community extensions
  accordingly.
- Outbound webhooks are HMAC-signed. Audit log covers every write; GDPR
  right-to-erasure is built in.

## CI, release, deployment

- GitHub Actions in `.github/workflows/`: `ci.yml` (typecheck, lint, unit +
  harness + integration tests, audit-regression and route-collision checks,
  benchmarks), `e2e.yml`, `studio.yml`, `client.yml`, `migrate-safety.yml`
  (squawk), `mutation.yml`, `soak.yml`, `release.yml`, `publish-npm.yml`,
  `build.yml`, `upgrade-path.yml`, `dr-smoke.yml`. Actions are pinned by SHA.
- CI clones `zveltio-extensions` as a sibling (`../zveltio-extensions`),
  using a paired branch when one exists with the PR's branch name. Every gate
  reads it through `SIBLING_ROOT` (`scripts/lib/require-sibling.ts`):
  `EXTENSIONS_ROOT` points them all at another clone; `EXTENSIONS_DIR` is the
  engine's runtime variable and the gates ignore it.
- Versioning: releases are cut by hand by a maintainer (docs/platform/versioning.md).
  Do NOT add release files to a PR — there is no Changesets and no version bot;
  release notes go into CHANGELOG.md when the release is cut.
- Commit style: Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`,
  `refactor:`, `test:`), subject ≤ 72 chars, body explains *why*. One feature
  per PR. Open an issue first for anything bigger than a typo.
- Deployment artifacts: multi-stage `Dockerfile`, `docker-compose.yml` (full
  stack with PgDog/Valkey/SeaweedFS/Prometheus/Grafana), Helm chart in
  `charts/zveltio/`, bare-metal installers in `install/`, plus `fly.toml`,
  `railway.json`, `render.yaml`. Compiled binaries for linux-x64,
  linux-x64-baseline, linux-arm64, macos-x64, macos-arm64 — no Windows binary.
- Observability: OpenTelemetry tracing, Prometheus metrics endpoint, Grafana
  dashboards in `grafana/` and `observability/`.

## Documentation map

Everything lives under `docs/`, in five chapters. **Start at
[`docs/README.md`](docs/README.md)** — it is the index and the reading order by
role.

| Chapter | Read it when |
|---|---|
| `docs/platform/` | Product overview, architecture, install, configuration, multi-tenancy, security, operations, development workflow |
| `docs/engine/` | The server: API reference, collections, auth, webhooks, SDK, CLI |
| `docs/studio/` | The admin SPA: routing, data access, extension pages, i18n |
| `docs/ui/` | Design system, component library, interaction patterns |
| `docs/extensions/` | The extension system, the developer guide, and the 55 official extensions |

Read before you touch the thing they describe:

- `docs/platform/multi-tenancy.md` — how tenant isolation actually works, down
  to the policies as they are in the database. Read it before answering any
  question about tenancy, and before assuming what a reviewer will assume.
- `docs/platform/security.md` — the threat model, and the deliberate design
  decisions that read like findings and are not.

Also:

- `README.md` — positioning and feature overview (canonical; mirror edits in the
  website frontpage, per its header comment).
- `CONTRIBUTING.md` — dev setup, code rules, PR conventions.
- `docs/` — the product specification. Internal plans live outside this
  repository, and code no longer cites them by path: the ~1100 `biome-ignore`
  suppressions say "tracked as hardening plan item H-01" instead, which stays
  true wherever the plan lives.
- `bench/README.md` — benchmark methodology.
- `CHANGELOG.md` — release history (large; grep it, don't read it whole).

**The docs are also the source for zveltio.com.** The website repository syncs a
selected subset at build time, driven by the `PAGES` manifest in its
`scripts/sync-docs.mjs`. Before moving or renaming anything under `docs/`, grep
the tree for the path — several documents are cited from source comments and
from runtime error messages, and one is parsed by a unit test.
