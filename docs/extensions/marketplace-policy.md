# Zveltio Marketplace Policy

> Status: **v1.0 (effective at 1.0.0-beta.1)** — the review queue,
> enforcement, and tooling described here are all live in code.
> What's NOT live yet is the human review team / SLA / takedown
> committee — those are operational decisions documented separately.
> Until the team is staffed, community submissions land in `pending`
> and stay there; nothing auto-publishes.

## 0. Mechanics — what runs in code (alpha.129 → beta.2)

| Mechanic | Where |
| --- | --- |
| New submissions land `status = 'pending'` | `zveltio-registry/src/routes/publish.ts` |
| Public catalog filters `status = 'published'` only | `zveltio-registry/src/routes/store.ts` |
| Download refuses non-published with HTTP 403 | same |
| Engine surfaces "pending review" message on 403 download | `zveltio/packages/engine/src/lib/extension-loader.ts` |
| Admin endpoints (approve / reject / takedown / pending / publishers) | `zveltio-registry/src/routes/admin.ts` |
| CLI admin commands: `zveltio admin marketplace ...` | `zveltio/packages/cli/src/commands/admin-marketplace.ts` |
| Publisher status command: `zveltio extension status <name>` | `zveltio/packages/cli/src/commands/extension-status.ts` |
| **Publisher tier stored per extension** (`publisher_tier`, captured from the signing key at publish) | migration `010_publisher_tier_on_extensions.sql` |
| **Single isolation-policy module** (tier → allowed isolation) shared by submit / approve / catalog | `zveltio-registry/src/lib/policy.ts` |
| **Submit refuses community `inline` with 422** before it enters the queue | `publish.ts` (beta.2) |
| **Approve re-checks the archive** as a safety net (422 if violated) | `admin.ts` (beta.2) |
| **Catalog exposes `publisher_tier` + `allows_inline`** | `store.ts` (beta.2) |
| **`GET /api/dev/publisher/self`** returns the caller's tier (CLI uses it pre-pack) | `dev.ts` (beta.2) |
| **CLI pack auto-injects `worker`** for community; `validate` hard-fails community `inline` | `extension-pack.ts` / `extension-validate.ts` (beta.2) |
| Engine reads `publisher_tier` (fallback `is_official`); refuses `inline` for community/unknown at enable | `extension-loader.ts` (alpha.124 → beta.2) |
| Trust chain: archive SHA-256 verified end-to-end (publisher → R2 → engine) | alpha.123 / .124 |
| Audit trail (`reviewed_by` / `reviewed_at` / `reviewed_note` / `taken_down_*`) | migration `008_review_queue.sql` |

## 1. Submission ground rules

Every submitted extension MUST:

1. **Ship a bundled engine artifact.** No `.ts`-only extensions.
   `manifest.engine.bundled` MUST be `true` and the bundle's
   SHA-256 MUST match `manifest.integrity.engineSha256`. Built via
   `zveltio extension pack` (canonical) or via the
   `@zveltio/sdk/build` plugin (custom pipelines).

2. **Be signed.** `.zvext` archives are accompanied by a `.zvext.sig`
   envelope produced by `zveltio extension publish`. The publisher's
   key must be enrolled in the registry's allowed-publishers table.
   Unsigned submissions are rejected at upload.

