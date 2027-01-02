# Zveltio Marketplace Policy

> Who publishes a version: the registry's checks, or a person. A person decides
> a first version and every version that gives them something new to judge
> ([below](#what-a-person-decides)). The review team, its response times and who
> handles an appeal are operational decisions, kept elsewhere.

## 0. Mechanics — what runs in code

| Mechanic | Where |
| --- | --- |
| One listing per name; each submission is a version of it, `pending` until decided | `zveltio-registry/src/lib/submission.ts` |
| What the engine would refuse is refused at publish, with every reason | `zveltio-registry/src/lib/version-checks.ts` |
| Builder: builds the bundle again, validates, tests, scans the dependencies | `zveltio-registry/scripts/build-check.ts` |
| Public catalog filters `status = 'published'` only | `zveltio-registry/src/routes/store.ts` |
| Download refuses non-published with HTTP 403 | same |
| Engine surfaces "pending review" message on 403 download | `zveltio/packages/engine/src/lib/extension-loader.ts` |
| Admin endpoints (approve / certify / reject / takedown / pending / publishers) | `zveltio-registry/src/routes/admin.ts` |
| CLI admin commands: `zveltio admin marketplace ...` | `zveltio/packages/cli/src/commands/admin-marketplace.ts` |
| Publisher status command: `zveltio extension status <name>` | `zveltio/packages/cli/src/commands/extension-status.ts` |
| **Publisher tier and maturity stored per version**, and shown for the published one | migration `017_version_review.sql` |
| **Publisher tiers**; the registry neither requires nor reads where an extension runs | `zveltio-registry/src/lib/policy.ts` |
| **Catalog exposes `publisher_tier`** (what the marketplace shows; it confers nothing) | `store.ts` (beta.2) |
| **Publisher tier signed with each archive**, for its name, version and bytes | `registry-signer.ts` |
| **`GET /api/dev/publisher/self`** returns the caller's tier (CLI uses it pre-pack) | `dev.ts` (beta.2) |
| **`pack` and `validate` refuse a manifest with `engine.isolation`**, as the engine does | `extension-pack.ts` / `extension-validate.ts` |
| Engine takes the tier from that signature at every load and every start, never from the catalogue ([signatures](signatures.md#where-the-tier-comes-from)) | `extension-download.ts`, `load-phases.ts` |
| Trust chain: archive SHA-256 verified end-to-end (publisher → R2 → engine) | alpha.123 / .124 |
| Audit trail of each version: who reviewed and certified it, when, the note | migration `017_version_review.sql` |

## 1. Submission ground rules

Every submitted extension MUST:

1. **Ship a bundled engine artifact.** No `.ts`-only extensions.
   `manifest.engine.bundled` MUST be `true` and the bundle's
   SHA-256 MUST match `manifest.integrity.engineSha256`. Built via
   `zveltio extension pack` (canonical) or via the
   `@zveltio/sdk/build` plugin (custom pipelines).

2. **Be signed.** `.zvext` archives are accompanied by a `.zvext.sig`
   envelope produced by `zveltio extension publish`. The publisher's
   key is enrolled in the registry's allowed-publishers table. A version
   without such a signature always waits for a person.

3. **Declare its data; create none.** Collections are declared in
   `schema/collections/` and listed in the manifest's `collections`;
   the engine creates them and owns their structure (ADR 0002). An
   extension ships no migration, no table name and no SQL
   ([authoring.md](authoring.md#collections--declared-created-by-the-engine)).
   One that ships `engine/migrations/*.sql` is refused at load.

4. **Pass `zveltio extension validate`** with zero errors. The
   command checks manifest schema, peer-dep allow-list, bundle
   presence + hash, migration paths, and bundle size budgets.

5. **Ship its sources and its tests in the archive.** The registry's builder
   makes the bundle again from those sources, byte for byte the same, and runs
   the tests. `zveltio extension pack` and the `extension create` scaffold do
   what this needs.

### What a person decides

Every version goes through the builder. One that passes is published by its
checks, except when there is something new to judge (ADR 0111):

- it is the extension's first version;
- it is not signed with an enrolled key;
- it asks for a [sensitive capability](#3-permissions) or a host that the
  published version did not have;
- its price, description or category changed;
- its publisher is enrolled as `verified`: each version of theirs is read.

A version that fails a check waits for a person, who sees what failed. What
people install does not change until a version is published, and a refused
version changes nothing.

## 2. Isolation requirements

The manifest does not choose where an extension runs: `engine.isolation` was
removed (extension-api v2 entry 14, ADR 0062), and a manifest that has it is
refused by `zveltio extension pack`, `validate` and the engine (ADR 0108). The
engine decides:

| Publisher tier | Where it runs |
| --- | --- |
| First-party (Zveltio team) | the runner at level 0 (ADR 0062) |
| Verified (source read by the Zveltio team) | **the runner** |
| **Community / third-party** | **the runner** |

### What earns `verified` (decided 2026-08-04)

**A member of the Zveltio team read the source of that version.** Nothing
else qualifies: not a signed contract, not a passing CI run, not a
recognisable company name. Automated checks are a precondition, never the
grant — a scan catches carelessness, and the tier exists to answer a
different question, which is whether a person has read what this code does.

The criterion is written down because the label does security work. Without
a definition, `verified` degrades into "we know these people", and an
operator reads the label as a review that never happened. If reading the code
is not practical for a submission, the answer is `community`, not a lowered
bar.

Verification is **per version**. A reviewer who read the source says so with
`--certify`, when they approve the version or later; the registry then signs
that archive as `verified`. The next version starts as `community`, and a
publisher's key never brings the label by itself. Certifying without reading
puts the label on code nobody has seen, and the system has no way to
detect that: this document is the only control on it.

**The tier never changes where an extension runs** (ADR 0062): `verified` and
first-party run on the runner, as `community` does.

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
- No SQL: the engine refuses every statement a worker sends. Data goes
  through `host.collections`, answered by the engine as the caller, in the
  request's transaction.
- Hang detection: 30s ping / 60s pong timeout terminates a stuck
  handler and respawns the worker.

What worker isolation does NOT give:

- **Engine-side field types, `schedules()` or a cleanup hook.** All
  three require running the extension's code in the engine process,
  which worker isolation exists to avoid — the entry module is not
  imported there at all. No extension runs inline any more (ADR 0062 step 6), so none can keep them.
- **An adversarially-tested sandbox.** The extension runner is an OS
  boundary (uid, cgroup, network), not a sandbox anyone has attacked.
  Publisher tier and signature decide *whether* code runs; the runner
  constrains it once it does.
- **Streaming responses.** Bodies are buffered as text across the IPC
  hop.

See [developer-guide.md §13.5](developer-guide.md) for what the runner gives,
item by item.

## 3. Permissions

Every extension declares `manifest.permissions[]`, the capabilities the
engine mediates. The list and what each grants is in
[developer-guide.md §4 Capabilities](developer-guide.md#capabilities); an
unknown or removed name fails the manifest.

An extension carries no authorization logic: its collections and actions are
reached under the tenant's grants, row rules and column permissions, which
the engine applies. Outbound network is what a job's `egress` declares and
the operator consents to (ADR 0022); routes and actions have none.

A version that newly requests `data:system`, `mail:send`, `files:expire`,
`auth:session` or `identity:provision`, or another host in a job's
`egress`, waits for a person.

## 4. Review checklist (reviewer side)

A reviewer assesses a submission against:

- [ ] The builder's report: same bundle, valid, tests, dependencies
- [ ] Signature valid; publisher key enrolled
- [ ] What the version may do that the published one could not (`pending` lists it)
- [ ] Manifest declares `engine.bundled: true` and no `engine.isolation`
- [ ] Data is declared collections only: no migrations, no SQL, no
      table names (a legacy v1 submission: migrations idempotent and no
      name colliding with core engine tables, cf. `content/media` in
      alpha.117)
- [ ] Bundle size within budget (default 50 MB, smaller is better)
- [ ] No obvious credential leaks in `engine/index.ts` (regex scan
      for `BEGIN PRIVATE KEY`, `sk_live_`, …)
- [ ] Capabilities requested match what the code actually uses
- [ ] No authorization logic in the extension (no permission
      checks, no invented verbs)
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
  later version's additions, then runs the bundle on the
  extension runner, a process of its own, from its first use.
  Routes mount under `/ext/<name>/*` (subapp) or at the engine root
  (global, rare).
- **Disable:** Engine unloads the extension; its routes start
  returning 503. Its collections and their rows stay; only a purge
  (`uninstall?purgeData=true`) drops them.
- **Uninstall:** Manual — operator removes the `EXTENSIONS_DIR/<name>/`
  folder. Marketplace removes the catalog entry.
- **Republish:** the same name with a higher `manifest.version`. It is
  published by its checks or by a person ([above](#what-a-person-decides)).
  Engine notifies on next catalog refresh.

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

# 2. List what waits, why, what changed in what it may do, and the builder's report
zveltio admin marketplace pending

# 3. Inspect the submission
#    - Pull the .zvext from the registry storage URL
#    - Unzip, read engine/index.ts (or the bundle)
#    - Confirm manifest matches §4 checklist below

# 4. Decision
zveltio admin marketplace approve <name-or-id> --note "Reviewed by alice; signed off OK"
# or, when you read the source of this version: published as `verified`
zveltio admin marketplace approve <name-or-id> --certify
zveltio admin marketplace certify <version-id>     # one that is already published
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
