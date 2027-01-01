# ⚙️ Zveltio Configuration

Complete reference for all environment variables used by the Zveltio engine.

---

## Table of Contents

- [Required Variables](#required-variables)
- [Profile](#profile)
- [Database](#database)
- [Authentication](#authentication)
- [Storage (S3/MinIO)](#storage-s3minio)
- [Cache (Valkey/Redis)](#cache-valkeyredis)
- [AI Providers](#ai-providers)
- [OAuth Providers](#oauth-providers)
- [Extensions](#extensions)
- [Multi-Tenancy](#multi-tenancy)
- [Escape hatches](#escape-hatches)
- [Server paths and limits](#server-paths-and-limits)
- [Connection pool](#connection-pool)
- [Extensions, registry and diagnostics](#extensions-registry-and-diagnostics)
- [Observability](#observability)
- [Example .env files](#example-env-files)

---

## Required Variables

These must be set for the engine to start. The engine checks them at boot, before
anything else, and refuses to start naming every one left unset (`REQUIRED_VARIABLES`
in `lib/startup-guards.ts`; the generated list is in the
[environment reference](environment-reference.md#required)).

| Variable | Description | Example |
|----------|-------------|---------|
| `DATABASE_URL` | PostgreSQL connection string | `postgresql://user:pass@localhost:5432/zveltio` |
| `BETTER_AUTH_SECRET` | Secret key for session signing (min 32 chars). Or set `BETTER_AUTH_SECRETS` instead | the output of `openssl rand -hex 32` |
| `BETTER_AUTH_URL` | Production only. Public URL of the engine (OAuth redirects, links in mail, passkey origin) | `https://api.yourapp.com` |
| `VALKEY_URL` | Production only. Valkey or Redis URL; one instance may set `ZVELTIO_SINGLE_INSTANCE=1` instead ([below](#cache-valkeyredis)) | `redis://:pw@cache:6379` |

Production is any `NODE_ENV` other than `development` or `test`.

The full list of variables the engine reads, with class and default, is the generated [environment reference](environment-reference.md).

### Secrets from files (`<NAME>_FILE`)

Every credential below can come from a file instead of the environment. Set
`<NAME>_FILE` to the file's path, for example `DATABASE_URL_FILE=/run/secrets/db`
with Docker or Kubernetes secrets. One trailing newline is dropped.

Prefer it in production. A value passed as a variable stays readable in the
process environment (`/proc/self/environ`) for the life of the process, to
anything running in it, and removing it from `process.env` does not change that.
A value read from a file never gets there.

`APNS_KEY`, `APPLE_CLIENT_SECRET`, `BACKUP_DB_PASSWORD`,
`BETTER_AUTH_SECRET`, `BETTER_AUTH_SECRETS`, `DATABASE_PASSWORD`, `DATABASE_URL`, `DISCORD_CLIENT_SECRET`,
`ELECTRIC_SECRET`, `FCM_SERVICE_ACCOUNT`, `FIELD_ENCRYPTION_KEY`, `FIELD_ENCRYPTION_KEYS`,
`GITHUB_CLIENT_SECRET`, `GOOGLE_CLIENT_SECRET`, `MAIL_ENCRYPTION_KEY`, `MAIL_ENCRYPTION_KEYS`,
`METRICS_TOKEN`, `MICROSOFT_CLIENT_SECRET`, `NATIVE_DATABASE_URL`,
`RECOVERY_TOKEN`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `AUDIT_ANCHOR_S3_ACCESS_KEY`, `AUDIT_ANCHOR_S3_SECRET_KEY`, `TWITTER_CLIENT_SECRET`,
`VALKEY_URL`, `VAPID_PRIVATE_KEY`, `ZVELTIO_REGISTRY_DOWNLOAD_TOKEN`.

Setting both `<NAME>` and `<NAME>_FILE`, or naming a missing or empty file, stops
the engine at boot with the variable's name.

---

## Profile

`ZVELTIO_PROFILE` names the security posture (ADR 0068). It is read from the
environment only; the Console never changes it.

| Profile | What it is |
|---------|------------|
| `development` | The non-production engine: what `NODE_ENV=development` or `test` already does. |
| `standard` | The production engine. Every [escape hatch](#escape-hatches) stays available, with its boot warning. |
| `locked` | Production with nothing switched off. The engine refuses to start while any escape hatch is on, naming every one at once; `ZVELTIO_SINGLE_INSTANCE` (a topology) is allowed. Extensions are read-only: every marketplace mutation — install, update, enable, disable, uninstall, configuration, runtime, capability and egress approvals, a firm's activate and deactivate — answers `403` with `code: "profile_locked"`, and no default extension is auto-activated at boot. To change extensions, start under `standard`, change them, and start under `locked` again. |

Unset, it follows `NODE_ENV`: `development` when `NODE_ENV` is `development` or
`test`, `standard` otherwise. Any other value stops the boot, and so does a
profile that disagrees with `NODE_ENV` — `development` on a production
`NODE_ENV` (unset included), `standard` or `locked` with `NODE_ENV=development`
or `test`. `NODE_ENV` stays the one production switch, so a production install
sets only the profile name, and a development install only `NODE_ENV`. The
engine logs the profile once at boot (`Profile: standard`).

A `locked` install cannot use `RECOVERY_TOKEN`: recovery starts by switching to
`standard`, which needs the host.

---

## Database

| Variable | Default | Description |
|----------|---------|-------------|
| `DATABASE_URL` | — | **Required.** Full PostgreSQL connection string. A password with special characters is percent-encoded |
| `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_NAME`, `DATABASE_USER`, `DATABASE_PASSWORD` | from `DATABASE_URL` | Backups only: where `pg_dump` connects. The engine itself reads `DATABASE_URL` |
| `DATABASE_HOST_DIRECT`, `DATABASE_PORT_DIRECT` | — | Backups only: Postgres itself, when `DATABASE_URL` names a pooler. They win over the row above |
| `DB_POOL_MAX` | `40` | **Ceiling on concurrent in-flight requests**, not a throughput knob — the tenant transaction pins one pooled connection per request. Must satisfy `DB_POOL_MAX × engine instances ≤ pooler pool size ≤ max_connections − 10`. The engine prints the arithmetic at boot. The whole budget is held, not just reserved: with the `bun` driver the first query opens all `DB_POOL_MAX` connections (`Bun.SQL` has no minimum or lazy option; measured on Bun 1.3.14, also after an idle close), and `pg` opens them on demand. Verify a change with `scripts/bench-concurrency.ts`. Never below 2 (a smaller value is raised to it): a boot migration or extension install holds its lock on one connection while its work runs on another. One worker-isolated extension serves at most a quarter of it at once; past that its calls answer 503 `extension.busy` (ADR 0056). | Unset, the engine asks the server for `max_connections` at boot and derives a size; this number is the fallback when it cannot ask or `DB_POOL_AUTOSIZE=0`. |
| `ZVELTIO_INSTANCES` | `1` | How many engine instances share this database. The one number autosizing cannot derive — every replica sizing to "what fits" collectively exhausts the server, under exactly the load that started the extra replicas. |
| `DB_POOL_SHARE` | `0.5` | Fraction of the server's usable connections this deployment may take. The database is rarely the engine's alone: migrations, backups, a psql session, another application. |
| `DB_POOL_AUTOSIZE` | `1` | `0` keeps the flat default instead of asking the server. |
| `DB_IDLE_TIMEOUT_MS` | `300000` | Idle connection timeout (ms) |
| `TEST_DATABASE_URL` | — | Separate DB for integration tests |

### Connection string format

```
postgresql://USER:PASSWORD@HOST:PORT/DATABASE?sslmode=require
```

`sslmode=require` or `verify-full` encrypts the connection; without `sslmode` it is plain text ([security.md](security.md#connection-security)).

When `DATABASE_URL` names a pooler, name Postgres itself for the backups:

```env
DATABASE_URL=postgresql://user:pass@pgdog:6432/zveltio
DATABASE_HOST_DIRECT=postgres
DATABASE_PORT_DIRECT=5432
```

---

## Authentication

| Variable | Default | Description |
|----------|---------|-------------|
| `BETTER_AUTH_SECRET` | — | **Required** unless `BETTER_AUTH_SECRETS` is set. Session signing secret. In production the engine does not start with one shorter than 32 characters. Beside `BETTER_AUTH_SECRETS` it is only the key that decrypts values written before the list |
| `BETTER_AUTH_SECRETS` | — | Versioned secrets for rotation, Better Auth's format `<version>:<secret>,<version>:<secret>`. The **first** entry is current: everything is signed and encrypted with it; older entries only decrypt what they wrote. A malformed list stops the engine at boot. Do not leave an `AUTH_SECRET` in the environment: with the list set and `BETTER_AUTH_SECRET` absent, the Better Auth library also tries that name as the old key that only decrypts. The engine itself never reads it. See [Rotating the auth secret](security.md#rotating-better_auth_secret) |
| `BETTER_AUTH_URL` | — | **Required.** Public engine URL for OAuth callbacks |

Generate a secure secret:

```bash
openssl rand -base64 32
```

---

## Server

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | HTTP server port |
| `HOST` | `0.0.0.0` | HTTP server bind address |
| `CORS_ORIGINS` | — (no other origin) | Comma-separated origins that may call the engine from a browser |
| `SITE_URL` | the `site_url` setting, else `BETTER_AUTH_URL` | The address that serves the App: invitation links start with it |
| `ZVELTIO_SCHEMA_DIR` | — | Dev only (read only under `NODE_ENV=development` or `test`; unset is production): every schema change made through the engine rewrites this directory as `zveltio schema pull` would, and a rename, type change or drop also writes its `migrations/<id>.json`. See [rfc-schema-as-code.md](../engine/rfc-schema-as-code.md) §7. |
| `ZVELTIO_MAP_TILES` | OpenStreetMap (`https://tile.openstreetmap.org/{z}/{x}/{y}.png`) | The tile server every map in Studio and the client draws from, served to them as `map_tiles` in `GET /api/settings/public`. An `https://` URL template with `{z}`, `{x}` and `{y}` (optional `{s}`, `{r}`); anything else refuses boot. Each tile request carries the viewer's IP address to that host: set your own server to keep it, or `off` to load no tiles at all (a map view then shows its list of places only). |
| `ZVELTIO_MAP_ATTRIBUTION` | `© OpenStreetMap contributors` when `ZVELTIO_MAP_TILES` is unset, else empty | The attribution text shown on the map, as text (front ends escape it). Your tile provider's terms usually require one. |
| `ZVELTIO_ROLE` | `all` | What this process does: `all` (everything, as a single engine always has), `api` (serves HTTP and enqueues jobs; consumes no job and runs no scheduler) or `worker` (consumes jobs and runs the schedulers; HTTP answers only `/health` and `/api/health/*` probes on `PORT`). Any other value refuses boot. `/health` reports the role. See [horizontal-scaling.md](horizontal-scaling.md#splitting-api-and-worker-zveltio_role). |

```env
CORS_ORIGINS=https://app.yourapp.com,https://admin.yourapp.com
SITE_URL=https://yourapp.com
```

---

## Storage

Zveltio ships two storage drivers. **`local` is the default** — a zero-dependency
filesystem driver, so a single-node self-hosted install needs no object store at
all. Switch to **`s3`** (SeaweedFS / AWS S3 / Cloudflare R2 / any S3-compatible
endpoint) when you want shared/off-host storage or horizontal scaling.

| Variable | Default | Description |
|----------|---------|-------------|
| `STORAGE_DRIVER` | auto | `local` or `s3`. Unset → `s3` when `S3_ENDPOINT` is set, else `local`. |
| `STORAGE_LOCAL_DIR` | `<cwd>/storage` | local driver: where uploaded files live (writable + persistent). Installers set this explicitly. |
| `S3_ENDPOINT` | — | s3 driver: S3-compatible endpoint URL (also auto-selects s3 when set) |
| `S3_ACCESS_KEY` | — | Access key ID |
| `S3_SECRET_KEY` | — | Secret access key |
| `S3_BUCKET` | `zveltio` | Bucket name |
| `S3_REGION` | `us-east-1` | Region (any value for non-AWS) |
| `S3_PUBLIC_URL` | — | Base URL for **public** objects only (`public/`, `media/` keys). Private objects are always served by presigned URL. When `S3_ENDPOINT` is reached only by the server or its containers (`localhost`, `127.*`, a name without a dot such as `http://storage:8333`, or one that ends in `.svc`, `.local` or `.internal`), the engine serves the files itself, at `/files`, and this one matters only if it names another host. |
| `BACKUP_DIR` | `.backups` in the local storage directory | Directory of the backup files. Point it at another disk if you can; it must survive a restart |
| `AUDIT_ANCHOR_TARGET` | — (no anchor) | Where each audit chain's head is anchored outside the database, at boot and hourly, one new file per write (ADR 0060 decision 5): an absolute directory that must already exist (never created: an absent one is an unmounted target), or `s3://<bucket>/<prefix>` (write-once needs the bucket's object lock) with `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY` and `S3_SECRET_KEY` read from the environment, never from the Studio's storage settings. `GET /api/admin/audit/verify` compares the chains with every anchor in the target, so an added newer anchor cannot hide a cut; to re-baseline (after an incident or a database restore), point it at a new, empty prefix or directory. Point it at storage the database host cannot rewrite, one directory or prefix per instance: two instances sharing one read each other's anchors and verify fails on both. See [security-model.md](security-model.md#audit-trail-adr-0060). |
| `AUDIT_ANCHOR_S3_ACCESS_KEY` / `AUDIT_ANCHOR_S3_SECRET_KEY` | — (use `S3_ACCESS_KEY` / `S3_SECRET_KEY`) | The anchor bucket's own credentials, set together. Give them to an account that may list, read and write under the anchor prefix but never delete, so whoever holds the files store's keys cannot delete anchors. Not write-only: each write and each verify lists and reads every anchor first, and a write-only account writes nothing (verify answers `error`). |

### local driver (default)

```env
STORAGE_DRIVER=local
STORAGE_LOCAL_DIR=/opt/zveltio/storage   # or leave unset for <cwd>/storage
```

At boot the engine probes this directory and warns loudly if it is not writable
(uploads would otherwise fail with a 502). Grant the service user write access,
point `STORAGE_LOCAL_DIR` at a writable path, or switch to `s3`.

A whole file that the engine passes on from a store on the same server goes out without a `Content-Length`: Bun,
the runtime, sends a stream in chunks and drops the header (checked up to Bun 1.5.0). The bytes are the same, but a
browser shows no progress for such a download. A part of a file (`Range`) says the whole size in `Content-Range`, and
a file on the engine's own disk has its length.

### SeaweedFS / S3-compatible example

```env
STORAGE_DRIVER=s3
S3_ENDPOINT=http://seaweedfs:8333
S3_ACCESS_KEY=zveltio
S3_SECRET_KEY=change-me
S3_BUCKET=zveltio
S3_REGION=us-east-1
S3_PUBLIC_URL=http://localhost:8333/zveltio
```

### AWS S3 example

```env
S3_ENDPOINT=https://s3.amazonaws.com
S3_ACCESS_KEY=AKIAIOSFODNN7EXAMPLE
S3_SECRET_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY
S3_BUCKET=my-zveltio-bucket
S3_REGION=eu-west-1
S3_PUBLIC_URL=https://my-zveltio-bucket.s3.eu-west-1.amazonaws.com
```

### Private by default — bucket policy

Objects are private on every driver. Only keys under `public/` (uploads sent
with `public=true`) and `media/` (display assets) get a bare public URL; every
other key — `uploads/…`, `backups/…` — is reachable only through a time-limited
presigned URL (`GET /api/storage/:id/signed-url`).

The engine cannot enforce that on S3: the **bucket policy** does. Allow anonymous
read on the two public prefixes and nothing else. If the whole bucket is
public-read, anyone can strip the `X-Amz-*` query off a presigned link and keep
the file forever. *Settings → Storage → Test connection* fails on such a bucket.

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": "*",
    "Action": "s3:GetObject",
    "Resource": ["arn:aws:s3:::my-zveltio-bucket/public/*",
                 "arn:aws:s3:::my-zveltio-bucket/media/*"]
  }]
}
```

Objects stored before this rule keep their stored key (the key in
`zv_media_files.storage_path` is authoritative; nothing is moved). A legacy
private file under `uploads/…` stays readable through its presigned URL; a bare
URL handed out for it earlier stops working once the bucket is restricted, which
is the point.

---

## Cache (Valkey/Redis)

| Variable | Default | Description |
|----------|---------|-------------|
| `VALKEY_URL` | `redis://localhost:6379` | **Required in production.** Valkey or Redis connection URL. The engine refuses to start without it — see the note below. |
| `ZVELTIO_SINGLE_INSTANCE` | — | `1` runs production without Valkey, on one serving instance: the newest instance serves and older ones answer 503. Ignored when `VALKEY_URL` is set. See the note below. |

> Zveltio uses `ioredis` which is fully compatible with both Valkey and Redis.

> **Required, not recommended.** Every shipped install path provisions Valkey:
> `docker-compose.yml` will not start the engine until the cache is healthy, and
> both installers fall back apt → prebuilt binary → build from source rather than
> skip it. The engine refuses to start in production when `VALKEY_URL` is unset.
>
> The reason is correctness, not latency: permission invalidation is published
> through the cache, so without one a revoked grant reaches only the replica that
> revoked it. To run exactly one instance without Valkey, set
> `ZVELTIO_SINGLE_INSTANCE=1`: caches and rate limits stay in memory, which is
> correct on one process. Each instance writes a heartbeat to `zv_instances`
> every 10 seconds, and the newest one serves. An older instance that sees a
> newer one keeps serving for 15 seconds (the load balancer's switch), then
> answers 503 to everything except `/api/health` and closes its realtime
> connections. It stays up rather than exit, so an orchestrator does not
> restart it into the newest. `ZVELTIO_ALLOW_NO_CACHE=1`, the older hatch, is
> no longer read.

```env
VALKEY_URL=redis://valkey:6379
# With auth:
VALKEY_URL=redis://:password@valkey:6379
# With TLS:
VALKEY_URL=rediss://valkey:6380
```

---

## AI Providers

AI is the opt-in `ai` extension (ADR 0027); the engine holds no AI settings.
Providers are rows of its `ai_providers` collection, managed from the admin UI
or the data API. The API key is a `secret` field, encrypted under
`FIELD_ENCRYPTION_KEY` and readable only by the extension's job, and the model's
host must be bound to the extension's `provider` egress slot.

> **Changed.** `AI_KEY_ENCRYPTION_KEY` is no longer read: the engine's `ai`
> keyring is gone with ai 1.x. `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
> `OLLAMA_URL` and the other provider variables were dropped before that.

---

## OAuth Providers

| Variable | Description |
|----------|-------------|
| `GOOGLE_CLIENT_ID` | Google OAuth app client ID |
| `GOOGLE_CLIENT_SECRET` | Google OAuth app client secret |
| `GITHUB_CLIENT_ID` | GitHub OAuth app client ID |
| `GITHUB_CLIENT_SECRET` | GitHub OAuth app client secret |
| `MICROSOFT_CLIENT_ID` | Microsoft Entra app client ID |
| `MICROSOFT_CLIENT_SECRET` | Microsoft Entra app client secret |
| `MICROSOFT_TENANT_ID` | Microsoft Entra tenant ID (`common` for multi-tenant) |

OAuth callback URL pattern: `{BETTER_AUTH_URL}/api/auth/callback/{provider}`

| Variable | Default | Description |
|----------|---------|-------------|
| `ZVELTIO_SSO_ENABLED` | — | `1` or `true` turns on SAML and OIDC single sign-on (ADR 0064), read at boot. Providers are per tenant, managed at `/api/admin/sso-providers`; see [Single sign-on](../engine/authentication.md#single-sign-on-saml-and-oidc). With it on, better-auth's single-use verification values are kept in the database as well as Valkey (the SAML replay check reserves assertion IDs there). An identity provider on a private address must be listed in `CORS_ORIGINS`. |

```env
GOOGLE_CLIENT_ID=123456789-abc.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=GOCSPX-...
GITHUB_CLIENT_ID=Iv1.abc123
GITHUB_CLIENT_SECRET=abc123...
```

---

## Extensions

| Variable | Default | Description |
|----------|---------|-------------|
| `ZVELTIO_EXTENSIONS` | — | Comma-separated list of extensions to load |
| `EXTENSIONS_DIR` | *(see resolution order)* | Directory containing extension packages on disk |
| `ZVELTIO_EXTENSIONS_PATH` | — | Optional **additional** directory scanned for extra extensions (CI) |

### `EXTENSIONS_DIR` resolution

When unset, the engine picks the first path that exists:

1. `./extensions/` relative to the process CWD
2. `../zveltio-extensions` sibling of the monorepo (local dev)
3. `./extensions/` as the install target

Set explicitly in production and recommended for monorepo contributors:

```env
EXTENSIONS_DIR=/opt/zveltio/extensions
# or, locally:
EXTENSIONS_DIR=/home/you/zveltio-extensions
```

> **Dev footgun:** `packages/engine/extensions/` is gitignored and holds
> marketplace install artifacts, not the source repo. Stale installs can lag
> behind `zveltio-extensions`. Prefer `EXTENSIONS_DIR` pointing at the clone.

**First boot needs the npm registry.** Extensions import `hono`, `zod`,
`kysely` and `@hono/zod-validator` by name, and the compiled binary does not
expose its own copies. At boot, if `<EXTENSIONS_DIR>/node_modules/hono` is
missing, the engine creates `EXTENSIONS_DIR` if needed, writes a
`package.json` there with the engine's own version ranges, and runs
`bun install`; without `bun` on the `PATH`, or when it fails (the log says
which, with its last error line), it downloads the four tarballs from
`registry.npmjs.org` at the versions the engine was built against. A boot
that cannot do either logs `Core package install failed` and keeps running,
but an extension with engine routes then does not load. On an air-gapped host,
populate `<EXTENSIONS_DIR>/node_modules` beforehand (`bun install` in that
directory on a connected machine, then copy it). Worker-isolated extensions'
jobs need nothing downloaded, but a kernel with Landlock: see
`ZVELTIO_JOB_RUNNER_CONCURRENCY`.

### Format

```env
ZVELTIO_EXTENSIONS=ai,compliance/ro/efactura,workflow/approvals
EXTENSIONS_DIR=/app/extensions
```

### Available extensions

> **Note:** Automation `flows` are **engine-core** (`/api/flows`), not an installable extension. No entry needed in `ZVELTIO_EXTENSIONS`.

| ID | Description |
|----|-------------|
| `ai` | Multi-provider AI: chat, embeddings, semantic search, schema generation, agentic workflows |
| `workflow/approvals` | Multi-step approval workflows |
| `workflow/checklists` | Reusable checklists attached to records |
| `content/page-builder` | Block-based CMS page editor |
| `geospatial/postgis` | Location history and map components; proximity and bbox search through the data API |
| `compliance/ro/efactura` | Romanian e-Factura (UBL 2.1 XML + ANAF submission) |
| `compliance/ro/documents` | Romanian documents: contracts, PV, NIR, dispozitii |
| `compliance/ro/procurement` | Romanian procurement: PO, supplier registry, budget |
| `compliance/ro/etransport` | Romanian e-Transport monitoring (ANAF) |
| `compliance/ro/handover` | The month for an outside accountant: registers, SAGA files, e-Factura documents |
| `compliance/ro/saft` | Romanian SAF-T D.394 XML audit files |

---

## Multi-Tenancy

| Variable | Default | Description |
|----------|---------|-------------|
| `ZVELTIO_TENANT_ID` | — | Tenant id requests fall back to when no header or subdomain names one (single-tenant mode). Must be the `id` of an existing `zv_tenants` row: the engine refuses to boot otherwise — create the tenant first, or unset the variable to serve the default tenant. A suspended tenant named here answers 403 like any other. (`ZVELTIO_TENANT_NAME` is no longer read: the name is the row's.) |
| `BACKUP_DB_USER` | unset | Role `pg_dump` connects as. **Required on a hardened install**: the engine's own role is bound by `FORCE ROW LEVEL SECURITY`, so `pg_dump` as the engine fails on a virgin database. Create a role with `BYPASSRLS`, used for nothing else — see [DISASTER-RECOVERY.md](disaster-recovery.md). Unset falls back to the engine's own credentials. |
| `BACKUP_DB_PASSWORD` | unset | Password for `BACKUP_DB_USER`. Only read when that is set. |
| `PGSSLROOTCERT` | the system's authorities | File of the certificate issuer a backup checks the database server against when `DATABASE_URL` says `sslmode=verify-full`. |
| `ZVELTIO_FAIL_CLOSED_TENANT` | unset (closed) | A query with no tenant context sees **no rows** and may write none — the default since migration 123 (DR-03), held by the database itself, so it also binds a connection the engine never configured. `=0` is the opt-out: boot stores `zveltio.fail_closed_tenant = 'off'` on the database (ALTER DATABASE, as the database owner) and such a query sees and writes the **default tenant** again; the engine warns at every boot while it is set. Removing it resets the stored value; a stored `'off'` the engine cannot reset refuses the boot. Any value but `0` is closed. The boot then reads what a fresh connection gets; a startup option (`options=-c zveltio.fail_closed_tenant=…` in `DATABASE_URL`, `PGOPTIONS`) or a login-role setting that makes it differ from this variable warns in development and test and refuses the boot in production, as does a `=0` the engine role cannot store. Any other `zveltio.*` setting the database reads (`zveltio.current_tenant`, `zveltio.rls_bypass`, …) holding a value on a fresh connection refuses the boot in every environment (`docs/platform/multi-tenancy.md`). |

In multi-tenant mode, tenants are resolved from:
1. `X-Tenant-Slug` request header (on the `/api/ws` upgrade also `?tenant=<slug>`: a browser sets no header there)
2. Subdomain matching (e.g., `acme.yourapp.com`)
3. `ZVELTIO_TENANT_ID` env fallback

---

## Security

| Variable | Default | Description |
|----------|---------|-------------|
| `RECOVERY_TOKEN` | — | Emergency bootstrap token (min 32 chars). When set, enables `POST /api/permissions/bootstrap` to promote any user to `god` role. Remove after use. An escape hatch: refused under `ZVELTIO_PROFILE=locked`. |
| `METRICS_TOKEN` | — | Protects `GET /metrics` with `Authorization: Bearer <token>`. **Unset, `/metrics` returns 403, not metrics** — it fails closed rather than leak uptime, heap and request counts to an anonymous caller. This row previously said the opposite. To scrape without a token over a trusted network, set `METRICS_ALLOW_UNAUTHENTICATED=1` and mean it. |
| `MAIL_ENCRYPTION_KEY` | — | Seals nothing the engine or a first-party extension writes today: mail 2.0 stores its passwords as `secret` fields under `FIELD_ENCRYPTION_KEY`. Set it only to read `aes256gcm:` values left by mail 1.x, or for an extension that seals with `keyring: 'mail'` (`openssl rand -hex 32`) |
| `ZVELTIO_CONSOLE_HOST` | — | Recommended in production. A bare hostname (`admin.example.com`; no scheme, port or path — the engine refuses to start otherwise). When set, the Console (`/admin`), `/api/admin/*`, every configuration mutation and every extension mutation authorized against `admin` answer only on that host and 404 on any other; what the App uses answers on every host. The console host also refuses a request whose `Origin` names another host, so a script on the main domain cannot use the Console's session (sessions are host-only cookies, but the two hosts are same-site). Sign in to the Console on that host. The engine matches the `Host` header and trusts no `X-Forwarded-Host`: a proxy must pass `Host` through. Point the CLI and any script that configures the engine at the console host. Unset, every route answers on every host. |

```bash
# Generate secure keys
openssl rand -hex 32   # for RECOVERY_TOKEN, FIELD_ENCRYPTION_KEY
openssl rand -base64 32  # for BETTER_AUTH_SECRET
```

---

## Escape hatches

Every variable here turns OFF something the engine otherwise guarantees. They
exist because each has a legitimate use — a single-tenant install, a private
network, a migration window — and they are collected in one place because the
question "what can weaken this deployment?" deserves an answer that is a list
rather than a grep.

None of them is on by default. On a hardened install every one of them is off —
`NODE_ENV=production` (or unset: only `development` and `test` are not
production), the rest absent — and the engine says so: it warns at
every boot for each mode that is on, and for each removed variable still set.
Under `ZVELTIO_PROFILE=locked` the engine refuses to start while any of them is
on, `NODE_ENV` and `ZVELTIO_SINGLE_INSTANCE` aside ([Profile](#profile)).
The table is generated from the register in
`packages/engine/src/lib/operational-modes.ts`, which is also the only code that
reads these variables (ADR 0058). **removed**: nothing reads it any more;
**dated**: kept until the version named; **permanent**: kept;
**delegated**: not a variable, an exemption an admin gives row by row;
**platform**: the platform's variable, classified here.

<!-- BEGIN generated by scripts/gen-operational-modes.ts — edit the register, not this table -->

| Mode | What it turns off | When it is defensible | Class | Removal |
|------|-------------------|-----------------------|-------|---------|
| `ZVELTIO_ALLOW_PLAINTEXT_ENCRYPTED_FIELDS` | Refusing to write a field marked `encrypted: true` when `FIELD_ENCRYPTION_KEY` is unset. With `=1` the value is stored in the clear. | Never on an install holding PII. A development database, or a deliberate migration off encryption. | dated | 3.1.0 |
| `ZVELTIO_FAIL_CLOSED_TENANT` | The closed tenant fallback: with `=0` a query with no tenant context reads and writes the default tenant's rows instead of none. | A single-tenant install whose own code (an extension's background work, a script on the engine's role) reads tenant tables without a tenant, until that code sets one. | dated | 3.1.0 |
| `ZVELTIO_SINGLE_INSTANCE` | The production refusal to run without `VALKEY_URL`: with `=1` one instance runs without a cache, instances heartbeat in `zv_instances` and only the newest serves. | Exactly one engine process. | permanent | permanent |
| `ZVELTIO_EXT_TRANSPORT` | With `=process`, a worker-isolated extension runs as a child of the engine, under its uid. Refused in production (any `NODE_ENV` but `development` or `test`, unset included), where it runs on the extension runner. | Development without a runner. | permanent | permanent |
| `ZVELTIO_EDGE_TRANSPORT` | Where edge function invocations and flow `run_script` steps run in **development** (`NODE_ENV=development` or `test`): unset or `process`, a child of the engine, under the engine's user — the named development placement, logged once, no boundary; `=runner`, the extension runner. In production — every other `NODE_ENV`, unset included — every invocation runs on the extension runner ([RFC](../engine/rfc-extension-runner.md), steps 5 and 10; ADR 0058) whatever its egress, and `=process` stops the engine at boot: the `zveltio-ext-runner@edge` instance on bare metal, the runner container (`ZVELTIO_EXT_RUNNER_SOCKET`) in compose and Helm, under a uid that cannot read the engine's files, environment or processes, with no network. On the runner a function's `fetch` crosses to the engine, which performs it with the SSRF guard and only to the hosts in its `egress` (a column of the function, set in Studio; exact `host` on the scheme's default port, or `host:port`; every redirect hop checked again; 1 MiB request and 5 MiB response bodies, 50 requests and 6 in flight per invocation); a function that declares no egress is refused until it lists its hosts. Same ceilings (`EDGE_MEMORY_LIMIT_MB`, `EDGE_CPU_LIMIT_S`, below 1024 MiB floored: the runner has no per-invocation cgroup), same results; no pre-spawned pool. | `=runner` on a development machine that has a runner. Never in production, where it changes nothing and `=process` is refused. | permanent | permanent |
| `ZVELTIO_ALLOW_MIGRATION_DIVERGENCE` | Refusing to start against a schema newer than the binary. | A rollback window you are actively supervising. | permanent | permanent |
| `ZVELTIO_ALLOW_MISSING_DB` | Gates and the harness lane refusing to run without a database, rather than passing having checked nothing. Never read by a running engine. | A lint-only CI job that genuinely has no Postgres. | permanent | permanent |
| `METRICS_ALLOW_UNAUTHENTICATED` | `/metrics` refusing anonymous callers when no `METRICS_TOKEN` is set. | A Prometheus scraper on a private network. | permanent | permanent |
| `OPENAPI_PUBLIC` | The admin gate on `/api/openapi.json` in production: with `true` anyone reads the whole API surface, every route and schema, without signing in. | An instance that publishes its API reference on purpose. | permanent | permanent |
| `RATE_LIMIT_ALLOWLIST` | Rate limiting, for the listed CIDRs. | An internal load generator, or a known reverse proxy. | permanent | permanent |
| `ZVELTIO_REGISTRATION_ENABLED` | The refusal to self-register (`registration_disabled`). `1` or `true` opens `POST /api/auth/sign-up/email` to anyone; any other non-empty value closes it, whatever the Console says. | An instance that is genuinely meant to accept public sign-ups. | permanent | permanent |
| `CROSS_DOMAIN_AUTH` | `SameSite=Lax` on the session cookies: with `true` they are `SameSite=None; Secure` and ride every cross-site request to the engine, so CSRF rests on the origin checks alone. | A Studio or front end served from another site than the engine, over HTTPS. | permanent | permanent |
| `RECOVERY_TOKEN` | Making a god only through a god: set (32 characters or more), `POST /api/permissions/bootstrap` and `zveltio create-god` make any user `god` for whoever holds the token, once per token. | Locked out of every god account. Unset it once recovery is done. | permanent | permanent |
| `NODE_ENV` | `development` or `test` turns off the production refusals: `bootConfigViolations` (no cache, `CORS_ORIGINS=*`, …), the RLS-unenforceable refusal, the extension-runner requirement and edge placement, Secure session cookies, the admin gate on `/api/openapi.json`, the demo credentials kept off `/api/health`, and mounts the unauthenticated `POST /__zveltio_dev_reload` and `POST /__zveltio_dev_run_job`. Every other value — unset included — is production (ADR 0058, owner 2026-11-17): a hand-started engine without it boots as production. Every guard asks `isProduction()`; `check:modes` refuses a direct comparison with `'production'`. | Set `NODE_ENV=development` (or `test`) explicitly on a machine that serves nobody. | platform | permanent |
| `zv_api_keys.rls_bypass` | An API key that reads past row rules, within its issuer's own `data:view_all` (ADR 0028, 0037). Set per key by an admin who holds it; never by a variable. | A service key that must read whole collections, such as an export. | delegated | permanent |

<!-- END generated: operational modes -->

Three more do the opposite — they make the engine STRICTER, and are worth knowing
for the same reason:

| Variable | What it tightens |
|----------|------------------|
| `RATE_LIMIT_DENYLIST` | Comma-separated CIDRs refused before any handler runs. The twin of `RATE_LIMIT_ALLOWLIST` above; keep the pair configured together. |
| `ZVELTIO_STRICT_TENANT_SCOPE` | A query against a tenant-scoped table outside tenant context throws instead of falling back. |
| `ZVELTIO_REQUIRE_REVOCATION_CHECK` | An unreachable registry blocks extension loading instead of warning. |

---

## Server paths and limits

| Variable | Default | Description |
|----------|---------|-------------|
| `APP_NAME` | `Zveltio` | Issuer name for TOTP enrolment; what an authenticator app shows. |
| `BASE_URL` | `BETTER_AUTH_URL`, else `http://localhost:$PORT` | Absolute origin used to sign local storage URLs and to build links. |
| `STUDIO_DIST_PATH` | `$CWD/studio-dist` | Where the compiled Studio is served from. |
| `CLIENT_DIST_PATH` | `$CWD/client-dist` | Where the compiled public web host is served from. |
| `ZVELTIO_CLIENT_SSR` | on | Public pages are drawn on the server, inside the engine process (ADR 0005), so a search engine reads them and they appear at once. A page that fails to render falls back to the shell the browser fills. `0` sends the shell always. |
| `STORAGE_DIR` | `STORAGE_LOCAL_DIR`, else `$CWD/storage` | Root of the `local` storage driver. |
| `PASSKEY_RP_ID` | hostname of `BASE_URL` | WebAuthn relying-party id. Set it when the browser origin differs from the engine's. Studio and the App use the same passkeys; on an address outside this one, and on an IP address, a person uses an authenticator app. |
| `PASSWORD_LEGACY_SCRYPT_DEADLINE` | — | ISO date after which a legacy scrypt password hash is refused rather than transparently re-hashed to argon2id. |
| `MIGRATIONS_AUTO` | `1` | `0` boots without applying pending migrations. The engine still refuses to run against a schema NEWER than itself. |
| `ZVELTIO_VERSION` | the build's version | Overrides the version the migration runner compares against. Diagnostics only. |

A build leaves a `.br` and a `.gz` beside each hashed file of both (`_app/immutable/`), and the engine sends the one the browser takes. A proxy
in front needs no compression for them. Without the copies the files go out as they are.

## Connection pool

The shipped defaults serve one engine against one database. CI overrides them
because it boots many engines against one Postgres — see the note at the top of
`.github/workflows/ci.yml`.

| Variable | Default | Description |
|----------|---------|-------------|
| `DB_AUTH_POOL_MAX` | `3` | Separate small pool for authentication queries, so a saturated main pool cannot lock everyone out. |
| `DB_ACQUIRE_TIMEOUT_MS` | `5000` | How long a request waits for a pooled connection before failing. |
| `ZVELTIO_DB_DRIVER` | `bun` | The driver under the engine's connection pool: `bun` (`Bun.SQL`) or `pg` (node-postgres, still on the Bun runtime). `pg` binds parameters as `Bun.SQL` does, so stored values do not change; use it to step around a `Bun.SQL` defect. Realtime `LISTEN` keeps its own node-postgres connection either way (`Bun.SQL` has no `LISTEN`). |
| `DB_QUERY_ACQUIRE_TIMEOUT_MS` | `35000` | How long a statement outside a transaction (boot, jobs, after-commit work) waits for a pooled connection. |
| `DB_IDLE_IN_TXN_TIMEOUT_MS` | `60000` | `idle_in_transaction_session_timeout` for pooled connections. |
| `NATIVE_DATABASE_URL` | — | Direct (non-pooler) connection string, used for `LISTEN/NOTIFY`, the `zveltio` binary's own commands (`migrate`, `create-god`), and the boot's check of what a new connection gets (`docs/platform/multi-tenancy.md`). |

## Extensions, registry and diagnostics

| Variable | Default | Description |
|----------|---------|-------------|
| `ZVELTIO_REGISTRY_URL` | `https://registry.zveltio.com` | Extension registry, read by the engine and the CLI. Point it at `http://127.0.0.1:9` in tests so nothing dials the real one. `REGISTRY_URL` (the old engine name) is still read, with a warning, until 3.0.0. |
| `ZVELTIO_REGISTRY_DOWNLOAD_TOKEN` | — | A registry account token with the `download` scope, minted on the registry (`zveltio registry token create --scope download`). Sent as `Authorization: Bearer` to the registry only, never to another origin. A paid extension downloads when that account holds an active licence for it; free and official extensions need no token. The engine stores no licence keys (ADR 0069). Not the CLI's `ZVELTIO_REGISTRY_TOKEN`, which is a publish token. A download token lives at most one year; the registry emails the account 30 and 7 days before it expires, and a download with an expired token fails with the expiry date. Mint a new one and replace the variable. May come from `ZVELTIO_REGISTRY_DOWNLOAD_TOKEN_FILE`. |
| `ZVELTIO_CATALOG_PATH` | bundled catalogue | Path to a `catalog.json` to use instead of the bundled one. It lists what can be installed, never who published it: an extension is first-party by the tier the registry signed with its archive, whatever `is_official` or `publisher_tier` the file sets ([signatures](../extensions/signatures.md#where-the-tier-comes-from)). |
| `OPERATOR_PUBLIC_KEYS_JSON` | unset | The operator's own trusted signing keys, `[{ "keyId", "publicKeyHex" }]` as `zveltio keys export <id>` prints them; kept apart from `REGISTRY_PUBLIC_KEYS_JSON`. An extension directory signed with one (`zveltio extension sign`) loads at level 3, private: verified at every load, on the extension runner, never inline. A key here confers nothing higher, and a directory whose `signature.json` names a key not listed is refused, not loaded unsigned. See [signatures](../extensions/signatures.md#your-own-extensions-level-3). |
| `ZVELTIO_IMPORT_LOGS_CONTRACT` | unset | Arms the import-logs reconciler, which is opt-in by design. |
| `ZVELTIO_TRACE_SQL_ERRORS` | unset | `1` logs the full SQL of every failing statement. Statements may contain data. |
| `ZVELTIO_TRACE_CONNECTIONS` | unset | `1` logs pool acquire/release, for diagnosing exhaustion. |
| `ZVELTIO_EXT_TRANSPORT` | `runner` in production, `process` elsewhere | Where worker-isolated (third-party) extensions run ([RFC](../engine/rfc-extension-runner.md), step 9). `runner`: on the extension runner, under a uid of their own — a `zveltio-ext-runner@<instance>` unit per extension on bare metal (`zveltio ext-runner setup`, run by the native installer and `update.sh`), the runner container in compose and Helm (`ZVELTIO_EXT_RUNNER_SOCKET`), and on Fly.io, Railway, Render and `docker run` the runner the image's entrypoint starts in the same container when it starts as root (the Dockerfile's default target, or `--user 0:0`; it sets this variable and the socket, and drops the engine to uid 100). `process`: a child of the engine speaking the same protocol, under the engine's user — no boundary, the development transport. Production refuses `process` and refuses the extension when no runner answers (the reason is its `loadError` in `/api/admin/extensions/health`); it never falls back to the engine's process. There is no in-thread transport any more. |
| `ZVELTIO_EXT_RUNNER_SOCKET` | — | On the runner, set by its unit: the unix socket one `zveltio-ext-runner@<instance>` listens on (`/run/zveltio-ext/<instance>/runner.sock`); the engine derives the same path from the extension name. In containers (the release compose's `ext-runner` service, Helm `extRunner.enabled`) it is set on **both** the engine and the one runner container, and the engine connects to it instead of starting systemd units. |
| `ZVELTIO_EXT_RUNNER_UID_BASE` | unset | Container runner, and the bare-metal `zveltio-ext-runner@edge` instance (its drop-in sets `400000`: a uid per edge invocation, uids 400000–465535 must stay unused on the host): it starts as root with only `CAP_SETUID`, `CAP_SETGID` and `CAP_KILL` and runs each extension process under its own uid from this value up (65536 reserved, ≥ 1000). Set, the runner refuses to run as anything but root; unset, it refuses root. Its socket directory must belong to root. Every process any runner starts, set or unset, containers and systemd alike, is loaded with a seccomp filter that refuses every socket, AF_UNIX included ([ADR 0023](../engine/rfc-extension-runner.md#network)); the runner loads it itself (`bun:ffi`, glibc), so no particular `setpriv` is needed. At start the runner checks that a process it starts opens no `AF_INET`, `AF_INET6`, `AF_SMC` or `AF_UNIX` socket and refuses to start otherwise. There is no setting to turn the check off. |
| `ZVELTIO_JOB_RUNNER_CONCURRENCY` | `4` | Job runs at once, per engine process. Each run is a fresh Bun process of the engine's own binary ([ADR 0062 d6](../engine/rfc-extension-runner.md#jobs)), about 40 MB; there is nothing to download or pin. A job is claimed only when a slot is free. On the `runner` transport (`ZVELTIO_EXT_TRANSPORT`) each run is a process in its extension's runner, under the runner's uid and socket ban (ADR 0023), started by a loader that adds Landlock (it may read and execute the binary and its libraries, nothing else), no new process, no reach into another process (`ptrace`, `process_vm_*`, pidfd, a signal to anything but itself) and a CPU-time limit of twice `timeoutSeconds`; production never runs one as the engine's child, and on `process` there it claims none. **Landlock is required** (Linux 5.13+ with `landlock` in the active LSM list, `cat /sys/kernel/security/lsm`; in a container, a seccomp profile that allows `landlock_create_ruleset`, as Docker's default does): on a kernel without it those jobs wait in their queues, the log says why once, and `GET /api/admin/extensions/health` answers it as `runner_jobs_wait` — naming the runner (each is asked over its socket, where its jobs run) and the cause: not built into the kernel, not in `lsm=`, refused by a seccomp profile, or libc not loadable through `bun:ffi`. The install script, `zveltio ext-runner setup` and the Docker entrypoint run the same probe and print one warning when it is missing; the install continues ([installation](installation.md#kernel-landlock-for-isolated-extension-jobs)). There is no setting that runs them without it. On bare metal the runs share their extension unit's `MemoryMax=1G` and `TasksMax=64` (a Bun process is about 10 tasks) with the extension's routes. One extension takes every slot but one (ADR 0056), so another's jobs always find one. |
| `ZVELTIO_ENGINE_UID` | — | Runner only, required: the numeric uid of the engine service. The runner serves no other uid (SO_PEERCRED) and refuses to run as that uid or as root. |

## Electric (optional sync)

| Variable | Default | Description |
|----------|---------|-------------|
| `ELECTRIC_URL` | — | Electric 1.x HTTP API, reachable from the engine only (e.g. `http://electric:3000`). Absent: `GET /api/electric/v1/shape` answers `503`. Set: the engine proxies shapes it builds from the caller's grants, tenant, row rules and column permissions (see `docs/engine/offline-sync.md`). |
| `ELECTRIC_SECRET` | — | The `ELECTRIC_SECRET` the Electric service runs with. Sent by the engine only; clients never see it. Both must be set. |

## Demo mode

Only read when demo mode is on. See `middleware/demo-mode.ts` for what it gates.

| Variable | Default | Description |
|----------|---------|-------------|
| `DEMO_EMAIL` | `demo@zveltio.com` | Account the demo instance seeds and advertises. |
| `DEMO_PASSWORD` | `try-it-out-4821` | Its password. Public by design; never reuse it elsewhere. |
| `DEMO_RESET_CRON` | — | The reset schedule `GET /api/health` shows. The engine resets nothing by itself. |

## Additional OAuth providers

Same shape as the providers in [OAuth Providers](#oauth-providers): set both
halves or leave both unset.

| Variable | Description |
|----------|-------------|
| `APPLE_CLIENT_ID`, `APPLE_CLIENT_SECRET`, `APPLE_TEAM_ID`, `APPLE_KEY_ID` | Sign in with Apple. All four are required together. |
| `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` | Discord. |
| `TWITTER_CLIENT_ID`, `TWITTER_CLIENT_SECRET` | X / Twitter. |

---

## Mobile Push Notifications

| Variable | Default | Description |
|----------|---------|-------------|
| `FCM_SERVICE_ACCOUNT` | — | The JSON key of a Google service account of your Firebase project, whole. Enables Android + Web push. |
| `APNS_KEY` | — | ES256 private key in PEM/p8 format for APNS token-based auth. Its line breaks may be written as `\n`. |
| `APNS_KEY_ID` | — | 10-character key ID from Apple Developer console. |
| `APNS_TEAM_ID` | — | 10-character Apple Developer team ID. |
| `APNS_BUNDLE_ID` | — | App bundle identifier (e.g. `com.example.app`). |
| `APNS_PRODUCTION` | `false` | Set to `true` to use the production APNS endpoint instead of sandbox. An app from the App Store or TestFlight needs it. |

The FCM key comes from the Firebase console: Project settings, Service accounts, Generate new private key. Point `FCM_SERVICE_ACCOUNT_FILE` at the downloaded file. The engine must reach `oauth2.googleapis.com` and `fcm.googleapis.com` for FCM, and `api.push.apple.com` (or `api.sandbox.push.apple.com`) over HTTP/2 for APNS.

When either `FCM_SERVICE_ACCOUNT` or `APNS_KEY` is configured, in-app notifications (`sendNotification()`) automatically also deliver mobile push to all registered device tokens for the target user. A notification with a link carries it as `url` in the push data.

---

## Web Push (browser notifications)

| Variable | Default | Description |
|----------|---------|-------------|
| `VAPID_PUBLIC_KEY` | — | base64url, 65 bytes. Also served to the browser by `GET /api/notifications/push/vapid-public-key`. |
| `VAPID_PRIVATE_KEY` | — | base64url, 32 bytes. The signing half — treat it as a secret. |
| `VAPID_SUBJECT` | — | `mailto:` or `https:` URL identifying the operator to the push service. |

Mint a pair with `bun run scripts/generate-vapid-keys.ts`. All three must be set; with any of them missing the sender stays off and `GET /api/notifications/push/vapid-public-key` answers `{ "enabled": false }`, which is the browser's signal not to offer the subscribe prompt.

This is a separate path from FCM/APNS above and is gated on its own keys alone. It needs no third-party account — the keys are generated on this install and registered nowhere — so it is the browser-notification path available to an instance with no route to Google. It does not replace FCM/APNS for native mobile apps.

Rotating `VAPID_PRIVATE_KEY` invalidates every existing subscription: the push service checks the JWT against the key the browser subscribed with. Subscribers have to subscribe again, so rotate only when the key is believed compromised.

---

## Mail server

The engine sends invitations, password resets, sign-in links and codes, address verifications,
backup failure notices, security notices and the flow `send_email` step through one SMTP
server. Set it in one of two places:

- **The environment:** `SMTP_HOST`, `SMTP_PORT` (587), `SMTP_SECURE`, `SMTP_USER`,
  `SMTP_PASS`, `SMTP_FROM`. When `SMTP_HOST` is set the environment is used whole, and
  what Settings holds is ignored.
- **Studio, under Settings, SMTP**, or `PATCH /api/settings/bulk`, for an instance
  administrator: `smtp_host`, `smtp_port` (587), `smtp_secure`, `smtp_user`, `smtp_pass`,
  `smtp_from`. The instance that took the write uses it at once, the others within 30
  seconds. An empty `smtp_host` turns it off.

`smtp_secure: true` refuses to send in the clear: port 465 speaks TLS from the first
byte, any other port must offer STARTTLS. The password is stored encrypted, so saving one
needs `FIELD_ENCRYPTION_KEY`; it is never read back, and `rotate-keys` rewrites it.
`GET /api/settings/email` answers `{ "source": "environment" | "settings" | null }`,
the server in force. "Send a test message" in Studio (`POST /api/settings/email/test`) sends one message through it to the
administrator who asks, and answers `{ "sent_to", "source" }`; a failure is a 502
`email_test_failed` whose `detail` is what the mail server said, or that it did not answer
within 20 seconds.

Without a server, a request for a password reset, a sign-in link or an address verification
answers 503 `email_not_configured`
([authentication](../engine/authentication.md#password-reset-address-verification-and-sign-in-links)).

---

## Maintenance mode

`PUT /api/settings/maintenance_mode` with `{"value": true}` closes the instance to
everyone but its administrators: `/api/*` and `/ext/*` answer 503 with the code
`maintenance` and `Retry-After: 60`, API keys included. Still open are signing in (an
extension's sign-in steps too), `GET /api/settings/public`, which carries
`maintenance_mode` for a page to show a notice, health checks, the god recovery and
files served under `/files`. The other instances follow within 30 seconds.

It stops requests, not work: jobs, scheduled flows and realtime connections already open
go on.

## Mandatory two-factor authentication

`PUT /api/settings/two_factor_enabled` with `{"value": true}` makes every signed-in session
prove a second factor, at once and for open sessions too. Add one to your own account first:
the engine refuses the change from a session without it. API keys keep working. What counts,
and what a refused session can still do:
[authentication](../engine/authentication.md#make-a-second-factor-mandatory).

Signing in and adding a factor share a limit of 10 requests a minute for each address. Where
many people behind one office address do it on the same day, put that address in
`RATE_LIMIT_ALLOWLIST` until they are done.

## Passwords known from data breaches

`PUT /api/settings/breached_password_check` with `{"value": true}` refuses a new password that
Have I Been Pwned knows. It is off by default: the engine calls `api.pwnedpasswords.com`, with
the first five characters of the password's SHA-1 and nothing else
([authentication](../engine/authentication.md#which-passwords-are-accepted)).

## Sign-in with an e-mailed code

`PUT /api/settings/email_code_sign_in` with `{"value": true}` lets people sign in to the App
with a six-digit code sent to their address. Off by default; it needs a mail server
([authentication](../engine/authentication.md#sign-in-with-an-e-mailed-code)).

## Texts of the account mails

`account_mail_texts` replaces the engine's wording of invitations, password resets and the
other mails about an account, for each language. Edit it in Studio, under Settings, SMTP
([authentication](../engine/authentication.md#mails-about-an-account)).

## Allowed file types

`PUT /api/settings/allowed_file_types` with a list of extensions, such as
`{"value": ["pdf", "jpg", "png"]}`, makes both upload routes refuse any other file with
415. An empty list, the default, takes any type. The file's name is what is judged; its
bytes decide how it is served, whatever the name. Files an extension or a job writes are
not held to it.

## Regional settings

`language` (BCP 47, such as `ro`), `timezone` (IANA, such as `Europe/Bucharest`) and
`date_format` (`iso`, `eu`, `us`, or empty for the language's own) are instance
settings, set in Studio under Settings or with `PUT /api/settings/<key>`. Every page
reads them from `GET /api/settings/public`, before sign-in too. `timezone` also
decides what "today" means for a tenant that has not set its own
(`PUT /api/tenants/current/timezone`); unset, that is UTC. A zone that does not exist
is refused with 400.

Studio and the App write every date in that format and zone. `eu` is `17/07/2026`, `us` is
`07/17/2026` and `iso` is `2026-07-17`, whatever the language. A date and time typed in a
form or a filter is read in the same zone. The App uses the language the reader chose, not
`language`.

## Name, logo and address

Set in Studio under Settings, or with `PUT /api/settings/<key>`:

- `app_name` and `logo_url` are served in `GET /api/settings/public`, before sign-in too.
  The invitation mail carries the name. A logo is an `http(s)://` address or a path on
  this instance (`/…`).
- `site_url` is the address that serves the App: invitation links start with it. `SITE_URL`
  in the environment wins over it; with neither, links start with `BETTER_AUTH_URL`.

An address that is neither `http://` nor `https://` is refused with 400.

## Live tuning settings

These knobs are instance settings, not environment variables (ADR 0067). An instance
administrator sets them in Studio, under Settings, Limits, or with
`PUT /api/settings/<key>` (`{"value": …}`); `GET /api/settings/tuning` answers each
one's value in force, default and range. Every
instance picks a change up within 30 seconds, the one that took the write at once.
A value out of range is refused with 400. On upgrade, an old variable still set is
carried into its setting once (when no row exists yet), and earns a boot warning
naming the setting until it is unset.

| Setting | Was | Default | Range | Meaning |
|---------|-----|---------|-------|---------|
| `max_upload_size_mb` | `MAX_UPLOAD_BYTES` | `50` | 1–10240 | Largest file, by any route. In parts (`/api/storage/uploads`) it costs the engine 8 MB of memory whatever its size. |
| `max_request_upload_size_mb` | | `50` | 1–10240 | Largest file sent in one request (`POST /api/storage/upload`), which the engine holds in memory whole, once for each running at the same time; the request cap is this plus 5 MB of envelope. The lower of the two settings applies there. |
| `max_ext_body_size_mb` | `MAX_EXT_BODY_BYTES` | `100` | 1–10240 | Largest request body an `/ext/*` route may receive, plus 5 MB of envelope. |
| `query_cache_ttl_seconds` | `QUERY_CACHE_TTL_SECONDS` | `10` | 0–3600 | TTL of the Valkey-backed GET list cache; `0` disables it. Invalidated on any write to the collection, and never served under other access than it was read with. |
| `flow_run_retention_days` | | `0` | 0–36500 | Days finished flow runs and dead letters keep; `0` keeps forever. |
| `request_log_retention_days` | `REQUEST_LOG_RETENTION_DAYS` | `30` | 0–36500 | Days `zv_request_logs` and `zv_slow_queries` keep; `0` keeps forever. |
| `request_log_sample_rate` | `REQUEST_LOG_SAMPLE_RATE` | `1` | 0–1 | Fraction of non-error requests written to the request log. Errors are always logged. |
| `session_expiry_hours` | | `168` | 1–168 | Hours a session lives without use, open ones included ([session length](../engine/authentication.md#session-length)). |
| `slow_query_threshold_ms` | `SLOW_QUERY_THRESHOLD_MS` | `200` | 0–600000 | Requests slower than this are recorded. `0` records every request — useful in CI, expensive in production. |

What weakens a guarantee (password hash cost, edge function ceilings, audit
retention) or is read before the database (pool, driver, migration locks) stays an
environment variable.

---

## Caching

| Variable | Default | Description |
|----------|---------|-------------|
| — | — | The list query cache TTL is the `query_cache_ttl_seconds` setting (below). |

---

## Observability

| Variable | Default | Description |
|----------|---------|-------------|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | — | OpenTelemetry OTLP endpoint URL |
| `OTEL_SERVICE_NAME` | `zveltio-engine` | Service name in traces/metrics |
| `ZVELTIO_LOG_REQUESTS` | unset | `1` prints two lines on the console for every request, as in development. Without it production prints one line, for an answer of 400 and up; the successes are in Studio, **Request Logs**. |

If `OTEL_EXPORTER_OTLP_ENDPOINT` is not set, telemetry is a no-op (zero overhead).

```env
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318
OTEL_SERVICE_NAME=zveltio-production
```

---

## Example .env files

### Development

```env
# Server
PORT=3000
HOST=0.0.0.0
CORS_ORIGINS=http://localhost:5173,http://localhost:5174
SITE_URL=http://localhost:3000

# Database
DATABASE_URL=postgresql://zveltio:zveltio@localhost:5432/zveltio

# Auth
BETTER_AUTH_SECRET=<openssl rand -hex 32>
BETTER_AUTH_URL=http://localhost:3000

# Cache
VALKEY_URL=redis://localhost:6379

# Storage
S3_ENDPOINT=http://localhost:9000
S3_ACCESS_KEY=minioadmin
S3_SECRET_KEY=minioadmin
S3_BUCKET=zveltio
S3_REGION=us-east-1
S3_PUBLIC_URL=http://localhost:9000/zveltio

# Extensions
ZVELTIO_EXTENSIONS=ai,workflow/approvals
EXTENSIONS_DIR=../zveltio-extensions
```

### Production

```env
# Server
PORT=3000
HOST=0.0.0.0
CORS_ORIGINS=https://app.yourapp.com,https://admin.yourapp.com
SITE_URL=https://yourapp.com

# Database
DATABASE_URL=postgresql://zveltio:strongpassword@postgres:5432/zveltio?sslmode=require
DATABASE_HOST_DIRECT=postgres-primary
# Concurrent in-flight requests per engine instance. Check the arithmetic:
# DB_POOL_MAX × instances must fit inside the server's max_connections, with
# ~10 left over for migrations, backups and a psql session.
DB_POOL_MAX=60

# Auth
BETTER_AUTH_SECRET=<openssl rand -base64 32>
BETTER_AUTH_URL=https://api.yourapp.com

# OAuth
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
GITHUB_CLIENT_ID=...
GITHUB_CLIENT_SECRET=...

# Cache
VALKEY_URL=redis://:strongpassword@valkey:6379

# Storage (AWS S3)
S3_ENDPOINT=https://s3.amazonaws.com
S3_ACCESS_KEY=AKIA...
S3_SECRET_KEY=...
S3_BUCKET=yourapp-zveltio
S3_REGION=eu-west-1
S3_PUBLIC_URL=https://cdn.yourapp.com

# Extensions
ZVELTIO_EXTENSIONS=ai,workflow/approvals,workflow/checklists

# Observability
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318
OTEL_SERVICE_NAME=zveltio-production
```

## Variables the engine READS but you do not set

Two of these exist already in any systemd user session, and the engine only
passes them through:

| Variable | Why the engine reads it |
| --- | --- |
| `XDG_RUNTIME_DIR` | `systemd-run` needs the session bus to create the per-invocation cgroup scope that bounds an edge function's memory. Handed to `systemd-run` and unset before the sandboxed interpreter starts, so it never reaches user code. |
| `DBUS_SESSION_BUS_ADDRESS` | Same, and the same handling. |
| `HTTPS_PROXY` / `HTTP_PROXY` (and the lowercase spellings) | Bun's `fetch` honours them, so the engine checks whether an egress proxy is configured. When one is, outbound requests are left addressed to the hostname instead of being pinned to the address the SSRF guard validated — the proxy is what opens the connection, and rewriting the URL underneath it is an interaction the engine does not claim to have tested. **Consequence: with a proxy configured, the DNS rebinding race stays open**, exactly as it was before pinning existed. If your proxy does not itself restrict internal targets, that is where to close it. |

Absent — a container without systemd, a non-Linux host — the engine falls back
to `RLIMIT_AS`, which cannot express a budget under about 1 GiB and says so in
the log once. Nothing else changes.