3. **Declare its data; create none.** Collections are declared in
   `schema/collections/` and listed in the manifest's `collections`;
   the engine creates them and owns their structure (ADR 0002). An
   extension ships no migration, no table name and no SQL
   ([authoring.md](authoring.md#collections--declared-created-by-the-engine)).
   A legacy v1 extension that still ships `engine.getMigrations()` must
   return paths that exist on disk.

4. **Pass `zveltio extension validate`** with zero errors. The
   command checks manifest schema, peer-dep allow-list, bundle
   presence + hash, migration paths, and bundle size budgets.

5. **Ship a CI workflow** (the `extension create` scaffold writes one
   for you) that runs validate + pack + hash verify on every PR.
   Submissions whose CI is red are rejected.

## 2. Isolation requirements

The manifest does not choose where an extension runs: `engine.isolation` was
removed (extension-api v2 entry 14, ADR 0062), `zveltio extension validate`
refuses a manifest that declares it, and the registry ignores it if an older
CLI still sends it. The engine decides:

| Publisher tier | Where it runs |
| --- | --- |
| First-party (Zveltio team) | the runner at level 0, or inline if it is on the engine's `INLINE_EXTENSIONS` list (ADR 0062) |
| Verified (source read by the Zveltio team) | **the runner** (until `host.collections`, RFC extension-model-v3 phase B) |
| **Community / third-party** | **the runner** |

### What earns `verified` (decided 2026-08-04)

**A member of the Zveltio team read the source of that version.** Nothing
else qualifies: not a signed contract, not a passing CI run, not a
recognisable company name. Automated checks are a precondition, never the
grant — a scan catches carelessness, and the tier exists to answer a
different question, which is whether this code may run in the same process
as the database credentials.

The criterion is written down because the label does security work. Without
a definition, `verified` degrades into "we know these people", and
`tierAllowsInline()` turns that feeling into in-process execution on every
operator's server. If reading the code is not practical for a submission,
the answer is `community` plus worker isolation — not a lowered bar.

Verification is **per version**, which the mechanism already enforces:
every publish inserts at `status: 'pending'` regardless of the publisher's
tier, so a verified publisher's next release cannot reach an operator until
it is approved. Approval means the reading happened. Approving without
reading grants inline execution to code nobody has seen, and the system has
no way to detect that — this document is the only control on it.

The tier lives on `allowed_publishers.tier` and is copied onto each
extension at publish (`extensions.publisher_tier`). As of beta.2 it is
**enforced at four points**, not just at enable — see §0. A community
publisher cannot get an `inline` extension into the queue (submit 422),
past review (approve 422), or onto an engine (enable refuse); the CLI
pre-empts all three by auto-injecting `worker` at pack time. Verified
status is granted manually by an admin via `enroll-publisher --tier verified`.

**Since RFC extension-model-v3 phase A, `verified` runs in a worker too.**
Inline code receives `ctx.db`, raw SQL with no boundary, and the RFC allows
third-party code no SQL. A reviewed version becomes level 1 (certified) once
`host.collections` is its only data path (phase B), and still runs isolated:
since 2026-11-16 only first-party code runs inline, and since ADR 0062 only
the first-party extensions on the engine's shrinking inline list. The
engine enforces this; the registry no longer checks isolation at submit.

Running on the runner (worker isolation) gives:

- Crash isolation: a panic in the extension doesn't take the engine
  down. Auto-respawn with exponential backoff.
- A process of its own: in production on the extension runner, under
  a uid that cannot read the engine's files, environment or
  processes, with no database connection and no network: routes and
  actions have no egress, and a job reaches the network only through
  the engine, for the authorities its manifest declares and the
  operator consents to (ADR 0022). Production refuses the extension when no
  runner answers; it never runs it in the engine's process.
- SQL is proxied through the host, which restricts it to user-data
  tables (`zvd_*`) and the extension's own `zv_<ext>_*` namespace,
  runs it on a reserved connection (so a second statement after a
  semicolon is rejected by the server) and caps it with a
  statement timeout.
- Hang detection: 30s ping / 60s pong timeout terminates a stuck
  handler and respawns the worker.

What worker isolation does NOT give:

- **Engine-side field types, cron schedules or a cleanup hook.** All
  three require running the extension's code in the engine process,
  which worker isolation exists to avoid — the entry module is not
  imported there at all. Only the extensions on the engine's inline list
  (ADR 0062) could keep them; no first-party extension uses them today.
- **An adversarially-tested sandbox.** The extension runner is an OS
  boundary (uid, cgroup, network), not a sandbox anyone has attacked.
  Publisher tier and signature decide *whether* code runs; the runner
  constrains it once it does.
- **Tenant-scoped SQL.** The host runs a worker's query on the engine
  pool, not inside the caller's tenant transaction, so it is not
  RLS-scoped. The table policy above is what limits it today.

- Transaction-control SQL. A worker cannot send `BEGIN`/`COMMIT`/`SAVEPOINT`;
  a route request is one transaction, and `ctx.db.transaction()` is a
  savepoint in it or, outside a request, a transaction the engine holds for
  the callback (developer-guide.md, worker isolation).
- Streaming responses. Bodies are buffered as text across the IPC
  hop.

See `developer-guide.md` §13.5 for the full 3-tier policy
including the "future Tier 3" (subprocess / WASM) that isn't
implemented today.

## 3. Permissions

Every extension declares `manifest.permissions[]`, the capabilities the
engine mediates. The list and what each grants is in
[developer-guide.md §4 Capabilities](developer-guide.md#capabilities); an
unknown value fails the manifest. `database`, `settings` and `network` are
accepted for backwards compatibility and grant nothing.

An extension carries no authorization logic: its collections and actions are
reached under the tenant's grants, row rules and column permissions, which
the engine applies. Outbound network is what a job's `egress` declares and
the operator consents to (ADR 0022); routes and actions have none.

Submissions requesting `net:<host>`, `secrets`, `data:system` or `ddl` get
extra review.

## 4. Review checklist (reviewer side)

A reviewer assesses a submission against:

- [ ] CI green: validate + pack + hash verify all pass on PR
- [ ] Signature valid; publisher key enrolled
- [ ] Manifest declares `engine.bundled: true` and no `engine.isolation`
- [ ] Data is declared collections only: no migrations, no SQL, no
      table names (a legacy v1 submission: migrations idempotent and no
      name colliding with core engine tables, cf. `content/media` in
      alpha.117)
- [ ] Bundle size within budget (default 50 MB, smaller is better)
- [ ] No obvious credential leaks in `engine/index.ts` (regex scan
      for `BEGIN PRIVATE KEY`, `sk_live_`, …)
- [ ] Capabilities requested match what the code actually uses
- [ ] No authorization logic in the extension (no `resources`,
      `checkPermission`, invented verbs)
- [ ] Studio UI is declared views only (ADR 0042,
      [ui-model.md](ui-model.md)): no code pages, no framed documents
- [ ] Worker-mode extensions don't depend on transactions or
      streaming (call out in submission if they do)
- [ ] README / EXTENSION.md present with: what it does, supported
      Zveltio versions, install steps, configuration env vars

## 5. Lifecycle

- **Publish:** `zveltio extension publish` signs + uploads the
  `.zvext` to the registry. The registry stores it in R2 with an
  `archiveSha256` customMetadata field (alpha.117).
- **Install:** Engine fetches the `.zvext` from the registry, verifies
  the archive SHA-256 against the `X-Archive-Sha256` response header
  (alpha.123), unpacks into `EXTENSIONS_DIR/<name>/`, and verifies
  the engine bundle SHA-256 against `manifest.integrity.engineSha256`
  before any code runs.
- **Enable:** Engine creates the declared collections, or applies a
  later version's additions (a legacy v1 extension: runs its
  migrations), then either imports the bundle
  inline (default) or starts it on the extension runner, a process of
  its own (worker isolation).
  Routes mount under `/ext/<name>/*` (subapp) or at the engine root
  (global, rare).
- **Disable:** Engine unloads the extension; its routes start
  returning 503. Its collections and their rows stay; only a purge
  (`uninstall?purgeData=true`) drops them.
- **Uninstall:** Manual — operator removes the `EXTENSIONS_DIR/<name>/`
  folder. Marketplace removes the catalog entry.
- **Republish:** New version uploaded with same name + higher
  `manifest.version`. Engine notifies on next catalog refresh.

## 6. Takedown criteria

A submission may be removed from the marketplace if:

- Bundle hash drifts between published versions (silent tampering)
- Extension causes engine crashes that aren't caught by worker
  isolation (escape via Bun runtime bugs)
- Reported security vulnerability with no publisher response within
  72 hours
- Publisher requests removal
- Legal compliance issue (DMCA, GDPR data-processor agreements, etc.)

## 7. Versioning

Extensions follow semver. `manifest.zveltioMinVersion` declares the
oldest engine version the bundle works against; the engine refuses
to load extensions whose minimum is newer than its own version.

Engine major version bumps (`1.x` → `2.x`) are the only times the
extension contract may break in incompatible ways. Patch and minor
engine releases stay backward-compatible — your extension keeps
working without a re-pack as long as you're within the declared
`zveltioMinVersion` / `zveltioMaxVersion` window.

---

This document will evolve as the marketplace matures. Feedback to
`extensions@zveltio.com` or via GitHub issues on the `zveltio` repo.

## 8. Operator runbook (alpha.129+)

### Daily — process the review queue

```bash
# 1. Sign in to https://registry.zveltio.com as admin, copy session cookie.
export ZVELTIO_ADMIN_COOKIE='better-auth.session_token=...'

# 2. List pending submissions
zveltio admin marketplace pending

# 3. Inspect the submission
#    - Pull the .zvext from the registry storage URL
#    - Unzip, read engine/index.ts (or the bundle)
#    - Confirm manifest matches §4 checklist below

# 4. Decision
zveltio admin marketplace approve <name-or-id> --note "Reviewed by alice; signed off OK"
# or
zveltio admin marketplace reject <name-or-id> --reason "engine/index.ts contains hardcoded API key (line 42)"
```

### As-needed — takedown after publication

```bash
zveltio admin marketplace takedown <extensionId> --reason "Security advisory CVE-2026-XXXX — leaks tenant_id in error responses"
```

The extension's download endpoint immediately returns 403; existing
installs keep running (engine doesn't poll status post-install), but
no new installs succeed.

### As-needed — onboard a new publisher

```bash
# Publisher generates their Ed25519 key locally:
zveltio keys generate

# They send you the public JWK (e.g. ~/.zveltio/keys/their-key.pub.jwk).
# You enroll it:
zveltio admin marketplace enroll-publisher \
  --name "Acme Software" \
  --email "publisher@acme.example" \
  --key-id "acme-prod-2026" \
  --key-file ./their-key.pub.jwk \
  --tier community
```

### To suspend a publisher

```bash
# Get publisher id
zveltio admin marketplace publishers

# Suspend (existing extensions stay published; future submissions blocked)
curl -X PATCH https://registry.zveltio.com/api/admin/publishers/<id> \
  -H "Cookie: $ZVELTIO_ADMIN_COOKIE" \
  -H "Content-Type: application/json" \
  -d '{"status":"suspended","notes":"Multiple low-quality submissions"}'
```

## 9. SLA & process — for the operator to fill in

Once the review team is staffed:

- **Initial response SLA** — how long does a publisher wait between
  submission and first response? (Suggest: 7 business days for v1.)
- **Reviewer assignment** — round-robin? Specialized by category?
- **Escalation path** — who decides on edge cases?
- **Appeal process** — what does a rejected publisher do next?
- **Takedown trigger criteria** — what evidence is required before
  pulling a published extension?

These belong in a separate ops doc, not here. The CODE is ready;
the PROCESS is the operator's call.
