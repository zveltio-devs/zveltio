# Security

Two documents cover security, and they answer different questions:

- **This one** — the threat model, what counts as a finding, and the operator's
  hardening guide.
- **[security-model.md](security-model.md)** — the technical model: cookies and
  CSRF, CSP, secrets at rest, sandboxes, per-extension isolation and RBAC,
  retention, and **how to report a vulnerability**.

---

## Reporting a vulnerability

**Do not open a public issue.** Email `security@zveltio.com`. Both repositories
are public, so a committed secret is a disclosed secret and rates accordingly.
Full policy in [security-model.md](security-model.md#reporting-vulnerabilities).

---

## 1. Threat model

Who we defend against, in priority order:

1. An authenticated user of tenant A reaching tenant B's data.
2. An unauthenticated request reaching anything.
3. A lower-privileged user escalating within their own tenant.
4. A third-party extension exceeding what the operator granted it.
5. An operator's own misconfiguration having silent security consequences.

**The operator is trusted.** They have shell access to the machine and
credentials for the database. A vulnerability that requires already being the
instance administrator is generally not a finding — that person owns the box.
What *is* a finding is a misconfiguration whose security consequences are
silent, because the operator cannot defend against what the system does not
tell them.

**Nothing is public until an administrator says so.** A request without a session
reads `GET /api/data` as the tenant's `public` role (ADR 0017) and nothing else
under `/api/*` but the routes that are public by design, such as sign-in and the
public settings. That role does not exist until an
administrator creates it, and what it may view is then open to the internet;
Studio's Permissions screen says both. It never writes: that needs a session or
an API key.

### Where security decisions actually live

| Concern | Where it is decided |
|---|---|
| Tenant isolation | `lib/tenancy/` — `tenant-manager.ts`, `tenant-context.ts`, `rls.ts` |
| Authorization / RBAC | `lib/tenancy/permissions.ts` (Casbin, **with domains** = per tenant) |
| Row and column access | `lib/tenancy/entity-access.ts`, `column-permissions.ts`, `row-rule-policy.ts` |
| Session / auth | Better-Auth, wired in `lib/auth.ts` |
| Per-request middleware | `middleware/` — tenant guard, membership, rate limit, URL validation |
| Extension loading and sandbox | `lib/extensions/` — `load.ts`, `register.ts`, `capabilities.ts` |
| SSRF validation | `lib/security/url-validator.ts` (`assertPublicUrl`), used by `edge-functions/safe-fetch.ts` |
| Extension SQL | none: retired (ADR 0062 d4); extensions use `host.collections` |

---

## 2. Deliberate design decisions

These read as findings and are not. Each is a decision with a mechanism behind
it; the mechanism is named so it can be checked.

**2.1 — Postgres RLS policies exist but the engine's own role bypasses them.**
Intentional in that shape. Enforcement lives in `withTenantIsolation`:
`SET LOCAL ROLE zveltio_rls` plus a `set_config` GUC read by
`zveltio_tenant_scope_ok`.

**2.1a — `data:system` gives collections, not rows.** An extension holding
`data:system` is system inside the tenant for collection permissions, marked
and audited. It is not exempt from row rules. Where it works with no caller
(a job with no author, a public route's `host.own`) the engine publishes an actor with no identity, so a rule on a caller value
keeps no row and the four-eyes rule of a decision collection cannot be met by
it (ADR 0040). Having no actor at all is the engine's own state (tenant purge,
boot reconcile); extension code cannot reach it inside a tenant transaction.

**2.2 — `/ext/*` is fail-closed at the engine, not per-extension.**
`middleware/extension-auth-gate.ts` requires a valid session for anything under
`/ext/<name>/*` unless the manifest declares that sub-path in `publicRoutes`. An
extension author who forgets an inline check gets 401, not exposure.
An API key is admitted only on a route the manifest lists in `apiKeyRoutes`,
and only holding the `$ext:<name>` scope for that route's action.

**2.3 — Localhost calls in the AI and storage extensions are by design.**
Ollama and SeaweedFS are meant to be reached on loopback.

**2.4 — Extension bundles, not sources, are what runs.**
The runtime loads `engine/index.js`, a built bundle — not `engine/routes.ts`.

**2.5 — `media/` and `public/` storage keys are served unsigned deliberately.**
Everything else under `/files/*` requires a valid signature. The two public
namespaces are the exception, not an oversight (`routes/files.ts`).

---

## 3. Operator hardening guide

### Security Overview

Zveltio implements **defense in depth** security with multiple layers:

```
┌─────────────────────────────────────────┐
│  Layer 1: Network (Firewall, SSL/TLS)  │
├─────────────────────────────────────────┤
│  Layer 2: Application (Rate Limiting)  │
├─────────────────────────────────────────┤
│  Layer 3: Authentication (Better-Auth)  │
├─────────────────────────────────────────┤
│  Layer 4: Authorization (Casbin RBAC)    │
├─────────────────────────────────────────┤
│  Layer 5: Emergency Admin Access         │
├─────────────────────────────────────────┤
│  Layer 6: Database (Encryption, RLS)     │
├─────────────────────────────────────────┤
│  Layer 7: Audit (Logging, Monitoring)   │
└─────────────────────────────────────────┘
```

**Security Principles:**

- ✅ Least Privilege Access
- ✅ Zero Trust Architecture
- ✅ Defense in Depth
- ✅ Fail Secure (not fail open)
- ✅ Security by Default

---

### Authentication Security

#### Password Security

**Requirements enforced:**

- 12 to 128 characters, with no rule on which ones.
- Not a common password, and not made of the account's name or address.
- Optionally, not one known from a data breach (the setting `breached_password_check`).

Passwords are stored with Argon2id (19 MiB, two passes). Wrong passwords and codes make the
account wait longer and longer between tries. Both are described in
[authentication](../engine/authentication.md#which-passwords-are-accepted).

#### Session Security

```typescript
// Session configuration (Better-Auth)
{
  sessionMaxAge: 7 * 24 * 60 * 60, // 7 days, or the `session_expiry_hours` setting
  sessionUpdateAge: 24 * 60 * 60,  // Renewed after a seventh of it
  sessionCookie: {
    httpOnly: true,        // ✅ Prevent XSS
    secure: true,         // ✅ HTTPS only
    sameSite: 'lax',      // ✅ CSRF protection
    path: '/'
  }
}
```

#### Second factor

Two-factor authentication is each person's choice until an administrator turns on
`two_factor_enabled`. Then a session that has not proven two factors reaches no data:
[what counts](../engine/authentication.md#make-a-second-factor-mandatory).

- Single sign-on counts as two factors: ask for the second one at your identity provider.
- API keys are not asked. Review who holds one, and give each the scopes it needs.
- Keep a second administrator, or `RECOVERY_TOKEN` within reach, for a lost device.

#### Environment Variables

```bash
# Authentication - CRITICAL
BETTER_AUTH_SECRET=<openssl rand -hex 32>
BETTER_AUTH_URL=https://api.yourdomain.com
```

#### Rotating `BETTER_AUTH_SECRET`

`BETTER_AUTH_SECRET` keys more than sessions. Replacing it outright is
**destructive for API keys and TOTP**. `BETTER_AUTH_SECRETS` (below) keeps TOTP
and API keys through a rotation.
`FIELD_ENCRYPTION_KEY` and `MAIL_ENCRYPTION_KEY` are separate keys; encrypted
and `secret` fields are not affected. They rotate through their own key lists
([below](#rotating-field_encryption_key-and-mail_encryption_key)).

What happens when the **current** secret changes:

| Use (engine file) | After rotation | Operator action |
|---|---|---|
| Session cookies and CLI bearer tokens (Better Auth signs them) | Every session ends; `get-session` answers `null` | None: people sign in again |
| API keys, `zvk_…` (`lib/security/api-key-hash.ts`, an HMAC under the secret) | Kept while the secret that wrote the key's hash stays listed in `BETTER_AUTH_SECRETS` or stays `BETTER_AUTH_SECRET` (below); the first use rewrites the hash under the current secret. Otherwise **destroyed**: the key answers 401. The SCIM token is an API key (ADR 0045) | Re-issue each lost key, hand it to its integration, delete the old row |
| TOTP secret and backup codes (Better Auth encrypts them with the secret) | Kept when the old secret stays listed in `BETTER_AUTH_SECRETS` (below); the next boot re-encrypts them under the current secret. Otherwise **destroyed**: a TOTP user passes the password step and then gets 500 on `verify-totp` and on `verify-backup-code`; they cannot sign in | Reset the user's factors (`POST /api/users/:id/factors/reset`, with a step-up); they sign in with their password and enrol again. A god whose only factor was TOTP uses `RECOVERY_TOKEN` |
| OAuth access and refresh tokens of social and SSO OIDC accounts (Better Auth encrypts them with the secret) | Kept while the secret that wrote them stays listed in `BETTER_AUTH_SECRETS` or stays `BETTER_AUTH_SECRET`; the next boot moves a token under an older listed version to the current one (never to a lower version). Otherwise **lost**: the boot pass leaves the token as it is and warns `decrypt under no secret` with a count (no token values), and `/api/auth/get-access-token` answers 400 for that account | Put the old secret back, or the user signs in with the provider again, which stores new tokens |
| Sealed list and sync cursors (`lib/data/query-parse.ts`, ADR 0021) | Refused; the walk restarts from page 1, a sync pull from the start | None |
| Signed local file URLs (`lib/storage/local-driver.ts`) | 403 until the client asks for a new one (they live 1 h, 24 h after upload) | None |
| Signed authorization caches in Valkey: permissions, god, roles (`lib/tenancy/permissions.ts`), tenants (`tenant-manager.ts`), row rules, column permissions (`signed-cache.ts`) | Each old entry is a miss: answered from the database and rewritten. An entry signed with the old secret is not trusted | None. `FLUSHDB` is not needed |
| E-mail verification links, in-flight OAuth sign-ins | Refused | Ask again |
| Identity-provider identifiers in the audit trail: `subject_hash`, `identifier_hash` (`lib/extensions/sign-in.ts`, an HMAC under the secret, per tenant) | New sign-ins hash under the new secret, so an attempt after the rotation does not correlate with one before it. The rows stay as written | None. An investigation that spans the rotation recomputes the hash of a candidate value under each secret |
| Passwords, passkeys, password-reset and magic-link tokens, invitations | Unaffected (not keyed by the secret) | None |

**Replacing the secret outright** — `BETTER_AUTH_SECRET` alone, or a list that
no longer names the old value. Procedure (run on a live engine, 2026-11-13):

1. Count what will be lost: `SELECT count(*) FROM zv_api_keys WHERE is_active`
   and `SELECT "userId" FROM "twoFactor"`. Tell the owners of those keys and
   accounts. Make sure the god who will run steps 4 and 5 has a passkey, not
   only TOTP, or has `RECOVERY_TOKEN` ready.
2. Generate the new value (`openssl rand -hex 32`) and set it on **every**
   replica. Restart them together: two replicas on different secrets refuse
   each other's cookies, cursors and file URLs.
3. Sign in again.
4. Re-issue the API keys (`POST /api/api-keys` or `POST /api/me/api-keys`),
   deliver them, and delete the old rows (`DELETE /api/api-keys/:id`).
5. For each user from step 1, `POST /api/users/:id/factors/reset`. This also
   removes their passkeys and ends their sessions; they enrol again after
   signing in.

##### Rotating with `BETTER_AUTH_SECRETS`

`BETTER_AUTH_SECRETS` is Better Auth's versioned list, `<version>:<secret>`
entries separated by commas (`openssl rand -hex 32` values contain no comma),
`_FILE`-capable like the single variable. Versions are non-negative integers,
each at most once; a malformed list stops the engine at boot, and the error
never prints a secret.

- The **first** entry is current, whatever its number. Better Auth signs session
  cookies with it and encrypts new TOTP secrets and backup codes with it, tagged
  `$ba$<version>$`. A tagged value decrypts with the listed version that wrote
  it, as long as that version stays listed.
- Everything the engine signs or keys itself (every row of the table above
  except Better Auth's own) uses the current secret **only**. A cache entry,
  cursor or file URL signed under an older listed secret is refused, never
  trusted.
- One exception on the verifying side: an API key. Its stored hash is looked
  up under every secret the engine holds (each listed entry, then
  `BETTER_AUTH_SECRET`). A key found under one that is not current is rewritten
  under the current one on that request, and `zv_api_keys.key_hash_version`
  records which listed version wrote each hash (NULL: `BETTER_AUTH_SECRET`). A
  key that has not been used since a rotation still depends on its old secret.
- Beside the list, `BETTER_AUTH_SECRET` is only Better Auth's legacy key: it
  decrypts the untagged TOTP secrets and backup codes written before the list
  existed. Nothing else uses it. Keep it set to the value those rows were
  written under until they are re-encrypted (below). Count them with
  `SELECT count(*) FROM "twoFactor" WHERE secret NOT LIKE '$ba$%' OR "backupCodes" NOT LIKE '$ba$%'`.
- Every boot, while the list is set, re-encrypts each TOTP secret and set of
  backup codes not tagged with the current version, with Better Auth's own
  cipher, and logs `re-encrypted N two-factor row(s)`
  (`lib/security/two-factor-reencrypt.ts`, ADR 0058 decision 7). A value that
  no held secret decrypts is left as it is, and every boot names its user in a
  warning (`decrypt under no secret`): reset that user's factors. A row that
  changes while the pass runs (a backup code used, 2FA turned off, another
  replica's pass) is skipped and retried on the next boot. Because the pass
  writes the current version into every row below it, step 1 below must reach every
  replica before step 2: a replica that does not hold the current version
  cannot read the rows any more (`verify-totp` and `verify-backup-code` answer
  500 there), and an API key rewritten under that version answers 401 there.
  Its boot warns `written under BETTER_AUTH_SECRETS version N, which this
  replica does not hold` and names the users, apart from the `decrypt under no
  secret` warning. Do not reset those users' factors: add `N:<secret>` to that
  replica and restart it. A replica without the list (`BETTER_AUTH_SECRET`
  alone) reads no tagged value, so it gives the same warning for every tagged
  row. Only forward: a two-factor value under the current version or a higher
  one stays, so a replica still on the old version does not undo the new one;
  give each new secret a higher version number than the last. Nothing warns about API keys: a replica cannot tell which secret a
  version number names.
- Backup codes generated before the engine set `storeBackupCodes: 'encrypted'`
  were stored as a plaintext JSON array, which Better Auth can no longer read
  (`verify-backup-code` fails with a 500). Every boot, with or without the
  list, encrypts such a value under the current secret, so those codes work
  again and leave the database in the clear. Count them with
  `SELECT count(*) FROM "twoFactor" WHERE "backupCodes" LIKE '[%'`.
- OAuth access and refresh tokens (`account."accessToken"`, `."refreshToken"`,
  from social and SSO OIDC sign-in) are encrypted the same way
  (`account.encryptOAuthTokens`), and `/api/auth/get-access-token` decrypts
  them. Every boot (`lib/security/oauth-token-reencrypt.ts`, log `sealed OAuth
  tokens of N account(s)`):
  - seals a token stored in the clear (stored before the engine turned this on).
    A value no held secret decrypts is plaintext only if it lacks the shape of
    ciphertext; one with a `$ba$` tag, or bare lowercase hex of even length and
    at least 82 digits, was sealed under a secret this replica no longer holds.
    It is left as it is, never encrypted again, and counted in the warning
    `decrypt under no secret`.
  - while the list is set, moves a token under an older listed version (or
    under `BETTER_AUTH_SECRET`) to the current version. Only forward: a token
    under the current version or a higher one stays, so in rotation step 1 a
    replica still on the old version does not undo the new one. Give each new
    secret a higher version number than the last.
  - leaves a token under a version this replica does not hold, with a warning.
  - if it fails, warns `could not seal OAuth tokens` with the number of rows
    still to do and lets the boot go on (as the two-factor pass); the next boot
    retries. No warning carries a token value.

  A lost token means that user signs in with the provider again. The `idToken`
  column is not encrypted: Better Auth returns it as stored.

Routine rotation, every replica at each step:

0. Once: keep `BETTER_AUTH_SECRET=<old>` and add `BETTER_AUTH_SECRETS=1:<old>`.
   The current secret does not change, so nothing is lost; new TOTP enrolments
   are written as `$ba$1$`.
1. `BETTER_AUTH_SECRETS=1:<old>,2:<new>`. `<old>` is still current, so a rolling
   restart changes nothing a client sees; every replica now knows `<new>`.
   A replica added later (autoscaling, a new host) must start from this
   configuration too.
2. When every replica runs step 1: `BETTER_AUTH_SECRETS=2:<new>,1:<old>`.
   `<new>` becomes current, with the consequences in the table: sessions end,
   cursors restart, file URLs are asked again and cache entries are misses.
   API keys keep working, and each is rewritten under `<new>` on its first use.
   TOTP keeps working: both versions decrypt on every replica. While the restart rolls, replicas
   on different current secrets refuse each other's cookies, cursors and file
   URLs; it ends when the last one restarts.
3. The step 2 restarts re-encrypt the two-factor rows under `<new>`. When the
   last replica runs step 2, restart one replica once more: a step 1 replica
   may have enrolled someone under `<old>` meanwhile. Keep `1:<old>`
   listed, and `BETTER_AUTH_SECRET=<old>`, until
   `SELECT count(*) FROM "twoFactor" WHERE secret NOT LIKE '$ba$2$%' OR "backupCodes" NOT LIKE '$ba$2$%'`
   counts only the users the boot warning named (reset their factors), and while
   any API key you want to keep is not yet on version 2:
   `SELECT id, name, last_used_at FROM zv_api_keys WHERE is_active AND key_hash_version IS DISTINCT FROM 2`.
   Those are keys not used since step 2. Removing `1:<old>` destroys those
   keys, as in the table, unless `BETTER_AUTH_SECRET` is still `<old>`: an API
   key also verifies under that variable. Ask each key's owner to use it once,
   or re-issue it. Then drop `1:<old>` and set `BETTER_AUTH_SECRET` to `<new>`.

##### A leaked secret

A **leaked** secret is not a rotation: there is no time for the two phases, and
the leaked value must stop being trusted on every replica at once. It still
has to decrypt the two-factor rows for one boot, so they can be re-encrypted
(ADR 0058 decision 7: re-encrypt now, reset factors). On every replica:

1. Generate `<new>` (`openssl rand -hex 32`). Set
   `BETTER_AUTH_SECRETS=<n>:<new>,<v>:<leaked>`, where `<n>` is a version not
   used before, and leave `BETTER_AUTH_SECRET` as it is. Stop every replica,
   then start them all: a replica that does not hold `<new>` cannot read the
   re-encrypted rows. Everything the engine signs itself (caches, cursors,
   file URLs) now trusts `<new>` only, and every session ends.
2. The boot re-encrypts the two-factor rows under `<new>` and logs the count.
   Check that only the users it warned about remain:
   `SELECT "userId" FROM "twoFactor" WHERE secret NOT LIKE '$ba$<n>$%' OR "backupCodes" NOT LIKE '$ba$<n>$%'`.
   Reset their factors (`POST /api/users/:id/factors/reset`).
3. Remove `<v>:<leaked>` from the list and set `BETTER_AUTH_SECRET=<new>`, then
   restart every replica. An API key not used since step 1 still has its hash
   under the leaked value, so it now answers 401: re-issue it, as in the
   outright replacement above.
4. If the database or a backup may have leaked with the secret, the old
   ciphertexts in it decrypt with the leaked value: reset the factors of every
   user who had them at the time (`SELECT "userId" FROM "twoFactor"` before
   step 1, or from that backup). API keys stay safe: their stored hash cannot
   be reversed into the key, even with the secret.

#### Rotating `FIELD_ENCRYPTION_KEY` and `MAIL_ENCRYPTION_KEY`

ADR 0059. Each key has a list beside the single variable:
`FIELD_ENCRYPTION_KEYS` / `MAIL_ENCRYPTION_KEYS`, plain keys (64 hex characters,
`openssl rand -hex 32`) separated by commas, `_FILE`-capable like the rest.

- The **first** entry is current: every new value is encrypted under it.
- A value is read under whichever listed key wrote it. A field value written
  since ADR 0059 names its key (below); an older one is tried under each key.
- Without the list, the single variable is a one-element list. When both are
  set the list is current, and the single variable stays readable after it, so
  values written under it before the list was set keep opening.
- In production the engine refuses to start only when the **current** key is
  malformed. An older entry that is not a key is skipped (values under it stay
  unreadable until it is fixed), and a key left out of the list is the
  operator's decision, never a boot error.

**The field format.** A field value is written as
`enc:v2:<key id>:<base64url(iv | ciphertext + tag)>`: AES-256-GCM, a fresh
12-byte IV, the key id the first 8 hex characters of a domain-separated SHA-256
of the key (it names the key, it does not reveal it). The associated data is
`<tenant>\0<collection>\0<field>\0<record id>`, the row's own `tenant_id` and
`id`; an engine table goes by `$<name>` (`$webhooks`, `$settings`). A v2 value
copied to another row, field, collection or tenant does not decrypt there: the
read returns it sealed, as it does for a value under a dropped key. Renaming an
encrypted or `secret` field re-encrypts its column under the new name, in the
rename's transaction. Turning an encrypted field into a `secret` one reseals
each value bound (an `enc:v1:` one as `enc:v2:`); a value that does not open
under any listed key aborts the change instead of being encrypted a second time.

`enc:v1:` values, written before, bind nothing and stay readable under any
listed key until `zveltio rotate-keys` ([below](#zveltio-rotate-keys)) rewrites
them as `enc:v2:`. Three writers still produce `enc:v1:`, because their
extension-facing contract documents it and names no row:
`ctx.internals.encryptSecret` (field keyring), `ctx.internals.maybeEncrypt`, and
an inline extension's `ctx.db` update whose `WHERE` is not a single `id =`
([v2-candidates](../extensions/v2-candidates.md)). The mail keyring's
`aes256gcm:` envelope (`encryptSecret` with `keyring: 'mail'`) binds nothing
either; the mail extension (2.0 on) keeps its passwords in `secret` fields.

**Rotation**, every replica at each step:

1. `FIELD_ENCRYPTION_KEYS=<old>`: nothing changes.
2. `FIELD_ENCRYPTION_KEYS=<old>,<new>` on every replica: `<old>` stays
   current, and every replica can now read what `<new>` will write.
3. When every replica runs step 2: `FIELD_ENCRYPTION_KEYS=<new>,<old>`. New
   values are written under `<new>`; old ones keep reading under `<old>`.
4. Run `zveltio rotate-keys` (once, from one host). It rewrites what is still
   under `<old>`, or still `enc:v1:`, under `<new>`.
5. Drop `<old>` from the list only when the run reports nothing under its key
   id. A key left out leaves every value still under it unreadable. The run's
   verdict counts only what was written before it reached each row: a replica
   still on step 2 writes under `<old>` behind it. Run it after the last
   replica is on step 3, or run it again.

The same steps apply to `MAIL_ENCRYPTION_KEYS`. No engine-owned value is sealed
with it; `rotate-keys` reseals what extensions sealed with it (below) and
reports each mail key as `mail:<id>`.

##### `zveltio rotate-keys`

```sh
zveltio rotate-keys --dry-run      # report only
zveltio rotate-keys [--batch 500]  # rewrite, 500 rows per transaction
zveltio rotate-keys --check-missing-tenants   # see below
```

The release binary's command (`/usr/local/bin/zveltio`, `DATABASE_URL` and the
key list from the same environment as the engine; `NATIVE_DATABASE_URL`
bypasses PgDog as for `migrate`). The npm CLI runs the same code from a
repository checkout (`--database-url`). Never at boot (ADR 0059 decision 2).

What it rewrites, in every tenant: each `encrypted` and `secret` column of
every collection, the copies of those fields in `zv_revisions` (`data` and
`delta`), webhook signing secrets (`$webhooks`), the source credentials of
virtual collections, each tenant's included (`$virtual`), and the S3 secret of
the storage setting and the mail server's password (`$settings`). Each value is opened under whichever listed key wrote it
and, unless it is already `enc:v2:` under the current key, sealed again as
`enc:v2:` under the current key, bound to where it lives (above).

And what an extension sealed itself (ADR 0059 step 3): a whole `enc:v1:` or
`aes256gcm:` value — what `ctx.internals.encryptSecret` (either keyring) and
`ctx.internals.maybeEncrypt` return — in any other declared field of a
collection is opened under its keyring's list and, unless already under that
list's current key, sealed again **in its own format** under it: `enc:v1:`
under the current field key, `aes256gcm:` under the current mail key. The
legacy `enc1:` (field key) is always rewritten, as `enc:v1:`. Such an envelope
found in an `encrypted` field is resealed the same way, except that field
ciphertext there comes back bound (`enc:v2:`). Never as
`enc:v2:`: their reader, `decryptSecret` / `maybeDecrypt`, names no row. Without
a usable current mail key, mail values are counted, not rewritten. No
first-party extension writes one: their secrets are `secret` fields, which the
engine seals and the pass above rewrites. A revision's
copies (its `delta` too) are bound to the row its full copy names (`id`,
`tenant_id`), the row the revision read opens them under; a copy kept in the
old jsonb-string shape is written back in that shape.

- **Fail closed.** A value no listed key opens where it lives (its key is not
  listed, or it was copied from another row) is listed by store, field, tenant
  and record id, and left as it is. Values are never printed.
- **Idempotent and resumable.** Each batch commits on its own; a value already
  current is not rewritten, so a run cut short is finished by running it again.
- **Live engines keep running.** A value is written only while it is still the
  one read; one a live write changed meanwhile is counted ("changed by a live
  write") and left for the next run. A rewritten row's `updated_at` moves, as on
  any write.
- **The report** gives the number of values under each key id after the run
  (`--dry-run`: as they are now), how many are still `enc:v1:`, the unopenable
  ones (with the key id a v2 one names), and the ciphertext it did not rewrite
  (below), counted per place and key id. Its last line says whether older keys
  can leave the list: only when no value — rewritten, unopenable or not
  visited — is under an older listed key, no write raced the run, and every
  table could be read whole. It cannot see an engine that still writes under
  an older key (a replica not yet on the new list): run it once every engine is. Exit code 0: done and older keys can go; 2: done,
  but a value is unopenable or an older key must stay; 1: refused (no usable
  current key) or failed.

What it does not rewrite, and counts:

- Rows whose `tenant_id` is NULL or names a tenant `zv_tenants` no longer
  holds: no request reads them (as when a field becomes `secret`). Under FORCE
  row-level security a NOSUPERUSER NOBYPASSRLS owner (the production role) does
  not see them either, so the report names those tables as *not checked* and
  keeps every key until a run with `--check-missing-tenants`. That flag lifts
  FORCE on each such table for one counting statement, inside a transaction,
  under the table's ACCESS EXCLUSIVE lock (writes to it wait for one scan;
  `lock_timeout` 5 s): run it at a quiet moment. `--dry-run` takes no such
  lock: it names those tables as *not checked*, flag or not. A superuser or BYPASSRLS
  connection counts them without it.
- Revision copies of a field that is no longer `encrypted` or `secret` (or of a
  dropped collection), and copies whose full copy names no `id`/`tenant_id`:
  their row is not known for certain, and nothing serves them.
- Webhook delivery payloads and pg-boss job payloads: the outbound copy drops
  sealed fields, so only an older one can hold ciphertext; nothing reads it back.
- Ciphertext inside a field value (a json field, an array) or an `enc:v2:`
  value copied into a field that is not sealed: not a whole value its reader
  opens, so counted, never rewritten.

What it leaves uncounted: ciphertext an inline extension wrote through `ctx.db`
into an engine table that is not a collection, or into an undeclared column.

An extension-sealed value in an `encrypted` or `secret` column *is* rewritten
as `enc:v2:`, and `ctx.internals.maybeDecrypt` / `decryptSecret` do not open
`enc:v2:`: read encrypted fields through the data API or `host.collections`
([v2-candidates](../extensions/v2-candidates.md)).

#### Barred users

A user is **barred** when `"user".banned` is true and `banned_until` is empty (a ban
without end) or still ahead (ADR 0066). The rule is one SQL function,
`zveltio_user_barred(banned, banned_until)` (migration 138), and every check asks it:
creating any session (password, magic link, passkey, OAuth, two-factor, SSO), the
user's API keys, a job's file grant, a realtime connection's re-check. Nothing lifts a
ban when its end passes: the check is made at every request against the database
clock, and a lapsed ban simply bars nobody. Lifting a ban clears its end with it.

An instance administrator bans a user with `POST /api/users/:id/ban` (for good or
until a date, `ban_source` `admin`) and lifts any ban, whoever placed it, with
`POST /api/users/:id/unban`: by session, with a step-up, never god and never their own
account, both audited (`user.banned`, `user.unbanned`). An administrator's ban
replaces one already standing, so the extension that placed that one cannot lift it.
Bans are also placed by an identity provider over SCIM or an extension
(`host.identity.setActive`, `ban_source` `ext:<name>`; such a ban has no end; an
extension lifts only its own) and by `POST /api/users/import` (`ban_source`
`users.import`, with `banned_until` when the old system's ban had an end).
Deactivating a user whose ban has lapsed bans them anew; deactivating one whose ban
will end keeps who placed it and drops the end. Placing a ban revokes the user's
sessions and the API keys they issued; lifting it brings neither back.

#### API Key Security

API keys are hashed with **HMAC-SHA256** (not plain SHA-256) using the current auth secret (`BETTER_AUTH_SECRET`, or the first `BETTER_AUTH_SECRETS` entry) as a keyed salt. This prevents rainbow-table attacks against the predictable `zvk_` prefix format even if the database is compromised.

- Raw key shown **only once** at creation — never stored
- Keys start with `zvk_` prefix for easy identification
- Scoped per collection and action (`read`, `create`, `update`, `delete`)
- Optional expiry date and own rate limit (`rate_limit`, requests/hour; enforced since migration 056 as a separate bucket, so it only tightens — god's `apikey:<id>` override is the ceiling)
- Revocable immediately via `DELETE /api/api-keys/:id`
- A key acts on its creator's standing: it stops when the creator is barred (above), loses membership in the key's tenant, or is deleted — by any path, including a direct `DELETE FROM "user"`
- A key never exceeds its creator: every grant of its scopes is also asked of the creator's current permissions in the request's tenant (`keyIssuerAllows`), in the engine and in the collection policies, and the creator's column and row rules bind the key as well as its own, so demoting the creator narrows their keys at once

---

### Authorization & RBAC

#### Casbin Policies

A new install grants full access to `admin`, `tenant_admin` and `tenant_owner`, and nothing to anyone else. A rule
grants a role an action on a collection; what no rule grants is refused. The format is in
[authorization.md](../engine/authorization.md#policy-format).

#### Emergency Admin Access

Zveltio has a special **Emergency Admin Access** mechanism for emergency access:

```typescript
// In permissions.ts - checked BEFORE Casbin
const isGod = result.rows[0]?.role === 'god';
if (isGod) return true; // Emergency Admin bypass — all permission checks skipped!
```

> **Note:** This mechanism provides a fail-safe guarantee that administrators cannot be permanently locked out through misconfiguration.

**⚠️ Security Warning:**

- Only create ONE Emergency Admin (Super-Admin) user for emergency access
- Use the Emergency Admin account only when absolutely necessary
- Monitor Emergency Admin activity closely

#### Hardening

- ❌ Never grant the object `*` to a role that is not an administrator's
- ✅ Grant one collection and one action at a time
- ✅ Limit rows with row rules and fields with column permissions
- ✅ Review permissions quarterly
- ✅ Implement approval workflows for sensitive actions

---

### API Security

#### SSRF Protection

All outbound HTTP requests (webhooks, edge functions, AI provider calls) pass through `safeFetch` + `validatePublicUrl`, which blocks:

- `localhost` / `127.0.0.0/8`
- RFC 1918 ranges: `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`
- Link-local `169.254.0.0/16` (AWS metadata endpoint)
- Docker default bridge `172.17.0.0/16`
- Kubernetes internal `10.96.0.0/12`

Webhook outbound headers are also sanitized — the following are blocked regardless of what is configured: `Authorization`, `Cookie`, `Set-Cookie`, `Host`, `X-Forwarded-For`, `X-Real-IP`, `Proxy-Authorization`.

#### Body Limits

A 10 MB body limit is enforced on every `/api/*` route, data import included. `POST /api/storage/upload` is held to the settings `max_upload_size_mb` and `max_request_upload_size_mb` instead, and a resumable upload (`/api/storage/uploads/`) to the size it declared when it was created.

#### Rate Limiting

Zveltio uses a sliding-window rate limiter backed by Valkey sorted sets. When Valkey is unavailable, an in-memory limiter takes over and **fails closed** (limits still enforced — no open bypass on outage).

**Default limits per tier:**

| Tier | Limit | Applies to |
|------|-------|------------|
| `auth` | 10 req/min | `/api/auth/*` sign-in/sign-up |
| `api` | 200 req/min | All authenticated API calls |
| `write` | 60 req/min | POST / PUT / PATCH data mutations |
| `ddl` | 10 req/min | Schema changes (create/drop collection) |
| `destructive` | 10 req/min | Bulk deletes |
| `ext` | 600 req/min | Extension routes (`/ext/*`) |
| `files` | 1200 req/min | Public file serving (`/files/*`) |
| `form` | 20 req/min | Public form submissions |
| `share` | 10 req/min | Share links and their passwords |
| `scim` | 100 req/min | SCIM provisioning (`/scim/v2/*`) |
| `edge-public` | 60 req/min | Anonymous edge function invocations |
| `anon-read` | 100 req/min | Anonymous data API reads, as the `public` role (per IP) |
| `recovery-bootstrap` | 5 per 15 min | Emergency admin recovery (`/api/permissions/bootstrap`) |

Limits are identified **per user ID** for authenticated requests, **per API key** for key requests, or **per IP** for unauthenticated ones (using the real TCP connection address; `X-Forwarded-For` is only trusted when `TRUSTED_PROXY=true`, [counted from its end](security-model.md#running-behind-a-proxy)). The caller is the one verified before the limiters run: a valid session, else an active key that may act in the request's tenant. An invalid or foreign key or session is counted per IP, so rotating fake credentials does not buy a fresh bucket; a string that is not in the shape the engine mints keys in (`zvk_` + 32 hex characters) is refused without a database lookup.

**Per IP by design:** `auth`, `form`, `share` and `scim`. These are the surfaces that stop guessing (passwords, share-link passwords, SCIM tokens), so they stay per IP even for a signed-in caller: keyed per caller, anyone holding many accounts or keys would guess that many times as fast. Sign-in also counts the failed tries [for each account](../engine/authentication.md#wrong-passwords-and-codes), from whatever address they come.

**`Retry-After`** on a `429` is the time until the window admits a request again: when the entry whose expiry frees a slot leaves the sliding window (the in-memory fallback: when its fixed window starts over), not a full window from now. A repeat offender's escalated cooldown is the exception, and carries the cooldown's own length.

**DB-driven live config:** Every tier above has a row in `zv_rate_limit_configs` and can be changed at runtime without a restart via `PATCH /api/admin/rate-limits/:keyPrefix`; `POST /api/admin/rate-limits/reset` restores every tier to the default compiled into its limiter. A change applies at once on every instance: once it commits, the instance that made it announces it on the realtime bus (Valkey pub/sub, or `pg_notify` without Valkey) and each instance drops its cached copy. The bus is lossy, so each instance also re-reads its cached limits after 60 seconds at most.

**Per-API-key overrides:** Individual API keys can have their own window/max via `PUT /api/api-keys/:id/rate-limit`, which takes precedence over tier defaults. Useful for trusted integrations that need higher limits.

**Per-tenant limit (multi-tenant installs).** The buckets above are keyed per user, API key or IP, so on their own the members of one tenant together could consume the capacity of an instance they share with other tenants. An optional per-tenant bucket closes that. It is **off by default**: with no configuration nothing changes, and single-tenant installs never need it.

- **Config** — rows in the same `zv_rate_limit_configs` table, set with `PATCH /api/admin/rate-limits/:keyPrefix` (**god only** since 2026-10-05, like every `/api/admin/rate-limits` route and the per-key `/api/api-keys/:id/rate-limit`; every change is audited). `tenant:<tier>` is the default for every tenant on that tier (`api`, `write`, `ext`, …; `GET /api/admin/rate-limits` returns the valid names as `tiers`). `tenant:<tier>:<tenantId>` overrides it for one tenant. The first `PATCH` of a tenant key creates the row and needs both `window_ms` and `max_requests`. The Studio lists these rows under Settings → Rate limiting and can add one.
- **Resolution** — the tenant's own active row, then the tier's active `tenant:<tier>` row, then off. Setting `is_active: false` on an override drops that tenant back to the default. Changes apply at once, on every instance, like the tier limits above.
- **A tenant's own limit** — off by default. God turns it on with `PUT /api/admin/rate-limits/tenant-admins` `{ "enabled": true }` (Studio: Settings → Rate limiting). Then a tenant's admin sets `tenant-self:<tier>:<own tenant>` through `GET` / `PUT` / `DELETE /api/tenants/current/rate-limits[/:tier]` — always the request tenant, never one named in the URL. The limiter counts it as a **second bucket** next to the instance's, so it can only make the tenant's limit stricter: a number above the instance's changes nothing. Turning the switch off deletes every `tenant-self:` row, and the limiter ignores any such row while it is off. The own bucket does not count requests to `/api/tenants/current/rate-limits*`, so a limit set too tight never locks its admin out of removing it.
- **Bucket** — `rl:<tier>:t:<tenantId>`, the same sliding window as the other buckets, with the same fail-closed in-memory fallback. Counting and admitting is one atomic Valkey script, so concurrent requests on several instances never together admit more than the limit, nor refuse one while a slot is free. The tenant is the one the request resolved (`x-tenant-slug` or subdomain, else the default tenant). An unknown slug is refused before any limiter runs, so a caller cannot invent a tenant to escape the bucket.
- **Checked in addition to the caller's own bucket.** The caller's own bucket is checked first, and a request it refuses never spends the tenant's budget, so one member hammering the API cannot lock out the rest of the tenant. Refusals are not counted in the tenant bucket, and there is no adaptive escalation on it: a busy tenant is held at its limit, not locked out.
- **Authenticated traffic only.** Anyone can name a tenant with `x-tenant-slug`, and membership is verified only for signed-in users. If anonymous requests counted, a handful of addresses could exhaust any tenant's budget. Anonymous traffic, such as public forms, stays limited per IP by its tier. An API key counts against the tenant it acts in, and only when it is valid there. A root-tenant key may act in any tenant, so a root key sent with `x-tenant-slug: b` counts against tenant B's bucket, not the root tenant's: the request consumes B's capacity, whoever issued the key.
- **Response** — `429` with `Retry-After` and `{"error": "Tenant rate limit exceeded"}`, so an operator can tell it from the per-caller `Too Many Requests`.
- The IP allowlist skips the tenant bucket like every other limit. The god user has no exemption, the same as with the other buckets.

It protects resources; it is not a subscription plan. Zveltio's core has no commercial plans, pricing or billing metering; operator resource limits, like this one, are allowed (ADR 0069).

#### CORS Configuration

Name the origins that may call the engine from a browser, in the engine's environment. Without it no other origin is allowed. Do not use `*`.

```env
CORS_ORIGINS=https://studio.yourdomain.com,https://app.yourdomain.com
```

#### Input Validation

```typescript
import { z } from 'zod';

const createUserSchema = z.object({
  email: z.string().email(),
  name: z.string().min(2).max(100),
  password: z.string().min(12),
});
```

#### SQL Injection Prevention

Zveltio uses **Kysely** (parameterized queries) exclusively — raw SQL string concatenation is never used in the codebase:

```typescript
// ✅ SAFE - Parameterized
await db.selectFrom('users').where('email', '=', userInput).execute();

// ❌ NEVER DO THIS
await sql.raw(`SELECT * FROM users WHERE email = '${userInput}'`);
```

Table names are also validated — user-created collections are prefixed with `zvd_` and all dynamic table references go through `safeTableName()` which enforces this prefix, preventing table injection attacks.

#### Edge Function Sandbox

User-defined edge functions and flow `run_script` steps run one Bun process per
invocation, in production always on the extension runner (ADR 0058; details in
[security-model.md](security-model.md)):

- **Placement:** a uid of its own that cannot read the engine's files,
  environment or processes, and no network; `ZVELTIO_EDGE_TRANSPORT=process` is
  refused at boot
- **Egress:** `fetch` crosses to the engine, only to the hosts in the function's
  `egress` field, through the SSRF guard; a function that lists none is refused
- **Memory and CPU:** kernel ceilings (`EDGE_MEMORY_LIMIT_MB`, `EDGE_CPU_LIMIT_S`)
- **Globals blocked:** `process`, `Bun`, `require`, `globalThis`, `eval`, `Function`, `__proto__`; `import()` refused
- **Timeout:** configurable per function, enforced with `SIGKILL`

#### Encrypted Secrets at Rest

| Secret | Encryption | Env var |
|---|---|---|
| Collection fields marked `encrypted: true`, `secret` fields, webhook signing secrets, the S3 secret key, the mail server's password | AES-256-GCM, `enc:v2:` bound to tenant, collection, field and record | `FIELD_ENCRYPTION_KEYS` / `FIELD_ENCRYPTION_KEY` |
| Values an extension seals with `keyring: 'mail'`, and `aes256gcm:` values left by mail 1.x (mail 2.0 passwords are `secret` fields, row above) | AES-256-GCM | `MAIL_ENCRYPTION_KEYS` / `MAIL_ENCRYPTION_KEY` |

Generate keys with: `openssl rand -hex 32`

---

### Database Security

#### Connection Security

`sslmode` in `DATABASE_URL` decides. Without it the connection is plain text, which is for a database on the same machine or a private network.

```env
DATABASE_URL=postgresql://USER:PASSWORD@db.example.com:5432/zveltio?sslmode=verify-full
```

| `sslmode` | Connection |
|---|---|
| not set, `disable` | plain text |
| `require` | encrypted; refused if the server has no TLS |
| `verify-full` | encrypted, and the certificate must be valid for the host name |

A backup connects the same way, `pg_dump` included: with `require` or `verify-full` it fails rather than go out in plain text. For a private issuer, name its file in `PGSSLROOTCERT` as well. When `DATABASE_HOST` or `DATABASE_HOST_DIRECT` names another server for backups, `sslmode` does not speak of it: set `PGSSLMODE`.

The job queue and the realtime listener check the certificate with `require` too, so its issuer must be trusted: for a private one, name its file in `NODE_EXTRA_CA_CERTS`.

#### Connection Pooling with PgDog

PgDog is a multi-threaded Rust-based connection pooler with native SCRAM-SHA-256 support. `docker-compose.yml` writes its configuration at startup (`pgdog-init`). The pool mode is `session`: `LISTEN/NOTIFY` and advisory locks do not work in `transaction` mode.

```toml
# pgdog.toml (auto-generated by pgdog-init)
[general]
host = "0.0.0.0"
port = 6432
default_pool_size = 60
min_pool_size = 5
pooler_mode = "session"
auth_type = "scram"
```

#### Access Control

Do not create the engine's role by hand. A bare `CREATE USER` lacks the grants
the migrations need (`SET` on `zveltio.current_tenant`, the `zveltio_*` roles,
`CREATEROLE`), and migration 062 fails with `permission denied to set
parameter`. Run `scripts/bootstrap-db-role.sh` once as a superuser; it makes a
`NOSUPERUSER NOBYPASSRLS` owner that row level security binds. The native
installer runs it for you; the script ships with every release as
`bootstrap-db-role.sh`.

```bash
PGUSER=postgres ZVELTIO_DB_PASSWORD=... ./scripts/bootstrap-db-role.sh zveltio_prod zveltio_app
```

#### Row-Level Security (RLS)

The engine turns row level security on for every collection and writes the policies itself, so do not write any by
hand: one that allows a row is added to the engine's and shows more than it should. To let people see only their own
records, add a row rule in **Studio → Row Security**, or through the API:

```bash
POST /api/admin/rls
{ "collection": "orders", "role": "member", "filter_field": "created_by", "filter_op": "eq", "filter_value_source": "user_id" }
```

More in [authorization.md](../engine/authorization.md#row-level-security-rls).

---

### Network Security

#### Firewall Configuration

```bash
# Allow only necessary ports
ufw allow 22/tcp   # SSH
ufw allow 80/tcp   # HTTP
ufw allow 443/tcp  # HTTPS
ufw enable
```

#### SSL/TLS

Always use HTTPS in production: put the engine behind a proxy that holds the certificate ([deployment.md](deployment.md)).

---

### Security Checklist

#### Before Production

- [ ] Generate `BETTER_AUTH_SECRET` with `openssl rand -hex 32` (in production the engine refuses a short one, and the examples older documentation printed)
- [ ] Enable SSL/TLS with valid certificates
- [ ] Configure CORS to whitelist specific domains
- [ ] Make two-factor authentication mandatory (`two_factor_enabled`)
- [ ] Set up database user with minimal permissions
- [ ] Configure firewall to allow only necessary ports
- [ ] Set up monitoring and alerting
- [ ] Create backup strategy

#### Ongoing

- [ ] Review logs weekly
- [ ] Rotate secrets quarterly
- [ ] Update dependencies monthly
- [ ] Review user permissions monthly
- [ ] Test backups quarterly

---

### Incident Response

If you suspect a security incident:

1. **Immediately** change all passwords
2. **Check** logs for suspicious activity
3. **Disable** affected user accounts
4. **Contact** security team
5. **Document** the incident

---

### See also

- [security-model.md](security-model.md) — the technical security model
- [multi-tenancy.md](multi-tenancy.md) — how tenant isolation is enforced
- [../engine/authorization.md](../engine/authorization.md) — RBAC and row rules
- [operations.md](operations.md) — deployment hardening
