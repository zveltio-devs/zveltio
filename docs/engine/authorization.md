# 🔐 Zveltio Authorization Guide

Complete guide to authentication and authorization in Zveltio, including the Emergency Admin Access system.

---

## Table of Contents

- [Authentication](#authentication)
- [Authorization](#authorization)
- [Emergency Admin Access](#emergency-admin-access)
- [RBAC Policies](#rbac-policies)
- [API Security](#api-security)

---

## Authentication

Zveltio uses **Better-Auth** for authentication with the following features:

### Supported Auth Methods

- **Email/Password** - Traditional login with argon2id hashing
- **OAuth** - Google, GitHub, and other providers
- **Magic Links** - Passwordless email authentication
- **2FA** - TOTP-based two-factor authentication

### Session Management

```typescript
// Session configuration
{
  sessionMaxAge: 7 * 24 * 60 * 60, // 7 days, or the `session_expiry_hours` setting
  sessionUpdateAge: 24 * 60 * 60,   // Renewed after a seventh of it
  sessionCookie: {
    httpOnly: true,    // Prevent XSS
    secure: true,      // HTTPS only
    sameSite: 'lax',    // CSRF protection
    path: '/'
  }
}
```

### Login Flow

```bash
# Sign in
POST /api/auth/sign-in/email
{
  "email": "user@example.com",
  "password": "plum-4821-orchard"
}

# Response includes session cookie
Set-Cookie: better-auth.session_token=...
```

---

## Authorization

### Overview

Zveltio uses **Casbin** for RBAC (Role-Based Access Control) with:

1. **Casbin Policies** - Standard RBAC rules
2. **Emergency Admin Access** - Special role with unlimited access

### Permission Check Flow

```
Request → Session Verification → Emergency Admin Check → Casbin Policy Check → Allow/Deny
```

---

## Emergency Admin Access

### What is Emergency Admin Mode?

The **Emergency Admin Access** is a special authorization mechanism that ensures platform administrators can never be locked out of their own system. A user with `role='god'` bypasses all Casbin permission checks.

This is a disaster recovery feature — if someone accidentally deletes all Casbin policies, the Emergency Admin can still access the system and restore the correct permissions.

### How It Works

In [`packages/engine/src/lib/tenancy/permissions.ts`](../../packages/engine/src/lib/tenancy/permissions.ts):

```typescript
export async function checkPermission(
  userId: string,
  resource: string,
  action: string,
): Promise<boolean> {
  // ═══ HARDCODED EMERGENCY ADMIN ACCESS ═══
  // Independent of Casbin — even if ALL policies are deleted,
  // a user with role='god' will ALWAYS have full access.
  const isGod = await isGodUser(userId);
  if (isGod) return true; // 🚀 Emergency Admin bypass!

  // ... normal Casbin permission check
}
```

### Creating an Emergency Admin (Super-Admin)

The first one is made with the engine binary, on the machine that runs the engine:
[installation.md](../platform/installation.md#2-create-admin-account). When every such account is
locked out, `zveltio create-god` with the engine's `RECOVERY_TOKEN` makes another:
[cli.md](cli.md#zveltio-create-god).

### Verify Emergency Admin Status

```sql
-- Check user role
SELECT id, email, name, role FROM "user" WHERE role = 'god';
```

---

## RBAC Policies

### Policy Format

A Casbin rule grants one role, or one user, an action on an object, in a unit:

```
p, subject, domain, object, action
```

| Part | What it is |
| ---- | ---------- |
| `subject` | A role name or a user id |
| `domain` | The id of a unit (tenant), or `*` for every unit |
| `object` | A collection's name, or an engine object: `admin`, `data`, `$edge`, `*` |
| `action` | `read`, `create`, `update`, `delete`, `execute`, or `*` |

Rules only allow. What no rule grants is refused, and there is no rule that denies.

### Seeded Policies

A new install grants full access to three roles and nothing to anyone else, apart
from what an installed extension declares for its own collections:

```csv
p, admin, *, *, *
p, tenant_admin, *, *, *
p, tenant_owner, *, *, *
```

Every account holds the role `member`, which reads no collection until a rule says so.

### Which rows, which columns

A Casbin rule covers a whole collection. What it lets through is narrowed elsewhere:

| To limit | Use |
| -------- | --- |
| The rows a role sees or writes, such as its own | A [row rule](#row-level-security-rls) |
| The fields a role reads or writes | A [column permission](#column-read-permissions-in-the-database) |
| The units a person works in | Their unit assignment ([multi-tenancy.md](../platform/multi-tenancy.md)) |

### Who manages the people of a unit

A unit's owner or administrator invites into that unit, changes a member's role and
ends a membership, through `/api/tenants/current/members` and
`/api/tenants/current/invitations`
([api-reference.md](api-reference.md#members-and-invitations-of-a-unit-apitenantscurrent)).
They act in the unit the request runs in and nowhere else, not in the units below it,
and give roles up to their own. An invitation gives no access beyond the unit.

They also create units directly below it, as many as the installation's administrator
allows (`child_limit`, 0 unless set), and invite the first administrator of each
([api-reference.md](api-reference.md#units-below-a-unit-apitenantscurrentchildren)). That
gives them nothing in the child, and no say in it once someone joined.

Accounts belong to the installation: `/api/users` and `/api/tenants/:id/members` stay
with its administrator. An invitation makes a new account also where self-registration
is off. To approve each account yourself, give nobody the administrator's role in a unit.

### Role Assignment

Assign Casbin roles and policies via the API:

```bash
# Assign a named role to a user
POST /api/permissions/roles
{ "userId": "user-uuid", "role": "manager" }

# Grant direct collection access to a user
POST /api/permissions/policies
{ "subject": "user-uuid", "resource": "products", "action": "read" }

# Grant a role read access to a collection
POST /api/permissions/policies
{ "subject": "manager", "resource": "products", "action": "read" }
```

> **Note:** Collection resources use the collection name directly — `"products"`, not `"data:products"`. The engine's own objects are `admin`, `data`, `$edge` and `*`.

### Permission Check in Code

```typescript
import { checkPermission } from './lib/permissions.ts';

const canAccess = await checkPermission(userId, 'products', 'read');
if (!canAccess) {
  return c.json({ error: 'Forbidden' }, 403);
}
```

### Extension configuration needs the step-up window

An extension action is configuration when the permission its manifest names is
on the `admin` object. Without the session's
step-up window that check throws, and the request answers what an `/api/*`
configuration change answers: 403 `step_up_required` (or
`step_up_enrollment_required`; 403 `Session required` for an API key), rolled
back. A check that refuses `admin`
stays a plain refusal, so a non-administrator is never asked to step up. There
is no manifest field and no list: the check is the classification.

---

## Collection permissions in the database

A collection grant (`read`, `create`, `update`, `delete` on a collection) is
enforced twice: by the application's `checkPermission`, and by Postgres. Every
collection table carries four RESTRICTIVE policies — `zv_coll_read` (SELECT),
`zv_coll_create` (INSERT), `zv_coll_update` (UPDATE), `zv_coll_delete`
(DELETE) — so a path that never asks the application (a new route, an
extension's query) is refused by the table.

An m2m junction (`zvd_jnc_*`) carries its **source** collection's policies under
the same four names (ADR 0079): a link is a value of the source row, so reading
links asks `read` on the source and adding or removing one (INSERT, UPDATE,
DELETE) asks `update` on it. Deleting a source or target row still takes its
links with it: the foreign key's cascade is not a caller's statement. The data
API writes a row's links only after the row's own write passed, in the row's
unit; the links of a row the request just created are written under `update`
on its collection for that row alone, so a caller who may create but not update
sets the links of what they create, and of nothing else.

The request publishes what the caller may do, resolved exactly as
`checkPermission` resolves it (role chains, the tenant and `*` domains — roles
come from Casbin alone, `member` included); the policies read that set. A statement passes when:

| Who | Collection rights in the database |
|---|---|
| god, `data:view_all`, an API key with `rls_bypass` whose issuer holds `data:view_all` | all (`zveltio.rls_bypass`) |
| a signed-in user | their grants; a tenant admin's `('*','*')` is everything |
| an API key | its scopes (`write` = create + update, `*` = all), met with its issuer's grants; `rls_bypass` only while the issuer holds `data:view_all` |
| an anonymous request | the **tenant's `public` role**, in the tenant resolved for the request |
| the engine's own work with no actor (boot, jobs, reconcilers) | all |
| an extension's statement in a request | the requesting user's grants — never the bypass, never another tenant |
| an extension's work with no caller (a job with no author, a public route's `host.own`) | its manifest's declared collections only. It is an actor with no identity (see below) |

Tenant isolation and the row rules apply in every case; "system" is always
system **inside** the tenant.

The policies read the request's identity from `zveltio.*` settings the engine
sets at the start of each transaction. Any SQL in that transaction could
change them with `set_config`, so the guarantee rests on one invariant: **no
SQL written by a caller ever runs inside a request's transaction**. There is
no raw-SQL endpoint (`query_db` was removed), filters and sorts are built from
validated field names, and extensions reach the database only through the
engine's builders. A change that let caller-written SQL run would break row
security, not only bypass a check (owner 2026-12-05).

Public pages and forms are configuration, not code: grant the `public` role
`read` on the collection (with a row rule such as `status = 'published'`), or
`create` without `read` on a form's response collection, for an extension's public
route to write as the visitor. The data API itself takes no write without a
session or a key (ADR 0017). Postgres applies the
SELECT policy to `INSERT … RETURNING`, `ON CONFLICT` and the `WHERE` of an
`UPDATE`/`DELETE`, so for a caller without `read` the engine runs its own
statements on that one collection inside a read window (`withCollectionRead`)
that never reaches the response. Such a caller gets the row's id and nothing
more: `{ id }` from a create, `{ success, id }` from an update or delete, ids
or counts alone from bulk and sync push; a caller with `read` gets the full row. Tenant
isolation and row rules still apply.

Measured on Postgres 18: +20 µs per statement against the tenant policy alone
(20 000 re-planned primary-key reads).

## Column write permissions in the database

A column permission (`zvd_column_permissions`: `can_read`, `can_write` per
collection, column and role) is enforced twice on writes. The data API's filter
refuses the request first, naming the fields (403). Under it, a collection with
any column its role may not write (or read — a hidden column is not writable
either) carries a `_zv_column_guard` BEFORE INSERT/UPDATE trigger
(`zveltio_column_guard()`, migration 072), compiled from those rows and rebuilt
whenever they change. For the request's role and for `*`:

- an UPDATE may not change the column (writing the same value passes);
- an INSERT may only leave it at its default (`NULL` when it has none). A
  default that is not reproducible, such as `gen_random_uuid()`, cannot be told
  from a chosen value, so that column is not checked on INSERT.

The system columns (`id`, timestamps, `created_by`/`updated_by`, `tenant_id`,
search columns) are never checked: the engine sets them. `status` is not one:
a collection that has it declares it, and its rules apply like any field's. A refused
write is `42501`, answered as 403 `column_write_denied`.

| Who | Column write rules in the database |
|---|---|
| a signed-in user, an anonymous request, an API key | their role's rules and the `*` rules (role `api_key` for a key) |
| `data:view_all_columns` (a god holds it) | none — the same exemption the engine's filter grants |
| an extension's statement in a request | the requesting user's, never their exemption |
| the engine's own work with no actor (boot, jobs, flows) | none |
| a write the schema causes (`ON DELETE SET NULL`, a trigger's statement) | none |

## Columns no one may read

A field whose type serializes to nothing — `password`, stored as an argon2
hash — is served to no one, god included. The data API strips it from every
payload; the database refuses it too (`zveltio_seal_columns()`, migration 073).
Such a collection's table holds SELECT column by column, on every column but
the sealed ones, for every role that reads it (`zveltio_rls`); INSERT, UPDATE and DELETE stay table-level, so writing a new hash needs
no read of the old one. Only the table's owner can read the column.
A `secret` field is sealed the same way; it is stored encrypted, and the
engine decrypts it only into the `host.collections` reads of the extension that
owns the collection (ADR 0024) — in its actions, jobs and routes (ADR 0025; a
public route reads its own collections as the extension through `host.own`).

- `SELECT pw …`, `SELECT * …`, `RETURNING *`, or an expression naming the column
  (`SET title = pw`) on a request role is refused with `42501`.
- The engine names the columns it may read (`readableColumns` in
  `db/dynamic.ts`) on every read and write path: list, get, the write echoes,
  bulk, `?expand=`, revisions, sync pull and push, and an extension's record
  hooks. Extension SQL and an insight must name their columns on such a
  collection. (A flow runs no SQL of its author's: `query_db` is removed,
  ADR 0058.)
- Re-applied in the CREATE's transaction, with a field's ADD, on every field
  rename, retype and drop, and at boot; the boot grant loops leave a sealed
  table's SELECT alone. Dropping the last such field gives the table-level
  SELECT back.
- Revisions do not store the hash (`zv_revisions` is readable on the request
  role). Reverting a record never touches its password.

Fields marked `encrypted: true` are not sealed: the database holds only
ciphertext under a key it never sees, and the data API decrypts them on every
ordinary read.

## Column read permissions in the database

A column with `can_read = false` for a role is hidden by the data API
(`applyColumnAccess`) and by the database too (`zveltio_mask_columns()`,
migration 075). Every collection has a view `zvv_<collection>` over its table:
a column with a read rule is served as `NULL` to an actor the rule hides it
from, every other column passes through, and an unserved column (`password`)
is not in the view at all. `search_vector` and `search_text` are built from
every text field, so they are hidden wherever one of those is.

| Who | Hidden columns through the view |
|---|---|
| a signed-in user, an anonymous request, an API key | `NULL` where a rule names their role or `*` |
| `data:view_all_columns` (a god holds it) | none |
| the engine's own work with no actor (boot, jobs, flows) | none |
| the engine reading a written row for itself (before-row, `RETURNING`) | none — revisions, hooks and webhooks see the row as before; the payload is masked where it is served |

The view reads the table as its owner, and the request roles (`zveltio_rls`
and every role that mirrors it) lose SELECT on a ruled column of the table
itself, as on a sealed one: `SELECT salary …` on the table is `42501`, and the
view is the only way to the column. Tenant isolation still binds the view —
the table is FORCE RLS, and its policies read the request's settings, not the
role. Where the owner is a SUPERUSER or BYPASSRLS role, or the table is not
FORCE, a view read as the owner would see every tenant, so there the view is
`security_invoker` and the ruled columns stay granted: the engine's reads are
masked, raw SQL on the table is not.

- The engine reads through the view on list, get, `?expand=`, saved queries,
  sync pull and the write echoes; a write returns `id` and reads the row back
  through it.
- The view is rebuilt with every rule change, in the CREATE's transaction, with
  every field add, rename, retype and drop, and at boot. A transaction that
  alters a collection's columns drops the view first and builds it last: SQL
  that runs `ALTER TABLE … DROP COLUMN` or `… TYPE` on a collection table by
  hand must `DROP VIEW zvv_<collection>` first; the next boot puts it back.
- Extension SQL and an insight read the table and must name their columns on a
  collection with a read rule, as on a sealed one.

The settings the view reads are the request's own, and raw SQL on the request
role can set them: the view stops the engine and the narrow roles forgetting a
rule, not a caller who forges an actor — the same limit as the write guard
above.

Revisions are masked the same way (`zveltio_mask_revisions()`, migration 077).
`zv_revisions` keeps the whole row in `data` and `delta`, hidden columns
included — the history an admin reads and a revert restores from. The request
roles hold no SELECT on those two columns; they read `zvv__revisions`, which
drops from both the keys a rule hides from the actor in the row's collection,
and `search_vector`/`search_text`, and stands down for the same actors as the
collection views. The engine reads it for `/api/revisions`,
`/api/admin/revisions` and `?as_of=`. Extension SQL that reads `zv_revisions`
(`content/drafts` counts revisions) must name its columns, and cannot name
`data` or `delta`.

## Row-Level Security (RLS)

RLS adds a second authorization layer **below Casbin**: after a role is granted access to a collection, RLS policies control *which records* within that collection the user can see and write. Policies are implemented at the application layer and are fully visible and editable from Studio — no SQL knowledge required.

### How it works

```
Request
  → Casbin: can role X access collection Y? (yes/no)
    → RLS: inject WHERE clauses for user context
      → Query PostgreSQL
```

Multiple matching policies are **ANDed** together (most restrictive wins).

**The exemption covers reads only (ADR 0037).** A caller holding
`data:view_all` (a god holds it) reads every row whatever the row rules say, and
so does an API key with `rls_bypass` whose issuer holds `data:view_all`, and a
flow whose `run_as_role` holds it. Nobody is exempt on a write: an insert, an
update and a delete meet every rule that applies to the caller, on the row as it
is and on the row as it would become. A caller who can read a row under the
exemption and may not write it gets `403 row_level_security_violation`, not
"Record not found". So under `* created_by eq user_id` an administrator sees
every row and cannot edit or delete another user's; under a decision
collection's `* author neq user_id` (ADR 0016) a god cannot decide their own
row.

**A rule binds the roles it names.** A rule for `*` binds everyone on writes, a
god included. A rule for `member` binds a caller who holds `member`, and every
account does unless the role was taken from it. To let administrators edit other
users' rows, name the roles the rule is meant for instead of `*`, and make sure
the administrators do not hold one of them. There is no permission that writes
past a row rule.

A virtual collection's records are behind an external API, where no database policy
reaches, so the engine applies the same rules itself before it writes to the source: an
update and a delete on the record as it is, a create and an update on the record it would
leave behind. Where a rule cannot be judged the write is refused with the same `403`: a
create that leaves out the field the rule reads (even if the source would fill it in), a
list or an object in that field, or, under `neq` and `not_in`, a value that is not of the
field's own type or a field whose type is not text, number or boolean. If the source
stores something else than it was sent, the write stands; the answer carries the record
only when the caller could read it, else its `id` alone.

**An extension declares the owner-only rule only (ADR 0058 amendment).** A
collection file an extension ships may carry `created_by eq user_id`, for any
role or `*`, and nothing else; the engine refuses any other declared rule at
load. Such a rule is stored with every other row rule, shown by
`/api/admin/rls`, and replaced, not copied, by a later version. An operator's own
rules on the collection stay; separation rules (`neq`, ADR 0016) are only ever
the operator's.

Any other API key is filtered by its own rules (role
`api_key`, and `*`, resolved against the key's author: `user_id` and
`user_email` are its issuer's — ADR 0028 — or empty when it has none) AND by
its issuer's — the rules of the issuer's roles and
`*`, resolved against the issuer as their own session would be. A key never
sees a row its issuer could not. The issuer's half is waived while the issuer
holds `data:view_all`; a key whose issuer is unknown sees no row a rule covers.
An extension job is filtered the same way, with the user who enqueued it as the
issuer: its `api_key`/`*` rules resolved against that user AND that user's own
rules, so a job never sees a row its author could not (ADR 0028, ADR 0027 §3).
A job with no author — enqueued by a public route — has no issuer half and is
bounded by its manifest; `user_id`/`user_email` own no row for it. Only row
rules work this way: a job's grants are its manifest's declared collections.
**Extension work with no caller is an actor with no identity (ADR 0040).** A
job with no author and a public route's `host.own` read run with the actor
present and empty: user id and email `''`,
no role, as a job with no author. A rule on `user_id`, `user_email` or
`user_role` therefore keeps no row for that work: it reads none, an insert is
refused, an update or delete touches none. `author neq user_id` is decided on
`''` by the rule's operator, so that work cannot decide a row either. A
`static:` rule binds as for anyone. `data:system` answers the collection
question only; it gives none of the rows a row rule withholds. An extension that must write a row on a
user's behalf does it as that user: an action, a route, or a job with an author. Only the engine's own work (tenant purge, boot reconcile)
has no actor.

The database applies the same two halves, as one RESTRICTIVE policy per
command: `zv_row_rules` (`SELECT`, the only one that reads the exemption),
`zv_row_rules_insert`, `zv_row_rules_update` and `zv_row_rules_delete`. A write
policy stands down only for the engine's own work with no actor (tenant purge);
no caller can reach that state.

### A condition on a related record obeys the target's read layers

`?filter={"customer.city":"Cluj"}` (ADR 0085) reads a second collection, so it asks that
collection's whole read gate for the same caller: the `read` permission, the row rules,
the extension query alters, the column permissions and the unit reach. It runs as
`customer IN (SELECT id … )` over the rows the caller may read. A related record they
may not read is as if there were none, for `neq` and `null` too, so neither the rows nor the total tells a hidden record
from one whose value differs. A relation, a target field or a target collection they may not read answers the 400 of a
field that does not exist. A target with an extension entity-access check is refused (`400 related_filter_unavailable`).

### A link needs a target its writer can read

A write that links a record (an `m2o`, `reference`, `m2m` or `m2a` field) asks that the writer may read the target (ADR 0102), through the
gate `?expand=` reads it by: the `read` permission on its collection (a key's scopes and its owner), the row rules,
the extension query alters and entity-access checks, and the unit reach. A target in another unit may be linked by
who reads it there. A target they may not read answers exactly as one that does not exist: 422
`foreign_key_violation` at the field, or at its place in the list (`/tags/1`, `/tags/add/0`, `/about/1`), in the same words.

- Every write path asks: single, bulk and batch writes, `?on=`, sync push, a revert, and `host.collections` in an
  extension's actions. In a bulk write the entry is at `/records/<i>/<field>`; the targets of a request are read
  together, once per target collection.
- **Only a new link is asked about.** Setting `null` never is. Nor is a link sent back as the row holds it, by a
  writer who may read that row and field; the update then leaves that field alone. Of an `m2m` or `m2a` list, only the
  links the row does not hold yet are asked about, and `remove` never is. A writer who may update the row but not read it is asked
  about every link they send, since an answer that passed would tell them what the row holds.
- **What a run of an extension's action created itself** may be linked by that run, whoever may read it: an order and
  its lines, a form's answer sent by who may only send. Nothing else opens: the caller still cannot read the new record, nor link it in another
  run or through the data API, nor link one that somebody else made. A record the run deleted again is not one of them,
  nor is one that an action of another extension, run by this one, created.
- **A key that may only create** sets no link, until it holds `read` on the target's collection or an administrator
  permits the field (below).
- **A write with no person behind it** is asked only that the target exists: a flow or a trigger as its role, a
  scheduled job. A job that serves one person, or that a person's action queued,
  asks what the job's `reads` and that person's row rules allow.
- **A job that a public route queued** writes for whoever sent the request, so its new links are asked as the `public`
  role: a target that `public` may read links, and so does a record the same run created; any other needs the permit
  below. The job's own reads are not changed. This holds for each of its retries and for jobs that were in the queue when the engine was updated.
  It holds as well for what the job's writes start: a flow on the new record, an action that flow runs, a job they queue, a flow
  started by the flow. Each may link the record that started it and what the runs before it created (the last 100). A flow run
  from its dead letter is asked the same.
- An SQL function meets the foreign key alone; an extension has no SQL of its own, and its `host` calls are asked as above. So do a virtual collection's records,
  which only their source checks. A relation whose target is not there, or is virtual, links nothing: each new link is refused.
  A relation whose target was dropped and made again has no foreign key, so the engine looks for the record. An `m2a` field has no foreign key: there, and in a write with no
  person behind it, the engine looks for the record itself, past the row rules, among the rows of the units the write reaches.

#### Permit a field to link records its writer cannot read

A form that may only create, or a webhook's job, often has to link a record its writer cannot read. An instance administrator permits
it for one field: the button on the field in the collection's **Schema** tab, `POST /api/admin/field-permits`
([API](./api-reference.md#field-permits)), or `fieldPermits` in the schema file.

- For that field, every writer is asked only that the target exists. So **anyone who can write the field can link a record they cannot
  see, if they know its id, and can learn whether an id exists**. They still cannot read it. Other fields that point at the same
  collection stay closed.
- A record that does not exist is refused in the same words and at the same place as without the permit. A target in a unit
  the write does not reach counts as one that does not exist: a permit does not open another unit.
- It applies to `m2o`, `reference`, `m2m` and `m2a` fields, and to a `uuid` field that a relation is made on. For an `m2a` field it
  covers every collection the field may point at.
- It is a rule about a field, as a column rule is: no role, no Casbin object. It follows the field when it is renamed, goes
  when the field or the collection it points at is dropped, and giving or taking it back is in the audit log.
- An extension cannot give it to itself: `fieldPermits` in an extension's collection file is refused. An administrator may give it
  on an extension's collection, and an update of the extension keeps it, unless the update lets an `m2a` field point at more
  collections: the permit was given for the old ones, so it is removed and the engine's log says so.

### Several writes in one request are held one by one

`POST /api/data` (ADR 0086) runs each operation through the handler of the single
`POST`, `PATCH` or `DELETE` it names, as the caller. Nothing in it is allowed that
the single requests would refuse, and the first refusal undoes the ones before it.

A write by a unique key (`?on=code`) needs `read`, `create` and `update`, and `read` on
the key's fields, before anything is looked for. The record is looked for under the
caller's read layers; one they may not read is never updated, and answers
`409 unique_violation` as a create does.

### Aggregates obey the same read layers

`GET /api/data/:collection/aggregate` (ADR 0050) counts and sums only what the
caller's own list returns: the `read` permission, the row rules and extension
query alters run as SQL before the aggregation, on the tenant transaction, over
the masking view. Every field it names — aggregated, grouped, bucketed or
filtered — must be one the caller may read; a hidden, sealed, `encrypted`,
`secret` or unserved field answers the 400 a field that does not exist gets, so
an aggregate is no oracle on a column. A collection with an extension
entity-access check is refused (`403 aggregate_unavailable`): a per-row callback
cannot run under `SUM`, and the engine does not read the rows to approximate it.

### Policy structure

| Field | Description |
|-------|-------------|
| `collection` | Collection slug, or `*` for all collections |
| `role` | Casbin role name, or `*` for all roles |
| `filter_field` | Column to filter on (e.g. `created_by`, `tenant_id`) |
| `filter_op` | `eq`, `neq`, `in`, `not_in` |
| `filter_value_source` | Where the value comes from (see below) |
| `is_enabled` | Toggle without deleting |

### Value sources

| Source | Resolved value |
|--------|---------------|
| `user_id` | The authenticated user's UUID; for an API key, its issuer's; for an extension job, the user who enqueued it |
| `user_email` | That user's email address, compared without case |
| `user_role` | The authenticated user's role string |
| `static:VALUE` | A literal value (e.g. `static:published`) |

A caller with no id or no email (an anonymous request, a key or job with no
author) owns no row through `user_id` / `user_email`: the rule hides every
row it covers, on every operator, in the engine and in the database policy.

A number field is compared as a number, on a virtual collection too: `static:5.0` names the
rows that hold 5. A text field is compared as text. An integer field takes whole numbers only.

A key principal is its author to a row rule, so `* created_by eq user_id` keeps
a member's rows private to them through the UI, their API keys and the jobs
they enqueue alike. Only the row rule's value changes: the key's roles are
still `api_key`, and the engine still sees the key as the caller
(`zveltio.user_id`).

### Realtime delivers at most what `GET` serves

For every subscriber and every event, what the WebSocket or SSE stream delivers is at most what
`GET /api/data/:collection/:id` would serve that subscriber at that moment, with the same columns.
When the engine cannot know that, it delivers nothing (ADR 0036).

**The rule for a new kind of row rule.** A new operator or value source is either added to all four
appliers in `lib/tenancy/rule-operators.ts` and to the four-interpreters suite
(`tests/harness/row-rules-four-interpreters.test.ts`), or a collection that uses it cannot be
subscribed to by the readers it binds: a gate that cannot be decided on one record refuses the
subscription, as a query alter does.

### Common examples

**Users see only their own records:**
```
collection: orders   role: member
filter_field: created_by   op: eq   source: user_id
```

**Only published records are visible to guests:**
```
collection: *   role: guest
filter_field: status   op: eq   source: static:published
```

**Tenant isolation:**
```
collection: *   role: *
filter_field: tenant_id   op: eq   source: user_id
```

### Managing policies

Policies are managed in **Studio → Row Security** (Users & Access section) or via the API:

```bash
# List all policies
GET /api/admin/rls

# Create a policy
POST /api/admin/rls
{
  "collection": "orders",
  "role": "member",
  "filter_field": "created_by",
  "filter_op": "eq",
  "filter_value_source": "user_id",
  "is_enabled": true,
  "description": "Members see only their own orders"
}

# Update: what the body leaves out stays as it was
PATCH /api/admin/rls/:id
{ "is_enabled": false }

# Delete
DELETE /api/admin/rls/:id
```

All RLS admin endpoints require `admin` role.

### RLS vs Casbin — when to use which

| Need | Use |
|------|-----|
| "Can role X access collection Y at all?" | Casbin |
| "Which records in collection Y can user X see?" | RLS |
| "User X cannot access collection Y at all" | No Casbin rule: what is not granted is refused |
| "User X can only see their own rows in Y" | RLS |

---

## API Security

### Rate Limiting

Zveltio rate-limits every surface per user, API key or IP (for example `api` 200 requests/minute, `auth` 10/minute), with an optional per-tenant limit on top. The tiers, their defaults and how to tune them are in [Security → Rate Limiting](../platform/security.md#rate-limiting).

### CORS Configuration

Configure allowed origins in `.env`:

```env
CORS_ORIGINS=https://studio.yourdomain.com,https://client.yourdomain.com
```

> ⚠️ Never use wildcard `*` in production!

### Input Validation

All API inputs are validated with Zod:

```typescript
import { z } from 'zod';

const createUserSchema = z.object({
  email: z.string().email(),
  name: z.string().min(2).max(100),
  password: z.string().min(12),
});
```

### SQL Injection Prevention

Zveltio uses **Kysely** with parameterized queries:

```typescript
// ✅ SAFE - Parameterized query
await db.selectFrom('users').where('email', '=', userInput).execute();

// ❌ NEVER DO THIS
await sql.raw(`SELECT * FROM users WHERE email = '${userInput}'`);
```

---

## Security Best Practices

1. **Use strong passwords** - at least 12 characters; length counts for more than symbols
2. **Enable 2FA** - Especially for admin users
3. **Limit Emergency Admins** - Only create one Super-Admin user for emergency access
4. **Review permissions** - Regularly audit Casbin policies
5. **Use HTTPS** - Always use SSL/TLS in production
6. **Rotate secrets after a leak, not on a schedule** - rotating `BETTER_AUTH_SECRET` destroys every API key and TOTP enrolment; follow [the procedure](../platform/security.md#rotating-better_auth_secret)

---

## Troubleshooting

### "Permission denied" errors

1. Check user role in database: `SELECT role FROM "user" WHERE email = '...'`
2. Verify Casbin policies: `SELECT * FROM zvd_permissions`
3. If user should have Emergency Admin access, update role: `UPDATE "user" SET role = 'god' WHERE email = '...'`

### Cannot create Emergency Admin user

1. Ensure database is running
2. Check database connection in `.env`
3. Run the migrations, which create the auth tables: `zveltio migrate`

### Locked out — no god user exists

If you've lost access to all god users, use the **bootstrap recovery endpoint**:

```bash
# 1. Set RECOVERY_TOKEN in your .env (min 32 chars) and restart the engine
RECOVERY_TOKEN=your-secure-recovery-token-min-32-chars

# 2. Call the bootstrap endpoint
curl -X POST http://localhost:3000/api/permissions/bootstrap \
  -H "Authorization: Bearer your-secure-recovery-token-min-32-chars" \
  -H "Content-Type: application/json" \
  -d '{"email": "admin@yourapp.com"}'
```

Remove `RECOVERY_TOKEN` from `.env` after recovery.

A god who lost every passkey and authenticator app cannot step up, so cannot
install or change extensions. Send `"clear_factors": true` in the same request to
remove that account's factors. That also signs the account out everywhere — a lost
device may still hold a session — and stops its push notifications on every device, so sign in again, then add a passkey from the account
page.

### Session issues

1. Check cookie settings in browser DevTools
2. Verify `BETTER_AUTH_SECRET` is set in `.env`
3. Ensure `BETTER_AUTH_URL` matches your deployment URL
