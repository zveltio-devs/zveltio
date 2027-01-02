# API Reference

Complete REST API reference for Zveltio Engine. All endpoints are prefixed with `/api` and require authentication unless otherwise noted.

Which of these routes are a stable contract, and what may change between releases, is in [HTTP API compatibility](../platform/api-compatibility.md).

## Errors

Every non-2xx answer under `/api` and `/ext` is `application/problem+json`
(RFC 9457): `type`, `title`, `status`, `detail`, `instance`, plus `code` (a
stable string to branch on) and `traceId`. `detail` is for people. `traceId` is
also the `X-Request-Id` header of every answer: it finds the request in the log
([monitoring.md](../platform/monitoring.md#from-an-error-to-its-trace)).

A request the engine refuses for something in it lists each failure in
`errors`, one entry per failure (ADR 0072):

```json
{
  "status": 422,
  "code": "validation_failed",
  "errors": [
    { "pointer": "/amount", "detail": "Must be a number" },
    { "pointer": "/nickname", "detail": "unknown field", "code": "unknown_field" }
  ]
}
```

- `pointer` is an RFC 6901 JSON Pointer into the request body: `/title`,
  `/items/0/qty`, `/records/3/title` (row 3 of a bulk write), `/ids/1` (a bulk
  delete). `""` is the body as a whole. `~` and `/` in a key are written `~0`
  and `~1`.
- `code`, where a stable one exists: `unknown_field`, `not_found`, `forbidden`,
  `column_write_denied`, `EXT_HOOK_ABORTED`, a database refusal's slug
  (`unique_violation`, `foreign_key_violation`, `not_null_violation`,
  `check_violation`), `computed_field` (a value sent for a computed field), or the zod issue code of a refused body (`invalid_type`,
  `too_small`, ...).
- A database refusal answers with its slug in the problem's `code` (`409
  unique_violation`, `422 foreign_key_violation`) and, when the database names
  the field, one entry pointing at it:
  `{ "pointer": "/code", "detail": "A record with the same code already exists.", "code": "unique_violation" }`.
- `foreign_key_violation` at an `m2o`, `reference`, `m2m` or `m2a` field means that the record does not exist or that you may not
  read it; the answer does not say which ([why](./authorization.md#a-link-needs-a-target-its-writer-can-read)). In a
  bulk write it is an entry at `/records/<i>/<field>` of the `422 bulk_refused`, beside those of the other rows;
  `m2m` links are written after every row, so theirs (`/records/<i>/tags/<j>`) come alone, in a `422 foreign_key_violation`.
- A write refused for what it sets points at that field: `409
  written_by_actions` (a field only an extension's actions write) and `403
  file_not_claimable` (a file an `ownsFile` field may not take) carry one entry
  per field, `{ "pointer": "/status", "code": "written_by_actions", ... }`, under
  its row in a bulk write (`/records/1/status`). A collection written only by
  actions is refused whole: its one entry points at `""`.
- A few codes carry an object in `errors` instead, documented with the code:
  `step_up_required` (`{ action, first_factor? }`), a moved route's `410`
  (`{ replacement }`), realtime (`{ denied }`), `user.email_taken`
  (`{ emails }`).

## Authentication

Zveltio uses [Better-Auth](https://better-auth.com) for session management via HTTP-only cookies. Include `credentials: 'include'` in all fetch calls from the browser.

For server-to-server requests, use an **API key** via the `X-API-Key` header or `Authorization: Bearer`:

```
X-API-Key: zvk_a1b2c3d4e5f6...
Authorization: Bearer zvk_a1b2c3d4e5f6...
```

API keys are created via `POST /api/api-keys` and start with the `zvk_` prefix. They are HMAC-SHA256 hashed before storage — the raw key is shown only once at creation.

### POST /api/auth/sign-up/email

Register a new user with email and password.

**Request body:**

| Field      | Type   | Description                       |
| ---------- | ------ | --------------------------------- |
| `email`    | string | User email address _(required)_   |
| `password` | string | 12 to 128 characters _(required)_  |
| `name`     | string | Display name _(optional)_         |

```json
// Request
{
  "email": "user@example.com",
  "password": "plum-4821-orchard",
  "name": "John Doe"
}

// Response
{
  "user": {
    "id": "usr_...",
    "email": "user@example.com",
    "name": "John Doe"
  }
}
```

Every route that sets a password (sign-up, reset, change, an invitation) refuses a weak one
with 400 and one of the codes `PASSWORD_TOO_SHORT`, `password_too_common`,
`password_too_personal` or `password_breached`
([authentication](authentication.md#which-passwords-are-accepted)).

### POST /api/auth/sign-in/email

Sign in with email and password. Sets a session cookie.

```json
// Request
{
  "email": "user@example.com",
  "password": "plum-4821-orchard"
}
```

After five wrong passwords for one address, the next try waits: 429 with the code
`too_many_attempts` and `Retry-After` in seconds
([authentication](authentication.md#wrong-passwords-and-codes)).

### POST /api/auth/email-otp/send-verification-otp, POST /api/auth/sign-in/email-otp

Sign in with a code sent by mail: `{ email, type: "sign-in" }`, then `{ email, otp }`. Off
until `email_code_sign_in` is on (403 `email_code_disabled`)
([authentication](authentication.md#sign-in-with-an-e-mailed-code)).

### GET /api/auth/verify-email, POST /api/auth/reset-password

The two ends of a mailed link. The verification link confirms the address only where its account is
signed in, by cookie or bearer token; anywhere else 403 `sign_in_to_verify`, or a page for a browser. A password reset
confirms the address, ends every session and API key, and on an account not confirmed before also deletes its
second factors and linked providers
([authentication](authentication.md#an-address-somebody-else-registered-first)).

### POST /api/auth/sign-out

Invalidate the current session.

### Step-up: POST /api/auth/step-up/options, POST /api/auth/step-up/verify

Extension mutations (every non-GET god route under `/api/marketplace/*`) need a fresh confirmation, not only a session.
The client names the action, confirms it, and sends the token it gets back as
`X-Zveltio-Step-Up` on that one request.

- Actions: `extension.<verb>:<name>` (`install`, `update`, `enable`, `disable`, `uninstall`,
  `config`, `approve-capabilities`, `approve-forward-credentials`, `bind-egress-slot`),
  `extension.enable-all`;
  for factor changes `factor.passkey.add`, `factor.passkey.remove`, `factor.totp.add`,
  `factor.totp.disable`, `factor.totp.reveal` (`get-totp-uri`),
  `factor.backup-codes.regenerate`; `user.factors.reset:<user id>` for the reset below.
- `options` answers `{ method: "passkey", options, totp }` (WebAuthn request
  options: pass to `navigator.credentials.get`; `totp: true` when the account also
  has TOTP) or `{ method: "totp" }` when it has no passkey. `verify` takes
  `{ action, response }` or, whenever TOTP is enrolled (beside a passkey too),
  `{ action, code }`, and answers `{ token, method, expires_in }`. One code mints
  one token.
- A token is good for 2 minutes, for one request, on the session and action it was
  minted for. There is no password fallback.
- The passkey must verify its user (PIN or biometrics; options ask
  `userVerification: "required"`). An assertion with presence alone answers 403
  `step_up_user_verification_required` (its `detail` mentions the authenticator
  app only when TOTP is enrolled). Passkey sign-in is unchanged.
- A refused mutation answers 403 with `code`: `step_up_required` (missing, spent,
  expired or for another action/session) or `step_up_enrollment_required` (no
  passkey and no TOTP on the account; add one first). That refusal
  carries `errors.first_factor`: `password`, `recent_sign_in` (no password, and an
  OAuth, magic-link or SSO sign-in created this session under 5 minutes ago: nothing to ask),
  `sign_in_again` or `confirm_address` (the first factor waits for a
  [confirmed address](authentication.md#the-first-factor-waits-for-a-confirmed-address)). A `step_up_required` refusal names the action to confirm in
  `errors.action`.

**Configuration window.** Every configuration mutation — any non-GET request under
`/api/admin`, `/api/api-keys`, `/api/backup`, `/api/collections`,
`/api/edge-functions`, `/api/flows`, `/api/marketplace`, `/api/permissions`
(except `/bootstrap`), `/api/relations`, `/api/settings`, `/api/tenants`,
`/api/users`, `/api/validation`, `/api/webhooks`, and the function registry under `/api/rpc` (calling `POST
/api/rpc/:fn` is not) — also needs the session's step-up window: any successful
`verify` opens it for 5 minutes from then (not extended by use), and so does adding a passkey
or an authenticator app. Without it the answer
is 403 `step_up_required` with `errors.action: "config"` (step up for that action and
resend) or `step_up_enrollment_required`. An API key never makes a configuration
change (403; it has no session to step up). Data, files, `/api/me`, notifications and
the like are not configuration and never ask. The per-action tokens above are still
required where they are listed.

Sign-in factors are guarded the same way: the first one (passkey or TOTP) needs, where a
mail server is set, a confirmed address (403 `address_not_confirmed`), then the
password (`password` in the `verify-registration` body for a passkey; 403
`password_required`). Check it first with `POST /api/auth/step-up/check-password`
`{ password }` — 204 when it matches, 403 `password_required` when not, 409
`password_not_used` when the account already has a factor or no password — so a wrong
one is refused before the WebAuthn ceremony, which otherwise leaves the authenticator
holding a passkey the server never stored. It decides nothing:
`verify-registration` still checks the password. An account with no password (OAuth, magic link or SSO only) instead needs a
session created by an OAuth, magic-link or SSO sign-in at most 5 minutes ago (403
`recent_sign_in_required`: sign in again). SSO is the engine's SAML/OIDC providers and
an extension's sign-in provider (`host.identity.signIn`); a CLI session approved from
the Console is not a sign-in and never counts. The audit row's `confirmed_by` names
which: `oauth`, `magic_link` or `sso`. After that, adding a
passkey or TOTP, deleting a passkey, disabling TOTP, reading the TOTP URI back or
regenerating backup codes needs a step-up token.
Each change writes an `auth.factor_changed` audit row and, with SMTP configured,
mails the account.

### GET /api/me/export

The signed-in caller's own data, for a GDPR Art. 15 request: what the engine holds about
them in every tenant. JSON: `exported_at`, `profile` (`id`, `name`, `email`,
`created_at`), `audit_log` (latest 1000), `notifications` (latest 500), `api_keys` (name,
prefix, scopes; never the key), `approval_requests`. 401 without a session, 404 when the
account is gone. Rows an extension keeps about the person are that extension's to export
(`compliance/gdpr` does it with an action). Erasure is `DELETE /api/me`.
The account page of the App and of Studio has it as "Download my data".

### DELETE /api/me

Erase your own account (ADR 0046; a GDPR Art. 17 erasure). A session only: an API key
is refused (403 `Session required`), so a key never erases its issuer. Nothing in the
request names the account — it is the session's, and no other.

```json
{ "password": "…", "erasure_id": "8a1d1f0e-…" }
```

Re-authenticated in the request, by the rule that confirms a first factor: an account
with a passkey or TOTP sends a step-up token for `account.delete` in
`X-Zveltio-Step-Up` (403 `step_up_required`; its password alone is not enough); one
without sends `password` (403 `password_required`, wrong or missing); one with no
password either (OAuth, magic link or SSO only) needs a session an OAuth, magic-link
or SSO sign-in created at most 5 minutes ago (403 `recent_sign_in_required`;
`confirmed_by` is then `oauth`, `magic_link` or `sso`). `erasure_id` is optional and opaque — a
UUID of your own (a GDPR request's id) that the audit row carries; any other field is
refused (400). Counts against the per-address auth limit (10/min).

The account goes as an administrator's `DELETE /api/users/:id` takes it: every
session and every API key it issued stops, its grants and memberships go, the row is
deleted, and `user.deleted` is audited with `actor: "self"`, `reason: "self.erasure"`,
`confirmed_by` and `erasure_id`. The App's account page has it as "Delete account". 200 `{ "success": true }`. 409 `user_protected` for
the instance owner (`god`): transfer or demote the role first.

### POST /api/users/:id/factors/reset

Deletes a user's passkeys and TOTP, for a user who lost them, and ends every session
the user has (as deactivation does: a reset usually follows a lost or stolen device).
Push notifications stop on every browser and phone of the user, until they turn them on again there.
The user then enrolls again under the first-factor rule above: the password, or a
fresh OAuth, magic-link or SSO sign-in.

- God may reset anyone but itself; an instance admin may reset ordinary users only
  (403 for another admin or god). Your own factors are reset through recovery
  (`clear_factors` on `/api/permissions/bootstrap`), never here (403).
- The caller sends a step-up token for `user.factors.reset:<id>` as
  `X-Zveltio-Step-Up` (403 `step_up_required`, or `step_up_enrollment_required` when
  the caller has no factor of its own).
- Answers `{ success: true, passkeys, totp, push_devices }`, the counts deleted; 404 for an unknown
  id. Audited as `auth.factor_changed` (`change: "admin.reset"`, the caller as actor,
  the user as resource, the counts) and, with SMTP configured, mailed to the user.

### POST /api/users/:id/ban

Bars a user from signing in by any method (ADR 0066), for good or until a date, and
ends at commit every session the user has and every API key the user issued, and stops
push notifications on every browser and phone of the user; lifting the ban brings none back.

```json
{ "until": "2027-01-01T00:00:00Z", "reason": "laptop reported stolen" }
```

- Both fields are optional; no body is a ban without end. `until` is ISO 8601 with a
  zone and in the future, `reason` at most 500 characters; anything else is 400.
  From `until` on the user signs in again: nothing lifts the ban, it stops counting.
- Instance administrator, by session (an API key gets 403, as on every `/api/users`
  route), with a step-up token for `user.ban:<id>` as `X-Zveltio-Step-Up` (403
  `step_up_required`, or `step_up_enrollment_required`). Never the instance owner
  (`god`) and never your own account (403); 404 for an unknown id.
- The ban is the administrator's (`ban_source` `admin`): one already standing, placed
  by an import, an extension or SCIM, is replaced, with this end, so the extension
  that placed it can no longer lift it.
- Answers `{ success: true, banned_until }` (`null` without end). Audited as
  `user.banned` (the caller as actor, the user as resource, `until`, `reason`,
  `confirmed_by`) and, with SMTP configured, mailed to the user (without the reason).
  The reason lives only in the audit trail, kept until its retention: write no
  personal data in it.

### POST /api/users/:id/unban

Lifts a user's ban, whoever placed it: an administrator, `POST /api/users/import`, an
extension or SCIM (`ban_source` `ext:<name>`), or SQL (`unknown`). No body. Same
caller rules as ban, with a step-up for `user.unban:<id>`. Answers
`{ success: true }`, also for a user who was not banned. Audited as `user.unbanned`
with the lifted ban's `ban_source` and `banned_until`; a lifted ban is mailed to the
user.

### POST /api/users/:id/confirm-address

Marks the address of an account as confirmed, for a person no mail reaches. No body. The rest
of `/api/users` applies: an instance administrator's session, never an API key, and a step-up
token for `user.confirm_address:<id>` as `X-Zveltio-Step-Up`. Any account, your own and the instance owner's too.

```json
{
  "success": true,
  "email_verified": true,
  "holds": { "password": true, "passkeys": 1, "totp": false, "api_keys": 1, "external_accounts": ["github"] }
}
```

`holds` is what signs in to the account: from now on a password reset by mail leaves its passkeys, its
authenticator app and its linked providers there. `api_keys` counts the working keys: a password reset ends
them on any account, a sign-in link only on one not confirmed.
`GET /api/users/:id` has it as `user.holds`, beside `emailVerified`; look at it first, and call the person.
When somebody else may have made the account, use `factors/reset` before, and have the person
reset the password after.

Answers the same for an address already confirmed. 404 for an unknown id. The change is audited once, as
`user.address_confirmed`: the caller as actor, the user as resource, with `confirmed_by`
and `holds`.

### POST /api/users/invite

Invites a person into the request's tenant: `email`, and optionally `name`,
`role` (`admin`, `manager` or `member`, the default) and `language`, the language of
the mail and then of the account. Instance administrators only. Answers 201:

```json
{
  "message": "Invitation sent",
  "email_sent": true,
  "invite_url": "https://app.example.com/accept-invite?token=…",
  "expires_at": "2026-12-26T10:00:00.000Z"
}
```

The link is valid for 48 hours and once. Without a mail server `email_sent` is
`false`: hand the link over yourself, as it is not shown again. The mail carries another
link: accepting through that one confirms the address, through `invite_url` it does not. An address that
already has an account is a 409.

`GET /api/invitations/:token` answers whom an invitation is for (`email`, `name`,
`role`, `expires_at`), the name of the `unit` it opens, and `has_account`: whether
the address already has an account. `POST /api/invitations/accept` (201) then does
one of two things:

- without an account, `token`, `password` (12 characters or more) and optionally
  `name` create the account and its membership. No session is asked for or made;
- with one, `token` alone, sent by the person signed in to that account, adds the
  membership.

404 for an unknown token, 410 for a used, replaced, withdrawn or expired one, 400
`password_required`, 409 `email_taken` when the address has an account and nobody
is signed in, 409 `wrong_account` when somebody else is.

An invitation is worth what its author is worth when it is accepted: it answers 410
as well when its author was removed or banned, or could no longer give that role,
and when the unit is suspended or closed. This holds for both ways of inviting.

### Members and invitations of a unit: `/api/tenants/current/…`

A unit's owner or administrator manages the people of the unit the request runs in
(ADR 0105). A session only, never an API key; changes ask for the step-up, as every
change of configuration does. Administering the parent of a unit gives nothing in it.

| Route | What |
|---|---|
| `GET /api/tenants/current/members` | `members`: `user_id`, `name`, `email`, `role`, `joined_at` |
| `PATCH /api/tenants/current/members/:userId` | `{ "role": … }` |
| `DELETE /api/tenants/current/members/:userId` | ends the membership and every role in the unit; the account stays |
| `GET /api/tenants/current/invitations` | `invitations` that wait: `id`, `email`, `name`, `role`, `invited_by`, `invited_by_name`, `created_at`, `expires_at` |
| `POST /api/tenants/current/invitations` | `{ "email", "role", "name"?, "language"? }` |
| `DELETE /api/tenants/current/invitations/:id` | withdraws one |

`role` is `owner`, `admin`, `manager`, `member` or `viewer`. An owner gives any; an
administrator any but `owner`, and touches no owner's membership or invitation (403
`tenant.owner_required`). The unit's last administrator can be neither lowered nor
removed (409 `tenant.last_administrator`). A member whose access goes beyond the unit
keeps their role here (409 `tenant.reach_beyond_unit`); ending the membership is allowed.

`POST` answers `{ "success": true }` (201) for every address, with an account or
without: it does not say which, and the link is only in the mail. So it needs a mail
server: 409 `email_not_configured` without one, 502 `email_not_sent` when the server
refuses it. A second invitation to an address replaces the first. A unit sends at most
20 an hour (429 `tenant.invitations_too_many`) and has at most 100 waiting (409
`tenant.invitations_full`). A member who accepts gets the invited role only when it is
higher than theirs; a membership that had ended starts again at the invited role.

### Units below a unit: `/api/tenants/current/children`

A unit's owner or administrator creates units directly below the one the request runs in
and invites the first administrator of each (ADR 0110). A session only, with the step-up
for changes. It gives them no membership, role or reach in the child.

| Route | What |
|---|---|
| `GET /api/tenants/current/children` | `children` that are not archived: `id`, `name`, `slug`, `status`, `created_at`, `awaiting_first_admin`; and `child_limit` |
| `POST /api/tenants/current/children` | `{ "name", "slug", "admin_email", "admin_name"?, "language"? }`; 201 `{ "child", "invited" }` |
| `POST /api/tenants/current/children/:id/invitation` | `{ "email", "name"?, "language"? }`: invites the first administrator again, also another address; the invitation before it stops working |

How many is the unit's `child_limit`, which the installation's administrator sets with
`PATCH /api/tenants/:id` (0 to 1000). **It is 0 unless set**, for a created child too, and
counts every direct child that is not archived. The child's slug is the parent's, a
hyphen and the one given, at most 63 characters together.

The invited person becomes the child's owner when they accept, as with any invitation of a
unit: the answer does not say whether the address has an account, and the link is only in
the mail. `invited: false` means that the unit was made and the mail server refused the
message. The invitation is worth what its author is worth in the parent when it is
accepted. From the child's first membership on, `awaiting_first_admin` is false for good
and the parent no longer says who administers it.

| Status | `code` | When |
|---|---|---|
| 403 | `forbidden` | not an administrator of this unit |
| 404 | `tenant.child_not_found` | `:id` is not a unit directly below this one |
| 409 | `tenant.child_limit` | the unit has as many as it may have |
| 409 | `tenant.slug_taken` | that slug exists |
| 409 | `tenant.child_has_members` | someone joined the child |
| 409 | `email_not_configured` | no mail server is set; nothing is created |
| 409 | `tenant.hierarchy_refused` | the tree would be deeper than 64 |
| 422 | `tenant.slug_too_long`, `tenant.parent_inactive` | |

### POST /api/users/import

Creates accounts brought from another system, each keeping the password hash that
system stored, so the person signs in with the password they already had
(`zveltio adopt`, ADR 0054). Instance administrator, by session (an API key gets 403,
as on every `/api/users` route).

```json
{ "users": [
  { "email": "ana@example.com", "name": "Ana", "email_verified": true,
    "password_hash": "$2a$10$…" },
  { "email": "oauth-only@example.com" }
] }
```

- `password_hash` is bcrypt (`$2a$`, `$2b$`, `$2y$`, cost 4–15: Supabase, Auth0) or
  argon2 version 19 in PHC form (`$argon2id$`, `$argon2i$`, `$argon2d$`, at most
  1 GiB memory, 20 passes, 16 lanes: Directus). The first successful sign-in rehashes
  it to argon2id. Without one the account has no password (OAuth, magic link, or a
  password reset). Plaintext, crypt, pbkdf2 or any other format is refused (400): the
  engine could not verify it. A bcrypt hash of a password longer than 72 bytes never
  verifies (the engine's bcrypt does not truncate).
- `email_verified` is `false` when left out. Such an account cannot sign in through SAML, OpenID Connect or a
  social provider until its address is confirmed, a password reset by mail deletes its second factors, and
  where a mail server is set it adds no first factor before it confirms the address.
  Send `true` when the old system had confirmed the address.
- No role and no tenant: every account is created at the default role, never god,
  in no tenant; add memberships with `POST /api/tenants/:id/members`. Any other field
  is refused (400), not ignored. At most 100 accounts per request.
- All or none: an address that already has an account, in any case, or appears twice
  refuses the whole request with 409 `user.email_taken`, naming the addresses in
  `errors.emails` so the caller can drop them and retry.
- `banned: true` creates the account barred (`"user".banned`, `ban_source`
  `users.import`), in the same transaction: a user the old system barred, imported so
  that rows referencing them still map. No password, reset, magic link, passkey, OAuth
  or SSO sign-in lets them in, and an invitation to the address answers 409.
  `POST /api/users/:id/unban` lifts it.
- `banned_until` (ISO 8601 with a zone, e.g. `2027-01-01T00:00:00Z`) ends that ban
  (`"user".banned_until`, ADR 0066): only with `banned: true` and only in the future,
  else 400. From that instant the user signs in and their keys work again; nothing
  lifts the ban, it stops counting. Absent, the ban never ends.
- Answers 201 `{ users: [{ id, email }] }` in request order. Each account is audited
  as `user.created` (`reason: "users.import"`, `password: "kept" | "none"`, and
  `banned: true` and `banned_until` when set); the hash
  is never audited, answered or kept in a revision.

---

## Collections

Dynamic collections allow you to create database tables at runtime without writing SQL or migrations.

### GET /api/collections

List all collections.

```json
// Response
{
  "collections": [
    {
      "id": "col_abc123",
      "name": "products",
      "fields": [...],
      "created_at": "2026-01-01T00:00:00Z"
    }
  ]
}
```

### POST /api/collections

Create a new collection. Returns `202 Accepted` with a `job_id` — table creation is async.
Until the job has made the table, `/api/data/<name>` answers `503 collection_not_ready`
with `Retry-After: 1`. `GET /api/collections/jobs/:jobId` says whether the job is done
or has failed.

Any request may answer `503 query_canceled` with `Retry-After`: the database stopped its statement while it ran
(`statement_timeout` set by the operator, `pg_cancel_backend`). Nothing was written; send it again.

| Field    | Type   | Description                                  |
| -------- | ------ | -------------------------------------------- |
| `name`   | string | Collection name in `snake_case` _(required)_ |
| `fields` | array  | Array of field definitions _(required)_      |
| `readReach` | `"member"` \| `"tree"` | `tree`: every unit of the request's tenant tree reads the rows (ADR 0074) |
| `writeReach` | `"member"` \| `"tree"` | `tree`: every unit of the tree updates them in place; only with `readReach: "tree"` |

No access rule can name a collection before it exists (migration 116), and a
drop deletes all of its rules, so a new collection starts with its default
grants only.

```json
// Request
{
  "name": "products",
  "fields": [
    { "name": "title", "type": "text", "required": true },
    { "name": "price", "type": "number", "required": true },
    { "name": "description", "type": "richtext" }
  ]
}

// Response
{
  "job_id": "ddl_xyz",
  "status": "queued"
}
```

### GET /api/collections/:name

Get a single collection schema.

### PATCH /api/collections/:name

Update collection metadata or add fields.

`readReach` / `writeReach` (ADR 0074) change who reads and updates the
collection across a tenant tree; a value left out keeps the stored one.
`422` for `writeReach: "tree"` without `readReach: "tree"`, `409` naming the
column when a change of `readReach` would make an existing unique key collide
across units (the key becomes instance-wide on `tree`, per unit on `member`).
Open realtime subscriptions re-resolve their reach. See
[multi-tenancy § A collection that reads the whole tree](../platform/multi-tenancy.md#a-collection-that-reads-the-whole-tree-adr-0074).

### GET /api/collections/:name/reach-keys

What a change to `readReach: "tree"` does to the unique keys, before it is asked.
`{ "keys": [{ "fields": ["cui"], "repeated": 1, "records": [{ "id", "tenant_id", "tenant_name" }] }] }`:
each key that becomes instance-wide, how many of its values more than one unit holds
(`null` when the collection is too large to count within 5 s), and up to 20 of the records
that hold them. Ids and units, never the values. For the instance administrator.

### DELETE /api/collections/:name

Delete a collection and its data. 404 when there is none of that name; 400,
naming them, while other tables reference it. `?force=true` drops those
references with it.

---

## Data CRUD

Every route takes a session or an API key. The read routes
(`GET /api/data`, `GET /api/data/:collection`, `GET /api/data/:collection/aggregate`,
`GET /api/data/:collection/:id`, `GET /api/data/:collection/:id/files/:field`)
also answer a request with neither, as the tenant's `public` role: its grants,
row rules and column permissions decide, as for any role, and it holds none
until an operator grants it `read` on a collection (403 until then). Writes
without credentials, and any request carrying an API key the engine refuses,
answer 401. Anonymous reads are limited per address (`anon-read` tier).

A write the collection's row rules refuse (create, update, delete, bulk, sync
push) answers `403` with `code` `row_level_security_violation`.
That includes a caller who can read the row because they hold `data:view_all`:
the exemption covers reads only (see
[Authorization](./authorization.md#row-level-security-rls)).

A write to a collection a webhook subscribes to queues its events in the same
transaction. If the job queue cannot take them, the write answers `503` and
nothing is written (see [Webhooks](./webhooks.md#delivery-guarantee)).

### GET /api/data/:collection

List records with filtering and pagination.

**Query parameters:**

| Parameter | Type   | Description                                               |
| --------- | ------ | --------------------------------------------------------- |
| `page`    | number | Page number for offset pagination (default: `1`)          |
| `limit`   | number | Records per page, max 500 (default: `20`)                 |
| `sort`    | string | Sort field name (default: `created_at`)                   |
| `order`   | string | `asc` or `desc` (default: `desc`)                         |
| `filter`  | string | JSON filter expression                                    |
| `search`  | string | Full-text search. Uses PostgreSQL `websearch_to_tsquery` on the `search_vector` tsvector column. For collections created after pg_trgm is enabled, also performs fuzzy `ILIKE` matching — useful for short terms, prefixes, and non-English content. Accents do not count: `stefan` finds `Ștefan`, and the other way round. A record written by an engine before this is found without its accents once it is saved again. |
| `cursor`  | string | Base64url cursor for keyset pagination (see below)        |
| `as_of`   | string | ISO 8601 timestamp for Time Travel queries                |
| `expand`  | string | Comma-separated relations; each adds `<name>_expanded` (see [below](#expanding-relations)) |
| `fields`  | string | Comma-separated fields to answer (see [below](#choosing-the-fields)) |
| `count`   | string | `exact` (default) answers `pagination.total` and `pages`. `none` leaves both out and skips the count, which on a large collection takes longer than the page itself |

**Response:**

```json
{
  "records": [...],
  "pagination": { "total": 100, "page": 1, "limit": 20, "pages": 5 },
  "next_cursor": "eyJpZCI6InJlY18xMjMiLCJ2YWwiOiIyMDI2LTAxLTAxIn0"
}
```

**Cache headers:** All GET responses include `ETag`, `Cache-Control: private, max-age=0, must-revalidate`, and `Vary: Cookie, X-API-Key, Authorization`. Send `If-None-Match: <etag>` to get a `304 Not Modified` response when data hasn't changed.

#### Expanding relations

```
GET /api/data/invoices?expand=customer
GET /api/data/invoices?expand=customer.region
GET /api/data/customers?expand=invoices
GET /api/data/customers?expand=invoices.lines&fields=name,invoices.number,invoices.lines.total
```

`expand` works on the list and on `GET /api/data/:collection/:id`. A name is one of:

- **a relation field** of the collection. An `m2o` or `reference` adds one record, an `m2m` or `m2a` a list.
- **an `o2m` field**, or simply **the name of a collection that points here**. It adds the records that point at this one,
  newest first, at most 100 for each record. When there are others, `<name>_more` is `true`; list them with a filter,
  `GET /api/data/invoices?customer[eq]=<id>`. When that collection points here through several fields, the answer is `400`
  `expand_ambiguous`: add an `o2m` field for the one you mean, and expand that.

A dot goes one level further, through a relation of the expanded record; a third level answers `400` `expand_too_deep`.

Each level is a read of its own, under that collection's rules. A record the caller may not read is left out, and so is a
hidden column. A collection the caller may not read, or a hidden relation field, adds nothing. A name that is no relation is
passed over.

One answer brings at most 5000 records backwards and at the second level together, or answers `422` `expand_too_large`; and
such an expansion may take 5 seconds, or answers `422` `expand_too_costly`. Ask for a smaller `limit`.

#### Choosing the fields

```
GET /api/data/invoices?fields=number,total
GET /api/data/invoices?fields=number,customer_id.name&expand=customer_id
```

`fields` works on the list and on `GET /api/data/:collection/:id`, with
`as_of` too. `id` is always answered. A relation named in `expand` brings its
`<field>_expanded` whether or not the field itself is named;
`<field>.<column>` (`<field>.<next>.<column>` at the second level) narrows that row to the columns named, beside its `id` and
`_label`, what the row is called: its `name`, `full_name` or `display_name`, a
person's `first_name` and `last_name`, its `title`, `label` or `email`, or the
start of its id. A record that has a `code` beside its name is called by both,
as in `401 · Suppliers`. Without `fields`, the answer carries every field the caller may read.

It only narrows: column permissions apply first. A field that does not exist and
one the caller may not read both answer `400` `Unknown field: '<name>'`. Filters
and sorts may use fields that are not named.

#### Cursor-based pagination

For large datasets, use cursor pagination instead of `page` offset — it is O(1) at any depth:

```
GET /api/data/products?limit=20
→ response includes next_cursor: "eyJpZCI6..."

GET /api/data/products?cursor=eyJpZCI6...&limit=20
→ next page, no duplicate records
```

Pass `cursor` instead of `page`. Both can coexist — if `cursor` is set and `page=1` (default), cursor mode is used.

#### Filter syntax

Two formats are supported — use whichever is more convenient:

**JSON format** (all operators, full control):
```
GET /api/data/products?filter={"price":{"gt":100},"category":"electronics"}
```

**Bracket format** (simpler for curl/browser):
```
GET /api/data/products?price[gt]=100&category[eq]=electronics
```

Both formats can be combined — JSON takes precedence for the same field.

Conditions are joined by AND. For OR, the JSON format takes `_or`, a list of filter
objects of which at least one must match; `_and` takes a list that must all match:

```
GET /api/data/tasks?filter={"archived":false,"_or":[{"status":"open"},{"due":{"lt":"2026-12-24"}}]}
```

A list holds at least one object and each object at least one condition, or the
answer is `400`. Groups nest at most 3 deep, and a filter holds at most 50 conditions.
They work wherever this syntax does: the list, the aggregate, an offline client's
`filters`. A virtual collection and a realtime stream refuse them.

**A condition on a related record** names the relation field and a field of the
record it points at, with a dot:

```
GET /api/data/orders?filter={"status":"open","customer.city":"Cluj"}
GET /api/data/orders?customer.city[eq]=Cluj&expand=customer
```

It works through an m2o, a `reference` or an m2m field, one step only, with the operators
the target's own list takes. In one filter object, every condition on the same relation
is about the same record: `{"tags.kind":"color","tags.name":"red"}` finds one tag that
is both. In two objects of an `_and`, each may find another tag.

The related record is read under the target collection's own rules. A record the caller
may not read is as if there were none, whatever the operator, so `{"customer.city":{"neq":"Cluj"}}`
leaves its order out too; an order with no customer is `{"customer":{"null":true}}`. A
target field, or a target collection, that the caller may not read answers the `400` of an
unknown field.

A filter asks about at most 4 related records, and one that takes over 5 seconds answers
`422` `filter_too_costly`. Where the target's rules cannot be asked in SQL (an extension
judges its records one by one, or it is a virtual collection), the answer is `400`
`related_filter_unavailable`. It works on the list, the aggregate and an offline client's
`filters`; a realtime stream and a virtual collection refuse it.

Supported operators: `eq`, `neq`, `lt`, `lte`, `gt`, `gte`, `contains` (alias
`like`, `ilike`), `not_contains`, `starts_with`, `ends_with`, `in`, `not_in`,
`null`, `not_null` (aliases `is_null`, `is_not_null`).

A `bytea`, `xml` or `tsvector` field takes only the text operators and `null`; a
`json` field is compared with JSON, so `{"extra":{"eq":[1,2]}}` finds that list.

A date and time is answered to the millisecond, and one written to the
millisecond or less stands for that whole millisecond in every comparison, so the
`updated_at` of a record finds that record. With more digits it is the exact moment.

Nothing is equal to an empty value in SQL, nor different from one, so `null` is not
a value to compare with: `{"parent":null}`, `{"parent":{"neq":null}}` and a `null`
inside an `in` or `not_in` list answer `400`. Ask `{"parent":{"null":true}}` or
`{"parent":{"not_null":true}}`; `false` for either is a `400` too, as the opposite
operator says it.

A filter the API cannot apply answers `400`, in either format: an unknown
field, an unknown operator, a list value (`{"tag":[1,2]}` — write
`{"tag":{"in":[1,2]}}`), or a `filter` that is not a JSON object. Before
beta.98 such a filter was dropped and the request listed every row the caller
could read. A field marked `encrypted: true` takes no filter and no sort: its
column holds ciphertext, so it answers the `400` of an unknown field (before
this, `eq` never matched and `neq` returned every row).

The four text operators do not count accents, are case-insensitive and literal — `%` and `_` match
themselves, not any run or any character. `not_contains` keeps rows where the
field is empty (NULL): an empty value does not contain the text.

An m2m field filters through its links, on the list and the aggregate:
`tags[eq]=<id>` (linked to that row), `tags[in]=<id>,<id>` (linked to any),
`tags[null]=true` (no link), `tags[not_null]=true` (some link); in JSON,
`{"tags": "<id>"}` or `{"tags": {"in": ["<id>"]}}`. Another operator, a value
that is not a row id, a sort, a group or an aggregate on the field is `400`; a
field hidden by a column permission, or whose relation joins through a table
the engine did not make, answers the `400` of an unknown field. The links
counted are the ones the caller may read (the source collection's rules).

A `location` field (a point, read and written as `{"lat": …, "lng": …}`) takes
`near`, `within`, `null` and `not_null`, and no other operator; `near` and
`within` apply to nothing else. Since beta.98, no PostGIS needed:

```
GET /api/data/shops?loc[near]=44.4268,26.1025,500        # lat,lng,radius in metres
GET /api/data/shops?loc[within]=44,26,45,27              # minLat,minLng,maxLat,maxLng
GET /api/data/shops?filter={"loc":{"near":{"lat":44.4268,"lng":26.1025,"radius":500}}}
```

Distance is haversine on a sphere (up to ~0.5 % off the ellipsoid). A `within`
box crossing the antimeridian (`minLng > maxLng`) is a `400`. Results keep the
requested sort; there is no ordering by distance.

A `vector` field takes `near`, `null` and `not_null`. Its `near` is the order
of the list: the records most similar to a vector, or to another record, first,
by cosine distance (0 the same direction, 2 the opposite one). ADR 0082:

```
GET /api/data/articles?embedding[near]=<record id>
GET /api/data/articles?filter={"embedding":{"near":{"record":"<id>","max":0.4}}}
GET /api/data/articles?filter={"embedding":{"near":{"vector":"<base64url float32s>"}}}
```

Each record carries its `_distance`. `max` leaves out the ones further away. The
vector is a list of numbers or little-endian float32s in base64url, which the
SDK's `encodeVector` makes: 1536 numbers written out do not fit a URL. Row
rules, column permissions, filters, `search`, `fields`, `page` and `limit` work
as on any list; records with no value are left out, and so is the record
measured from. A record the caller may not read is refused (`400`) as one that
does not exist. `sort`, `cursor` and `as_of` with it, a second `near`, a vector
of another length and one that is all zeros are a `400`; the aggregate does not
take it. The comparison is exact, with no index: about 60 ms over 5 000 records
of 1536 dimensions. A query over 5 seconds answers `422` `near_too_costly`:
narrow it with a filter.

With `search`, `near` keeps the records that have the words and orders them by likeness. `"blend": true` ranks by both
instead: a record that either finds is in the list, and one that both find comes first. A name or a code that an embedding
misses is found by its words, and a question that shares no word with the answer by its meaning (ADR 0098):

```
GET /api/data/articles?search=late invoice&filter={"embedding":{"near":{"vector":"<base64url float32s>","blend":true}}}
```

Words and meaning each put forward their first 200 records; `_score` is the sum of `1 / (60 + place)` over the two, and
`pagination.total` counts the records put forward. `_distance` is `null` for a record without a vector. `max` holds for the
records found by meaning. It costs what `near` alone costs. The engine does not make the vector of the question: make it
with the model that made the records'.

### GET /api/data/:collection/aggregate

Count, sum, average, minimum and maximum over the rows the caller may list,
optionally grouped (ADR 0050). The read gate is the list's: the same `read`
permission (anonymous callers read as the `public` role), the same row rules,
query alters, tenant and column permissions, applied before the aggregation, so
`count` equals the list's `total` for the same `filter` and `search`.

**Query parameters:**

| Parameter  | Type   | Description |
| ---------- | ------ | ----------- |
| `fn`       | string | Required. Up to 8, comma-separated: `count`, `count:<field>` (non-null values), `sum:<field>`, `avg:<field>`, `min:<field>`, `max:<field>` |
| `group_by` | string | Up to 3 fields, comma-separated |
| `bucket`   | string | `<field>:day\|week\|month\|year`, on a `date`/`datetime` field named in `group_by`; a `datetime` is cut in the tenant's time zone (UTC when none) |
| `filter`, `search` | string | As on the list, same syntax and parser |
| `limit`    | number | Groups returned, max 500 (default: `100`), ordered by the group keys |

```
GET /api/data/orders/aggregate?fn=count,sum:total&group_by=status
GET /api/data/orders/aggregate?fn=count&group_by=placed_at&bucket=placed_at:month
```

**Response:**

```json
{
  "data": [
    { "group": { "status": "open" }, "values": { "count": 3, "sum:total": 120.5 } }
  ],
  "truncated": false
}
```

Without `group_by` there is one entry, with `group: {}`. `truncated` is true when
groups exist past `limit`. Values are served as the list serves the field (a
`decimal` sum is a number, or a string of its digits past what a JSON number
holds; a date a date); an average is always a number.

**Types.** `sum`/`avg` take a numeric field (`money` included);
`min`/`max` a numeric, `date` or `datetime` one; `group_by` a scalar field (not `json`, a file, a location, a
vector or tags).

**Answers:**

- `400` — an unknown function, bucket unit or field, a type mismatch, more than
  8 functions or 3 group fields, `as_of`, or a virtual collection. A field the
  caller may not read, and a sealed, `encrypted`, `secret` or unserved field for
  every caller, answers exactly as a field that does not exist.
- `403` `aggregate_unavailable` — an extension judges this collection's rows one
  by one (entity access), which has no SQL form; use its own action.
- `422` `aggregate_too_costly` — the statement ran past its fixed 5 s ceiling;
  narrow the filter.
  A statement cancelled for another reason (an operator's `pg_cancel_backend`)
  is not this answer: it fails as any database error does (`500`).

Not cached, not in MCP or realtime.

### POST /api/data/:collection

Create a new record.

```json
// Request
{
  "title": "iPhone 15 Pro",
  "price": 999,
  "category": "electronics"
}

// Response (201): the created row
{
  "id": "rec_xyz789",
  "title": "iPhone 15 Pro",
  "price": 999,
  "created_at": "2026-01-01T12:00:00Z"
}
```

A caller who may create but not read gets only `{ "id": "rec_xyz789" }`.

**An id of your own.** `?id=<uuid>` gives the new record that id, so a request whose answer was lost can be sent again
without making a second record. The second time it answers 409 `record_exists`. An id held by a record you
did not create is refused with 403, which does not say that the record exists. An `id` in the body is ignored, as before. A
virtual collection ignores the parameter: its source names its records.

**The row's unit.** A row lands in the unit the request signed in to. A person
with `write_scope: "subtree"` there (ADR 0075 decision 9) names another unit of
their subtree in the body's `tenant_id`; the row is written in that unit, held
to its validation rules, its encrypted values sealed to it, and its revision
and change events go there with the writer's unit as `actor_tenant_id`. Casbin,
row and column rules stay the person's in the signed-in unit. A unit outside the
subtree (a sibling, a parent, one that does not exist) answers 403
`unit_not_writable` (`/tenant_id`), and nothing is written. Naming the own unit,
or none, is the usual insert. Without write scope, any other unit is refused
the same way (it was silently ignored before 2026-12-12: the row landed in the
signed-in unit). Such a row cannot
own a file of the writer's unit (403 `file_not_claimable`): a file lives in its
row's unit.

**Many-to-many fields.** An m2m field is written with the row: an array of
target ids replaces the set, `{ "add": [...], "remove": [...] }` changes it,
`null` or `[]` clears it, and a key left out leaves it (`PUT`, `PATCH` and the
bulk routes alike). A link change stamps the row and records one revision and
one event; a new link to a record that does not exist, or that you may not read,
is 422 `foreign_key_violation` at `/<field>/<i>` or `/<field>/add/<i>`.
See [collections](./collections.md#relationships) for the rules.

### GET /api/data/:collection/:id

Get a single record by ID. Supports `?as_of=<ISO8601>` for historical data.
`?as_of=` (here and on the list) answers 403 when an extension's query alter
restricts which rows of the collection you can read, and 400 on a virtual
collection, whose source may change a record without the engine.
A state written before 3.0.0-beta.146 kept no many-to-many links, so such a field is absent from it, not empty.

### GET /api/data/:collection/:id/files/:field

The file a record holds in `field`, for whoever may read the record, once an administrator has opened that field
([how](collections.md#files-a-record-opens)): a 302 to a link that works for 15 minutes. Without a
credential it asks the `public` role, as every read here does, so this is the address to put on a public page. It stays the same
when the file is replaced, and answers 404 once a row rule no longer admits the record to its reader. A link already given works
until its 15 minutes are over.

`?file=<id>` names one of several files; without it, the first. 404 for:

- a record or a field the caller may not read, or a file the record does not hold;
- a field no administrator opened. It is off by default, whoever asks, and can be on only where the field is declared
  `ownsFile` ([authoring](../extensions/authoring.md));
- a private file (`visibility: "personal"`) of someone else. An upload starts private: share it with
  `PATCH /api/storage/:id`, or from an extension's action with `host.files.share(id)`.

An API key also needs `read` on `$storage`, as on `/api/storage`: 403 without it.

A file uploaded with `public=true` also has an address of its own, which keeps working while the file exists, whatever becomes
of the record. Leave `public` out for a document that may be withdrawn.

### PATCH /api/data/:collection/:id

Partially update a record (only provided fields are changed). A body that names no
field a caller may write (`{}`, or only `id` and the like) answers `200` with the
record as it is: nothing is written, no revision is kept and no event is sent.

### PUT /api/data/:collection/:id

Write a whole record: a required text field has to be in the body, where `PATCH`
does not ask for it. An optional field left out keeps its value; send `null` to
empty it.

### DELETE /api/data/:collection/:id

Delete a record. The row is removed (a hard `DELETE`); its revision history keeps
what it held.

### GET /api/revisions?collection=orders&record_id=:id

The history of one record, newest first: `action`, `user_id`, when, and what the
record held. Also filters by `user_id` and `action`; `page` and `limit` (at most
200). For tenant administrators, signed in (an API key is refused), and only for
records they may read. `POST /api/revisions/:id/revert` puts a record back.

### Revisions

Every write to a record leaves a revision. A tenant administrator reads and
reverts them; the caller's row rules and column permissions still apply. Session
only.

| Route | What it does |
|---|---|
| `GET /api/revisions` | List, newest first. `collection`, `record_id`, `user_id`, `action` (`create`, `update`, `delete`), `page`, `limit` (50, at most 200) |
| `GET /api/revisions/:id` | `{ revision }` |
| `POST /api/revisions/:id/revert` | Writes the revision's values back, through the data API's own update: a rule or a validation can refuse it. A linked record that was deleted since cannot be linked again: it is left out, the rest is written, and the answer's `skipped` names it (`[{ field, ids }]`). A `delete` revision is a 400: there is no record to write to |

### Record comments

`GET` and `POST /api/revisions/record/:collection/:recordId/comments`, for anyone who
may read the record. A comment is `{ "comment": "…" }`, at most 2000 characters.
`DELETE /api/revisions/record/comments/:commentId` is for its author or a tenant
administrator. A virtual collection's records take no comments (`400`).

---

## Bulk Operations

All bulk endpoints operate within a single database transaction. Up to **500 records** per request.

**A bulk write applies every row or none.** If the engine refuses any row — validation, a read-only column, a row rule, entity access, a missing record (one the caller cannot see counts as missing), a status transition, an extension hook's `abort` — nothing is written: no row, no revision, no realtime event, no webhook delivery, no flow trigger. Every row is checked, and the answer names every refused one, so a caller fixes them all in one round:

```json
// Response 422 (application/problem+json)
{
  "status": 422,
  "code": "bulk_refused",
  "detail": "A refused row refuses the whole batch; nothing was written",
  "errors": [
    { "pointer": "/records/1/label", "detail": "label is required" },
    { "pointer": "/records/3", "detail": "quota", "code": "EXT_HOOK_ABORTED" }
  ]
}
```

Each `pointer` starts with the row's position in `records` (or `ids` for a delete), then names the field when the refusal is about one (see [Errors](#errors)); a missing record on update points at `/records/<i>/id`. A database error keeps its own answer (for example `409` for a duplicate, pointing at `/records/<i>/<field>`) and rolls the batch back too. There is no partial mode: a caller with many independent rows sends its own batches. Side effects an extension hook caused outside the transaction (a call it made out) are the hook's own.

### POST /api/data/:collection/bulk

Insert multiple records.

```json
// Request
{
  "records": [
    { "title": "Product A", "price": 10 },
    { "title": "Product B", "price": 20 }
  ]
}

// Response 201
{
  "created": 2,
  "records": [ { "id": "...", "title": "Product A", ... }, ... ],
  "errors": []
}
```

Each record may name its unit in `tenant_id`, as on the single create; a unit
outside the write set refuses the batch (`/records/<i>/tenant_id`).

### PATCH /api/data/:collection/bulk

Partially update multiple records. Each entry must include `id`. An entry with
nothing else to write leaves its record as it is: `records` lists it, `updated`
does not count it.

```json
// Request
{
  "records": [
    { "id": "uuid-1", "price": 15 },
    { "id": "uuid-2", "status": "published" }
  ]
}

// Response 200
{
  "updated": 2,
  "records": [ ... ],
  "errors": []
}
```

### DELETE /api/data/:collection/bulk

Delete multiple records by ID.

```json
// Request
{ "ids": ["uuid-1", "uuid-2", "uuid-3"] }

// Response 200
{ "deleted": 3, "ids": ["uuid-1", "uuid-2", "uuid-3"] }
```

### Create or update by a unique key: `?on=`

`POST /api/data/customers?on=code` creates the record, or updates the one with
the same `code`: `201` or `200`, with the record. An import that runs every night
needs no lookup, and sending it twice is safe.

```json
// POST /api/data/customers?on=code
{ "code": "C-17", "city": "Cluj" }

// POST /api/data/customers/bulk?on=code, at most 500 records
{ "records": [ { "code": "C-17", "city": "Cluj" }, { "code": "C-18", "name": "Ana" } ] }

// Response 200, the records in the order sent
{ "created": 1, "updated": 1, "records": [ ... ], "errors": [] }
```

- `on` names a `unique` field, or all the fields of a composite unique index:
  `?on=order,line`. Anything else, an encrypted field included, is
  `400 not_a_unique_key`. The body sets each of them to a value, or it is
  `400 key_value_missing`.
- It is the create or the update you could have sent: the same rules, hooks and
  revision. An update changes only the fields sent; a create needs the required
  ones.
- It needs `read`, `create` and `update` on the collection, and `read` on the
  fields of `on`, whether the record exists or not; otherwise `403`.
- The record is looked for in the unit the row is written to: your own, or the
  one named in `tenant_id`.
- A record with that key which you may not read is left alone, and the answer is
  the one a create gets: `409 unique_violation`.
- Of two requests that create one key at the same moment, the second updates what
  the first created.
- In bulk, a refused record refuses all of them, as in the other bulk writes. The
  same key twice in one request is `400 key_repeated`.

### POST /api/data: several collections in one transaction

At most 100 operations, run in order; all of them are kept, or none is.

```json
// Request
{
  "operations": [
    { "op": "create", "collection": "orders", "data": { "number": "A-17" }, "as": "order" },
    { "op": "create", "collection": "order_lines", "data": { "order": { "$ref": "order" }, "qty": 2 } },
    { "op": "update", "collection": "carts", "id": "uuid-1", "data": { "status": "ordered" } },
    { "op": "delete", "collection": "drafts", "id": "uuid-2" }
  ]
}

// Response 200: what each would answer on its own, in the same order
{ "results": [{ "status": 201, "record": { "id": "...", "number": "A-17" } }, ...] }
```

- Each operation is the single `POST`, `PATCH` or `DELETE` it names, with the
  same permissions, rules, hooks, revisions and events. `upsert` is the
  `POST ?on=` above: `{ "op": "upsert", "collection": "customers", "on": ["code"], "data": { ... } }`.
- `as` names the record a `create`, `update` or `upsert` writes, and `{ "$ref": "<as>" }`
  in a later operation stands for its id: as the operation's `id`, as the whole
  value of an m2o, `reference` or `uuid` field, or as an entry of an m2m list.
  Anywhere else, in a `json` field for example, `$ref` is ordinary data.
- A `create` takes `records`, a list, in place of `data`: the bulk insert, with its
  rules. Its result holds `records` in the order sent, and a later operation names
  one of them by its place: `{ "$ref": "<as>", "index": 3 }`, from 0. All the lists
  of a request hold at most 1000 records, and each of them at most 500.
- The first refused operation ends the request and nothing is written. The
  answer is that operation's own status and `code`, with its `errors` placed
  under it: `/operations/3/data/qty`. Later operations are not checked, since
  they may depend on it.
- A request that is not a valid list of operations is `400 invalid_batch` before
  anything runs. A name no earlier operation gave is one of its `errors`, with
  the code `unknown_ref`; a virtual collection is refused too.
- Two requests that write the same records in opposite order can block each
  other. One of them gets `409 write_conflict`; it wrote nothing and can be sent
  again. Any write may get this answer.
- It counts once for the rate limit. A client that never got the answer and
  sends again creates the records twice, as with a single `POST`; with `upsert`
  in place of `create`, sending again is safe.

---

## Saved Queries

A named query over one collection, kept for the person who wrote it or, with
`is_shared`, for everyone in the tenant (a tenant administrator shares). Whoever
runs it gets the records their own permissions allow. Session only.

| Route | What it does |
|---|---|
| `GET /api/saved-queries` | `{ queries }`: your own and the shared ones; `?collection=` narrows. `is_owner` tells them apart |
| `POST /api/saved-queries` | `name`, `collection`, `config`, optionally `description`, `is_shared`. Answers 201 with `id` |
| `GET`, `PUT`, `DELETE /api/saved-queries/:id` | One query. Its owner edits it; its owner or a tenant administrator deletes it |
| `POST /api/saved-queries/:id/run` | `{ collection, records, pagination }`. The body may name another `page` or `limit` |
| `POST /api/saved-queries/execute` | Runs a `collection` and `config` without saving, and answers `api_url`, the same query for the data API, with `api_url_omits` naming what an address cannot say |

```json
{
  "name": "Large open orders",
  "collection": "orders",
  "config": {
    "filters": [
      { "field": "status", "operator": "equals", "value": "open" },
      { "field": "total", "operator": "gte", "value": 1000 }
    ],
    "filter_mode": "AND",
    "columns": ["number", "total"],
    "sorts": [{ "field": "total", "direction": "desc" }],
    "limit": 50
  }
}
```

`filter_mode` joins the filters. Filters that name the same `group` are joined
first, by that group's `mode` in `filter_groups: [{ "id", "mode" }]`. `limit` is at
most 1000.

The operators are `equals`, `not_equals`, `contains`, `not_contains`, `starts_with`,
`ends_with`, `gt`, `lt`, `gte`, `lte`, `between`, `in`, `not_in`, `is_empty`,
`is_not_empty`, `is_null`, `is_not_null`, `is_true` and `is_false`.

---

## Offline Sync

Sessions only; `SyncManager` in `@zveltio/sdk` is the client. Reads pass the row
rules, column permissions and entity access of `GET /api/data`. A virtual collection
does not sync: `pull` and `held` answer `400`, and `push` an `error` for each of its writes.

### POST /api/sync/push

```json
{ "operations": [
  { "collection": "orders", "recordId": "7f…", "operation": "create", "payload": { "total": 10 } }
] }
```

Up to 500 writes (`create`, `update`, `delete`) made offline, each under the write
rules of `/api/data`. A create keeps its `recordId`. `results` holds one entry per
write, matched by `recordId`, not by order: `ok`, `conflict` (a create's id is taken
by a row the caller may read, or the row of an update or delete is not there for the caller) or `error` with the
reason and, for a field, `errors`. One refused write does not stop the others.

### POST /api/sync/pull

```json
{ "collections": ["orders"], "cursors": { "zvd_orders": "…" } }
```

What changed since the cursors, at most 1000 rows a collection, deletes included
(`operation: "delete"`). Send the returned `cursors` again until `hasMore` is
false, and keep them for the next pull. `resync[collection]`: drop the local copy
before applying the page.

`filters` narrows a collection to the rows `GET /api/data/:collection?filter=` would
answer, in the same shape and with the same refusals (`400`, naming the collection;
`near` is refused):

```json
{ "collections": ["orders"], "filters": { "orders": { "status": "open" } } }
```

A row the client never had is left out; one that changed and no longer matches comes
as a `delete`. A cursor belongs to its filter: under another one the collection
starts again with `resync`. A write is not filtered: a pushed row that does not
match is stored, and the next pull removes it from the device. With a condition on a
related record (`customer.city`), a row that starts or stops matching because the related
record changed is not in the pull: comparing with `/api/sync/held` finds it.

### POST /api/sync/held

A row enters or leaves what the caller may read without changing when a row rule,
a role or a share does, and `pull` has no change to send. This answers what the
caller reads now, to compare a local copy with:

```json
{ "collection": "orders" }
```

`{ "groups": { "7f": 140737488355327 } }`: per first two characters of the id, the
xor of the last twelve hex digits of the ids. Where a group differs from the local
one, ask for its ids, up to 32 groups a request (with the `filter` of the pull, if it
has one):

```json
{ "collection": "orders", "groups": ["7f"] }
```

`{ "ids": ["7f…"] }`. A row held and not in the answer is no longer the caller's.
A collection the caller may not read is empty. `{ "resync": true }`: an extension's
code judges these rows, so pull again without a cursor. Past 5 seconds the answer
is `422` `held_too_costly`.

---

## RPC — Database Functions

Call a whitelisted PostgreSQL function directly from the API.

Functions must be registered in Studio → RPC Functions (or via `/api/rpc/` admin endpoints) before they can be called.

`POST /api/rpc/:function` takes a session, or an API key whose `$rpc` scope
names the function or `execute` (see [POST /api/api-keys](#post-apiapi-keys)). The whitelist endpoints
below take an instance administrator's session only.

The function runs inside the request's tenant transaction as the `zveltio_rls`
role, so tenant isolation and row policies apply to what it reads. It sees the
caller in `current_setting('zveltio.user_id')` — the user's id, or
`apikey:<uuid>` for a key, with `zveltio.user_role` = `api_key` and
`zveltio.issuer_role` = its issuer's role (empty when the issuer is exempt from
column rules), and the issuer whose row rules bind it in `zveltio.issuer_user_id`,
`zveltio.issuer_user_email`, `zveltio.issuer_user_role` and
`zveltio.issuer_user_roles` (with `zveltio.issuer_rows` = `on`; empty when the
issuer is exempt from row rules). The id and email a row rule resolves the
caller to are in `zveltio.row_user_id` and `zveltio.row_user_email`: the user's,
or a key's issuer's (ADR 0028). A function declared `SECURITY DEFINER` runs with its owner's
rights instead, for a session and a key alike.

### POST /api/rpc/:function

```bash
# Call a function with named arguments
POST /api/rpc/get_user_stats
Content-Type: application/json
{ "user_id": "uuid-123", "period": "monthly" }

# Response
{ "data": [ { "total_orders": 42, "revenue": 1200.50 } ] }
```

Arguments are passed as named parameters, so order does not matter. Call with no
body to invoke a function with no arguments. A `json` or `jsonb` parameter takes
any JSON value, an array parameter a JSON array.

An argument the function does not have, a required one left out, a value its
type cannot hold and a body that is not an object answer 400 and name the
argument where they can. An error raised inside the function answers 500; its
text goes to the engine's log, not to the caller.

### Admin: manage function whitelist

```bash
# List registered functions
GET /api/rpc/

# Register a function
POST /api/rpc/
{
  "function_name": "get_user_stats",
  "description": "Returns aggregated stats for a user",
  "required_role": "member",  // the role a caller must hold; see below
  "is_enabled": true
}

# Change what is named; the rest stays
PATCH /api/rpc/:id
{ "is_enabled": false }

# Remove from whitelist
DELETE /api/rpc/:id
```

`required_role` is a role the caller must hold, directly or through another role
they hold. A tenant admin may call a function whatever role you made it ask for.
`admin` and `god` ask for exactly that: a delegated tenant admin does not pass
them, and god passes every one. `member`, `public` and `*` let in everyone who is
signed in. An API key needs the `$rpc` scope, and the role is asked of its issuer.

The function must exist in the database (400) and is registered once (409). An
unknown field in either body is a 400.

---

## Edge functions

A tenant administrator writes edge functions in Studio, as files with
[`zveltio functions`](cli.md#zveltio-functions), or through `/api/edge-functions`. `/api/fn/:name` runs one:

```js
async function handler(request, env) {
  return { status: 200, body: { hello: request.body.name } };
}
```

`request` holds:

| Field | Value |
|---|---|
| `method`, `path` | As sent |
| `headers` | Without the caller's credentials: `cookie`, `authorization`, `x-api-key` |
| `query` | The last value of each parameter |
| `body` | JSON parsed (400 when it does not parse), a form's fields (`application/x-www-form-urlencoded`), `text/*` as a string, otherwise `null` |
| `rawBody` | The body as text, exactly as sent: what a webhook's signature is computed over |

`env` holds the function's own variables. With `ZVELTIO_PUBLIC` set to `true`
anyone may call the function; otherwise the caller needs `execute` on `$edge`.

The answer is `{ status, body, headers }`, or a standard `Response`. `body` goes
out as JSON, except a string under a `content-type` that is not JSON, which goes
out as it is. A returned value without a `status` is a 200 with that value as
JSON. An error, a timeout, or a status or header HTTP does not have is a 500 and
a line in the function's log.

A page a function answers runs in an origin of its own (`Content-Security-Policy:
sandbox allow-scripts …`): its scripts run, but cannot use the session of whoever
opens it, nor read cookies or `localStorage`. `Set-Cookie`, `Clear-Site-Data` and
`Service-Worker-Allowed` are dropped from the answer.

`fetch` reaches the hosts in the function's `egress` list: `host`, or `host:port`
for a port other than the scheme's own. Every address is checked against internal
networks first.

**A function can work in development and be refused in production.** With
`NODE_ENV=development` or `test` it runs as a child of the engine, and the engine's
log says so once:

| | Development | Production |
|---|---|---|
| `fetch` with no `egress` list | reaches any public host | refused: "declares no egress" |
| `fetch` with an `egress` list | the listed hosts | the listed hosts |
| Runs under | the engine's own user | another user, which cannot read the engine's files, environment or processes |

So list the hosts before you deploy. A flow's `run_script` step follows the same
rule, with the list in its `egress` setting. To develop as in production, set
`ZVELTIO_EDGE_TRANSPORT=runner` on a machine that has the extension runner.

---

## Storage

Every storage route takes a session, or an API key holding the `$storage`
scope (see [POST /api/api-keys](#post-apiapi-keys)).

### POST /api/storage/upload

Upload a file (multipart `file`, optional `folder_id`, `public=true`, `owner`,
`tenant_id`) in one request, which the engine holds in memory whole: 413 above
`max_request_upload_size_mb`. A larger file goes in parts
([POST /api/storage/uploads](#post-apistorageuploads)).

`tenant_id` (form field, or `?tenant_id=`; two different values answer 400)
names the unit the file lands in (ADR 0075 decision 9). Absent,
empty or the signed-in unit: the usual upload. Another unit of the person's
write set (`write_scope: "subtree"`, the units below theirs): the file is stored
in that unit, its bytes count against the uploader's quota there, and a row of
that unit may then own it (an `ownsFile` field). Any other unit, whoever asks:
403 `unit_not_writable`, nothing stored. `owner` cannot be combined with a
target unit: 400 `owner_with_target_unit` (pointer `/owner`), nothing stored.

`collection`, beside `tenant_id`, is for a file of a shared row: it also opens the unit
that shares that collection with the signed-in one to read and write (ADR 0080). The
collection needs a field that owns its file, and the caller the right to create or change
its records; otherwise the answer is the same 403. `GET`, `PATCH` and `DELETE` of that
file, and every step of an upload in parts, take `?tenant_id=` and `?collection=` too; the
`Location` of an upload in parts carries them.

`owner` (a user id) records the file as that user's: theirs to see and delete,
counted against their quota, and not the key's own upload. For an import that keeps
who owned each file (`zveltio adopt`, ADR 0054). Only an instance administrator,
whose key needs `rls_bypass` for it (403 otherwise, a tenant's own administrator
included), and only for a user this tenant admits (422 otherwise). Audited as
`storage.file_stored_for_user`.

Any file type is accepted, unless `allowed_file_types` lists the ones that are (415 for
any other). A file is served inline (displayed by the browser)
only when its extension is one of the inline types (images, PDF, text, CSV,
JSON, XML, audio, video, office documents, archives) **and** its bytes are that
kind: the recorded `mimetype` comes from the content, not the client. Every
other file — `.html`, `.eml`, `.ics`, a file with no extension, a `.png` whose
bytes are not a PNG — is only ever served as a download, on every URL the
engine hands out (`GET /api/storage/:id/signed-url`, a public URL):
`Content-Type: application/octet-stream`, `Content-Disposition: attachment`
with the original name, `X-Content-Type-Options: nosniff` and
`Content-Security-Policy: sandbox`. An SVG is sanitised on upload and served
under a sandboxing CSP.

`url` in the answer, and in every listing, is the lasting address of a file uploaded with
`public=true`. For any other file it is null: ask `GET /api/storage/:id/signed-url` for a
link when it is needed, `{ "url", "expires_in": 3600 }`.

### POST /api/storage/uploads

A large file in parts that survive a lost connection: [tus 1.0.0](https://tus.io/protocols/resumable-upload)
with `creation`, `expiration` and `termination` (ADR 0083). Any tus client works;
`client.storage.upload` of the SDK does it by itself above 8 MB. Every request
carries `Tus-Resumable: 1.0.0` (412 without it), and every one, whatever its
method, is the storing of a file: a key needs `$storage` `create`.

`Upload-Length` is the file's size in bytes, above 0. `Upload-Metadata` takes
what `/upload` takes in its form, base64 as tus has it: `filename` (required),
`filetype`, `folder_id`, `public` (`true`), `tenant_id`, `collection`, `owner`. Answers 201 with
the upload's address in `Location` and the time it lapses in `Upload-Expires`.
What can be refused is refused here: 413 above `max_upload_size_mb` (with
`Tus-Max-Size`) or over the quota, 415 for a type `allowed_file_types` leaves out, 404 for the folder, 403 `unit_not_writable`.
The declared size counts against the quota from now on. An SVG is cleaned
whole, so it may be at most 8 MiB here; send a larger one to `/upload`.

The upload's id is the file's: once the last byte is in, the file is
`GET /api/storage/:id`. Until then only whoever started it can reach it; to
anyone else, a tenant administrator included, it does not exist (404).

### HEAD /api/storage/uploads/:id

How far it got: `Upload-Offset` of `Upload-Length`. A finished upload answers its
full length, so a client that lost the last answer learns it is done.

### PATCH /api/storage/uploads/:id

The bytes from `Upload-Offset` on, as `application/offset+octet-stream`; 204 with
the new `Upload-Offset`. A request may carry the whole file: the engine stores it
in parts of 8 MiB (8388608 bytes) as it arrives and keeps every whole part if the
connection breaks. A request that is not the last must carry at least one part
(400), and what it carries past a whole part is sent again: continue from the
`Upload-Offset` of the answer. 409 for another offset than the upload's (the
answer's `Upload-Offset` says which), 413 for more bytes than declared, 423 while
another request writes to it: try again shortly, a request that died is let go
of within 30 seconds.

### DELETE /api/storage/uploads/:id

Give up: what was stored is removed and the quota given back (204). An upload
left alone for 24 hours after its last part goes the same way.

### GET /api/storage

List files in storage (`folder_id`, `page`, `limit`). With `?tenant_id=` naming
another unit of the caller's write set (`write_scope: "subtree"`), it lists the
caller's own uploads in that unit only (that unit's media library is not
listed); any other unit, 403 `unit_not_writable`. `GET /api/storage/:id`,
`/signed-url`, `/transform`, `PATCH` and `DELETE /api/storage/:id` take the same
`?tenant_id=`, under the same rule:
the caller's own file in that unit, or 404.

### GET /api/storage/:id/transform

A stored image, resized or converted: JPEG, PNG, WebP, GIF (its first frame) and
BMP. Any other type, SVG included, is a 415. A photo is turned the way its camera
recorded.

| Parameter | Description |
|---|---|
| `w`, `h` | 1 to 4096 pixels. One alone keeps the ratio |
| `fit` | With both: `contain` (default) fits inside the box, `stretch` ignores the ratio |
| `format` | `jpeg`, `png` or `webp`; without it the image's own, `png` for the others |
| `quality` | 1 to 100, for `jpeg` and `webp`; 80 by default |

At least one of `w`, `h` and `format` is required. An image over 50 million pixels is
a 413.

### Folders

| Route | Does |
|---|---|
| `GET /api/storage/folders` | Lists the tenant's folders, each with its `parent_id` |
| `POST /api/storage/folders` | Makes one: `{ "name": "Contracts", "parent_id": null }` |
| `PATCH /api/storage/folders/:id` | Renames it, moves it with all it holds, or both: `{ "name": "Signed contracts", "parent_id": null }`; `null` is the top level |
| `DELETE /api/storage/folders/:id` | Deletes it and nothing in it: its files and its folders move to the top level |

A name is at most 255 characters. Every member sees the folders; whoever made one, or a tenant
administrator, renames, moves and deletes it, and anyone else gets 403. A folder cannot be moved
into itself or into one it holds (409).

### GET /api/storage/quota

The caller's own usage and allowance in this tenant:
`{ "used_bytes": 1024, "quota_bytes": 5368709120 }`. A key's are its issuer's. `used_bytes`
includes the declared size of the caller's unfinished uploads in parts (ADR 0083).
An upload that would pass `quota_bytes` is refused with 413.

### PATCH /api/storage/:id

Changes a file, any of these at once, all or none:

| Member | Changes |
|---|---|
| `visibility` | Who sees it: `personal` (its uploader alone) or `tenant` (everyone in the tenant) |
| `folder_id` | Its folder; `null` moves it to the top level. An unknown folder is a 404 |
| `original_name` | Its name, 1 to 255 characters. The extension must stay the same (400), because it decides how the file is served |

Allowed to whoever may delete the file, with the same answers: 404 for a file the
caller cannot read, 403 for one they can read but did not upload (a tenant admin may
change any). A file uploaded with `public=true` is served to anyone from its URL, so it
cannot be made `personal` (409); its address stays the same whatever its name or folder.
A key needs `$storage` `update`.
With `?tenant_id=` naming another unit of the write set, the caller's own
upload there (see `GET /api/storage`).

### DELETE /api/storage/:id

Delete a file.

### PUT /api/admin/storage-quotas/:userId

Set a user's storage quota, `{ "quota_bytes": 10737418240 }`; `null` puts the
default (5 GiB) back. A quota binds the user in every tenant, so only god may set
it, with a step-up for `storage.quota:<userId>`; each change is audited
(`storage.quota_changed`, with the value it replaced).

---

## Permissions

Zveltio uses **Casbin** for authorization. Policies grant a `subject` (user ID or role name) access to a `resource` (collection name or system resource) with a specific `action`.

### GET /api/permissions

List all Casbin policies.

### POST /api/permissions/policies

Add a policy.

```json
// Request
{
  "subject": "user-uuid-or-role-name",
  "resource": "products",
  "action": "read"
}
// Actions: read | create | update | delete | *
// System resources: admin | storage | approvals
// Collection resources: use the collection name directly (e.g. "products")
```

### DELETE /api/permissions/policies

Remove a policy (same body as POST).

### GET /api/permissions/roles/:userId

Get all Casbin roles assigned to a user.

### POST /api/permissions/roles

Assign a Casbin role to a user.

```json
{ "userId": "user-uuid", "role": "manager" }
```

`god` is refused (422): it is an instance attribute in the `"user".role`
column, set by `PATCH /api/users/:id`, not a role. Every other role, `member`
included, lives in Casbin; every account is given `g <user> member *` when it is
created or demoted from god — by a database trigger, in the same transaction
(migration 059, which also backfilled existing accounts).

### DELETE /api/permissions/roles

Remove a Casbin role from a user. `member` is refused (422): it is every
account's baseline, and rules keyed on `member` restrict members — an account
without it would be out from under all of them.

### POST /api/permissions/cache/invalidate

Force-invalidate the in-memory permission cache.

### POST /api/permissions/bootstrap

**Emergency recovery endpoint.** Promotes a user to `god` role when you are locked out of the system. Requires the `RECOVERY_TOKEN` environment variable to be set (min 32 chars).

```bash
curl -X POST /api/permissions/bootstrap \
  -H "Authorization: Bearer <RECOVERY_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"email": "admin@yourapp.com"}'
```

Add `"clear_factors": true` to also delete that account's passkeys and TOTP — for a
god who lost every device and so can no longer step up. The god then enrolls again
(the first factor behind the password). The account's address is confirmed by the
promotion, so no mail is needed. `clear_factors` also ends every existing session of that
account — the lost device may still be signed in — so the god signs in again, and stops push
notifications on every device of the account. Audited as `auth.factor_changed`
(`sessions_revoked: true`, and the counts deleted). Without `clear_factors`, sessions are
left alone.

---

## AI

> Served by the `ai` extension under `/ext/ai`, not by the engine. The engine
> itself mounts no AI route.

### POST /ext/ai/actions/chat

Send a message in a conversation of the caller's. Gate: `execute` on
`ai_messages`.

```json
// Request
{
  "conversation_id": "uuid",
  "content": "What are the top selling products?"   // 1..32000 characters
}
```

The action stores the message and answers at once with `{ "result": <record> }`:
the assistant's record in `ai_messages`, `status: "pending"` and empty `content`. A job writes the answer
into that record; read it, or subscribe to the collection, until `status` is
`done` or `failed`. 404 `conversation_not_found` for a conversation the caller
cannot read; 409 `answer_pending` while the previous message is being answered.

Conversations, messages, providers, prompt templates and the usage log are the
collections `ai_conversations`, `ai_messages`, `ai_providers`,
`ai_prompt_templates` and `ai_usage`, read through the data API under the
caller's rules.

---

## Realtime

### GET /api/realtime/stream

Server-Sent Events (SSE) stream for real-time data updates.

**Authentication:** Session cookie, or an API key in `X-API-Key` / `Authorization: Bearer` (a
browser `EventSource` cannot send either header — a key is for server-side clients). A key streams
exactly what the WebSocket gives it: a collection its scopes grant `read` on (the rest are listed in
`denied`), rows filtered by row rules unless the key has `rls_bypass`, hidden columns stripped. It
cannot open the wildcard stream (no `collection`) or a non-data `channel`: those are tenant-admin
only, and presence is for signed-in users. 401: no credentials, or a key that is
unknown, revoked, expired or of another tenant; 403: it may read none of the collections asked for
(the problem body lists them in `errors.denied`).
A stream ends when its session or key stops authenticating (sign-out, revoke, expiry, the issuer
deactivated) or when a change to its permissions — or to the key's scopes — takes away a read it
uses; reconnect to get the collections it still may read.

**Row rules decide each event on the record as written.** Over SSE and the WebSocket
(`/api/ws`) alike, a subscriber gets an insert or update only when its row rules let it read the
new record, and a delete only when they let it read the deleted one. An update that moves a record
out of a subscriber's rules — another owner, a status its rules exclude — sends that subscriber
nothing, the same answer as for a record it never saw. A client that keeps records from events
holds such a record until it reads again: re-read with `GET /api/data` on reconnect, and on a
timer if records can leave a reader's rules while it stays connected.

**Query parameters:**

| Parameter | Description |
|-----------|-------------|
| `collection` | Comma-separated collection names to subscribe to; `orders:insert` takes one kind of event only. Omit for all collections. |
| `channel` | Comma-separated: `record:<collection>:<id>` (who has the record open), `broadcast:name` (tenant administrators). |
| `record_id` | Subscribe only to events for this specific record UUID. |
| `filter` | JSON filter object: only events whose record matches are forwarded. Operators `eq`, `neq`, `in`; no `_or`, `_and` or related record. |

**Examples:**

```bash
# Subscribe to all events on the orders collection
GET /api/realtime/stream?collection=orders

# Subscribe only to changes on a specific record
GET /api/realtime/stream?collection=orders&record_id=uuid-123

# Subscribe to orders where status = "processing"
GET /api/realtime/stream?collection=orders&filter={"status":"processing"}

# Subscribe to a custom broadcast channel
GET /api/realtime/stream?channel=broadcast:chat-room-1

# The changes of a record, and who has it open
GET /api/realtime/stream?collection=orders&record_id=uuid-123&channel=record:orders:uuid-123
```

**Filter operators in subscriptions:** `eq`, `neq`, `in`.

**Event format:**

```json
{
  "channel": "zveltio:data:orders",
  "event": "insert",
  "collection": "orders",
  "id": "...",
  "data": { "id": "...", "status": "new", ... },
  "timestamp": "2026-04-21T12:00:00.000Z"
}
```

Events: `insert`, `update`, `delete`. `id` names the record and is always there. `data` is the
record as this subscriber may read it, and only when the engine sends it — a client cannot ask for
it and must not rely on it. Without `data`, read the record through the data API: a 404 means it is
gone, or not yours to see. The WebSocket (`/api/ws`) sends record events as
`{ "type": "event", "collection", "event", "id", "data"?, "timestamp" }`, with no `channel` and
`timestamp` in epoch milliseconds.

**JavaScript client:**

```javascript
const es = new EventSource('/api/realtime/stream?collection=orders&filter={"status":"processing"}', {
  withCredentials: true,
});
es.addEventListener('data', (e) => {
  const { event, id, data } = JSON.parse(e.data);
  console.log(event, id, data); // "insert", "...", { id: "...", ... } or undefined
});
```

### Presence: who has a record open

Subscribe to `record:<collection>:<id>` and hear who else has that record open. Being subscribed
is being present: there is nothing to send, no heartbeat, and closing the connection leaves.

```bash
# SSE, on its own or beside a collection
GET /api/realtime/stream?collection=orders&channel=record:orders:7f1c...
# event: presence
# data: { "channel": "record:orders:7f1c...", "users": [{ "id": "...", "name": "Ana" }] }
```

```json
// WebSocket (/api/ws)
{ "type": "subscribe", "channel": "record:orders:7f1c..." }
{ "type": "presence", "channel": "record:orders:7f1c...", "users": [{ "id": "...", "name": "Ana" }] }
{ "type": "unsubscribe", "channel": "record:orders:7f1c..." }
```

- Each `presence` message is the whole list, you included, and replaces the one before. A person
  with the record open in two tabs is in it once.
- Whoever would hear the record's changes may subscribe: `read` on the collection, and row rules
  that let them read this record. Otherwise the channel comes back in `denied` (SSE) or as an
  `error` (WebSocket), the same for a record that does not exist.
- Access is asked again when a rule changes and when the record does. Someone who may no longer
  read it gets `unsubscribed` with `"reason": "forbidden"`, and leaves the others' lists.
- The list holds the people of your own tenant only, also where a collection shares its records
  with other units.
- Signed-in users only: an API key has no presence. Not available on a virtual collection, or
  where an extension narrows what you read of the collection.
- At most 20 records per connection. With several engine instances, people on an instance that
  stopped without a goodbye leave the list within about 105 seconds.

### Broadcast Channels

Publish arbitrary messages to named channels. Publishing and subscribing both need a tenant administrator (403 otherwise); subscribers receive events via the SSE stream.

```bash
# Publish a message
POST /api/realtime/broadcast/:channel
Content-Type: application/json
{
  "event": "cursor-moved",
  "payload": { "x": 120, "y": 45 }
}

# Subscribe (SSE)
GET /api/realtime/stream?channel=broadcast:my-channel
```

The SSE event has the name in `event`, so listen for that name. Its data:

```json
{
  "channel": "zveltio:broadcast:my-channel",
  "event": "cursor-moved",
  "data": { "payload": { "x": 120, "y": 45 }, "senderId": "..." },
  "timestamp": "2026-04-21T12:00:00.000Z"
}
```

`POST /api/realtime/publish` sends to a channel of any other name, `{ "channel": "news",
"event": "headline", "payload": … }`, read with `?channel=news`. `event` is `message` when left
out, and `data` is the payload itself. Record channels (`data:…`) are refused.

Useful for operator tools, such as a live administration dashboard.

---

## Webhooks

### GET /api/webhooks

List all configured webhooks (secrets are masked).

### POST /api/webhooks

Create a new webhook. A 32-byte HMAC signing secret is **auto-generated** if you don't provide one. The raw secret is returned **only once** in the response body (`_secret_shown_once: true`).

```json
// Request
{
  "name": "Order Notifications",
  "url": "https://your-service.com/hooks/zveltio",
  "events": ["insert", "update"],
  "collections": ["orders"]
}

// Response 201 — save the secret now, subsequent GETs return ••••••••
{
  "webhook": { "id": "...", "name": "Order Notifications", "secret": "a3f9c2..." },
  "_secret_shown_once": true
}
```

### POST /api/webhooks/:id/rotate-secret

Generate a new signing secret for a webhook. Returns the new plaintext secret — update your receiver immediately, as the old secret is invalidated.

```json
// Response
{
  "secret": "b7d1e4...",
  "webhook": { "id": "...", "secret": "••••••••" }
}
```

### POST /api/webhooks/:id/test

Send a synthetic `event: "test"` payload to verify your endpoint is reachable (includes signature header).

### GET /api/webhooks/:id/deliveries

Get delivery log for a webhook.

### GET /api/webhooks/dlq

List deliveries whose retry attempts are exhausted (`?limit=`, default 50, at most 500).

### POST /api/webhooks/dlq/replay

Queue every abandoned delivery again, with the same event `id` and a full retry budget. Answers `{ "replayed": <count> }`.

Delivery is at least once and unordered; the envelope's `id` and `sequence` are for the receiver. See [Webhooks](./webhooks.md#delivery-guarantee).

---

## In-App Notifications

The signed-in user's own in-app notifications, session only. How they reach a
phone or a browser: [Push Notifications](#push-notifications).

| Route | What it does |
|---|---|
| `GET /api/notifications` | `{ notifications, stats: { total, unread } }`, newest first. `unread_only=true`, `page`, `limit` (50, at most 200) |
| `GET /api/notifications/:id` | `{ notification }` |
| `PATCH /api/notifications/:id/read`, `/unread` | Marks one |
| `POST /api/notifications/mark-all-read` | Marks all |
| `DELETE /api/notifications/:id` | Deletes one |
| `DELETE /api/notifications/clear-all` | Deletes those already read |

---

## Export

> Served by the `data/export` extension under `/ext/data/export`, not by the
> engine. The engine used to serve a duplicate at `/api/export`; that copy was
> removed and the path now answers 410 with the replacement. As with every
> other extension, the paths answer 404 when the extension is not enabled
> (401 to an anonymous caller, installed or not).

### POST /ext/data/export/actions/export

`data/export` 3.0.0 (ADR 0062 step 4) exports as an action, run as the caller:
the caller's grants, row policies and column permissions decide which rows and
columns leave (the data API's answer, nothing more). The export is written as
the one file the request's `$files.write` names (ADR 0052) and the result is
`{ "file": "<file id>" }`, which a front end offers as a download. The engine
audits the run.

```json
// Request (input fields are top level, next to $files)
{
  "collection": "orders",
  "format": "csv",            // json | csv | xlsx | ndjson (default json)
  "fields": "id,total",       // optional projection
  "filter": "{\"status\":{\"eq\":\"paid\"}}",  // optional, data API filter
  "limit": 1000,              // 1..50000
  "sort": "created_at", "order": "desc",
  "$files": { "write": { "name": "export.csv", "maxBytes": 33554432 } }
}
// Response
{ "file": "<file id>" }
```

A JSON export carries `truncated: true` when rows remain past `limit`. CSV
cells that would start a spreadsheet formula get a leading `'`. An `xlsx` export
(3.1.0) writes numbers, dates and times as cells of their kind, by the type of
each field, with times on the clock of the tenant's time zone; a text longer
than the 32,767 characters of a cell is refused with 422 `text_too_long`. Gate:
`execute` on `data_export_templates`; installing asks consent to read any
collection (`"*"` in `reads`) and to write files. The old
`GET /ext/data/export/:collection` route is gone.

### POST /ext/data/import/actions/importRows

Creates rows in the collection the request names, each through the data API as
the caller, all of them or none. Send exactly one of `rows`, `text` or `file`
(a stored file, named in `$files.read` too).

```json
{
  "collection": "customers",
  "file": "<file id>",
  "format": "xlsx",           // csv | xlsx | json | ndjson; a workbook is recognized without it
  "mapping": { "Client": "name" },  // optional, column title to field
  "$files": { "read": ["<file id>"] }
}
// Response
{ "job": { … }, "imported_rows": 12 }
```

`xlsx` (3.1.0) is read from a file only: the first sheet that is not hidden, its
titles in the first row that is not blank, a formula as its last value, and a
time on the clock of the tenant's time zone. At most 10,000 rows. Invalid rows
are answered together, 422 `invalid_rows`.

---

## Translations

> The `i18n/translations` extension (2.0.0) declares its register as
> collections the engine serves through the data API: `i18n_locales`,
> `i18n_settings` (one row: the default locale), `i18n_keys`,
> `i18n_translations` (unique per key and locale), `i18n_glossary` and
> `i18n_approvals`. Who may read or write them is the engine's rules; a public
> site reads under an anonymous read rule the operator grants. The paths answer
> 404 when the extension is not enabled.

### GET /api/data/i18n_translations?expand=key_id,locale_id

A locale's strings: add `locale_id[eq]=<id>`. Each record carries
`key_id_expanded.key` and `value`; a key without a translation falls back to
its `default_value` (`GET /api/data/i18n_keys`), on the reader's side.

### POST /ext/i18n/translations/actions/approve

Approve a translation as it reads now: `{ "id": "<translation id>" }`. Writes a
row of `i18n_approvals` with the value approved and the translation's last
writer (`translation_author`), so the row rule `translation_author neq user_id`
keeps anyone from approving their own wording.

---

## API Keys

### GET /api/api-keys

The request tenant's API keys, members' included, newest first (`page`, `limit`,
`total`). Raw keys are never returned — only prefix and metadata.

Who: the instance administrator, or the administrator of the request's tenant
(`isTenantAdmin`, ADR 0046), whatever `member_api_keys` says. Every
`/api/api-keys` route works in the request's tenant only: a tenant
administrator never sees, mints or revokes another tenant's keys, nor the root
tenant's instance-wide ones (`is_instance_wide: true`), which only the instance
administrator manages. Other signed-in callers: 403.

### POST /api/api-keys

Create an API key in the request's tenant, issued by the caller (same callers as
`GET`). The raw key is returned **only once** in the response.

```json
// Request
{
  "name": "Mobile App",
  "scopes": [
    { "collection": "products", "actions": ["read"] },
    { "collection": "orders", "actions": ["read", "create"] }
  ],
  "rate_limit": 1000,  // optional: the key's own limit, requests/hour; omit or null for none
  "expires_at": "2027-01-01T00:00:00Z"
}

// Response — save the key, it won't be shown again
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "name": "Mobile App",
  "key": "zvk_a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6",
  "key_prefix": "zvk_a1b2c3",
  "scopes": [...],
  "created_at": "2026-01-01T00:00:00Z"
}
```

A key never exceeds the person who issued it. Every grant its scopes make is
also asked of the issuer, as they are now, in the request's tenant: a
collection action is the issuer's own `checkPermission`, `rls_bypass` exempts
reads only (a write meets the row rules, ADR 0037) and holds
only while the issuer holds `data:view_all` (and, on storage, is a tenant
admin), column rules are the key's own (`api_key`, `*`) and its issuer's
together, the stricter winning, row rules likewise — the key's own and the
issuer's, each resolved against its own identity, a row shown only when both
keep it — and each surface below asks the issuer what it
asks a session. Keys are
minted by an instance administrator, so this changes nothing until the issuer
is demoted — then their keys lose, at once, what they lost, and get it back if
they are promoted again. Scopes can only narrow a key below its issuer.

`{ "collection": "$schema", "actions": ["read"] }` lets a root-tenant key watch
the schema — `GET /api/collections`, `GET /api/collections/:name` and the
realtime `$schema` channel — and nothing else, while its issuer is an instance
administrator. It must be named: a `*` collection does not include it.

`{ "collection": "$storage", "actions": ["read", "create", "update", "delete"] }`
lets a key use `/api/storage`: `read` lists and fetches files (metadata, signed
URL, transform, the quota), `create` uploads (in parts too) and makes folders, `update` changes
a file's visibility, `delete` deletes. It too must be
named. A key's uploads are recorded as the person who issued it. A key owns no
file: without `rls_bypass` it sees only files shared with the tenant and
deletes none; with it, it sees and deletes every file in its tenant, as a
tenant admin does.

`{ "collection": "$rpc", "actions": ["execute"] }` lets a key call every enabled
function on the RPC whitelist whose `required_role` its issuer holds. `{ "collection": "$rpc", "actions":
["get_user_stats", "close_month"] }` lets it call only the functions it names.
Names match exactly: `execute` and `*` always mean every function, and no other
action word stands for a function — `write` does not grant a function called
`create`. A key gets 403 for any function it does not name, whitelisted or not;
404 for one it may call that is not whitelisted or is disabled, as a session
does. It too must be named. The function sees the key as `apikey:<uuid>`, never
as the person who issued it.

`{ "collection": "$edge", "actions": ["execute"] }` lets a key invoke every
non-public edge function at `/api/fn/:name`; `{ "collection": "$edge",
"actions": ["send_receipt"] }` only the functions it names, matched as `$rpc`
matches. Its issuer must hold Casbin `execute` on `$edge`, which a session needs
too: `tenant_member` has it by default (migration 094), the bare `member` and
`tenant_viewer` roles do not, and the permissions matrix lists it under
extension resources. A function whose `env_vars` set `ZVELTIO_PUBLIC=true` asks
nobody for it, signed in or not. It too must be named.

`{ "collection": "$ext:finance/invoicing", "actions": ["read", "create"] }`
lets a key call the routes that extension declares in its manifest
`apiKeyRoutes` — nothing else under `/ext/finance/invoicing`, which still
answers a key 403 `EXT_SESSION_REQUIRED`. Each route needs the action its
method maps to: GET `read`, POST `create`, PUT/PATCH `update`, DELETE `delete`.
The extension's manifest `actions` (`POST /ext/<name>/actions/<action>`) need no
declaration: each takes its own permission action, `execute` by default (a
wildcard over the actions asking it), or the action's own name
(`{ "collection": "$ext:finance/invoicing", "actions": ["send"] }` runs `send`
and no other action; a name spelled like a key verb never names an action), and
writes only to collections the key's scopes grant.
The extension's own permission checks for the key are answered from the same
entry (an action it asks by name, such as `settle`, must be named there too)
and then asked of the key's issuer for the resource itself, as the extension
asks a session. An extension may check collections against the key's
collection scopes instead: there the `$ext` entry admits the endpoint and
grants no collection. It too must be named. A 401 means no key, or one that is
unknown, revoked, expired or of another tenant; a 403, a valid key without the
scope or a route not declared for keys.

### GET /api/actions

The extension actions the caller may run, in its tenant, each with its manifest
`input` JSON Schema. A session or an API key; 401 without either.

```json
{ "actions": [{ "extension": "finance/invoicing", "name": "issue",
                "input": { "type": "object", "properties": { "id": { "type": "string" } } } }] }
```

An action is listed exactly when `POST /ext/<extension>/actions/<name>` would
pass its checks for the same caller: the extension is on for the tenant, the
caller holds the action's `permission` and, for a key, the key holds
`$ext:<extension>` for the permission's action or the action's name, and its issuer still holds the
permission. Both routes ask one predicate (ADR 0029), so a caller learns no
action it could not run. SDK: `client.actions.list()`.

### GET /api/api-keys/self

The presenting API key's own record, so a program can learn what it holds (`GET /api/me` is a
signed-in user's profile). Never the hash. SDK: `client.auth.apiKey()`.

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "name": "Mobile App",
  "key_prefix": "zvk_a1b2c3",
  "scopes": [{ "collection": "products", "actions": ["read"] }],
  "tenant_id": "00000000-0000-0000-0000-000000000001",
  "expires_at": null,
  "rls_bypass": false
}
```

401: no credentials, or a key that is unknown, revoked, expired or of another tenant. 403: a
session (only a key has a key record).

### GET /api/me/api-keys

The signed-in member's own keys in the acting tenant, newest first (`page`,
`limit`). Never the key or its hash. A key cannot call any `/api/me/api-keys`
route (403). `POST` answers 403 `member_api_keys_off` until the instance sets
`member_api_keys` to `true` (`PUT /api/settings/member_api_keys`); listing and
revoking stay open. A tenant administrator does not need it: they mint at
[`POST /api/api-keys`](#post-apiapi-keys).

### POST /api/me/api-keys

Issue a key for yourself in the acting tenant. Needs a step-up token for
`api_key.create` in `X-Zveltio-Step-Up` (403 `step_up_required` otherwise).

```json
{
  "name": "My script",
  "scopes": [{ "collection": "orders", "actions": ["read"] }],
  "expires_at": "2027-01-25T00:00:00Z",
  "rls_bypass": false
}
```

`scopes` is required and non-empty; `$schema` is refused (400). `expires_at` is
required, in the future and at most one year out (400). `rls_bypass: true` needs
`data:view_all` now (403), and is re-checked at every use. At most ten active
keys per member per tenant (409 `api_key_limit`). The answer is the
[`POST /api/api-keys`](#post-apiapi-keys) one, `key` shown once. The key's
requests count against the member's rate-limit bucket, shared with their
session and their other keys.

### DELETE /api/me/api-keys/:id

Revoke one of your own keys. 404 for a key that is not yours, unknown or
already revoked.

### PUT /api/api-keys/:id/rate-limit

God only. Set a custom rate limit for a specific API key, overriding the tier defaults (it can loosen or tighten them). The key's own `rate_limit` still applies on top of it and can only tighten.

```json
// Request
{
  "window_ms": 60000,
  "max_requests": 500
}
// Response
{ "success": true, "key_prefix": "apikey:<uuid>", "window_ms": 60000, "max_requests": 500 }
```

### DELETE /api/api-keys/:id/rate-limit

Remove the per-key override, reverting to the tier default.

### DELETE /api/api-keys/:id

Revoke an API key of the request's tenant immediately (same callers as `GET`).
404 for a key of another tenant, an unknown one, or, for a tenant administrator,
an instance-wide one.

---

## Column Permissions

Restrict which fields a role can read or write on a per-collection basis.

> All `/api/admin/column-permissions` endpoints require admin role.

```bash
# List all rules (optionally filtered by collection)
GET /api/admin/column-permissions?collection=orders

# Create or update a rule
POST /api/admin/column-permissions
{
  "collection_name": "orders",
  "column_name": "internal_cost",
  "role": "viewer",
  "can_read": false,
  "can_write": false
}
# Use column_name: "*" to apply to all columns in the collection.

# Update a rule: what the body leaves out stays as it was
PUT /api/admin/column-permissions/:id
{ "can_read": true, "can_write": false }

# Delete a rule
DELETE /api/admin/column-permissions/:id
```

At runtime, `GET /api/data/:collection` and `GET /api/data/:collection/:id` strip hidden fields. `POST` and `PATCH` return `403` if the payload includes a read-only field.

---

## Field Permits

A write that links a record needs a target its writer can read
([why](./authorization.md#a-link-needs-a-target-its-writer-can-read)). A field permit lets one field link records
its writer cannot read: only that the record exists is asked. Another lets records
[open the file they own](./collections.md#files-a-record-opens).

> All `/api/admin/field-permits` endpoints require an instance administrator.

```bash
# List all permits (optionally of one collection)
GET /api/admin/field-permits?collection=orders

# Permit a field. One that is permitted already stays as it is.
POST /api/admin/field-permits
{
  "collection_name": "orders",
  "field_name": "customer_id",
  "permit": "link_unreadable"   # or "open_file", on a file field with ownsFile
}

# Take it back. The links already made stay.
DELETE /api/admin/field-permits/:id
```

`POST` answers `422 validation_failed` at `/field_name` for a field that does not exist or that the permit does not apply to:
`link_unreadable` is for a field that makes links, `open_file` for a `file` field with `ownsFile`.
Giving a permit and taking it back are in the audit log (`permission.granted`, `permission.revoked`).

---

## In-App Notifications

```bash
# Notify one user, a list, or (without user_id) everyone in the tenant. Administrators only.
POST /api/notifications/broadcast
{ "user_id": ["<id>", "<id>"], "title": "Closed on Monday", "message": "…", "type": "info", "action_url": "/calendar" }
```

`sent_to` counts the users it was stored for: an id that names no user, or one outside the tenant, is left out, and a list with no other is a `400`. `type` is `info`, `success`, `warning` or `error`. `action_url` is an http(s) URL or a path in the app.

## Push Notifications

Register device tokens and deliver mobile push notifications to users (FCM for Android/Web, APNS for iOS). Requires `FCM_SERVICE_ACCOUNT` and/or `APNS_KEY` env vars.

```bash
# Register a device token (call after login or token refresh)
POST /api/notifications/push-tokens
{
  "token": "<device token>",  # from the Firebase SDK, or from iOS for "apns"
  "platform": "fcm",         # "fcm" | "apns" | "web"
  "device_name": "Pixel 9"
}

# List own registered tokens
GET /api/notifications/push-tokens
# Response: { "tokens": [{ "id": "...", "platform": "fcm", "device_name": "..." }] }

# Unregister a token (on logout or token rotation)
DELETE /api/notifications/push-tokens/:id
```

Push notifications are sent automatically alongside in-app notifications whenever `sendNotification()` is called internally (flows, admin broadcast, etc.), provided at least one token is registered for the target user. The notification's link, if it has one, is `url` in the push data. A token is removed when FCM or APNS says the device is gone; any other failure keeps it.

A push, mobile or browser, goes out once the request that raised the notification has committed. While the service is unavailable (429, 5xx, no connection) it is tried again after 2 seconds and after 15 more, then dropped with a warning in the log; the in-app notification stays. A restart drops a push that waits.

A device token identifies a device, so it has one owner: registering a token that another account holds moves it to the caller rather than creating a second row.

A password reset by mail, a reset of the account's factors, a ban or deactivation, and signing out everywhere (`POST /api/auth/revoke-sessions`) delete every token and browser subscription of the account. Register the token after each sign-in, not only when it changes: the device's token stays the same, and the engine no longer has it.

---

## Web Push (browser notifications)

Notifications in the browser — including with the tab closed — over the W3C Push API. Unlike FCM/APNS this needs **no third-party account**: the keys are generated on your own install and registered nowhere, so it works on an intranet with no route to Google. Supported by Firefox, Chrome, Edge, Safari, and iOS 16.4+ for an installed PWA.

Payloads are encrypted end-to-end (RFC 8291, `aes128gcm`) with keys the browser's push service never has, and each request is signed with your VAPID key (RFC 8292). The push service forwards bytes it cannot read.

Set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` to switch it on — see [configuration](../platform/configuration.md). Mint a pair with `bun run scripts/generate-vapid-keys.ts`.

```bash
# Is it enabled, and what key should the browser subscribe with?
GET /api/notifications/push/vapid-public-key
# Response: { "enabled": true, "publicKey": "B..." }
# When no keys are configured: { "enabled": false, "publicKey": null }

# Register a browser subscription (from pushManager.subscribe())
POST /api/notifications/push/subscribe
{
  "endpoint": "https://push.example.org/...",
  "p256dh": "B...",          # 65 bytes, base64url
  "auth": "...",             # 16 bytes, base64url
  "user_agent": "Mozilla/5.0 ..."
}
# 201 on success; 409 if that endpoint already belongs to another account;
# 400 if the endpoint is not a public URL or the keys are the wrong size.

# List own subscriptions
GET /api/notifications/push/subscriptions
# Response: { "subscriptions": [{ "endpoint": "...", "user_agent": "...", "created_at": "..." }] }

# Unsubscribe this browser
DELETE /api/notifications/push/subscribe
{ "endpoint": "https://push.example.org/..." }
```

Web Push is delivered alongside in-app notifications by the same `sendNotification()` call as FCM/APNS, and is gated on its own keys alone — you can run it without any mobile push configuration, or both together. The notification's `action_url` travels as `data.url`, which is where a click takes the user.

A subscription is removed automatically when the push service reports it gone (`404`/`410`), and when the account's password or factors are reset, when it is banned or deactivated, or signs out everywhere. Transient failures never unsubscribe a browser.

After any of these the browser still has its half: `pushManager.getSubscription()` answers it although nothing is sent any more. So show notifications as on only when the list above has that endpoint, and to turn them on, send the subscription the browser has again. On `409` it is another account's, who used this browser before: `unsubscribe()` it and subscribe anew.

The Studio ships the service worker (`/push-sw.js`) and a toggle on the notifications page, so an end user turns this on for themselves and nothing else has to be built.

Rotating `VAPID_PRIVATE_KEY` invalidates every existing subscription — browsers have to subscribe again.

---

## Tenant

`/api/tenants/current/*` always means the request's tenant (`X-Tenant-Slug`, subdomain, or the default one), never one named in the URL. A session only: an API key is refused 403.

### The tree: `parent_id`, `read_scope`, `scope_list`

The routes below are the instance administrator's (god, or `admin` in the root tenant), a session only, and a change needs the step-up window (ADR 0006). `parent_id` is a tenant's place in the tree; `read_scope`/`scope_list` are an assignment's read reach — never the tenant's (see [multi-tenancy § The hierarchy](../platform/multi-tenancy.md#5-the-hierarchy)).

| Route | Body / query | Answer |
|---|---|---|
| `GET /api/tenants` | `?slug=` (optional, exact) | `{ tenants: [{ id, slug, name, status, parent_id, closed_at, merged_into, settings, child_limit, awaiting_first_admin, created_at, updated_at }] }`, `[]` when no slug matches |
| `GET /api/tenants/me` | | `{ tenants, current }`: the tenants the caller may work in (every one, for an instance administrator), and the slug of the one this request is answered from |
| `POST /api/tenants` | `{ slug, name, admin_user_email, parent_id? }` (`parent_id`: uuid or null) | 201 `{ tenant, environments, email_verified }` (of `admin_user_email`) |
| `PATCH /api/tenants/:id` | `{ name?, status?, settings?, parent_id?, child_limit? }` (`parent_id: null` detaches; `child_limit`: [units below a unit](#units-below-a-unit-apitenantscurrentchildren)) | 200 `{ tenant }` |
| `GET /api/tenants/:id/members` | | `{ members: [{ user_id, email, name, role, joined_at, read_scope, scope_list, write_scope }] }` |
| `POST /api/tenants/:id/members` | `{ user_email, role?, read_scope?, scope_list?, write_scope?, if_absent? }` | 201 `{ success, user_id, email_verified, role, read_scope, scope_list, write_scope }` |
| `GET /api/tenants/:id/shares` | | `{ shares: [{ id, owner_tenant_id, grantee_tenant_id, collection, access, expires_at, created_by, created_at, owner_tenant_name, grantee_tenant_name }] }`: what unit `:id` shares out; the two names are the units' names (the POST answer has none) |
| `GET /api/tenants/:id/shared-with-me` | | the same shape, names included: what other units share with unit `:id`; `created_by` is `null` unless the caller administers `:id` |
| `POST /api/tenants/:id/shares` | `{ grantee_tenant_id, collection, access: "read" \| "read_write", expires_at? }` | 201 `{ share }`, 200 when it changed an existing share (upsert on grantee + collection + owner) |
| `DELETE /api/tenants/:id/shares/:shareId` | | `{ success: true }` |

`POST …/members` adds or updates (upsert). With `if_absent: true` a membership that is there, an ended one too, stays as it is, and the answer is 200 with its role and reach. `email_verified: false` in the answer: nobody has shown that this account belongs to the owner of the address, so make sure of it, or have them confirm it, before you trust it with data. Without `read_scope` a new member reads `self` and an existing one keeps its reach; with it, the reach is replaced. `scope_list` (uuid[], 1–1000) is required with `read_scope: "list"` and refused with any other. `write_scope` (`self` | `subtree`, ADR 0075 decision 9) comes only with a `read_scope`, since the reach is replaced whole (omitted, it is `self`); `subtree` only beside `read_scope` `subtree` or `org`, and it covers the same tenants, so it needs no further administration check. Every change to the tree or a reach re-resolves open realtime subscriptions at once (DR-33).

**Shares (ADR 0080, slice a).** A share says: unit `:id` (the owner) lets another unit of its tree (the grantee) read, or read and write, one collection. The routes need an instance administrator who administers `:id`; the grantee need not consent. `shared-with-me` is read-only and open to any member of `:id` (a membership in force there, as `tenant.membership_required` asks it, or an administrator of `:id`): a member of its parent, even one reading the subtree, of a child or of a sibling is not a member of `:id` and gets 403 `tenant.membership_required`; an API key gets 401/403 as on every `/api/tenants` route (session only). Refused with 422: the unit itself (`tenant.share_self`), a unit of another tree (`tenant.share_cross_tree`), a grantee that is an ancestor of the owner (`tenant.share_upward`; sideways and downward are allowed), an unknown unit or collection (`tenant.share_grantee_not_found`, `tenant.share_collection_not_found`); 403 `tenant.share_not_administered` for a unit the caller does not administer; a past `expires_at` is 400. A move (`PATCH …/:id` with `parent_id`) that makes a share cross-tree or upward deletes it in the same transaction. Every create, change and delete writes `tenant.share_added` / `tenant.share_changed` / `tenant.share_removed` to the audit trail (a move's deletions carry `reason: "moved"`). Dropping a unit or a collection removes its shares. This release stores and administers shares only: a share does not yet change what any request reads or writes.

Who may: placing a tenant under a parent (create or move) needs an administrator (`owner`/`admin` assignment in force) of the tenant **and** of the new parent; detaching needs the tenant's alone. A reach is granted only over tenants the caller administers: `subtree` every tenant now under this one, `list` each listed tenant, `org` god only. God passes all of these. Administering a tenant does not make you administrator of the tenants below it.

| Status | `code` | When |
|---|---|---|
| 400 | `validation_failed` / `bad_request` | `parent_id` not a uuid or null; `read_scope` unknown; `scope_list` missing for `list`, present otherwise, or not uuids; `write_scope` unknown, without `read_scope`, or `subtree` beside `self`/`list` |
| 403 | `tenant.parent_not_administered` | placing, moving or detaching a tenant the caller does not administer, or under a parent it does not |
| 403 | `tenant.reach_not_administered` | `org` by anyone but god; `subtree`/`list` over a tenant the caller does not administer |
| 409 | `tenant.hierarchy_refused` | the tenant would be its own parent, form a cycle, or the tree would be deeper than 64 (the `detail` says which) |
| 422 | `tenant.parent_not_found` | no tenant with that `parent_id` |
| 422 | `tenant.parent_inactive` | the parent is suspended, archived or closed |
| 422 | `tenant.scope_list_unknown` | a `scope_list` id names no tenant (`errors` points at each, `/scope_list/<i>`) |

### GET /api/tenants/current/overview

Facts about the request's tenant for its administrator's home (ADR 0065). The tenant's administrator (`tenant_owner`/`tenant_admin` there); on the root tenant, the instance administrator. Anyone else 403, nobody 401.

```json
{
  "members": { "total": 12, "admins": 2 },
  "data": { "collections": 9, "records_estimate": null },
  "activity": {
    "today": 41,
    "recent": [{ "id": "…", "event_type": "data.update", "user_id": "…", "resource_type": "invoices", "resource_id": "…", "created_at": "2026-11-29T09:12:03.000Z" }]
  },
  "roles": ["member", "tenant_admin"],
  "encryption": true,
  "last_audit_entry": "2026-11-29T09:12:03.000Z",
  "last_backup": null
}
```

- `members` — memberships in force in the tenant; `admins` are its owners and admins. A single-tenant instance counts its users.
- `data.records_estimate` — the planner's row estimate across collection tables; `null` on a multi-tenant instance, where it would count every tenant's rows.
- `activity.today` — the tenant's audit rows since 00:00 **UTC**; `recent` its last 6, ids only (no metadata, no IP).
- `roles` — role names in force in the tenant (its own grants and every tenant's), plus `member`.
- `encryption` — whether the instance holds a field-encryption key.
- `last_backup` — the newest completed backup, served to an instance administrator only; `null` for anyone else.

### Theme: `PUT /api/tenants/current/theme`, `PUT /api/settings/theme`, `PATCH /api/settings/bulk`

A theme is data (ADR 0007, ADR 0076): daisyUI 5 tokens, the instance's in the `theme` setting and a tenant's in its settings, served tenant-over-instance as `theme` by `GET /api/settings/public`. `GET /api/tenants/current/theme` answers `{ theme, effective }` to the tenant's administrator; `PUT` takes `{ theme }` (`null` clears it). The instance's is written as the `theme` setting: `PUT /api/settings/theme { value }` or `PATCH /api/settings/bulk { theme }`. `GET /api/settings/theme` reads it; unset, it answers `{ "key": "theme", "value": null }` (daisyUI's defaults), not 404.

```json
{
  "scheme": "dark",
  "colors": { "primary": "#0369a1", "primary-content": "#ffffff" },
  "dark": { "colors": { "primary": "oklch(70% 0.14 240)", "primary-content": "#0b1120" } },
  "radius": { "box": "0.5rem" },
  "font": "sans"
}
```

`colors` is the light palette and `dark.colors` the dark one; `scheme` forces one of them (absent, the device's `prefers-color-scheme` picks). Every value is a colour (`#rgb[a]`, `#rrggbb[aa]`, `oklch(L C H)`), a length (`0`, `rem`, `px`) or a name from a fixed list; anything else, or an unknown key, is 400. 3.0.0-beta.145 and older refuse `dark` (400).

Every text pair must read (WCAG AA, 4.5:1), on both palettes. Only pairs the theme sets on both sides are judged: an unset side is daisyUI's default.

| Status | `code` | When |
|---|---|---|
| 400 | `bad_request` | a value is not a colour, a length or a known name; an unknown key |
| 422 | `theme.contrast_too_low` | an `X-content` on `X` pair (primary, secondary, accent, neutral, base-content on base-100, info, success, warning, error) below 4.5:1; `errors` has one entry per pair, `code: "contrast_too_low"`, pointing at the text colour (`/theme/dark/colors/primary-content`, `/value/colors/…` for `PUT /api/settings/theme`). Nothing is written |

`base-content` on `base-200` or `base-300` below 4.5:1 is accepted: the answer carries `warnings`, entries of the same shape (`code: "contrast_too_low"`, `pointer` at the text colour). Read an entry by its `code` and `pointer`; `detail` is an English sentence whose wording may change. `checkTheme` in `@zveltio/sdk/theme` gives the pair and its ratio for the same theme. Without one, the answer has no `warnings` member.

### Virtual sources: `/api/tenants/current/virtual-sources`

Where the request's tenant keeps the records of a virtual collection that has a source per tenant (`virtual_config.source: "tenant"`, ADR 0088; [collections.md](collections.md#a-source-per-tenant)). The tenant's administrator only: anyone else is 403, nobody 401. `PUT` and `DELETE` need the step-up window. The credential is never in an answer.

| Call | Answer |
|---|---|
| `GET /api/tenants/current/virtual-sources` | `{ "collections": [{ "name", "display_name", "has_source" }] }` |
| `GET /api/tenants/current/virtual-sources/:collection` | `{ "source": { "source_url", "auth_type", "updated_by", "updated_at" } }`, or `{ "source": null }` |
| `PUT /api/tenants/current/virtual-sources/:collection` | the source as saved. Body `{ "source_url", "auth_type": "none" \| "bearer" \| "api_key" \| "basic", "auth_value" }` |
| `DELETE /api/tenants/current/virtual-sources/:collection` | `{ "success": true }` |

| Status | `code` | When |
|---|---|---|
| 400 | `bad_request` | `source_url` is not `http(s)` or holds a user, a password, a query or a fragment; `auth_value` is missing, or was given for another server; `FIELD_ENCRYPTION_KEY` is not set |
| 404 | `not_found` | not a virtual collection with a source per tenant, or, on `DELETE`, no source of this tenant |

Until a tenant has a source, `/api/data/:collection` answers it 409 `virtual_source_missing`. `PUT /api/collections/:name/virtual` answers 409 `virtual_source_in_use` to a change back to `"source": "shared"` while a tenant has one.

---

## Admin

> All `/api/admin/*` endpoints require admin role.

### GET /api/admin/status

Full system status including DB, cache, memory, and uptime.

### GET /api/admin/advisor

What this instance leaves open, lacks or lets fail ([operations.md](../platform/operations.md#the-advisor)). The answer is at
most an hour old; `?fresh=1` examines now.

```json
{
  "ranAt": "2026-12-27T00:03:00.000Z",
  "findings": [
    {
      "check": "public_change",
      "level": "critical",
      "open": 1,
      "total": 1,
      "items": [{ "id": "*:orders", "label": "orders", "detail": { "actions": ["delete"] }, "tenant": null, "accepted": false }]
    }
  ],
  "failed": []
}
```

`items` holds at most 100 of `total`; `open` counts those not accepted. `failed` names a check that could not run.

### PUT /api/admin/advisor/accepted

`{ "check": "public_change", "item": "*:orders", "accepted": true }` says that one item is meant; `false` takes it back. Answers a
new examination. A change of configuration: it needs a [step-up](#step-up-post-apiauthstep-upoptions-post-apiauthstep-upverify) and is in the audit trail.

### GET /api/admin/slow-queries

List recent slow queries (requests exceeding the `slow_query_threshold_ms` setting, default 200 ms).

```
GET /api/admin/slow-queries?limit=50&min_ms=500
```

```json
{
  "slow_queries": [
    {
      "method": "GET",
      "path": "/api/data/products",
      "duration_ms": 843,
      "status_code": 200,
      "created_at": "2026-01-01T12:00:00Z"
    }
  ]
}
```

### GET /api/admin/rate-limits

List all configurable rate limit tiers (stored in `zv_rate_limit_configs`).

```json
{ "rate_limits": [
  { "key_prefix": "api", "window_ms": 60000, "max_requests": 200 },
  { "key_prefix": "auth", "window_ms": 60000, "max_requests": 10 },
  { "key_prefix": "ai", "window_ms": 60000, "max_requests": 20 },
  { "key_prefix": "write", "window_ms": 60000, "max_requests": 60 }
]}
```

### PATCH /api/admin/rate-limits/:keyPrefix

Update a tier's window or max requests at runtime (no restart needed). Every tier has a row, and the change applies on every instance as soon as it commits.

```json
// Request
{ "window_ms": 60000, "max_requests": 500 }
```

### POST /api/admin/rate-limits/reset

Restore every tier to the default compiled into its limiter. Per-API-key and per-tenant rows are left alone.

### POST /api/admin/explain

Run `EXPLAIN ANALYZE` on a collection query. **Disabled in production.**

```json
// Request
{
  "collection": "products",
  "sort": "created_at",
  "order": "desc",
  "limit": 20
}

// Response
{ "plan": { "Plan": { "Node Type": "Seq Scan", ... } } }
```

### POST /api/admin/migrate

Run pending database migrations. Returns the count of applied migrations.

### GET /api/admin/types

Returns TypeScript type definitions for all collections as plain text.

---

## Health & System

### GET /api/health

Returns minimal health status. Does not require authentication.

```json
{ "status": "ok" }
```

### GET /api/openapi.json

OpenAPI 3.1 spec for all core endpoints — auth, collections, data CRUD, permissions, users, webhooks, storage. Import into Postman, Swagger UI, or use with any OpenAPI-compatible tool.
