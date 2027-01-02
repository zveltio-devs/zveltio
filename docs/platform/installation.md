<script>
  import VersionedInstall from '$lib/components/VersionedInstall.svelte';
</script>

# 🚀 Zveltio Installation Guide

---

## System Requirements

Measured on 2026-12-25 with 3.0.0-beta.150 (see [how](#how-these-numbers-were-measured)). PostgreSQL, Valkey, Caddy
and the engine run on the one server.

| Tier | CPU | RAM | Disk | Requests per second | 95% answered within |
| --- | --- | --- | --- | --- | --- |
| **Minimum** | 1 vCPU | 2 GB | 20 GB SSD | 109 | 294 ms |
| **Recommended** | 2 vCPU | 4 GB | 40 GB SSD | 273 | 107 ms |

The CPU is the limit in both: it was fully used, while memory was not. Of the memory, about 790 MB was in use at rest
and 1 GB under load on the minimum server, and 1.3 GB under load on the recommended one. Disk is not a measured
limit. An install takes about 830 MB, and 100,000 records of four short fields take 56 MB with their indexes.
Plan the rest for your records, uploaded files and backups.

**From users to requests.** Multiply the people who work at the same moment by the requests each sends in a minute,
and divide by 60. For example, 100 people who each send 20 requests a minute make 33 requests per second. The 20 is an
example, not a measurement: read your own rate from [the metrics](monitoring.md). Leave room, because at the
rates in the table the server has none.

More simultaneous requests do not raise the rate, they wait: with 50 at once, 95% were answered within 1.6 s on the
minimum server and 0.7 s on the recommended one.

**If lists are slow, stop asking for the total.** A list counts every record the caller may see, and each write to the
collection makes the next list count again. With `count=none` on the list requests, the same servers answered
251 and 444 requests per second. Larger servers were not measured with this release; [benchmarks.md](benchmarks.md) has
an older run on 4 vCPU, and [horizontal-scaling.md](horizontal-scaling.md) covers several engines.

> **WSL / local dev**: 2 GB RAM minimum. Docker Desktop on Windows: allocate at least 3 GB to WSL2 in `.wslconfig`.

### What each extension costs

An extension runs in a process of its own. It starts on first use and stops after 5 minutes without any, so what counts
is how many run at the same moment, not how many are installed.

| | Memory (PSS) |
| --- | --- |
| Engine at rest, five extensions enabled | 112–114 MB |
| Engine under load | 160–245 MB |
| An extension that is stopped | 0 |
| The first extension to run | 26 MB |
| Each, with five running, after its first call | 15–18 MB |
| Each, with five running, after 150 calls | 17–28 MB |

```
memory for the engine and its extensions =
    engine + always-on extensions × 28 MB + others in use at the same moment × 28 MB
```

28 MB is the highest value measured for one of the five: `crm`, `finance/invoicing`, `operations/inventory`,
`projects/helpdesk` and `hr/employees`. An extension that handles large files or long jobs can take more. PostgreSQL,
Valkey, Caddy and the operating system come on top, and are part of the totals in the section above.

A call to a stopped extension waits for it to start: 95% of first calls were answered within 236 ms on 1 vCPU and
207 ms on 2 vCPU (`finance/invoicing`, 120 starts each, 2026-12-24, beta.149). `finance/invoicing` and
`operations/pos` are always on by default; [operations.md](operations.md#3-sizing) shows how to change that for any
extension.

### How these numbers were measured

- **Server:** one virtual machine (Intel Xeon Gold 5317, Ubuntu 26.04) with the native installer. The minimum server is
  the same machine started with one CPU and 2 GB (1.6 GB usable).
- **Load:** sent from a second machine through Caddy over HTTPS, 10 requests at a time, for 8 to 12 seconds after a
  3-second warm-up, twice for each size. The table has the lower rate and the slower time of the two runs. No request failed.
- **Requests:** 60% read one record, 30% list 20 records, 10% change a record, by one signed-in member, on one
  collection of 100,000 records. Your own mix changes the result.
- **Not included:** realtime subscribers, file uploads, extension calls during the load, scheduled backups.

### Software it needs running

The sections above are about hardware. This is what has to exist for the engine to start.
Every install path below provisions the required ones for you — this is here so
you know what you are running, and what you may leave out.

| Service | Version | Required? | What breaks without it |
| --- | --- | --- | --- |
| **PostgreSQL** | 18, with the `vector` extension | **Required** | Nothing runs — and an older server is refused at boot, before any migration. This is the product's state — collections, auth, audit trail, and the row-level security that separates tenants. |
| **Valkey** (or Redis-compatible) | 8 | **Required** | The engine refuses to boot in production. Permission and identity caches go to the database on every request, and a revoked grant reaches only the replica that revoked it. To run one instance without it, set `ZVELTIO_SINGLE_INSTANCE=1`. |
| **Object storage** (SeaweedFS, MinIO, S3) | S3-compatible | Optional | Nothing. Uploads default to the local filesystem; storage switches to S3 only when `S3_ENDPOINT` is set or `STORAGE_DRIVER=s3`. |
| **PgDog** (connection pooler) | — | Optional | Nothing at one engine. It matters when several engine replicas share one Postgres — see [HORIZONTAL_SCALING.md](horizontal-scaling.md). |
| **Prometheus + Grafana** | — | Optional | Only observability. The metrics endpoint exists either way; see [monitoring.md](monitoring.md). |

**Bun ≥ 1.3.13** is needed to build from source or to develop. The released
binaries are compiled and do not need it.

### Operating system, for a native install

Ubuntu 24.04 or newer, or Debian 12 or newer. The installer refuses Ubuntu 22.04 and Debian 11: the engine starts each
extension as a systemd unit of its own, and their polkit (0.105) cannot give it that right for those units alone, so no
extension would start. `update.sh` still updates an installation made there before, and warns; move it with
[Scenario B2](disaster-recovery.md). Docker does not depend on this.

### Kernel: Landlock, for isolated extension jobs

A job of a worker-isolated extension, and any job that declares egress, runs as
its own process confined by the kernel's **Landlock** (ADR 0062 d6). It needs
**Linux 5.13 or newer with Landlock enabled**: `landlock` must appear in
`cat /sys/kernel/security/lsm`. Ubuntu, Debian and other current distributions
enable it; where it is missing, add it to the `lsm=` boot parameter, keeping
the modules already listed (for example
`lsm=landlock,lockdown,yama,integrity,apparmor,bpf` in
`GRUB_CMDLINE_LINUX` of `/etc/default/grub`, then `update-grub` and a reboot).
In a container, the seccomp profile must allow `landlock_create_ruleset`
(Docker's default profile does).

Nothing else needs it, and nothing is refused without it: the install script,
`zveltio ext-runner setup` and the Docker image's entrypoint print one warning
(`isolated extension jobs … will not run on this host`, with the cause) and
carry on. Those jobs then wait in their queues, and
`GET /api/admin/extensions/health` reports why as `runner_jobs_wait`. Run
`zveltio ext-runner check-landlock` to ask again after a change. The engine
asks each extension runner itself before it hands it a job, so a runner
container with a stricter seccomp profile than the engine's is named there too.

On a system without a Valkey package (Debian 12) the installer builds Valkey from its source, and `update.sh` builds the
version of each release, with its security fixes. Elsewhere Valkey is a package, updated with the system.

Valkey moved from optional to required deliberately, and the reason is written
down in [CONFIGURATION.md](configuration.md#cache-valkeyredis): without a shared
cache, a permission change is not a slower operation, it is one that silently
does not reach the other replicas.

---

## Option 1 — One-Click Install (Recommended)

The smart installer auto-detects your environment: uses **Bun native** mode if Bun is installed, **Docker** otherwise.

The installer:

- Generates secure credentials automatically (`.env`). Run again to update, it keeps every key the existing `.env` sets, rotation lists (`BETTER_AUTH_SECRETS`, `FIELD_ENCRYPTION_KEYS`, `MAIL_ENCRYPTION_KEYS`) included
- Leaves the engine's account (`zveltio`) able to write only `storage/` and `extensions/` in the install directory. The binary, `update.sh`, `kms-fetch.sh` and the directory itself belong to root, because root runs them later (`sudo zveltio …`, `update.sh`). `.env` is `root:zveltio` 0640, so the engine can read it and cannot change it. `update.sh` sets the same ownership on an older install, and the `ZVELTIO_KEY_COMMAND` hook writes its keys to `/run/zveltio/env.kms`
- Starts PostgreSQL and Valkey (files use the built-in **local storage driver** by default; SeaweedFS is opt-in — see below)
- Runs database migrations
- Creates the first admin account interactively
- Starts the engine
- Puts Caddy in front for HTTPS (native mode, see below)

<VersionedInstall />

### HTTPS and what sits in front of the engine (native mode)

A production engine marks its session cookie `Secure`, and a browser keeps that
cookie only on https or on `http://localhost`. Over plain http on an IP address,
sign-in succeeds and the browser returns you to the sign-in page. So the native
installer puts [Caddy](https://caddyserver.com) in front (ADR 0070):

The installer asks for the site name (or reads `ZVELTIO_DOMAIN`), and Caddy
picks the certificate from it:

| You give | Example | Certificate | Passkeys |
|---|---|---|---|
| A public domain (the usual case) | `ZVELTIO_DOMAIN=app.example.com` | Let's Encrypt, no warning; DNS must point at the server, ports 80/443 open | yes |
| An internal name | `ZVELTIO_DOMAIN=zveltio.internal` (also `.lan`, `.local`, `.home.arpa`) | Caddy's own CA | yes |
| Nothing | — | Caddy's own CA, for the server's IP | no (WebAuthn refuses IP addresses); an authenticator app works |
| Your own front end | `ZVELTIO_TLS=none` | none from us; the engine listens on `0.0.0.0:3000` over http, as before | your setup |

With Caddy's own CA the browser warns until the device trusts that CA; its root
is `/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt`. For a
server used only inside a network, prefer an internal name in your local DNS
(or `/etc/hosts`) over the bare IP: passkeys work and the name can stay.

**Clients outside the browser** (the `zveltio` CLI, a Bun or Node app using
`@zveltio/sdk`, `curl`) do not read the operating system's trust store the way
a browser does, so against Caddy's own CA they refuse the connection with
`unable to verify the first certificate`. Copy the root off the server once;
it sits in the `caddy` user's data directory, so read it with `sudo`:

```bash
sudo cat /var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt > zveltio-root.crt
```

Then point each client at that file:

- **Bun and Node** (the CLI, the SDK, `fetch` and `WebSocket` alike):
  `export NODE_EXTRA_CA_CERTS=/path/to/zveltio-root.crt`. It adds this CA to
  the built-in ones and is read once at start-up, so set it before the process
  starts.
- **curl**: `curl --cacert zveltio-root.crt https://zveltio.internal/api/health`.

Do not turn verification off (`NODE_TLS_REJECT_UNAUTHORIZED=0`, `curl -k`)
instead: that accepts any certificate, not only this one. The root is valid
for ten years; Caddy renews the server certificate under it on its own, so the
copied file keeps working. Reinstalling Caddy, or deleting `/var/lib/caddy`,
makes a new root, and the file has to be copied again.

**Moving to a public domain later** (an internal install going live): run the
installer again with `ZVELTIO_DOMAIN=app.example.com`. It rewrites the
Caddyfile, `BETTER_AUTH_URL` and `CORS_ORIGINS`; data, accounts, API keys and
authenticator apps stay. Passkeys are bound to the name they were made on, so
users add them again.

**Developing on your own machine** needs none of this: `http://localhost` is a
secure context for the browser, and `bun run dev` runs with
`NODE_ENV=development`, where the cookie is not `Secure`.

The engine knows nothing of Caddy, so every other setup keeps working:

- **SSH tunnel**: `ssh -L 3000:127.0.0.1:3000 <server>`, then `http://localhost:3000/admin`. Works in every mode.
- **A proxy elsewhere that terminates TLS for the domain** (Cloudflare, another server): point it at Caddy on 443 and let it accept Caddy's certificate, or install with `ZVELTIO_TLS=none` as below.
- **Your own proxy** (nginx, Traefik, a load balancer, Cloudflare Tunnel, Tailscale): install with `ZVELTIO_TLS=none`, point it at `127.0.0.1:3000`, and set in `/opt/zveltio/.env`: `BETTER_AUTH_URL` and `CORS_ORIGINS` to the public https URL, `TRUSTED_PROXY=true` (with `TRUSTED_PROXY_HOPS=2` when another proxy, such as a CDN, stands before yours), and `HOST=127.0.0.1` when only the proxy should reach the engine. Then `systemctl restart zveltio`.
- **Dropping Caddy later**: `systemctl disable --now caddy`, put your proxy on 443, adjust `.env` as above.

`/etc/caddy/Caddyfile` is yours. The installer writes it only while it is
missing, is the package's welcome page, or still starts with the installer's
first line; any other Caddyfile is left alone and the block to add is printed.
`update.sh` never touches Caddy. If something else already holds port 443, the
installer stops and tells you to use `ZVELTIO_TLS=none`.

---

## Option 2 — Docker Compose (Manual)

### Full Stack (Engine + all infrastructure)

```bash
# Release assets live on GitHub; get.zveltio.com only says which version is current.
V=$(curl -fsSL https://get.zveltio.com/latest.json | grep -o '"version": *"[^"]*"' | cut -d'"' -f4)
BASE=https://github.com/zveltio-devs/zveltio/releases/download/v$V
curl -fsSL $BASE/docker-compose.yml -o docker-compose.yml
curl -fsSL $BASE/env.example -o .env

# Edit .env — at minimum set these:
# POSTGRES_PASSWORD, VALKEY_PASSWORD, BETTER_AUTH_SECRET, BETTER_AUTH_URL, S3_SECRET_KEY

docker compose up -d
```

Services started:

| Service         | Image                          | Port |
| --------------- | ------------------------------ | ---- |
| PostgreSQL 18   | pgvector/pgvector:pg18         | —    |
| PgDog (pooler)  | ghcr.io/pgdogdev/pgdog         | —    |
| Valkey          | valkey/valkey:8-alpine         | —    |
| SeaweedFS       | chrislusf/seaweedfs:4.59       | 8333 (loopback) |
| Engine + Studio | ghcr.io/zveltio-devs/zveltio-engine | 3000 |

> **Storage:** this stack stores uploads in the bundled SeaweedFS (`STORAGE_DRIVER=s3`
> is pinned in the compose file). The native installer defaults to local disk instead.

### Infrastructure Only (run engine natively)

Use this if you have Bun installed and want to run the engine outside Docker:

```bash
# Release assets live on GitHub; get.zveltio.com only says which version is current.
V=$(curl -fsSL https://get.zveltio.com/latest.json | grep -o '"version": *"[^"]*"' | cut -d'"' -f4)
BASE=https://github.com/zveltio-devs/zveltio/releases/download/v$V
curl -fsSL $BASE/docker-compose.infra.yml -o docker-compose.infra.yml
curl -fsSL $BASE/env.example -o .env
# Edit .env
docker compose -f docker-compose.infra.yml up -d
zveltio migrate
zveltio start
```

### Engine Only (bring your own infrastructure)

Use this when you have existing PostgreSQL, Redis, and S3:

```bash
# Release assets live on GitHub; get.zveltio.com only says which version is current.
V=$(curl -fsSL https://get.zveltio.com/latest.json | grep -o '"version": *"[^"]*"' | cut -d'"' -f4)
BASE=https://github.com/zveltio-devs/zveltio/releases/download/v$V
curl -fsSL $BASE/docker-compose.engine.yml -o docker-compose.yml
# Set DATABASE_URL, VALKEY_URL, S3_ENDPOINT in .env
docker compose up -d
```

---

## Option 3 — Native Binary

Download and run without Docker at all:

```bash
# Release assets live on GitHub; get.zveltio.com only says which version is current.
V=$(curl -fsSL https://get.zveltio.com/latest.json | grep -o '"version": *"[^"]*"' | cut -d'"' -f4)
BASE=https://github.com/zveltio-devs/zveltio/releases/download/v$V

# Linux x64
curl -fsSL $BASE/zveltio-linux-x64 -o zveltio
chmod +x zveltio

# macOS Apple Silicon
curl -fsSL $BASE/zveltio-macos-arm64 -o zveltio
chmod +x zveltio

# Run
./zveltio migrate
./zveltio start
```

> The engine serves the Studio UI itself — no separate process needed. (The
> installer fetches the pre-built Studio into `studio-dist/` alongside the
> binary; in Docker it's baked into the image.)

---

## Option 4 — Compose Builder

Configure interactively and download a custom `docker-compose.yml`:

**[https://get.zveltio.com/builder](https://get.zveltio.com/builder)**

Choose components, ports, extensions, and deployment mode. Download the generated files.

---

## Post-Install Steps

### 1. Run Migrations

```bash
# CLI
zveltio migrate

# Or Docker
docker compose run --rm engine migrate
```

### 2. Create Admin Account

The engine binary creates the first account in-process, through the same
better-auth sign-up an invitation uses, with no HTTP route open (the installer
runs this step for you). It needs `DATABASE_URL` and `BETTER_AUTH_SECRET` (both in
the install's `.env`):

```bash
read -rs PW   # type the password; it stays out of argv and shell history

# Installed binary (sudo: it reads the install's .env)
printf '%s' "$PW" | sudo zveltio create-god --email admin@your-org.com

# Or Docker
printf '%s' "$PW" | docker compose run -T --rm engine create-god --email admin@your-org.com
```

Without `--password`, the command reads the password from stdin (one trailing
newline is dropped). `--password '<password>'` still works, but any local user
sees an argument while the command runs (`ps`), and it lands in shell history.

The password follows [the rule for every account](../engine/authentication.md#which-passwords-are-accepted)
(12 to 128 characters, not a common one) and is refused otherwise. The command is refused once the instance has its god: handing
the role to another account is recovery (`RECOVERY_TOKEN`, see
[authorization.md](../engine/authorization.md)), which promotes an existing
account and never creates one. The creation writes a `user.created` audit row
(`metadata.reason = "first_admin"`). `--name` sets the display name (default: the
part of the email before `@`).

The developer CLI's `zveltio create-god` (package `@zveltio/cli`) is a
different command: it works over HTTP and is meant for recovery, see
[cli.md](../engine/cli.md#zveltio-create-god).

Invite day-to-day administrators from Studio. Installing or enabling extensions
also needs a second factor on the account; see
[cli.md](../engine/cli.md#zveltio-extensions-enable-name).

### 3. Verify Installation

```bash
curl http://localhost:3000/api/health
```

Expected:

```json
{ "status": "ok" }
```

### 4. Access Studio

Open **http://localhost:3000/admin** and log in with the admin account created above.

---

## Updating

```bash
# Check for updates
zveltio update --check

# Update to latest
zveltio update

# Update to specific version
zveltio update --version 3.0.0-beta.12
```

The `update` command backs up your `.env`, pulls the new image/binary, runs migrations, and restarts the engine.

A native install updates with its own script, which first replaces itself with the
target version's, checked against the release's checksums:

```bash
sudo bash /opt/zveltio/update.sh
```

**From a beta to `3.0.0-rc.1` or later, go through `3.0.0-beta.160`.** Later versions replace
the beta's migrations with one file and refuse a database that did not run them all. The
updater says so and changes nothing. Update twice:

```bash
sudo ZVELTIO_VERSION=v3.0.0-beta.160 bash /opt/zveltio/update.sh
sudo bash /opt/zveltio/update.sh
```

An install made up to `3.0.0-beta.152` has a script that does not replace itself. Fetch
the new one once, before the next update:

```bash
sudo curl -fsSL https://raw.githubusercontent.com/zveltio-devs/zveltio/master/install/update.sh -o /opt/zveltio/update.sh
```

---

## CLI Reference

```bash
zveltio start           # Start engine (production)
zveltio dev             # Start engine (development, hot reload)
zveltio migrate         # Run pending migrations
zveltio rollback        # Rollback last migration
zveltio create-god      # Recovery: another super-admin, with RECOVERY_TOKEN
zveltio update          # Update to latest version
zveltio update --check  # Check for available updates
zveltio install <ext>   # Install an extension
zveltio extensions list # List installed extensions
zveltio generate-types  # Generate TypeScript types from collections
zveltio version         # Show current version
```

---

## Troubleshooting

### Database not connecting

```bash
docker compose ps
docker compose logs postgres
# Verify POSTGRES_PASSWORD is set in .env
```

### The installer stops on a volume of an earlier install

PostgreSQL keeps the password its volume was created with, so a new `.env` cannot open
an old database. When `.env` is missing and the volume `<directory>_postgres_data`
exists, the installer stops and changes nothing in it. Put the old `.env` back and run it
again, install in a directory with another name, or, if the data is not needed, delete
the volume yourself with the command it prints.

### Port already in use

Edit `.env` and change the conflicting port:

```env
PORT=3001
POSTGRES_PORT=5433
VALKEY_PORT=6380
S3_PORT=8334
```

### Engine not starting

```bash
# View logs
docker compose logs engine
# or (native)
cat zveltio/zveltio.log
```

---

## Environment Variables Reference

| Variable | Required | Description |
|---|---|---|
| `DATABASE_URL` | ✅ | PostgreSQL connection string |
| `BETTER_AUTH_SECRET` | ✅ | Secret for HMAC signing (min 32 chars, `openssl rand -hex 32`) |
| `VALKEY_URL` | ✅ | Valkey connection string (e.g. `redis://:password@host:6379`) |
| `PORT` | — | HTTP port (default: `3000`) |
| `NODE_ENV` | — | `production` (also when unset) / `development` / `test`. Only `development` and `test` turn the production guards off |
| `MAIL_ENCRYPTION_KEY` | optional | Seals nothing the engine or a first-party extension writes today: mail 2.0 stores its passwords as `secret` fields under `FIELD_ENCRYPTION_KEY`. Set it only to read `aes256gcm:` values left by mail 1.x, or for an extension that seals with `keyring: 'mail'` (`openssl rand -hex 32`) |
| `METRICS_TOKEN` | ✅ | Bearer token protecting `GET /metrics`, shared with Prometheus; both installers (Docker and native) generate it. If unset, `/metrics` returns 403 (and the repository's `docker-compose.yml` refuses to start). |
| `TRUSTED_PROXY` | — | Set to `true` to trust `X-Forwarded-For` headers (behind nginx/ALB) |
| `TRUSTED_PROXY_HOPS` | — | How many proxies of yours a request passes (default: `1`); [how to check](security-model.md#running-behind-a-proxy) |

### Extension settings

An extension never reads the engine's environment. It is handed only the
variables named `ZVELTIO_EXT_<EXTENSION>__<KEY>` (two underscores), with the
prefix stripped, and sees nothing else — not `DATABASE_URL`, not
`BETTER_AUTH_SECRET`, and not another extension's keys. `<EXTENSION>` is the
extension name uppercased with every character other than a letter or digit
replaced by `_`, so `finance/banking` reads `ZVELTIO_EXT_FINANCE_BANKING__*`. The
last `__` ends the name, so `ZVELTIO_EXT_BILLING__STRIPE_KEY` is `billing`'s and
`ZVELTIO_EXT_BILLING_STRIPE__KEY` is `billing-stripe`'s.

The single-underscore spelling `ZVELTIO_EXT_<EXTENSION>_<KEY>` is not read
(ADR 0063): rename those variables; the engine names each one left at load, with
its new spelling. The engine's own `ZVELTIO_EXT_TRANSPORT` and
`ZVELTIO_EXT_RUNNER_*` reach no extension.

| Variable | Extension | Description |
|----------|-----------|-------------|
| `ZVELTIO_EXT_BILLING__STRIPE_WEBHOOK_SECRET` | `billing` | Stripe webhook HMAC secret |
| `ZVELTIO_EXT_SMS__TWILIO_ACCOUNT_SID` | `sms` | Twilio account SID |
| `ZVELTIO_EXT_SMS__TWILIO_AUTH_TOKEN` | `sms` | Twilio auth token |
| `ZVELTIO_EXT_SMS__TWILIO_FROM_NUMBER` | `sms` | Sender number |
| `ZVELTIO_EXT_SMS__VONAGE_API_KEY` | `sms` | Vonage API key |
| `ZVELTIO_EXT_SMS__VONAGE_API_SECRET` | `sms` | Vonage API secret |
| `ZVELTIO_EXT_SMS__VONAGE_FROM_NUMBER` | `sms` | Sender number |

The unprefixed forms (`STRIPE_WEBHOOK_SECRET`, `TWILIO_AUTH_TOKEN`, …) are no
longer read. AI providers moved further: they are
rows of the `ai` extension's `ai_providers` collection, managed from the admin
UI, not environment variables at all.

---

## Development Setup

> For contributors or those building extensions. See
> [`CONTRIBUTING.md`](../../CONTRIBUTING.md) for footguns (`EXTENSIONS_DIR`, CORS,
> `studio-dist/`).

```bash
git clone https://github.com/zveltio-devs/zveltio.git
git clone https://github.com/zveltio-devs/zveltio-extensions.git   # sibling repo
cd zveltio
bun install

# Write .env with new secrets
cp .env.example .env
for name in POSTGRES_PASSWORD VALKEY_PASSWORD S3_ACCESS_KEY S3_SECRET_KEY METRICS_TOKEN \
            GRAFANA_ADMIN_PASSWORD BETTER_AUTH_SECRET FIELD_ENCRYPTION_KEY; do
  sed -i.bak "s|^$name=\$|$name=$(openssl rand -hex 32)|" .env && rm .env.bak
done
cat >> .env <<'EOF'
DATABASE_URL=postgresql://zveltio:${POSTGRES_PASSWORD}@localhost:5432/zveltio
VALKEY_URL=redis://:${VALKEY_PASSWORD}@localhost:6379
EOF
# Recommended: EXTENSIONS_DIR=/absolute/path/to/zveltio-extensions
# Split Studio dev: CORS_ORIGINS includes http://localhost:5173

# Start Postgres and Valkey
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d db cache

# Run migrations
(cd packages/engine && bun run db:init)

# Embed Studio (or skip and use split dev with VITE_ENGINE_URL)
bun run studio:build && bun run studio:embed

# Start engine (hot reload)
cd packages/engine && bun run dev

# Optional — Studio with HMR (second terminal)
cd packages/studio
VITE_ENGINE_URL=http://localhost:3000 bun run dev
```

**Access:**

- Engine API: http://localhost:3000 (or `PORT` in `.env`)
- Studio embedded: http://localhost:3000/admin
- Studio dev: http://localhost:5173/admin (requires `VITE_ENGINE_URL` + CORS)

---

## Next Steps

- [Configuration Reference](/configuration)
- [Authorization & RBAC](/authorization)
- [Extensions](/extensions)
- [Deployment to Production](/deployment)
- [Horizontal Scaling](/horizontal-scaling)
