<!--
  README — canonical source of truth for Zveltio positioning.
  The frontpage at https://zveltio.com (zveltio-website/src/routes/+page.svelte)
  mirrors this narrative with a rich Svelte layout. Both files share the same
  positioning, hero copy, comparison data, and call-to-action text — when
  you edit positioning here, mirror the same changes in the Svelte page.
  (No auto-sync — the rich layout would make a sync script brittle.)
-->

# Zveltio

> **The backend you host yourself and extend: your app's API, accounts, rules, files and realtime. With extensions, the software your business runs on.**

[![License: AGPL-3.0 + MIT SDKs](https://img.shields.io/badge/License-AGPL--3.0%20%2B%20MIT%20SDKs-blue.svg)](LICENSING.md)
[![Status: Beta](https://img.shields.io/badge/Status-Beta-blue)](https://github.com/zveltio-devs/zveltio/releases)
[![Bun](https://img.shields.io/badge/Bun-1.3+-red)](https://bun.sh)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.4+-blue)](https://www.typescriptlang.org/)
[![Postgres](https://img.shields.io/badge/Postgres-18-336791?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Built with Claude](https://img.shields.io/badge/Built%20with-Claude-D97757)](https://claude.com/claude-code)

The engine is headless and stays that way: collections with a dynamic schema, auth, row-level multi-tenancy, permissions, a REST/RPC API over your data, automation, realtime, storage, and an admin Studio to run it all. No opinion about how anything is presented — that is what extensions are for.

It is two things, and they are not equally far:

- **The core is a backend for your own app,** complete without a single extension. This is what we hold ourselves to first, [next to Supabase](docs/platform/coming-from-supabase.md), with [the numbers published](docs/platform/benchmarks.md) where we are slower too.
- **With extensions it is business software:** CRM, invoicing, accounting, payroll, inventory, POS, e-commerce, e-Factura. Each extension says how far it is: `preview`, `ready` or `proven`. **Today all of ours are `preview`:** they run, and none has yet been taken through its whole job by a person, which is what `ready` means. The [catalogue](docs/extensions/catalog.md) and the Marketplace show the level.

Modern TypeScript stack (Bun + Hono + Postgres). AI through an extension. Audit trail and GDPR export/erasure built in. Open source (AGPL-3.0 server, MIT SDKs).

> 🟢 **Beta** (current version in [`packages/engine/package.json`](packages/engine/package.json)) — extensions API + marketplace are API-stable. Engine internals + Studio still iterating. See [Beta caveats](#beta-caveats) for what's locked vs. still moving.

```bash
curl -fsSL https://get.zveltio.com/install.sh | bash
```

**[Deploy →](https://get.zveltio.com)** · **[Browse plugins →](https://zveltio.com/extensions)** · **[Build on Zveltio →](https://zveltio.com/intro)**

---

## Build any business app — self-hosted, modern, yours

The engine ships with everything every business application needs. Activate plugins for common domains, or build custom logic on top.

### What's in the engine core

| Capability | Details |
|---|---|
| **Dynamic Collections** | Schemaless tables created at runtime. No code-side migrations for routine schema changes. |
| **Auth + RBAC + RLS** | Better-Auth (sessions, OAuth, 2FA, passkeys) + Casbin role policies + Postgres row-level security. Tenant isolation is enforced in the database (FORCE RLS keyed on a per-transaction GUC); the per-user row rules configured under `/api/admin/rls` apply to reads, updates and deletes alike. |
| **Real-time** | WebSocket + Postgres LISTEN/NOTIFY. Live updates without polling. |
| **File storage** | Local filesystem by default, zero dependencies. Any S3-compatible backend optional (AWS, MinIO, R2, or the bundled SeaweedFS). |
| **Audit trail** | Every write logged (who, what, when, where). GDPR-ready right-to-erasure. |
| **Edge functions** | The engine runs them and administers them (`/api/edge-functions`, Studio **Developer → Edge Functions**, or files with `zveltio functions`). TypeScript for custom serverless logic, written by instance admins. Runs in a **separate process per invocation** by default, with a minimal environment (`NODE_ENV` only) so engine credentials are never visible to it, plus SSRF-filtered network access and a hard wall-clock kill. There is no in-process mode: the Worker runner was removed once measurement showed it could not be given a memory ceiling and was slower than a pre-spawned process. |
| **Automation flows** | Visual trigger → step builder with DLQ retry and idempotency. |
| **Webhooks** | HMAC-signed outbound webhooks on data changes. |
| **Multi-tenancy** | Isolated tenants with environment branching. |
| **Plugin system** | Engine extensions + Studio extensions, Ed25519-signed. Community extensions run out of process — in production on the extension runner, under a uid of their own — and their SQL is restricted to user tables and their own. |
| **Offline sync** | CRDT-based local-first storage in the SDK (Electric SQL provider optional). |

AI (OpenAI, Anthropic, Ollama, Azure; semantic search via pgvector, text-to-SQL, schema generation) is the `ai` extension, not the core.

### The Studio (admin UI)

A SvelteKit 5 admin panel ships in the same package. Visual collections editor, permissions matrix, query playground, audit log viewer, AI assistant, marketplace browser, dashboard with sparklines + trend deltas. Open `/admin` after install.

Don't like Svelte? The engine exposes everything via REST + WebSocket — bring your own React, Vue, or HTMX admin. The engine is framework-agnostic.

---

## What it is for

### 1. The backend of your app

A site, a mobile app or a product for a trade: legal, property, clinics, farms, schools. Collections, accounts, row rules, files, realtime, functions and an admin panel are configuration; you write what is particular to you. Start with the [quick start](docs/platform/quick-start.md). The people who will use it have [guides of their own](docs/guides/README.md).

### 2. Internal tools

Portals for staff and for clients, approval chains, document flows, on hardware you own, with no vendor reading your data.

### 3. In place of the software you rent

Where the extensions are going. Look at an extension's level before you move real work onto it.

| What you might be paying for | Zveltio extension |
|---|---|
| Hosted CRM | `crm` — deals on a board of stages, activities with a calendar, contacts, on the partners of `masterdata` |
| Hosted mail client | `communications/mail` — IMAP/SMTP client with AI compose |
| Hosted automation / integration platform | engine `/api/flows` — visual automation with DLQ + retry (built-in) |
| Cloud point of sale | `operations/pos` — point of sale + inventory + procurement |
| Work-management approvals | `workflow/approvals` — multi-step approval chains, SLA tracking |
| Document template tools | `content/document-templates` — HTML/PDF template engine |
| Headless CMS / site builder | `content/pages` — block-based pages and sites with headless API |
| Hosted AI assistants | `ai` — multi-provider, native to your data |

No per-seat fees: what you pay for is the hardware you run it on.

---

## How extensions work

Zveltio extensions are **plugins**, not forks. Two types ship together:

### Engine extensions
- Packages that declare collections (the engine creates and owns them), actions and jobs for business logic, the few routes a non-Zveltio caller needs, and pages as views every front end draws. They carry no authorization logic: the engine's rules decide. See [docs/extensions/authoring.md](docs/extensions/authoring.md).
- Signed with Ed25519 at publish time and **verified at install**: a missing or invalid signature fails the install, and an unsigned extension never runs. To trust an additional signer, add its key to `REGISTRY_PUBLIC_KEYS_JSON`; your own extensions are signed with a key on `OPERATOR_PUBLIC_KEYS_JSON`.
- Community-tier extensions are **review-gated, signed, and worker-isolated**: their code is never imported into the engine process — the worker loads it — and no SQL crosses from it: it reaches its collections through `host.collections`, which the engine answers under the caller's rules. In production the worker is the extension runner: a process under a uid of its own, with none of the engine's files, environment or database credentials and no network until the operator allows one; without a reachable runner, production refuses the extension rather than run it in the engine's process.

### Studio extensions
- Svelte 5 components packaged at publish time, copied into the Studio route tree on enable.
- Register slots, form-alter hooks, custom field types via typed SDK imports (`@zveltio/sdk/studio`).

### Installation model
- Engine downloads signed archives from the marketplace (registry verified by hardcoded pubkey).
- Studio rebuilds itself with the new pages — bulletproof against Svelte runtime fragmentation (we tried dynamic component loading; it broke. Postmortem in `git log alpha.71..alpha.74`).
- Both engine routes and Studio pages appear without engine restart for the API layer.

Build your own: `zveltio extension create <name>` scaffolds. `zveltio extension publish` signs + uploads. Full guide: [docs/extensions/developer-guide.md](docs/extensions/developer-guide.md).

---

## What you can install today

59 first-party extensions, organized by domain, all at `preview` today. Browse the full catalog at `/admin/marketplace` after install, or read [docs/extensions/catalog.md](docs/extensions/catalog.md).

Some capabilities are the engine itself rather than an extension — collections,
storage, webhooks, realtime, audit, notifications, automation flows, backup,
saved queries, tenants — so they are not in that 59.
See [What is not an extension](docs/extensions/overview.md#what-is-not-an-extension).

**Data & Content** · `content/pages` (block-based pages and sites, including authenticated portals) · `content/documents` · `content/document-templates` · `content/media` · `content/drafts` · `content/pdf-viewer` · `forms` · `data/import` · `data/export`

**Customer & Business** · `crm` · `ecommerce/store` · `operations/pos` · `operations/inventory` · `operations/assets` · `operations/traceability` · `operations/fleet` · `operations/appointments` · `finance/invoicing` · `finance/purchases` · `finance/quotes` · `finance/expenses` · `finance/accounting` · `finance/banking` · `finance/subscriptions` · `billing`

**Workflow & Automation** · `workflow/approvals` · `workflow/checklists` · `projects/management` · `projects/helpdesk` _(automation `flows` live in engine core, not as a plugin)_

**Starter apps** · `templates/invoicing` · `templates/project` · `templates/helpdesk` · `templates/inventory` · `templates/ansvsa` (collections and a page, no code; they were the engine's built-in templates)

**Communications & HR** · `communications/mail` · `sms` · `hr/employees` · `hr/time-tracking` · `hr/leave` · `hr/payroll`

**Developer & Integrations** · `developer/api-docs` · `developer/byod` (run history and key maps of `zveltio adopt`, which copies an existing database into managed collections) · `integrations/api-connector` · `integrations/migrators` (HubSpot, Notion, Airtable)

**Intelligence** · `ai` (multi-provider) · `analytics/dashboard` (per-role home dashboards) · `analytics/quality`

**Auth & Compliance** · `auth/scim` · `compliance/gdpr` · `compliance/ro/efactura` · `compliance/ro/saft` · `compliance/ro/handover` · `compliance/ro/etransport` · `compliance/ro/procurement` · `compliance/ro/documents`

**Infrastructure** · `storage/cloud` · `geospatial/postgis` · `i18n/translations`

Country-specific compliance currently ships **Romanian** packs (e-Factura, SAF-T, e-Transport ANAF). The architecture supports building equivalents for any market — US Sales Tax, UK MTD, German Elster, Italian SDI, French CFI. PRs welcome.

---

## Strengths and trade-offs

**Where Zveltio is strong**

- **Yours to run.** Open source and self-hosted: it runs on your hardware and the data never leaves it. No per-seat fees, no cloud account required.
- **Isolation in the database.** Tenant isolation is FORCE row-level security in PostgreSQL, keyed on a per-transaction setting — not an application filter. Hierarchical tenants: a parent can read its subtree and write only its own node.
- **Backend and business stack on the same data.** The headless engine and the business extensions (CRM, invoicing, accounting, payroll, POS, e-commerce) share one database, one permission model and one audit trail.
- **Schema changes on live tables.** A column is added in place, as a catalog change, so writes block for milliseconds (a volatile default rewrites the table); a schema change is a file in git, applied with `zveltio schema apply` after `zveltio schema diff` shows its steps.
- **Extensions are signed and fenced.** Ed25519 signatures verified at install; community code runs in a worker whose SQL is limited to user tables and its own, under a database role with no access to auth tables — a guard-rail in the engine process, opt-in in production, not a sandbox. Admin pages are declarative JSON, so no third-party JavaScript reaches the admin.
- **Compliance built in.** Audit trail on every write, GDPR export and erasure, per-field encryption, and Romanian fiscal packs (e-Factura, SAF-T, e-Transport).

**Where it is not there yet**

- **Beta.** The extension API and marketplace flow are stable; engine internals and the Studio still move. No SOC 2 or ISO 27001 certification.
- **The extensions.** They are `preview`: not yet taken through their whole job by a person. The core comes first, then each one in turn.
- **Requests a second.** On one machine Supabase answers a single request 1.3 to 3.3 times faster; Zveltio takes a fraction of the memory. [Measured](docs/platform/benchmarks.md#next-to-supabase-2026-12-27).
- **Small ecosystem.** 59 first-party extensions; third-party submissions are reviewed by hand and the community is small.

---

## Who's it for

✅ **Software agencies** building custom apps for clients — skip the auth, admin, permissions and audit plumbing, and hand clients software they own.

✅ **Companies with someone technical** who want their own tools on their own server, and can judge an extension by its level.

✅ **Vertical SaaS founders** — legal-tech, real-estate, healthcare, ag-tech, education-LMS. Don't rewrite auth.

✅ **Enterprises and public sector** with data-sovereignty requirements — data stays on your hardware.

✅ **Startups** that need a full business stack without a subscription per tool.

❌ **Not for**: a blog or brochure site, or a single-purpose CRUD app — both need far less than this.

---

## Tech stack

No hidden dependencies. No surprises.

| Layer | Technology | Why |
|---|---|---|
| Runtime | [Bun](https://bun.sh) 1.3+ | TypeScript-native, fast startup, batteries included |
| Web framework | [Hono](https://hono.dev) 4.4+ | Edge-friendly, typed RPC, ultra-low overhead |
| Database | [PostgreSQL](https://www.postgresql.org/) 18 with pgvector | Full RDBMS + AI vector search, no NoSQL chaos |
| Query builder | [Kysely](https://kysely.dev) 0.27+ | Type-safe SQL, no ORM tax |
| Connection pool | [PgDog](https://github.com/pgdogdev/pgdog) | Multi-threaded, scram-sha-256 native |
| Cache & realtime | [Valkey](https://valkey.io) 8+ | **Required.** Redis-compatible, fully open. Permission invalidation travels through it, so an engine without one serves revoked grants on every replica but the one that revoked them — the engine refuses to start in production without `VALKEY_URL`. Every install path provisions it. |
| Auth | [Better-Auth](https://better-auth.com) 1.6+ | Sessions, OAuth, passkeys, 2FA, magic links |
| Authorization | [Casbin](https://casbin.org) 5.30+ | RBAC + ABAC policy engine |
| File storage | Local filesystem (default) · optional S3-compatible backend, e.g. [SeaweedFS](https://github.com/seaweedfs/seaweedfs) 4.59 | `STORAGE_DRIVER=local` needs nothing installed; `s3` talks to any S3 API |
| Admin UI | [SvelteKit](https://kit.svelte.dev) 2 + Svelte 5 runes | Modern reactive, small bundles |
| Job queue | [pg-boss](https://github.com/timgit/pg-boss) 12 | Postgres-native, no separate Redis queue |
| Migration safety | [squawk](https://squawkhq.com) lint | CI-time DDL safety analysis |
| Observability | [OpenTelemetry](https://opentelemetry.io) | Industry-standard tracing |
| i18n | one JSON file per language, `packages/ui/src/messages.svelte.ts` | 9 languages; a person's browser loads only theirs |
| Charts | [Layerchart](https://layerchart.com) | Svelte 5 first, D3-powered |

---

## Getting started

### Quick install (recommended)

```bash
curl -fsSL https://get.zveltio.com/install.sh | bash
```

Interactive installer — picks Docker or native, configures `.env`, runs migrations, creates god user.

### On your machine, to try it or build against it

```bash
bunx @zveltio/cli local
```

It needs Docker. It starts everything, makes an administrator, applies `./schema` and `./seed` when they are there, and
prints how to sign in ([`zveltio local`](docs/engine/cli.md#zveltio-local)).

From there to a page of your own, with accounts, takes ten minutes: **[quick start](docs/platform/quick-start.md)**. If you know Supabase,
see [what is called what](docs/platform/coming-from-supabase.md).

### Docker, on a server

```bash
# Release assets live on GitHub; get.zveltio.com only says which version is current.
V=$(curl -fsSL https://get.zveltio.com/latest.json | grep -o '"version": *"[^"]*"' | cut -d'"' -f4)
BASE=https://github.com/zveltio-devs/zveltio/releases/download/v$V
curl -fsSL $BASE/docker-compose.yml -o docker-compose.yml
curl -fsSL $BASE/env.example -o .env
# Edit .env (POSTGRES_PASSWORD, VALKEY_PASSWORD, BETTER_AUTH_SECRET, BETTER_AUTH_URL, S3_SECRET_KEY)
docker compose up -d
```

Engine: `http://localhost:3000`. Studio: `http://localhost:3000/admin`.

### Native binary

```bash
# Release assets live on GitHub; get.zveltio.com only says which version is current.
V=$(curl -fsSL https://get.zveltio.com/latest.json | grep -o '"version": *"[^"]*"' | cut -d'"' -f4)
BASE=https://github.com/zveltio-devs/zveltio/releases/download/v$V
curl -fsSL $BASE/zveltio-linux-x64 -o zveltio
chmod +x zveltio && ./zveltio start
```

Five binaries available: `linux-x64`, `linux-x64-baseline` (older CPUs), `linux-arm64`, `macos-x64`, `macos-arm64`.

### Develop & contribute

```bash
git clone https://github.com/zveltio-devs/zveltio.git
cd zveltio
bun install
# Write .env and start Postgres and Valkey: docs/platform/development.md, "Environment"
bun run dev                                         # engine with hot reload, admin UI on :5173
```

The steps in full: [docs/platform/development.md](docs/platform/development.md#1-environment).
Building extensions: [docs/extensions/developer-guide.md](docs/extensions/developer-guide.md).

### Supported platforms

| Purpose | Supported |
|---|---|
| **Deploy / run** | Linux (x64, x64-baseline, arm64), macOS (x64, arm64). No Windows binary is shipped. |
| **Develop & test** | Linux, macOS, WSL2. |
| **Native Windows** | Editing and most tooling work. Run the test suite under **WSL2**, not native Windows — Bun's package store uses symlinks that `bun test` cannot read natively (`EACCES`), so the suite reports spurious failures there. This is a Bun/Windows toolchain limitation, not a Zveltio bug. |

---

## Architecture

```
                  ┌────────────────────────────────────┐
                  │  REST / WebSocket API              │
                  └────────────────────────────────────┘
                                  ▲
                                  │ /api/*  /ext/<plugin>/*
                                  │
          ┌───────────────────────┴───────────────────────┐
          │   Engine binary (Bun + Hono)                  │
          │   • Auth + RBAC + RLS                         │
          │   • Collections + dynamic schema              │
          │   • Real-time bus + audit trail               │
          │   • AI providers + edge functions             │
          │   • Plugin runtime (signed, SQL-fenced)       │
          └───────────────┬───────────────────┬───────────┘
                          │                   │
                  ┌───────▼────────┐   ┌──────▼──────┐
                  │  Postgres 18   │   │  Valkey 8   │
                  │  + pgvector    │   │ cache+pubsub│
                  └────────────────┘   └─────────────┘

  Clients (any): ┌─────────┐ ┌──────────┐ ┌─────────┐ ┌────────────┐
                 │ Studio  │ │ Intranet │ │ Client  │ │ 3rd-party  │
                 │ (Svelte)│ │ (Svelte) │ │(Svelte) │ │  React/Vue │
                 └─────────┘ └──────────┘ └─────────┘ └────────────┘
```

**Engine** is framework-agnostic. We ship a Svelte 5 Studio for administration; portals for your users are sites in the `content/pages` extension, and you can replace either with a custom React, Vue or HTMX frontend over the REST and WebSocket API.

---

## Running more than one tenant

If you serve several tenants from one instance, read
**[docs/platform/multi-tenancy.md](docs/platform/multi-tenancy.md)** before you
do. One item there is not optional:

> The engine's database role must not be `SUPERUSER` or carry `BYPASSRLS`.

Postgres exempts superusers from row-level security, and the official Postgres
image makes `POSTGRES_USER` a superuser — so a default install starts in that
state. The engine mitigates it: every tenant-scoped transaction switches to a
plain `zveltio_rls` role, which the isolation policies do bind to, and the
engine warns at boot when it notices. Code that runs outside a request — a
migration, a background job — has no such transaction to inherit, which is why
the role still matters.

Do not fix it with a blanket `ALTER ROLE … NOSUPERUSER`; that breaks
`CREATE EXTENSION`. The document explains what to do instead.

## Beta caveats

Honest about where we are: still beta. The current version is in [`packages/engine/package.json`](packages/engine/package.json).

> **Why 3.x while still beta?** Early in the project a few npm packages were
> mis-published at `2.0.x` (those version numbers can never be reused). The
> line was realigned to `3.0.0` so `npm i @zveltio/*` resolves to real code
> with no collision. "beta" is the platform maturity, independent of the
> now-3.x number. See the CHANGELOG `[3.0.0-beta.1]` entry.

**What's API-stable in beta (will NOT break between beta.x and v1.0):**
- Extension manifest v2 (`engine.bundled`, `engine.isolation`,
  `integrity.engineSha256`, `bundlePeers`)
- `ZveltioExtension` SDK interface + `@zveltio/sdk/extension` types
- `@zveltio/sdk/build` plugin config (custom build pipelines)
- Marketplace publish flow + review queue endpoints
- Worker isolation contract (credential-free worker environment, no SQL across the boundary, ping/pong heartbeat, crash respawn) — a guard-rail inside the engine process, not a sandbox

**What may still move in beta.x:**
- Engine internal helpers not exported via SDK
- Studio admin UI layout + components
- Beta releases may introduce schema migrations (run via `zveltio start` auto-migrate)

✅ **Stable enough for**: production self-hosted deploys, agency-built apps, internal tools, vertical SaaS, custom platforms with engineering ownership.

⚠️ **Not yet for**: business-critical paths in regulated industries (no SOC2 / ISO 27001 yet — those are post-1.0), enterprise contracts requiring formal SLAs, headless multi-region at scale without operational maturity.

**Marketplace controlled launch**: community extension submissions are technically accepted, but every submission lands `pending` and stays there until an admin approves manually via `apps.zveltio.com/admin/marketplace/*` or the `zveltio admin marketplace` CLI. The review team and SLA are documented as operator decisions in [`docs/extensions/marketplace-policy.md`](docs/extensions/marketplace-policy.md) §9.

**Production stability**: the underlying stack (Postgres + Bun + Hono + Better-Auth + Casbin) is production-mature. Unit and integration suites run in CI on every commit.

**Alpha track EOL**: `1.0.0-alpha.*` is **closed** as of beta.1 (2026-05-31). Last alpha: **alpha.129**. We do not publish new alpha tags; releases stay on GitHub for audit only. **Install beta** (`get.zveltio.com`) or run `zveltio update` for the latest beta.

**Migration from alpha**: the `1.0.0-alpha.*` track is closed. If you ran any alpha.111+ release you'll auto-migrate cleanly; for older alpha-track installs the migration is one-way.

**v1.0 target**: the extension platform is ✅ done at beta.1; the remaining v1.0 work is product rather than engineering — benchmarks, demo.zveltio.com, case studies.

---

## License

The engine, Studio and client app are AGPL-3.0-only ([LICENSE](LICENSE)); the SDKs (including the extension API), the CLI and the UI kit are MIT. Your applications and extensions stay yours, under any licence; a change to the engine you offer over a network is shared under the AGPL. A commercial licence is available for those who cannot accept the AGPL. Details, the extension exception and the FAQ: [LICENSING.md](LICENSING.md). No per-seat fees, no source-available bait-and-switch.

If you build something on Zveltio that helps your business, the only thing we ask is a star ⭐ on this repo and — if you can spare it — a write-up so others know it's viable.

---

## The platform behind your business. Build it. Plug it in. Own it forever.

Zveltio is created and owned by Liviu Marian Iordache, supported by [DaRe IT Systems S.R.L.](https://dareit.ro) — based in Romania, open to the world.

Built with [Claude](https://claude.com/claude-code).

**[Read the docs →](https://zveltio.com/intro)** · **[Join the community →](https://github.com/zveltio-devs/zveltio/discussions)** · **[Report an issue →](https://github.com/zveltio-devs/zveltio/issues)**
