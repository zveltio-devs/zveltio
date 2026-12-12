# Zveltio Security Model

Living document. Operators should read this before exposing an engine to
the public internet.

---

## Supported & tested surface

The trusted deployment surface is **Linux (x64/arm64) and macOS** — these are
the only targets a release binary is built for and the only platforms the test
suite runs against in CI. There is no Windows binary; do not run a production
engine on native Windows. Development is supported on Linux, macOS, and WSL2.
See [README → Supported platforms](../README.md#supported-platforms) for the
full matrix and the native-Windows test caveat.

---

## Cookie security & CSRF

Zveltio relies on **SameSite cookies + HMAC-signed session tokens** for
CSRF defence, not a separate CSRF token. This is the modern, standard
SPA pattern (used by GitHub, Vercel, Linear). It works because:

- Better-Auth's `better-auth.session_token` cookie has
  `HttpOnly + SameSite=Lax + Secure (in prod)`. `SameSite=Lax` means
  browsers refuse to attach the cookie to a cross-site POST/PUT/PATCH/
  DELETE — so a malicious `evil.com` form submitting to
  `engine.example.com/api/data/users` arrives without the cookie and is
  rejected at auth.
- The cookie value itself is signed with HMAC-SHA256 over the random
  token using `BETTER_AUTH_SECRET`. Even an attacker who steals the
  cookie name can't forge a session without that server-side secret.
- The studio fetches go through `$lib/api.ts`, which sets
  `credentials: 'include'` and uses same-origin paths.

**CSRF tokens are not required.** A double-submit token would add no
real defence on top of `SameSite=Lax` for state-changing requests, and
the engine would still have to issue + verify them — extra surface for
the same guarantee.

### Cross-origin deployments (`CROSS_DOMAIN_AUTH=true`)

If Studio runs on a different origin than the engine (multi-domain
SaaS), the `SameSite=Lax` cookie is dropped on every cross-origin
request and auth breaks. Set `CROSS_DOMAIN_AUTH=true` to switch to
`SameSite=None; Secure`. Caveats:

- **`Secure` is required** by browsers whenever `SameSite=None` is set.
  HTTPS-only — `http://` deployments won't work.
- **CORS** must be configured: set `CORS_ORIGINS=https://studio.example.com,…`.
- Modern browsers refuse third-party cookies entirely in many contexts
  (Safari ITP, Firefox ETP, Chrome's cookie phase-out). Cross-domain
  SSO over cookies is fragile — prefer a single-origin proxy when you
  can.

---

## Content Security Policy

`/admin/*` ships with a strict CSP including:

- `script-src 'self' 'nonce-{per-request}' 'strict-dynamic' 'unsafe-inline'`
- `style-src 'self' 'unsafe-inline'`
- `frame-ancestors 'none'` (clickjacking)
- `object-src 'none'`
- `form-action 'self'`
- `base-uri 'self'`

Modern browsers ignore `'unsafe-inline'` once a nonce is present
(CSP3). We keep it as a fallback so Studio loads on browsers that
don't understand nonces yet (very rare in 2026; we'll remove once
telemetry shows zero hits on the legacy code path).

### Nonce + HTML caching

The HTML response (`/admin/index.html` and the SPA fallback) is served
with `Cache-Control: no-store` precisely because the CSP nonce is
regenerated per request. Browsers must not cache the document, but the
hashed JS/CSS bundles under `/_app/immutable/` keep the long-cache
header — they don't contain the nonce.

---

## Authentication paths

| Path | Method | Auth | Notes |
|---|---|---|---|
| `/api/auth/*` | Better-Auth | password / OAuth / passkey / magic-link | Built-in |
| `/api/auth/sign-in/sso`, `/api/auth/sso/*` | SAML 2.0 / OIDC (engine providers, ADR 0064) | IdP-asserted: a signed SAML assertion (exactly one, answering this engine's request, once) or an OIDC code exchange with PKCE and a verified ID token | Off unless `ZVELTIO_SSO_ENABLED=1`. A provider is a record of one tenant (`zv_sso_providers`), managed by that tenant's administrator at `/api/admin/sso-providers` (step-up, console host); its URLs must be `https:` and, where fetched, public unless a trusted origin; the ACS refuses an assertion posted by a browser that did not start the sign-in; the request role holds no privilege on it. The tenant a sign-in admits a person to is the provider's, never the request's: a non-member is refused `not_a_member`, nothing is linked or created until the provider's domain is proven by a DNS TXT record (`_zveltio-sso.<domain>`), an existing account is then linked only under the engine's claim rule (never god, an instance administrator or another tenant's administrator), a disabled one is refused; each outcome is audited in the provider's tenant with a keyed hash of the IdP subject. better-auth's provider-management endpoints are not mounted |
| `/ext/auth/scim/v2/*` | SCIM 2.0 | Engine API key (`Authorization: Bearer zvk_…`, scope `$ext:auth/scim`) | `host.identity` directory (ADR 0039 decision 9) on caller routes (ADR 0045): only a tenant administrator, or a key one issued, provisions; the provider reaches only the accounts it provisioned, in its tenant; audited with the provider as actor and the key as caller |
| `/api/sign-in/providers` | GET | none | The sign-in providers of the extensions on in the tenant, for a front end's sign-in page |
| `/api/api-keys/*` | session key for management | `X-API-Key` / `Authorization: Bearer zvk_…` for usage | HMAC-SHA256 of key stored, never plaintext |

### Rate-limiting

| Path | Limit |
|---|---|
| `/api/auth/sign-in/*` | 10/min/IP |
| `/api/auth/sign-up/*` | 10/min/IP |
| `/api/auth/forgot-password` | 10/min/IP |
| `/api/data/*` writes | 60/min/user |
| `/api/data/*` deletes (collection-level) | 10/min/user |
| `/api/*` (default) | 200/min/user |

Pre-auth surfaces get their own budgets rather than a share of one, because
they are unrelated and a shared bucket means exhausting one locks out the
others for the same address:

| Surface | Limit |
|---|---|
| `/ext/forms/public/*` | 20/min |
| `/ext/storage/cloud/share/*` | 10/min (a password prompt that does not look like one) |
| `/ext/auth/scim/v2/*` | 100/min (machine-to-machine, provisions in bulk) |
| public edge-function invoke | 60/min |
| `POST /api/permissions/bootstrap` | 5/15min |

### Running behind a proxy

`TRUSTED_PROXY=true` is required when running behind nginx/Caddy/Cloudflare
to honour `X-Forwarded-For`. Without it, every client behind the proxy
shares the same rate-limit bucket. The middleware warns once at boot if
it detects forwarded headers without `TRUSTED_PROXY` set.

**Your edge must strip the inbound `X-Forwarded-For` before setting its
own.** This is the half that matters and it is not optional. With
`TRUSTED_PROXY=true` the engine believes the first address in that header,
so if the edge appends to a client-supplied value instead of replacing it,
any caller picks their own identity: a new one per request evades every
limit above, and a chosen one attributes their traffic to somebody else.
An engine reachable directly from the internet must leave `TRUSTED_PROXY`
unset, which is why it is not the default.

Identity falls back to the TCP peer address when no trusted header is
present, so a direct-to-engine deployment is still limited per client.

---

## Secrets at rest

`FIELD_ENCRYPTION_KEY` (32 bytes / 64 hex chars), or the list
`FIELD_ENCRYPTION_KEYS` whose first entry is current (ADR 0059), is the master
key for field-level encryption:

- Collection fields with `encrypted: true` are AES-256-GCM encrypted
  before insert and decrypted on read, as `enc:v2:` values bound to the row's
  tenant, collection, field and id: a copy in another row does not decrypt
  ([security.md](security.md#rotating-field_encryption_key-and-mail_encryption_key)).
  `enc:v1:` values written before bind nothing and still decrypt anywhere, so
  a write whose value already starts with `enc:v1:` or `enc:v2:` is refused
  (422; a webhook `secret`, 400): stored as given, it would read back as the
  plaintext of ciphertext copied from elsewhere. A `secret` field instead
  encrypts such a value again (ADR 0024).
- Mail account passwords are `secret` fields, encrypted under
  `FIELD_ENCRYPTION_KEY` like any other. `MAIL_ENCRYPTION_KEY` only reads
  `aes256gcm:` values left by mail 1.x and serves extensions that seal with
  `keyring: 'mail'`.

If `FIELD_ENCRYPTION_KEY` is unset, the engine logs a loud warning at
boot listing every collection that has an `encrypted: true` field but
will be persisted in plaintext — see `lib/field-crypto.ts::checkFieldEncryptionAtBoot`.

Generate with: `openssl rand -hex 32`.

---

## Edge functions / scripts sandbox

User-supplied JavaScript (edge-functions, flow `run_script` steps) runs
in a Bun process of its own — in production always on the extension runner,
under a uid that is not the engine's (ADR 0058, below) — with
**`lockdownGlobals()`** applied before user code executes:

- `Bun`, `process`, `Worker`, `Function`, `eval`, `require`, `module`,
  `exports`, `__dirname`, `__filename`, `importScripts` are replaced
  with non-configurable getter-throwers on `globalThis`.
- The `.constructor` slot on every kind of function prototype
  (Function, AsyncFunction, GeneratorFunction, AsyncGeneratorFunction)
  is replaced with a throwing stub, closing the classic
  `(()=>{}).constructor("return Bun")()` escape vector.
- `fetch` is replaced with `safeFetch` which blocks loopback /
  metadata-service / RFC1918 destinations (SSRF defence) and refuses
  non-http(s) schemes. The block list is applied to the literal host in
  every IP encoding (hex / octal / decimal / IPv4-mapped IPv6) **and to
  every address the hostname RESOLVES to** — otherwise an attacker-owned
  name with an A record pointing at `169.254.169.254` reaches cloud
  metadata untouched. Redirects are followed manually so each hop is
  re-validated. Residual: DNS rebinding between our resolve and fetch's
  connect is not closed, as `fetch` gives no way to pin the connection to
  the validated address.
- Soft limits: 64 MB heap watchdog, default 5s wall-clock.
- Egress: an edge function lists the hosts it calls in its `egress` column, a
  flow `run_script` step in the `egress` list of its config (same format:
  lower-case `host` or `host:port`). A declared list is served through the
  engine's egress bridge and nothing else is reached. In production a function
  or script that declares nothing reaches nothing: its `fetch` is refused with
  "declares no egress" until it lists its hosts.

## Extension isolation — what it does and does not guarantee

Every extension is **signed and runs as a worker**, first-party included, except
the engine's shrinking inline list (ADR 0062 d1).

Where an extension runs is the engine's choice, never its manifest's:
`engine.isolation` is still accepted and ignored. Only the extensions on
`INLINE_EXTENSIONS` (`lib/extensions/load-phases.ts`) — the fourteen of ADR
0062's porting list, which still reach past the declared model (`register()`,
`ctx.db`, `ctx.internals`) — run inline, and only when the registry's signature
and a first-party catalogue tier hold for them; the list only shrinks, and inline
loading goes with its last entry. Every other extension's code is **never
imported into the engine process** — the loader builds a metadata-only
descriptor from the manifest and the filesystem, and the worker imports the
bundle itself. From there:

- Every worker is declared model only (ADR 0056 d1, amendment 2026-11-21; RFC
  extension-model-v3 phase D slice 4): collections, actions, jobs and declared
  routes — level 0 (registry-signed, first-party catalogue tier), level 2
  (registry-signed, any other tier) or level 3 (operator key, always a worker),
  the only workers that run. The tier comes from the signature, never the name:
  only level 0 may list `"*"` in an action's `reads` / `writes` (ADR 0053 d5,
  ADR 0062 d2). Its `register()`
  may use neither its app nor its `ctx`; the host answers only the `host` calls
  of its declared routes and actions, and any other frame it sends — SQL, a
  service, an event, a `ctx` member, forged or not — runs nothing; it serves
  only the routes its manifest declares; and `engine/migrations/*.sql` refuses
  the load. An unsigned worker never runs, under the test suite's inline
  override too: worker fixtures are signed with a test operator key.
- No SQL crosses from any worker (RFC extension-model-v3 decision 2, phase D
  slice 4): a `db:query` frame is not part of the protocol, and the host runs
  nothing for it. A worker reaches its collections through `host.collections`,
  which the engine answers in the request's transaction under the caller's
  rules. It is handed neither the caller, the tenant id nor a `ctx.config`.
- The extension is a process of its own. In production it runs on the extension
  runner, under a uid that cannot read the engine's files, environment or
  processes, nor another extension's files, with an environment of `NODE_ENV`
  alone and no network until the operator allows one
  ([RFC](../engine/rfc-extension-runner.md)). It reads no extension file at all,
  its own included: the engine sends the signed bundle's bytes when it starts
  the process, and closes the extensions' directory to the runner's uids before
  every start (`0711` on the directory, `0700` on each entry). On systemd the
  unit does not show the directory at all. Production
  refuses a worker-isolated extension when no runner answers, and refuses
  `ZVELTIO_EXT_TRANSPORT=process` — a child under the engine's own uid, which
  reads what the engine reads and is the development transport. Where no
  runner can exist (a non-root container without the runner socket, no systemd)
  the refusal says so (`no extension runner in this container`) and
  `/api/health/deep` shows `workersRefused`; the one-container entrypoint, started
  as root without the capabilities it needs, exits naming them rather than run
  the engine as root without a drop (ADR 0062, F21-F22). A kernel OOM kill of an
  extension's process is logged as such with the extension and key (F23).
- Its CPU is bounded (ADR 0062, F20). On systemd each extension's unit has
  `CPUQuota=10%` (of one core) and `CPUWeight=10`; in compose and Helm the
  runner container shares one core among every extension (`cpus: 1.0`, the
  chart's `1000m` limit), and each process in it, and in one container, runs at
  nice 10 under `RLIMIT_NICE` 0, which its uid cannot undo. A route or action
  that runs past the request's 30 s deadline is answered `504`, and its process
  is pinged: no answer within 2 s and it is killed and respawned, counted as a
  crash (five in ten minutes disable it). Measured on 2 vCPUs, a loop spinning a
  core costs the engine's p95 +53-77% at any priority, SCHED_IDLE included; at
  20% of a core +8-14%, at 10% +3-5% (F26). The cap holds on systemd only: in a container a loop
  can take the container's core until the deadline kills it.
- The isolation decision survives a hot-reload: a re-register restarts the
  worker rather than quietly re-registering the extension in the main thread.
- A worker runs only while it is used (ADR 0062 d3): it is verified at load and
  started by its first call, and stopped — with its whole runner unit on
  systemd — after an idle timeout. Every start verifies its signature again, so
  a file changed on disk after load is refused at the next start (answered
  `503 extension.unavailable`, counted as a crash) rather than run. An idle stop
  is the engine's own and never a crash; any stop the engine did not order still
  is, so idle cycles cannot hide a crash loop from the disable. Always on is an
  operator's latency setting, never the extension's. A start on systemd costs
  two processes in the unit, both under its uid, cgroup, seccomp and socket ban:
  the runner, which keeps listening for the extension's job connections and
  starts every process under the ban, and the extension's runtime. The runner
  loads only its own code (the binary is compiled with `--splitting`), and
  tells systemd when it listens (`Type=notify`). The unit's CPU cap
  (`CPUQuota=10%`) would also bound a start: a cold start spends ~105 ms of CPU,
  which 10% of each 100 ms period stretches to ~1 s. So the engine gives a unit
  it starts from down 20% over a 1 s period for 250 ms (`systemctl set-property
  --runtime`; the runner cannot, since it shares the extension's uid), then puts
  the unit's own quota and the 100 ms period back. The quota it puts back is read
  from the unit's files, never its own runtime drop-ins: a burst never lowers an
  operator's `CPUQuota=`, and `CPUQuota=` (empty) would lift the cap rather than
  restore it (ADR 0062 step 2b, F26). Measured on a 2 vCPU VM, the first action
  of a unit started from down answers in ~275 ms p95; the target is 300 ms p95,
  to be measured again on the minimum recommended server before 1.0 (ADR 0062,
  amendment 2026-11-28).

- A job that runs in the job runner (every job of a worker-isolated extension,
  and any job that declares egress, ADR 0022) is a fresh Bun process per run
  (ADR 0062 d6), on its extension's runner under the same uid, cgroup and socket
  ban. A loader that runs last, just before the job's Bun, adds Landlock (the
  process may read and execute the engine's binary and the libraries it maps,
  and nothing else: no other file, no directory listing, no write, no `/proc` of
  another process), a seccomp filter (no socket; no new process, threads only;
  no `ptrace`, `process_vm_readv/writev` or pidfd of another process; a signal
  to its own pid only — on systemd a job shares its runner's uid, and this
  holds on every kernel, where Landlock scopes signals only from Linux 6.12),
  and a CPU-time limit of twice the
  job's `timeoutSeconds`. Its environment is `BUN_BE_BUN` alone and its code
  arrives over stdin. Measured on systemd and in the one-container image
  (2026-11-30): the job reads nothing the Deno runner it replaced could not,
  except the engine binary (public, and readable by the extension's actions
  anyway) and file metadata (`stat`, which Landlock does not cover: owner,
  size and times of a path it names, never a listing or a byte of it; less
  than the same extension's worker sees, measured, see
  [the RFC](../engine/rfc-extension-runner.md#jobs)). Without Landlock where
  the job would run — asked of the extension's runner, whose container profile
  may refuse it where the engine's does not — no such job runs: they wait in
  their queues, and `GET /api/admin/extensions/health` says why, naming the
  runner (`runner_jobs_wait`).
- An extension's worker, and an edge invocation or flow `run_script` on the
  runner, load the same seccomp filter as a job, without Landlock: it starts
  no process (a child would outlive its kill and,
  in a container, the release of its uid), reaches into no other process and
  signals only itself.

What it costs, and what it still does not give:

- A worker-isolated extension **cannot contribute engine-side field types, cron
  schedules or a cleanup hook.** All three require running its code in the engine
  process, which is the thing being avoided. Only the first-party extensions on
  the engine's `INLINE_EXTENSIONS` list (ADR 0062) run inline and could keep them
  (none uses them today) — only on the registry's signature, kept with their files and
  re-verified at every load, in every `NODE_ENV` (U3; ADR 0056 amendment
  2026-11-21: a source checkout is signed with a development registry key,
  `docs/extensions/signatures.md#a-first-party-source-checkout`).
- The worker is a Bun thread, not a subprocess: there is no per-extension RSS
  accounting or OOM kill, and no OS-level restriction on what the thread can
  reach through `node:fs` or the network beyond the SSRF filter. Treat the
  publisher tier and signature as the controls that decide *whether* code runs,
  and the worker as what constrains it once it does.

The subprocess-per-invocation runner is the **only** runner for edge functions.
The in-process Worker mode was removed: a thread cannot be given a memory
ceiling on this runtime, and it was measured slower than a pre-spawned process.
The engine spawns a fresh Bun process per invocation (`Bun.spawn`) with:

- a minimal env (only `PATH` + `TMPDIR` — no `DATABASE_URL`,
  `BETTER_AUTH_SECRET`, or `FIELD_ENCRYPTION_KEY` leaks into the child);
- piped stdin/stdout/stderr (the child can't read the parent's stdin
  and can only return a single JSON line on stdout);
- a hard `SIGKILL` wall-clock timer at `timeoutMs + 3s` (Worker.terminate
  is best-effort; SIGKILL is enforced by the kernel);
- the same `lockdownGlobals()` JS-level lockdown inside the child, so
  even a successful escape from the sandbox only escapes into a
  separate process address space;
- a refusal of `import()`, checked on the transpiled source. The lockdown
  shadows names, and the module loader is syntax rather than a name — an
  audit rode that straight through to `node:fs`, and `bun:sqlite` was still
  reachable after that was thought closed;
- a memory ceiling applied by the kernel (`EDGE_MEMORY_LIMIT_MB`, default
  1024 MiB): a cgroup v2 scope where one can be created, which bounds RESIDENT
  memory so a 128 MB budget is real, and RLIMIT_AS otherwise, which bounds
  address space and cannot go below ~1 GiB. Only a process can be capped at all
  — Bun ignores `resourceLimits` on a Worker, which is why the Worker runner
  was removed;
- a processor-time ceiling (`EDGE_CPU_LIMIT_S`, default 10s) separate from the
  wall clock, so a function that waits on a slow call is not treated like one
  that spins;
- an SSRF guard generated from `security/url-validator.ts` rather than copied
  beside it, which connects to the address it validated (`Host` +
  `tls.serverName`) so a name cannot resolve twice and answer differently the
  second time.

As the engine's child, all of that would run under the engine's uid, and a
function that escaped the JS lockdown could read what the engine can — its
`/proc/<pid>/environ` included, which holds `DATABASE_URL` and
`BETTER_AUTH_SECRET`. So in production every edge function and every flow
`run_script` runs on the extension runner, whatever its egress (ADR 0058
decision 2): under another uid with no access to the engine's files,
environment or processes, and with no network (RFC extension-runner, steps 5
and 10). Its `fetch` crosses to the engine, which performs it through the SSRF
guard and only to the hosts the function lists in its `egress` field — saved by
the admin who saves the function, which is the approval, validated at save and
audited on every change. A function that lists nothing is refused when it calls
out, until it lists its hosts. `ZVELTIO_EDGE_TRANSPORT=process` stops a
production engine at boot. The engine's child remains only as the named
development placement (`NODE_ENV` `development` or `test`, logged once); an
unset `NODE_ENV` is production, here as for every guard.

Every invocation runs under a uid of its own: in containers from the runner's
`ZVELTIO_EXT_RUNNER_UID_BASE`, on bare metal from 400000 to 465535 (the
`zveltio-ext-runner@edge` instance starts as root with only `CAP_SETUID`,
`CAP_SETGID` and `CAP_KILL`). Keep that range free of other users on the host.

---

## Multi-tenant isolation

Tenant isolation rests on three layers, all required:

1. **`tenant_id UUID` column** on each table, FK to `zv_tenants(id)`.
   Added automatically by `enableRLS(tableName)`.
2. **`ENABLE + FORCE ROW LEVEL SECURITY`** — FORCE matters. Without
   it, the engine connects as the table owner and Postgres lets the
   owner bypass policies; RLS becomes advisory. `enableRLS` issues
   both `ENABLE` and `FORCE`.
3. **`tenant_isolation` policy** comparing `tenant_id` against the
   PostgreSQL session variable `zveltio.current_tenant`, set by
   `tenantMiddleware` at request start via `SET LOCAL` inside a
   transaction.

### Routes touching tenant data MUST use `tenantTrx`

`SET LOCAL` persists only for the connection that owns the transaction.
Routes that read or write tenant-scoped data must use the per-request
transaction handle, not the pool:

```ts
// ❌ wrong — pool may hand to a different connection without the GUC
const rows = await db.selectFrom('zvd_orders').selectAll().execute();

// ✅ right — same connection, GUC active, RLS sees the tenant
const trx = c.get('tenantTrx') ?? db;
const rows = await trx.selectFrom('zvd_orders').selectAll().execute();
```

`routes/data.ts` already does this via `effectiveDb`. Any extension
that exposes a `zvd_*` route must follow the same pattern.

### Tenant scoping of non-DB surfaces

DB queries are not the only place where tenant scoping has to be
enforced. The following surfaces also carry tenant context and would
leak across tenants if treated naively:

| Surface | Mechanism |
|---|---|
| Query result cache (`qc:*` keys) | Cache key namespace is `qc:{tenantId}:{collection}:{hash}`; invalidation is per-tenant; only a read of one unit is cached (ADR 0075). Set by `buildQueryCacheKey` / `invalidateQueryCache`. |
| SSE realtime (`broadcastDataEvent`) | Each `StreamSub` records the tenant id at subscribe time; broadcasts drop messages whose tenant id doesn't match. |
| WebSocket realtime (`broadcastEvent`) | `WSConnection.tenantId` captured at upgrade; `broadcastEvent(collection, event, data, tenantId)` filters strictly on it. |
| Cross-instance bus (`realtimeBus.publish`) | `RealtimeBusMessage.tenantId` carried in the envelope; the receiving engine forwards it to its own `broadcastEvent`. |
| Edge functions subprocess | Bootstrap file lives in a fresh `mkdtemp` dir (mode 0700) to defeat TOCTOU symlink attacks; subprocess runs with the parent's `process.execPath` (not `bun` via PATH) and a minimal env. |

### Backfilling tenant_id

`enableRLS()` is typically run after a table already has data. Existing
rows get `tenant_id = NULL`, and the policy treats NULL as "not equal"
— so they become invisible to every tenant. `enableRLS` now logs a
warning with the orphan count + UPDATE statement. Operators must
backfill BEFORE the table is considered multi-tenant-safe.

### Per-extension tenant isolation status

Tenant isolation rollout is **complete** across the extension catalog
as of zveltio-extensions commit `14b0dd0`. An extension is "tenant-safe"
when ALL of the following are true:

  1. Every table has a `tenant_id UUID` column with
     `DEFAULT NULLIF(current_setting('zveltio.current_tenant', true), '')::uuid`.
  2. ENABLE + FORCE ROW LEVEL SECURITY on each table.
  3. A `tenant_isolation_<table>` policy that compares `tenant_id` to
     the GUC (with the NULL-or-match arm for single-tenant fallback).
  4. Every route in the extension's `engine/routes.ts` resolves DB
     access via `reqDb(c)` (returns `c.get('tenantTrx') ?? db`) — not
     the bare `db` parameter.

| Extension | Status | Migration |
|---|---|---|
| `ai` | ✅ tenant-safe | `001_initial.sql` (folded `009_embeddings_tenant_isolation.sql`) |
| All other DB-bearing extensions (51 total) | ✅ tenant-safe | `002_tenant_rls.sql` |
| `content/pdf-viewer`, `developer/views` | n/a — no DB tables | — |

Rollout completed in zveltio-extensions commit `14b0dd0`; the
`002_tenant_rls.sql` template adds `tenant_id` to every public table
in the extension (DEFAULT `NULLIF(current_setting('zveltio.current_tenant', true), '')::uuid`),
backfills with a `RAISE WARNING` on legacy NULL rows, indexes
`tenant_id`, and enables FORCE RLS with a `tenant_isolation_<table>`
policy. Every route handler in these extensions now resolves DB
access via `reqDb(c)`, returning the tenant-scoped transaction when
`tenantMiddleware` is active and the bare pool otherwise. A CI guard
(`scripts/validate-migration-paths.ts` in zveltio-extensions) blocks
regressions where `getMigrations()` drifts from the actual SQL files
on disk.

Single-tenant deployments (no `tenantMiddleware`, no `X-Tenant-Slug`
header) are unaffected — the policy's NULL-or-match arm passes when
the GUC is empty.

---

## RBAC (per-extension authorization)

Three layers, applied in order, each one strictly stronger than the
last. Operators turn the knob that matches their threat model.

### 1. Authentication guard

Every extension's `app.use('*', async (c, next) => …)` first calls
`auth.api.getSession({ headers })`. No session → 401, no further
checks run. This is the minimum bar; bare auth without any role check
is what the platform shipped with through alpha.66 and is what every
extension had at the start of pass 6.

### 2. `permissionGate(ctx, '<resource>')`

The SDK's `permissionGate` middleware (declared in
[`packages/sdk/src/extension/permission-gate.ts`](../../packages/sdk/src/extension/permission-gate.ts))
is layered AFTER the auth guard and gates the entire extension on a
single Casbin resource string. HTTP method → action mapping is
standard CRUD (`GET → read`, `POST → create`, `PATCH/PUT → update`,
`DELETE → delete`). OPTIONS preflight bypasses (browsers send no
credentials on preflight).

Currently applied to (added in pass 6 + PR #3):

  - `crm`, `hr/{employees,leave,payroll,time-tracking}`,
    `finance/{accounting,banking,expenses,invoicing,quotes,subscriptions}`,
    `operations/{assets,inventory,pos}`, `projects/{helpdesk,management}`,
    `content/media`, `integrations/api-connector`,
    `workflow/checklists`, `data/{import,export}`,
    `compliance/ro/{documents,efactura,etransport,procurement,saft}`,
    `ecommerce/store` (admin namespace only — public storefront stays open).

NOT applied to (intentional — finer-grained protection in place):

| Extension | Why no broad gate |
|---|---|
| `ai` | Each `/embed` and `/search` route does `checkPermission(user.id, body.collection, 'read'/'update')` — finer than a single resource gate. AI touches arbitrary user collections, so per-collection authorization is the correct shape. |
| `developer/graphql` | Leaves the 1.0 catalogue (ADR 0058 decision 8); no gate is described for it here. |
| `content/{drafts,documents}`, `workflow/approvals`, `developer/{api-docs,validation}`, `analytics/quality` | Rich per-route checkPermission already in place (8-13 calls per file). |
| `compliance/gdpr`, `billing`, `developer/database`, `content/document-templates`, `forms` | Admin-only via inline `checkPermission(user.id, 'admin', '*')` or a `requireAdmin` helper. Adding `permissionGate` on top would only allow operators to grant access to non-admin roles via Casbin — useful but not security-critical; deferred. |
| `communications/mail` | Mailbox routes are identity-scoped (operate on the calling user's own mailbox). Broad resource gate would change semantics. |
| `content/page-builder`, `i18n/translations`, `sms`, `storage/cloud` | Per-handler or prefix-scoped guards that would require surgical insertion, not a single `app.use`. Deferred to a structural follow-up. |

### 3. Casbin `g` row (user → role mapping)

`permissionGate` and inline `checkPermission` both delegate to
Casbin's enforcer with the matcher:

```
g(r.sub, p.sub) && (r.obj == p.obj || p.obj == '*') && (r.act == p.act || p.act == '*')
```

For a user to match a `p` policy row (e.g. `('p', 'employee', 'crm', 'read')`),
they must FIRST be mapped to that role via a `g` row:

```sql
INSERT INTO zvd_permissions (ptype, v0, v1, v2)
VALUES ('g', '<user-id>', 'employee', NULL);
```

Migration `077_extension_rbac_defaults.sql` (now folded into the
engine's `001_initial.sql`) seeds `p` rows for the built-in
`employee` and `manager` roles but does NOT map any users to those
roles. **The seed rows have NO effect until operators issue at least
one `g` row.** The Studio Roles UI exposes this mapping. The god role
bypasses all checks (no `g` row needed).

This is the most common operator-side misconfiguration: gate is
strict, policies are seeded, but every non-god user gets 403 because
no `g` rows exist. Surface this in the operator-onboarding flow.

### Mode knob: `EXTENSION_RBAC=strict|permissive`

`strict` (default) — gate denies if no policy matches.
`permissive` — gate becomes audit-mode: it logs every `WOULD DENY`
attempt but lets the request through. Use ONLY during a backfill
pass; flip back to `strict` for production.

---

## Retention

| Table | Default retention | Env var |
|---|---|---|
| `zv_request_logs` | 30 days | `request_log_retention_days` setting |
| `zv_slow_queries` | 30 days | `request_log_retention_days` setting (shared) |
| `zv_audit_log` | 365 days | `AUDIT_LOG_RETENTION_DAYS`, per tenant `AUDIT_LOG_RETENTION_TENANT_DAYS` |
| `zv_sync_tombstones` | 30 days | hard-coded |

Values are whole days, at most 36500. Set to `0` to disable purge for a given
table. A value that is not a whole number of days (`1y`, `30d`) or is larger
purges nothing and logs a warning. Purges run nightly at
03:00 from the garbage collector (`lib/runtime/garbage-collector.ts`), on one
replica. Trashed records are purged by the trash scheduler, not by this sweep.

### Audit trail (ADR 0060)

**Today (migrations 128, 129, 130 and 135, and the external anchor):**

- The request role `zveltio_rls` may only insert and read audit rows; UPDATE,
  DELETE and TRUNCATE are refused, and the boot reconciler keeps it that way.
  A row's `created_at` is the database's `now()` for every role but the table
  owner (migration 135): a row dated ahead would hold its chain's older rows
  past the window, since the purge stops at the first row inside it. The
  owner's import keeps its timestamps, and a restore loads the data before it
  creates the trigger.
- The retention purge is the one path that deletes, as its own role
  `zveltio_audit_purge` (SELECT and DELETE on `zv_audit_log`, SELECT on
  `zv_audit_chain`, nothing else). It purges one chain per transaction — each
  tenant's, a purged tenant's included, and the instance's — and states the
  chain and its window; the database lets it read and delete only that chain's
  rows older than that window, at least one day. Without the role the purge
  fails and logs why. `scripts/bootstrap-db-role.sh` creates it where the
  engine cannot.
- The window is an operator setting: `AUDIT_LOG_RETENTION_DAYS` for every
  chain, and `AUDIT_LOG_RETENTION_TENANT_DAYS=<tenant id>=<days>,…` for a
  tenant under another jurisdiction (longer or shorter; `0` keeps that
  tenant's trail; the instance's own rows follow `AUDIT_LOG_RETENTION_DAYS`).
  A tenant id rather than a slug, so the window still holds for a purged
  tenant's rows. One malformed entry and the nightly run purges no audit row,
  and logs why. Neither a tenant admin nor an instance admin can change it
  from the API.
- No other role may change the trail either, the table owner and a superuser
  included: a trigger refuses UPDATE, DELETE and TRUNCATE on `zv_audit_log` and
  on its chain table `zv_audit_chain` and on `zv_audit_chain_cut`, the purge
  role's expired-row DELETE and its cut aside. The owner can still switch that trigger off, which is DDL; the hash
  chain is what shows what was done meanwhile.
- Each tenant's rows form a SHA-256 hash chain, and the instance's own rows
  (no tenant) another. The engine links every row when its transaction
  commits, one commit at a time per tenant (a transaction advisory lock on the
  tenant, held for the commit only): `hash = SHA-256(prev_hash || content_hash)`,
  from a genesis of 32 zero bytes, where `content_hash` is the SHA-256 of the
  row's canonical form: the jsonb text of
  `[1, id, event_type, user_id, resource_id, resource_type, metadata, ip,
  created_at, tenant_id]` with `created_at` spelled in UTC to the microsecond
  (`1` is the form's version). `zv_audit_chain` holds ids and hashes only; the
  request role cannot read or write it. Rows written before migration 129 were
  chained by it, in `(created_at, id)` order per tenant: the chain shows what
  changed after that point, not before.
- `GET /api/admin/audit/verify` (instance admins, like the rest of
  `/api/admin/audit`) walks every chain from its genesis and answers, per
  tenant, `ok`, the entries it verified, the `genesis` it started from
  (`seq`, `hash`, `cut_at` of the last cut; `null` while nothing was cut) and
  its head (`seq`, `hash`), or the first broken link: `gap` (an entry is
  missing), `link` (an entry does not follow from the one before),
  `row_changed` (the row no longer hashes to its entry), `row_missing` (the row
  is gone and its entry is still there, at the oldest end too). `unchained`
  names a row outside every chain (written with the chain trigger off).
- The purge cuts each chain from its oldest end only. It deletes the chain's
  oldest rows up to the first one still inside the window, and a trigger on
  the delete checks they are the chain's oldest entries, contiguous from its
  genesis — anything else is refused with the delete — then records the new
  genesis (the last cut entry's `seq` and `hash`, and when) in
  `zv_audit_chain_cut` and removes the cut entries. The chain goes on from
  there, from the genesis when every entry was cut. A row deleted any other
  way — the owner with the append-only trigger off — cuts nothing, and verify
  reports it `row_missing`. A row that is missing stops the purge of its chain
  at that row. Migration 130 cut, once, the leading run of entries whose rows
  the purge had deleted under 129 (which left them); a missing row after a row
  still there it left as it was.
- Erasing a user (`DELETE /api/me`, an admin, SCIM, `compliance/gdpr`) deletes
  the profile and leaves the trail as it was: `user_id` keeps the id, which no
  longer names anyone. The engine writes ids, not emails, into its rows.
- Two personal fields stay in the trail by design: the `ip` column and the
  `user_agent` metadata. They are kept for security investigation (GDPR
  art. 6(1)(f), legitimate interest) and only as long as the retention window.
  The identifiers an identity provider sends (a SAML NameID, the
  login a refused sign-in named) are kept only as `subject_hash` /
  `identifier_hash`: HMAC-SHA256 under the current auth secret, scoped to the
  tenant, so one tenant's trail correlates attempts and nobody without the
  secret reads the value back. Rotating the secret starts new hashes;
  correlation does not cross it. Rows an engine up to 3.0.0-beta.134 wrote keep the
  value until retention removes them ([v2-candidates](../extensions/v2-candidates.md)
  entry 11). `ctx.internals.audit` refuses metadata that is not ids,
  numbers, booleans or enum-like tokens (`audit_metadata_refused`, entry 12).
- Purging a tenant leaves its trail, its chain and its cuts; the retention
  purge removes the rows with every other firm's, in the tenant's window.

- The chain alone cannot show its newest rows deleted together with their
  chain entries: what is left is a shorter chain that verifies. So each
  chain's head is anchored outside the database. `AUDIT_ANCHOR_TARGET` names
  where: an absolute directory, or `s3://<bucket>/<prefix>` (with the engine's
  `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` from the
  environment — never the Studio's storage settings, which live in the
  database the anchor guards). At boot and every hour one replica writes a new
  file `zveltio-audit-anchor-<…>.json` holding, per chain, the tenant id, the
  head (`seq`, `hash`; the genesis when every entry was cut), the genesis
  (`seq`, `hash`, or `null`) and when — ids and hashes only, each later than
  the one before even if the clock stepped back. A directory file is written
  whole to a temporary name and linked into place, which refuses an existing
  name, so none is ever rewritten. The engine never creates the directory: an
  absent one is an unmounted target, and verify reports it as an `error`. Object
  storage gets a new key per write, but Bun's S3 client has no conditional PUT:
  write-once there requires the bucket's object lock (retention mode), which the
  operator turns on. Object lock keeps an anchor's version, not its key: a PUT
  to the same key makes a new current version, and that is what a read returns.
  So verify refuses (`error`) an object the store says it last wrote more than
  an hour after the anchor's own date: a replaced anchor. An anchor replaced
  within that hour is not caught. Unset, nothing is anchored, boot says so, and verify
  answers `anchor: { "configured": false }`.
- Verify compares every chain with every anchor in the target, not only the
  newest: it judges the chain against every entry any anchor names for it, each
  at the latest time an anchor named it, and answers its worst status. An anchor
  file must be well formed, named for its own date, and dated no later than a
  day ahead; any other fails verify (`error`). Per anchored chain: `ok` (the anchored entry is still on the chain, unchanged),
  `covered` (a cut past it, the purge's: dated at least a day after the
  anchor, less an hour of clock slack, and not over an hour ahead of now),
  `behind` (the chain ends
  before the anchored entry: its newest rows were removed), `changed` (the
  entry at the anchored `seq` is gone or hashes differently: the chain was
  rewritten, or a cut past it dated sooner or ahead) or `genesis_changed`
  (the genesis moved back or changed). Any of the last three, an anchor that
  cannot be read (`error`), or a target holding no anchor while the database
  holds chains (`missing: true`), makes `ok` false. The boot writes the first
  anchor at once, so a fresh install answers `missing` only until then.
  Entries past an anchored head were not on the chain when the anchor was
  written, so they are younger than it, and the retention purge never cuts a
  row under a day old (the database refuses a shorter window): a cut past
  them sooner is not the purge's — a cut row the database owner writes into
  `zv_audit_chain_cut` and the entries it covers deleted. Before each write
  the engine compares the same way against the anchors of the last day (and
  the newest), and a chain no longer matching keeps its anchored head in the
  new file — the engine does not launder a cut by anchoring the shorter
  chain, and a forged cut dated ahead meets, by the time that date comes, an
  hourly anchor that still contradicts it. Anchors are only added, so
  one added by whoever holds the anchor credentials can raise what a chain is
  held to (a false alarm), never lower it: a newer anchor naming the shorter
  chain, or no chain, does not hide a cut while the older anchors stay. The
  evidence stays until the operator, having looked, re-baselines by pointing
  `AUDIT_ANCHOR_TARGET` at a new, empty prefix or directory; the next write
  starts it. Restoring the database from a backup puts every chain behind its
  anchors in the same way, so a restore needs that re-baseline too.
- What the anchor does not show: rows written after the latest anchor (at
  most an hour's), and whether a cut was due under the operator's window — a
  cut row the database owner forges over entries anchored more than a day
  before it is `covered` like a one-day purge's. A row the owner imports with
  an old date and the purge then cuts within a day of an anchor that had not
  seen it reads `changed` (a false alarm). Write access to
  the target is outside the anchor's threat model: whoever can delete or replace
  anchor files can re-baseline it. Adding files is not enough, so the anchor
  holds against the engine's own credentials only where older anchors cannot be
  deleted: a bucket with object lock in compliance mode, or another machine the
  engine host can only append to. A directory on the same disk survives a
  database rewrite, not a host compromise.

---

## Demo mode

`DEMO_MODE=true` advertises throwaway credentials on `/api/health` so
the login page can prefill them. **The engine never surfaces those
credentials in production** (any `NODE_ENV` but `development` or `test`, unset included) — defence in depth for the
operator-left-a-flag-on case (`DEMO_MODE_ALLOW_IN_PROD` was removed by
ADR 0058). The `demo_mode: true` banner still
shows, so the misconfig stays visible.

---

## Reporting vulnerabilities

Email `security@zveltio.com` (or the org's configured contact). Please
include reproduction steps; we'll respond within 72h.
