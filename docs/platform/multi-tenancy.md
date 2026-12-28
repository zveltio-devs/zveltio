# Multi-tenancy in Zveltio — how it actually works

> Written for someone who is going to **audit** this code. The goal is not to
> argue that it is sound, but to say exactly what it is — including where it is
> fragile — so that audit time goes to what matters rather than to guesses.
>
> Every claim here is checkable with a command. Where there are numbers, they
> were measured, and the command is beside them.

---

## 0. The summary, if you read one paragraph

One installation serves **many organisations**, hierarchically — corporations
with subsidiaries, institutions with subordinate units. Isolation is **not** at
schema level and not at database level: it is **shared schema + a `tenant_id`
column**, enforced by **Postgres RLS**.

The fact everything else depends on:

> **The role the engine connects as decides whether the policies apply at all.**
> Postgres does not apply RLS to a `SUPERUSER` or `BYPASSRLS` role — **not even
> with `FORCE ROW LEVEL SECURITY`.** A correct installation connects the engine
> as a **plain role**, and then the policies bind the connection directly.

---

## 0.1 The connection role — read this BEFORE judging anything else

This is the easiest thing to get wrong, in both directions. The engine reports
at every boot which of three states it is in (`initRlsEnforcementRole`,
`index.ts`):

| State | Meaning | Log line |
|---|---|---|
| `enforced` | The `zveltio_rls` role exists; every tenant transaction descends into it | `🔒 Tenant RLS enforced via the zveltio_rls role` |
| `native` | No descent role, but the connection is a plain role, so RLS binds it directly | `🔒 Tenant RLS enforced natively — the engine role is bound by RLS` |
| `unavailable` | No descent role **and** the connection bypasses RLS | `❌ … Tenant isolation is NOT enforced` |

The third state is **fatal in production** — `rlsBootFailure()` stops startup
in production — every `NODE_ENV` but `development` and `test`, unset included —
with no override (ADR 0058 removed `ZVELTIO_ALLOW_UNENFORCED_RLS`). Under
`development` or `test` it stays a warning, because a development machine on the stock
image's superuser is a normal thing.

Before any of the three, boot refuses — everywhere, with no override — a
database restored onto a server that lacked the engine's roles: the dump's
grants to them were dropped, and only the dump has them. The built-in backup
creates those roles first, in the same archive
([disaster-recovery.md § 4 Scenario B](disaster-recovery.md)).

**The documented production installation does not use a superuser.**
[`deployment-k8s.md`](deployment-k8s.md) describes it and
`scripts/bootstrap-db-role.sh` performs it: run **once**, as superuser, it
creates the database, creates `zveltio_app` as `NOSUPERUSER NOBYPASSRLS`
(with `CREATEROLE`, so an upgrade can drop the retired extension roles — see below),
installs the untrusted extensions (`vector`, `postgis` — only a superuser can
create those) and pre-creates the `zveltio_rls` role. **After that the engine
never needs a superuser again** — migrations, extension installation and DDL all
run as the owner role.

`docker-compose.yml` already starts Postgres with `POSTGRES_USER=zveltio`, not
`postgres`.

### What does NOT require a superuser, contrary to appearances

Verified in code, because this is exactly the list the judgement rests on:

| Operation | Actual privilege required |
|---|---|
| `SET LOCAL ROLE zveltio_rls` | **Role membership**, not superuser — migrations do `GRANT zveltio_rls TO current_user` |
| `CREATE ROLE` (the three roles) | `CREATEROLE`; wrapped in `DO $$` with graceful degradation so it cannot block an upgrade |
| `CREATE EXTENSION` required by an extension | The engine **detects** what is missing and asks the operator to install it from psql |
| `ALTER SYSTEM` | **Executed nowhere** — it appears only in a comment describing a since-removed denylist |

### So how do you read "the second line of defence"?

- **Correct installation (plain role).** RLS binds the connection **directly**.
  The `SET LOCAL ROLE` descent inside the transaction stays, but it is belt over
  braces.
- **Superuser (stock/dev, or production with the override).** The policies are
  inert on the connection, and the only thing enforcing isolation is the descent
  inside the transaction. **Only in this case** is "what code touches tenant
  data outside the transaction" a security question; otherwise it is a
  performance question.

Measured on a database connected as `postgres`, to make the loss explicit:

```
raw pool, postgres role              : 2 rows — tenant A + tenant B   ← RLS inert
tenant transaction, zveltio_rls role : 1 row  — tenant A             ← RLS applied
```

**The first question of any audit** must therefore be: *what role is the
instance I am looking at running as?* A report written against a development
installation on a superuser describes a different system than one written
against a production installation.

---

## 1. The four layers, and what happens if one is forgotten

| # | Layer | Decides | Runs in | If forgotten |
|---|---|---|---|---|
| 1 | **Casbin** | Whether the user may perform the *action* | Engine | **leak** |
| 2 | **RLS policies on `tenant_id`** | *Which rows* the session sees | Postgres | nothing — the database refuses |
| 3 | **Product row rules** | "see only what you created", etc. | Postgres **and** engine | nothing — the database refuses |
| 4 | **Explicit `where tenant_id = …`** | Performance, plus a belt | Engine | usually nothing — layer 2 covers it |

An auditor judging the wrong layer reaches wrong conclusions. The most common:
reporting the absence of layer 4 as a leak, when layer 2 covers it. Or the
reverse — assuming layer 2 covers something that runs outside the transaction,
where it does not apply.

---

## 2. The lifecycle of a request

```
sessionPrefetch        resolves the session ON THE POOL, as the engine role
   ↓
tenantMiddleware       resolves the tenant, opens ONE transaction,
                       descends the role + publishes the session variables
   ↓
tenantMembership       requires a membership in force; the default tenant also
                       admits a user with no row there, never a withdrawn one
   ↓
handler                everything runs inside that transaction
```

**Why `sessionPrefetch` is first, and why that is not a detail.** The
`zveltio_rls` role has no read privilege on the Better-Auth tables (`session`,
`account`). A session query inside the transaction answers
`permission denied for table session`, and that refusal **aborts the
transaction**, taking the rest of the request with it. So the session is
resolved beforehand, on the pool, as the engine role.

### Routes that do NOT open a transaction

`TXN_SKIP_PREFIXES` in `middleware/tenant.ts`:

```
/api/health  /api/metrics  /api/auth  /api/openapi
/api/collections  /api/relations
/api/tenants  /api/invitations
/api/flows  /api/backup
/api/admin/audit
```

`/api/flows` and `/api/backup` are built on `poolDb`, and that **is not an oversight, it is a
repair**. A request already inside a transaction has reserved one connection; a
handler on `poolDb` asks for a second. At concurrency equal to the pool size,
every request holds one and waits for one, and nothing is ever released:

| `DB_POOL_MAX` | Concurrency | Errors | p95 | Pool states |
|---:|---:|---:|---:|---|
| 10 | 5 | 0 | 19.6 ms | `idle in transaction × 4` |
| 10 | **10** | **10 of 10** | **9,724 ms** | `idle in transaction × 10`, `active × 1` |

<sub>Measured against a live engine on `:3400`, a 50,000-row collection, load
over HTTP; samples from `pg_stat_activity` during the load.</sub>

This is not degradation, it is a stall. `flows` filters explicitly through
`tenantOf(c)` — it must, being on the pool — and `backup` is an
instance-level tool with no tenant scope. The `check:pooldb-txn` gate guards
the list.

`/api/tenants` skips for a different reason: **administering tenants is not work
INSIDE a tenant.** Provisioning writes the tenant row through the pool — it must,
because a tenant that exists only inside an uncommitted transaction cannot be
referenced by anything — and then writes its first environment. Run inside a
tenant transaction, those two writes landed on different connections and the
second failed on a foreign key.

`/api/invitations` skips for the same reason: the link names no tenant, the
invitation row says which, and the membership it writes is in that tenant.
The link itself, `<SITE_URL>/accept-invite?token=…`, is a page of the App
(`packages/client`), so `SITE_URL`, or the site address saved in
Settings, must be the address that serves the App.

`/api/admin/audit` skips because the instance trail is not a tenant's.
`zv_audit_log.tenant_id` (migration 040) is the writing transaction's tenant, or
NULL for an instance-level event — boot, logins, anything written on the pool.
A writer that knows better names it (`AuditEvent.tenantId` in `lib/audit.ts`):
`/api/tenants` stamps member, invitation and archive events with the tenant they
act on, and a god request on `/api/data/*` is the tenant's; global settings,
roles, extension lifecycle and account deletion pass `null`, written after the
request transaction so the firm the request resolved does not inherit them.
Its policy shows NULL rows only where `zveltio.current_tenant` is empty, and every tenant transaction sets it,
god's included; so the route reads through `withEveryTenant` (every firm
published, no current tenant), behind `requireInstanceAdmin`. The tenant's administrator
reads the day's count and the last entries through `GET /api/tenants/current/overview` (ADR 0065).

---

## 3. The session variables

All written in **a single round trip**, all `is_local = true`, therefore
transactional:

```sql
set_config('role',                      'zveltio_rls', true)
set_config('zveltio.current_tenant',    <uuid>,        true)
set_config('zveltio.visible_tenants',   <uuid,uuid…>,  true)
set_config('zveltio.tree_tenants',      <uuid,uuid…> | '', true)
set_config('zveltio.share_tenants',     '|<coll>:<uuid,uuid…>|…|' | '', true)
set_config('zveltio.user_id',           <id>,          true)
set_config('zveltio.user_email',        <email>,       true)
set_config('zveltio.row_user_id',       <id> | '',     true)
set_config('zveltio.row_user_email',    <email> | '',  true)
set_config('zveltio.user_role',         <role>,        true)
set_config('zveltio.user_roles',        <role,role…>,  true)
set_config('zveltio.issuer_role',       <role> | '',   true)
set_config('zveltio.issuer_rows',       'on' | 'deny' | '', true)
set_config('zveltio.issuer_user_id',    <id> | '',     true)
set_config('zveltio.issuer_user_email', <email> | '',  true)
set_config('zveltio.issuer_user_role',  <role> | '',   true)
set_config('zveltio.issuer_user_roles', <role,role…> | '', true)
set_config('zveltio.actor',             'on' | 'off',  true)
set_config('zveltio.rls_bypass',        'on' | 'off',  true)
set_config('zveltio.files_all',         'on' | 'off',  true)
```

`tree_tenants` is the set a `readReach: "tree"` collection reads (§5, ADR
0074): the request's tree joined with `visible_tenants`. It is `''` when no
collection on the instance reads the tree, for god and for a lapsed member;
`zveltio_tree_tenants()` then answers `zveltio_visible_tenants()`.

`share_tenants` is the request unit's live shares (ADR 0080), per collection:
the owner units each one opens. `''` when the unit holds none, for god, for a
lapsed member, and inside the unit window. Only the policy of a collection that
has a share reads it (§5, "A unit shares one collection").

`files_all` is `on` for whoever `/api/storage` lets see every stored file of the
tenant: a session that is a tenant admin (`isTenantAdmin`), a key with
`rls_bypass` whose issuer is one. Never for a job, never inside a worker
extension's statement. The `zv_media_files` policies read it (migration 115).

`issuer_role` is set for an API key only: its issuer's role, whose column rules
bind the key as well as `api_key`'s. The column write guard, the masking views
and the revision view (migrations 072, 075, 077, as replaced by 095) apply the
rules of `user_role`, `issuer_role` and `*`, as the engine's `keyColumnAccess`
does. It is `''` for a session, a job key, and an issuer exempt from column
rules (`data:view_all_columns`).

`issuer_rows` and the four `issuer_user_*` settings do the same for row rules.
A key's row rules were its own only — `api_key`'s and `*`, resolved against
`apikey:<uuid>` — in the engine (`getRlsFilters`), the realtime matcher and the
row-rule policy, so a rule binding the issuer's role never reached the issuer's
key. Both halves now apply: the policy (`zv_row_rules`, generated by
`buildRowRulePredicate` and rebuilt at boot) ANDs the key's terms with the
issuer's, matched on `issuer_user_roles` and resolved against
`issuer_user_id`/`_email`/`_role`, while `issuer_rows` is `on`. It is `''` —
no issuer half — for a session, a job with no author (enqueued by a public
route), and an issuer holding
`data:view_all`, whose own rules stand down too; `deny`, which keeps no row,
for a key whose issuer is unknown. A job with an author has the half, resolved
as that author (ADR 0028), like a member key: it never sees a row its author's
rules hide. Only the row half — its grants stay its manifest's.

`row_user_id` and `row_user_email` are what a row rule's `user_id` and
`user_email` sources read (ADR 0028): the caller's own id and email for a
session, a key principal's author for a key — a member key's issuer, an
extension job's enqueuing user — and `''`, which owns no row, for one with no
author. `user_id` stays the caller (`apikey:<uuid>` for a key): the engine's own
table policies read it, and giving a key its author's id there would hand it
the author's sessions and keys.

`role` travels as a variable rather than as a separate `SET LOCAL ROLE` — it is
a GUC like any other, and merging it saves a round trip: **0.230 ms → 0.175 ms**
for per-request preparation. The number is in the comment above the statement in
`lib/tenancy/tenant-manager.ts`.

### Why `zveltio.actor` is a flag of its own

This detail looks redundant and **is not**. A row rule has to distinguish two
situations: a request whose identity has an empty field, and background work
that has no identity at all. They cannot be read from the same setting:

```
after SET LOCAL + COMMIT   →  ''      the setting survives, EMPTIED
on a fresh connection      →  NULL
```

So `current_setting(x, true) IS NULL` means **"first request on a fresh
connection out of the pool"**, not "no identity". A security predicate built on
absence would depend on pool luck and would pass any test run against a cold
pool. `set_config(x, NULL, true)` does not unset either — it also leaves `''`.

**Do not propose "have the guard check for the absence of the GUC".** It was
measured; it does not work.

---

## 4. The policies, exactly as they are in the database

### Tenant isolation

On engine-generated collection tables:

```sql
CREATE POLICY tenant_isolation ON "zvd_<name>"
  USING       (tenant_id = ANY ((SELECT zveltio_visible_tenants())::uuid[]))
  WITH CHECK  (zveltio_tenant_write_ok(tenant_id));
-- WITH CHECK sees only the new row; the existing row of an UPDATE or DELETE
-- is held to the own node by these two (B09):
CREATE POLICY tenant_own_node_update ON "zvd_<name>" AS RESTRICTIVE FOR UPDATE
  USING (zveltio_tenant_write_ok(tenant_id)
         OR (SELECT NULLIF(current_setting('zveltio.current_tenant', true), '') IS NULL));
CREATE POLICY tenant_own_node_delete ON "zvd_<name>" AS RESTRICTIVE FOR DELETE
  USING (<the same>);
ALTER TABLE "zvd_<name>" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "zvd_<name>" FORCE ROW LEVEL SECURITY;
```

A collection that reads the tree (§5, ADR 0074) has the same shape with
`zveltio_tree_tenants()` in the USING of `tenant_isolation`; one that is also
updated across it has `zveltio_tree_tenants()` in `tenant_own_node_update`, a
permissive `tenant_tree_update` FOR UPDATE (USING and WITH CHECK the tree set,
since `tenant_isolation`'s WITH CHECK is the own node) and the trigger
`zv_tenant_id_fixed`, which refuses a change of `tenant_id` (42501). Every other
collection keeps the policies above, byte for byte.

Without the two restrictive policies a parent that reads its subtree could
DELETE a child's row (USING alone decides a DELETE), or UPDATE it into its own
node and delete it there. With no tenant set they stand aside: that is the
engine's own cross-firm work (retention purges under `withEveryTenant`), bounded
by the read reach. `zv_audit_log` carries the same two (migration 066), and is
append-only besides: `zveltio_rls` may not update or delete it at all, and its
retention purge runs as `zveltio_audit_purge`, which reaches every firm's
expired rows and no other (migration 128, ADR 0060), one firm at a time in that
firm's window, cutting its hash chain from the oldest end (migration 130). Since
migration 129 a trigger refuses UPDATE, DELETE and TRUNCATE to every other role,
the owner included, and each tenant's rows form a hash chain
(`docs/platform/security-model.md`).

Extension-owned tables carry the same three. Many extension migrations write
`zveltio_tenant_scope_ok(tenant_id)` in both clauses; the engine rewrites every
`tenant_isolation_*` policy to the form above after each extension migration
run and again at boot, so the read predicate never stays in `WITH CHECK`, and
adds the two restrictive policies beside it.

**`FORCE` is not decorative.** Without it, the table owner bypasses its own
policies.

**The `(SELECT …)` wrapper is not style.** A bare `current_setting()` in a
predicate is evaluated **per row**; wrapped, it becomes an InitPlan and is
evaluated once. Measured: a threefold difference. A predicate without it is a
real regression.

### Read and write are DELIBERATELY different

```
read : tenant_id ∈ zveltio_visible_tenants()   — may be a whole subtree
write: tenant_id  = zveltio.current_tenant     — the own node ONLY
       AND the reach is not NO_UNITS            — a lapsed member writes nowhere
```

A parent with `read_scope = 'subtree'` **reads** its children and **does not
write** into them. That is intentional: consolidation is a read operation. The
data belong to the subordinate, and a level above reads and approves rather than
correcting in someone else's place. Putting the read predicate back into
`WITH CHECK` would let a parent write into a child's rows.

**Write scope (ADR 0075 decision 9).** Where a parent must correct a child's
data, the assignment says so: `zv_tenant_users.write_scope` is `self` (the
default, the rule above) or `subtree`, and `subtree` is accepted only beside
`read_scope` `subtree` or `org` (a CHECK constraint, and a 400 at the API). It
covers data rows on any collection, never a unit's configuration. The table
policies above do not read it, so a `self` writer's write path stays
byte-identical. The request's reach resolves the write set beside the read set
(the own unit and every unit below it, migration 147; nothing for a `self`
writer), and the engine runs an insert into, or an update or delete of a row
in, another unit of that set in that unit's window. Casbin, row rules and column rules are
checked as the person, in the unit they signed in to; the row's unit's
validation rules apply, an encrypted value is sealed to the row's unit, its
owned files are released there, and its revision and change events go to the
row's unit with `actor_tenant_id` naming the writer's. This holds for `PATCH`,
`PUT` and `DELETE /api/data/:collection/:id`, `POST /api/data/:collection` and
the bulk insert, update and delete, and for an extension route's
`host.collections.update` and `.delete` as the caller, inline or from a worker
(they reach the same handlers on the request's transaction). An insert names its unit in the body's
`tenant_id`; a unit outside the set answers 403 `unit_not_writable` (in a bulk
insert, the batch is refused). A row of another unit of the set owns only a
file of that unit: the writer uploads it there by naming the unit in
`POST /api/storage/upload`'s `tenant_id` form field (`Upload-Metadata`'s, for
an upload in parts), or an extension's
`host.files.put` `tenantId` (the file, its bytes and the quota count land in
that unit; a unit outside the set answers 403 `unit_not_writable` before
anything is stored), then attaches it. An upload
left unattached there is listed, read and deleted with the same `?tenant_id=`
on `GET /api/storage`, `GET /api/storage/:id` (and its `/signed-url`,
`/transform`) and `DELETE /api/storage/:id` (the writer's own
uploads in that unit only; its media library stays the unit's). A file of the
writer's own unit, or of any other unit, is refused (`file_not_claimable`): a
claim never moves a file across units. Without write scope, naming any unit but the own one is
refused the same way (before 2026-12-12 it was ignored and the row landed in
the own unit, where its writer did not ask for it).
A row of a unit outside the set (a sibling, or the rest of the org
for an `org` reader) is refused as before: not found. A `writeReach: "tree"`
collection gives no insert target: the tree updates in place, inserts stay on
the own node unless write scope names a unit. A writer holding `update` or
`delete` without `read` writes another unit of the set the same way (the answer
names the row only). `POST /api/sync/push` holds the same rule per operation:
an update or delete of a row of another unit of the set runs in that unit's
window, and a create's `payload.tenant_id` names its unit as above (a unit
outside the set refuses that operation with `unit_not_writable`, the rest of
the push is written). A pushed update or delete of a row the person reads but
may not write (a sibling, or any other unit for a `self` writer) is refused for
that operation (`row_level_security_violation`), one it cannot read is a
`conflict`; the row is unchanged. An extension has no SQL of its own (ADR 0062 d4);
the retired `ctx.db` wrote the own unit only.

The write half still carries the reach's verdict (migration 060): a member whose
assignments have all lapsed reads nothing, and since 060 cannot INSERT either —
the membership door used to admit everyone to the default tenant, and an insert
that read nothing back landed there. That door now refuses such a member too
(see below); 060 still binds every path that opens a transaction without it.

### Membership in the default tenant

A plain single-tenant install enrols nobody in `zv_tenant_users`, so in the
default tenant a user with **no row** is a member, as every authenticated user
always was. A user who **has rows there and none in force** (`valid_to` passed,
or `valid_from` still ahead — the reach `zveltio_tenant_reach` answers
`NO_UNITS`) was withdrawn, and is refused with `403 tenant.membership_required`
exactly as in any other tenant. God is exempt. The same rule
(`tenantAdmits`) is asked at every door:

- **sessions** — `tenantMembershipMiddleware`, from the reach the request
  transaction resolved, or read uncached on a path that opens none
  (`TXN_SKIP_PREFIXES`);
- **API keys** — `apiKeyActsIn`: a root or default-tenant key acts on its
  issuer's standing, so a withdrawn user's own key is refused (`401`) too;
- **open sockets and streams** — `stillInTenant`, on the next principal sweep.

Withdrawing a user from the default tenant also closes `/api/auth/*` to that
session (sign-out included) unless the request names a tenant they still belong
to with `X-Tenant-Slug`, as it does in any tenant they do not belong to.

### What a request can see — `zveltio_visible_tenants()`

```sql
CASE
  WHEN zveltio.visible_tenants is set     THEN that list
  WHEN zveltio.current_tenant is set      THEN [that tenant]
  WHEN zveltio.fail_closed_tenant = off   THEN [the default tenant]  -- opt-out
  ELSE []                                                            -- no rows
END
```

**With no context, nothing.** Code that misses the tenant context reads no
rows and writes none (`zveltio_tenant_write_ok` answers false), so the mistake
shows up as an empty answer or a refused write instead of the default tenant's
data. This is the database's own default (migration 123, DR-03): an absent
setting is closed, so it holds on a database restored without its settings and
on a connection the engine never configured. Only an explicit `'off'` reopens
the default-tenant fallback — and any other value, a typo included, stays
closed.

`ZVELTIO_FAIL_CLOSED_TENANT=0` is the opt-out. At boot the engine stores `'off'`
on the database and warns that the fallback is open; removing the variable
resets it. It exists for a single-tenant install whose own code reads tenant
tables without a tenant (a script on the engine's role, an extension's
background work with no caller), until that code sets one: the engine's own
background work — cron flows, jobs, webhooks, purges — already names its
tenant or publishes every tenant (`withEveryTenant`). Before migration 123 the
default was the opposite, and `ZVELTIO_FAIL_CLOSED_TENANT=1` was the opt-in.

The variable is the only way to open it. A connection also takes the setting
from the login role (which wins over the database) and from the client's
startup options — `options=-c zveltio.fail_closed_tenant=off` in
`DATABASE_URL`, or `PGOPTIONS` (masked by the engine's own `options` unless
`DB_IDLE_IN_TXN_TIMEOUT_MS=0`) — and no catalog shows the latter. So the boot,
after storing its value, opens one new connection with the engine's driver and
options and reads what it actually gets. If that differs from what the variable
asks — open without `=0`, or closed with it (a role-level `'on'` overriding the
database's `'off'`, say) — the engine warns in development and test and refuses
to start in production. A `=0` the engine role cannot store (it must own the
database and hold `SET` on the parameter; `scripts/bootstrap-db-role.sh` grants
both) refuses to start in production too, and only warns elsewhere.

Behind a transaction pooler (PgBouncer, PgDog) a new client connection is a
backend the pooler already holds — opened before the value was stored, or left
with another client's `SET` — so it proves nothing. Set `NATIVE_DATABASE_URL`:
the check then opens its connection there, and reads `DATABASE_URL`'s own
startup options and `PGOPTIONS` as text, refusing any `zveltio.*` they set.
Without it the check runs over `DATABASE_URL`, and a stale pooled backend can
refuse a production boot until the pooler recycles it.

The same fresh connection must carry none of the engine's per-transaction
context. Every other `zveltio.*` setting a policy, function or column default
in the database reads — `zveltio.current_tenant`, `zveltio.actor`,
`zveltio.rls_bypass`, the grant lists — is set by the engine inside each
transaction, never on a connection. Preset by a startup option or a stored
setting, it applies to every statement that sets nothing: a preset
`zveltio.current_tenant` makes a contextless query read and write that tenant's
rows. The engine refuses to start, in every environment, when a fresh
connection holds a value for any of them. The names are read from the database
itself — functions, policies, column defaults, CHECK constraints, views and
rules, index and trigger conditions — because Postgres lists such settings in
no catalog.

### The tables a tenant is resolved from

`zv_api_keys`, `zv_invitations`, `zv_media_shares` and `zv_tenant_users`
(migration 065) are read BEFORE a tenant exists: the key that names one, the
memberships a person picks one from, the invitation and the share link that carry
one. Their policies are one per command — read over the visible set, insert,
update and delete on the own node only — plus one branch:
`zveltio_engine_outside_tenant()`, true for the role that owns the table while no
`zveltio.current_tenant` is set. That is the engine on its pool resolving a
tenant; any tenant transaction, and every other role (`zveltio_rls`, extension
roles), is bound. Their `tenant_id` has no root fallback: a row that names no
tenant is refused.

Code inside a tenant transaction that must look across tenants asks a SECURITY
DEFINER function that answers exactly that: `zveltio_user_memberships(user)`
(an account's standing elsewhere, for identity provisioning, member removal and
account deletion), `zveltio_revoke_user_api_keys(user)` (account deletion, ban,
password and factor reset, "revoke all sessions") and
`zveltio_media_share_tenant(token)` (the public share link's tenant, so the
handler can enter it). A presenting API key also reads its own row, wherever it
acts.

These are not `tenant_isolation_*` on purpose: the boot reconciler rewrites
every policy of that name to one `FOR ALL` policy (with the two restrictive
ones above beside it), and would put the root fallback back on the column.

### A tenant's own row alone: `zv_virtual_sources`

The address and credential a tenant gives for a virtual collection with a source per tenant
(ADR 0088, migration 156, [collections.md](../engine/collections.md#a-source-per-tenant)).
One policy for every command, on the own node (`zveltio_tenant_write_ok`), reading included:
`zveltio_visible_tenants()` would show a parent the sources of its units. Its other branch is
`zveltio_engine_outside_tenant()`, by which a collection's `source` is kept while any tenant
has a row. The request role has no privilege on it: the engine reads it as its own role, for
the `zveltio.current_tenant` of the running transaction, and refuses when there is none. The
credential is sealed to its tenant and collection, so a row copied to another does not open.

### Stored files: who inside the tenant

`zv_media_files` carries, beside its tenant policy, four RESTRICTIVE ones
(migration 115) that are `lib/media-visibility.ts` in the database:

| Command | Passes when |
|---|---|
| SELECT, UPDATE | sees all, or `visibility = 'tenant'`, or the caller owns the row |
| DELETE | sees all, or the caller owns the row |
| INSERT | no actor, or the row is recorded as the caller's upload |

"Sees all" is `files_all` above, or no actor (`zveltio.actor` not `on`): the
engine's own work — the trash purge, a public share link, tenant purge — which
publishes no identity. "Owns" is `created_by = zveltio.user_id` for a session,
`created_by_api_key` for a member key (not its issuer's files: `user_id` stays
the key). An extension job owns no file, not even its author's (ADR 0028
decision 4): a file its user handed it is read, and the one file it
stores is inserted, as the engine's own work, with `zveltio.actor` off for that
statement and back on after, then checked in code as that user (ADR 0032). The
storage quota is summed by
`zveltio_media_used_bytes(tenant, user)`, which stands these policies down for
its one statement: a key is charged for its issuer's private files it may not
see. Folders, tags and share links keep the tenant policy alone.

`zv_uploads`, a resumable upload until it is whole (ADR 0083, migration 153),
is its uploader's alone: beside its tenant policy, one RESTRICTIVE policy for
every command passes when there is no actor or the caller owns the row, owning
as above. There is no "sees all": a tenant administrator, a colleague and the
user an import stores for (`owner`) see nothing. The expiry sweep reads every
unit's rows as the engine's own work (`withEveryTenant`). An open upload holds
its declared `size` of the quota of `coalesce(owner, created_by)` from the
start: `zveltio_media_used_bytes` adds it to the sum.

---

## 5. The hierarchy

`zv_tenants.parent_id`, an adjacency list, with an anti-cycle trigger that also
refuses depth beyond **64**. Units are closed, not deleted: `closed_at` +
`merged_into`. Deleting one is an explicit god operation, below.

A person's reach is `zv_tenant_users.read_scope`, with four values:

| `read_scope` | Sees |
|---|---|
| `self` | Only their own tenant |
| `list` | An explicit list of tenants |
| `subtree` | Their own tenant and everything below it |
| `org` | The whole organisation |

These are **grants, not filters**: someone with both `self` and `subtree` has
`subtree`. The ordering is in `zveltio_tenant_reach()` (migration 057). It is
resolved **once per request**, as the engine role, before the privilege
descent — because `zv_tenant_users` must be read in order to learn what may be
read. It costs no extra round trip: the call rides inside the statement that
publishes the GUCs and drops the role, with the role dropped last.

Nothing is inherited down the tree: a child reads a parent's rows only when
the reach names the parent (`list` or `org`), or when the collection reads the
whole tree (below). The unused per-collection opt-in for ancestors
(`zvd_collections.inherit_down` and the ancestor set behind it) was removed by
migration 078.

### A collection that reads the whole tree (ADR 0074)

`read_scope` applies to every collection at once. Some data must be read
across the tree and the rest must not: a register every county reads, and
inspections a county keeps from the others. Two collection properties widen
the reach **of one collection**:

| Property | `member` (default) | `tree` |
|---|---|---|
| `readReach` | the reader's own reach (`visible_tenants`) | every unit of the tree the request's unit belongs to, joined with the reader's reach, whatever their `read_scope` |
| `writeReach` | writes on the own node | any unit of the tree **updates** rows of the tree in place; only with `readReach: "tree"` |

With `writeReach: "tree"`:

- **update** — any unit of the tree, on any row of the tree;
- **`tenant_id` never changes** on update (a trigger, `zv_tenant_id_fixed`:
  a policy cannot see the old row); moving a row stays with the transfer journal;
- **insert** — on the own node, unchanged;
- **delete** — unchanged: the own node only (`tenant_own_node_delete`), so one
  unit cannot delete another's row;
- every update is in the record's revisions, in the row's unit, with the user
  and their unit (`actor_tenant_id`, ADR 0075 amending ADR 0074 §2: data writes
  never reach the audit log); concurrent edits are last-write-wins.

A unit of another tree on the same instance reads and updates nothing of it.

An m2m field's links (its junction, `zvd_jnc_*`) are read with the reach of
their source collection: a `readReach: "tree"` collection's links are read by
the whole tree, a `member` one's by the reader's own reach (ADR 0079). A link
lives in its source row's unit and is written there only; it is never updated
in place, so `writeReach` adds nothing to it. A sibling who may update a tree
row changes its links through the data API, which writes them in the row's
unit. Changing a collection's reach
changes its junctions' in the same commit.
Casbin, row rules, query alters, collection permissions, masked and sealed
columns still apply on top: `tree` widens *which units*, never *which rows of a
unit* or *which columns*.

The recipe for a group with a shared register (the ANSVSA case: a national root
and its counties, counties `self`, the root `subtree`):

| Collection | `readReach` | `writeReach` | What it gives |
|---|---|---|---|
| code lists (legislation, activity codes) | `tree` | `member` | written by the root, read by every county |
| operators (registered office) | `tree` | `tree` | registered by one county, the address updated by any county; inserted on the own node, deleted only by the unit that holds it; `tenant_id` fixed |
| work sites | `tree` | `member` | read by every county; Iași adds a work site (its own row) to an operator Buzău registered, and only Iași edits it |
| inspections, samples, sanctions | `member` | `member` | the county and the root, not the other counties |

Where it is set: the collection JSON (`"readReach": "tree"`, `zveltio schema
apply`), `POST /api/collections`, and `PATCH /api/collections/:name` (a value
left out keeps the stored one; `writeReach: "tree"` without `readReach: "tree"`
is 422). In Studio: the collection's **Settings** tab, card "Reach across the
unit tree" (not shown for an extension's or a system collection); it offers the
update reach only once the read reach is `tree`, and says what `tree` widens,
that unique keys become instance-wide, and which file fields keep their files
to the uploading unit (no `ownsFile`). `zveltio schema diff` lists a change as
"widens reading to every unit of the tree" (or "narrows reading to each
reader's own reach", and "updating" for `writeReach`). An extension's collection
cannot declare either: only the instance's schema sets them.

What follows the setting:

- **Every read path** asks `collectionReadTenants` / `collectionScopeId`
  (`lib/data/read-scope.ts`): the list, a record, aggregates and sync pull add
  no `tenant_id =` for a tree collection; the Electric shape and the realtime
  fan-out use the tree set; `?expand=` reads the related collection under that
  collection's own policy. Extensions read through `host.collections` as the
  caller and follow.
- **History, comments and sync deletes follow the row** (ADR 0075 decision 2):
  `/api/revisions`, `?as_of=`, a record's comments and the sync pull's deletes
  add no `tenant_id =` for a tree collection, and `zv_revisions`,
  `zv_record_comments` and `zv_sync_tombstones` carry a permissive SELECT-only
  `tenant_tree_read` (`collection = ANY ('{<tree collections>}') AND tenant_id =
  ANY (zveltio_tree_tenants())`). It is absent while no collection reads the
  tree, so those tables keep their policies byte for byte. Every insert, drop
  or reach change of a collection rewrites it (so a `member` collection created
  under a name that once read the tree never inherits its policy), and the boot
  reconcile puts it back.
- **A satellite is written in the row's unit** (ADR 0075 decision 1), whichever
  unit writes the row: its revision (`tenant_id` = the row's unit,
  `actor_tenant_id` = the writer's, NULL when they are the same; migration
  143), its change event (the row's unit's webhooks and flows, realtime, the
  bus, `record.*` listeners' `tenantId`), the query cache of the row's unit (and
  the writer's), the validation rules of the row's unit (the writer's do not
  bind it; an encrypted value is sealed to the row's unit too), and a comment.
  The engine writes them in the **unit window** (decision 3): on the request's
  transaction, alone on it, `zveltio.current_tenant` and
  `zveltio.visible_tenants` name the row's unit and `zveltio.tree_tenants` is
  cleared for one satellite statement, then the request's values come back (a
  savepoint's rollback restores them on failure). Only when the row's unit is
  not the request's: a same-unit write runs no extra statement. It is not in
  `ExtensionInternals`, and `record.*` listeners run after it closes.
  It refuses to run off a transaction, or on one it cannot hold alone, rather
  than let a satellite be refused and dropped. Comments: one on another unit's
  row is accepted only from a caller who may write that row (a
  `writeReach: "tree"` collection, `update` granted, the row in the caller's
  tree set); a reader who only reads it gets 403 — reading is not writing. Its
  author deletes a comment wherever it lives, a tenant administrator any
  comment of the own unit; anything else is refused with 403 (it used to answer
  success and delete nothing). The retired `ctx.db` (ADR 0062 d4) update that names no row
  on a tree collection, while a unit other than its own holds a validation rule
  there, is held to the rules of every unit its WHERE matches and written only
  in those units; a chain with more than `where` / `whereRef` clauses (a join,
  a `limit`) cannot be replayed to find them and is refused. A validation rule written on one instance is dropped
  from every instance's cache (`validation.rules` on the realtime bus).
  Migration 144 (decision 7) moved the satellites written before 143: a
  revision tagged with another unit than `data->>'tenant_id'` is re-tagged to
  it, the writer's unit going to `actor_tenant_id`; one whose row's unit had
  already been purged is deleted; a comment goes to the unit of the row it is
  on while that row exists. A revision whose `data` names no unit, and a comment
  on a deleted row, stay where they were.
- **Files follow the row, read only.** A `visibility: "tenant"` file held by an
  `ownsFile` field (ADR 0061) of a row in a tree collection is readable through
  `/api/storage/:id` by every unit that can read that row, for as long as the row
  holds it (`tenant_tree_file_read` on `zv_media_files`, migration 142). The
  same holds for any row the caller reads, not only a tree row: a subtree reader
  (HQ) reads the document a child unit's member row owns (ADR 0075 decision 4,
  migration 145); the media library still lists only the own unit. A file column
  a column rule hides from the reader's role (`can_read: false`) holds no file
  for that reader, as the data API serves it NULL.
- **Secrets follow the row too.** The extension that owns a collection reads
  back a `secret` field for every row the caller reads, a child unit's row
  under a subtree reach included, not only rows of the request's unit (ADR 0075
  decision 5).
- **Only a one-unit list is cached.** The query cache keeps a `GET` list only
  when its read set is one unit; a subtree reader's list and every list of a
  tree collection go to Postgres each time, since a write invalidates its row's
  unit only (ADR 0075 decision 6). Only
  `ownsFile` fields: the writer of one had to be able to delete the file, so a
  reference cannot publish someone else's file. A personal file stays its
  uploader's.
- **`unique` is instance-wide** on a tree collection: `UNIQUE (<col>)`, not
  `UNIQUE (tenant_id, <col>)`. A change of `readReach` rebuilds every unique key
  first; rows that already repeat a value across units refuse the change with
  409, naming the column, not the rows.
- **Open subscriptions** re-resolve on a change through the API or `schema
  apply`, on every instance; a change by SQL within one reconcile tick, which
  fingerprints the tree collections too.
- **The boot reconcile** rewrites each collection's policies from the stored
  reach, so a policy that drifted is repaired at the next start.

The set is resolved once per request (`zveltio_tenant_reach`, migration 142),
and only on an instance that declares a tree collection; the policy is the same
`= ANY` over the same kind of set a consolidating parent already reads
through.

**Building the tree through the API.** `POST /api/tenants` and `PATCH
/api/tenants/:id` take `parent_id` (a tenant id, or `null` to detach);
`POST /api/tenants/:id/members` takes `read_scope`, for `list`
`scope_list`, and `write_scope` (`self` | `subtree`, with a `read_scope`). Reach is granted only over what the granter administers — an
`owner`/`admin` assignment in force in each tenant concerned, god aside:
placing a tenant under a parent needs the tenant's and the parent's
administrator (attaching widens the parent's `subtree` readers), detaching the
tenant's alone (it only takes the old parent's view away); `subtree` needs every
tenant below, `list` each listed one, `org` god. Administering a parent does not
administer its children — the data belong to the subordinate. Contract and
error codes: [API reference § The tree](../engine/api-reference.md#the-tree-parent_id-read_scope-scope_list);
`zveltio tenant create|list` in the [CLI](../engine/cli.md).

**Realtime follows the same reach** (DR-33, ADR 0058 decision 6). A WebSocket
or SSE subscriber hears a write when the write's tenant is in the reach it
reads through `GET` — a `subtree` member in a parent hears the children's
writes, a god hears every tenant, an API key only its own. The reach is
resolved with the subscription's read gate, under the access generation. A
change through `/api/tenants` re-resolves every open subscription at once, on
every instance. One made by SQL sends no event, so `reconcileRules`
fingerprints `parent_id`, `status`, `read_scope` and `scope_list`: within one
reconcile tick (30–60 s) such a change re-resolves them, and until then the old
reach applies.

### A unit shares one collection (ADR 0080)

A unit (the owner) shares one collection with another unit of its tree (the
grantee), `read` or `read_write`, optionally until `expires_at`
(`/api/tenants/:id/shares`, API reference). The grantee's requests — a session,
an API key or a job acting in it — read the owner unit's rows of that
collection and of no other; a reader of the grantee from another unit, through
its `subtree` or `list` reach, does not inherit it. Casbin in the grantee's
domain still decides who reads.

How the database applies it:

- the reach computes the unit's **live** shares (`expires_at` unset or in the
  future) and `withTenantIsolation` publishes them as `zveltio.share_tenants`
  (§3); an expired share stops on the next request, with no DDL;
- a `member` collection that has at least one share reads
  `zveltio_share_tenants('<collection>')` — the visible set plus the shared
  units — in its `tenant_isolation`, and so do its m2m junctions; every other
  collection's policies are unchanged byte for byte, a tree collection keeps
  its tree. The first share of a collection and the removal of its last rewrite
  that policy in the share's own transaction; the boot reconcile repairs drift;
- its revisions, comments and sync deletes follow through `tenant_share_read`,
  a SELECT policy naming the shared collections, absent while none is shared;
- **write policies never change**: WITH CHECK and the own-node policies stay,
  so a share opens no insert, update or delete by itself.

`zv_tenant_shares` has no policy and the request role no privilege on it: only
the engine's own role reads it, before the request drops to `zveltio_rls`.

How every read path follows it (slice c):

- list, get, aggregate, `?as_of=`, sync pull, history (`/api/revisions`),
  record comments, and `host.collections` (so `data/export`) ask
  `collectionScopeId`, which answers no `tenant_id =` for a collection the
  request's unit holds a live share of (from the request's store, no query).
  A non-grantee, and the grantee on any other collection, keep the equality and
  its index. Sync deletes and m2m links read their tables' policies alone.
- the query cache stores only single-unit reads, so a grantee's read of a
  shared collection is never cached, and an entry written before the share or
  after its end holds the unit's own rows only.
- Electric and realtime ask `collectionReadTenants`, which adds the owner
  units of the unit's live shares of the collection (one indexed read of
  `zv_tenant_shares` as the engine's role; inside a request transaction in an
  engine role window on it, never a second connection). A
  realtime subscription hears an owner unit until its share's `expires_at`,
  without a sweep; an Electric long-poll ends at it. Adding, changing or
  removing a share re-resolves every open subscription on every instance
  (`revalidateSocketsEverywhere`); a move that prunes shares already does.
- a `visibility: "tenant"` file that an `ownsFile` field of a shared row holds
  is readable by the grantee, read only, through `tenant_share_file_read` on
  `zv_media_files` (migration 151): only the shared collections, only rows of
  the file's unit, nothing while the request holds no share. The media library
  listing stays per unit.
- `?expand=` reads the related collection under its own set: a share of EMP
  does not open the TAG rows its m2m field names.

How a `read_write` share writes (slice d, ADR 0080 d7) — the same request-layer
gate as write scope (ADR 0075 d9), asked per collection:

- `writeUnitOf` / `insertUnitOf` / `inWriteUnit` take the collection;
  `mayWriteUnit` answers true for a unit of the person's write set **or** an
  owner unit of the request unit's live `read_write` shares of that collection
  (the request's store, no query). Single, bulk, sync push, `host.collections`
  (and so a revert), the transition-rule lock, m2m links (in the row's window)
  and owned-file release all ask it.
- An update or delete of an owner unit's row, and an insert naming it in
  `tenant_id`, run in the owner unit's window: the table's own-node policies
  see that unit, and nothing else changes for the statement. Casbin, row rules
  and columns are checked as the person in the grantee's domain (`create`,
  `update`, `delete` there decide the verbs); the owner unit's validation and
  transition rules apply; the value is sealed to the owner unit; the revision
  and change event land in the owner unit with `actor_tenant_id` = the grantee.
- A record comment on a row of another unit needs `update` and a unit the
  request writes that collection in (write scope or a `read_write` share), or
  the tree set on a `writeReach: "tree"` collection. A `read` share comments
  nowhere.
- Refused as before: a `read` share, no share, an expired share, another
  collection (404 on update/delete, 403 `unit_not_writable` on an insert naming
  the owner). File routes pass no collection, so a grantee uploads no file into
  the owner unit: a shared row can keep and release its owned files, not take a
  new one from the grantee.
- No write policy changes: the cost for every writer without such a share is
  one in-memory lookup that was already there.

Proved by `tenant-share-reach.test.ts`, `tenant-share-read-paths.test.ts` and
`tenant-share-write.test.ts`.

### Archiving and purging a tenant

`DELETE /api/tenants/:id`, god only, `mode` in the query or a JSON body:

- `mode=archive` sets `status = 'deleted'`. Nothing is removed and every request
  for the tenant is refused; `PATCH` back to `active` undoes it. Children are not
  archived with it — the answer lists them under `child_tenants`.
- `mode=purge&confirm=<slug>` is accepted only for an archived tenant with no
  child tenants (and no tenant merged into it). One transaction deletes the
  tenant's rows from every `public` table with a `tenant_id` column — engine,
  extension and collection tables alike, junction tables through their
  cascading keys; not `zv_audit_log`, its hash chain `zv_audit_chain` nor the
  chain's cuts `zv_audit_chain_cut`, which are append-only and left to the
  retention purge (ADR 0060) — drops the legacy `tenant_*` schemas older versions created
  for it (`tenant_<slug>`, and each environment's `tenant_<slug>_<env>` that its
  `schema_name` still names; a name another tenant's base or environment schema
  also spells is kept), then the tenant row. Media
  objects are deleted after the commit; a failure there is reported, not fatal.
  The purge owns that transaction: `/api/tenants` opens no request
  transaction, and `purgeTenant` refuses to join one — joined, its every-tenant
  reach and `rls_bypass=on` would outlive it, and a later rollback would bring
  back rows whose media objects were already gone.
  The default tenant can be neither archived nor purged.

The purge publishes every tenant's reach, as `withEveryTenant` does, so FORCE
RLS on a non-superuser owner does not hide the target's rows. It deletes only
`tenant_id = <target>` — never a child's or parent's. A row's revisions,
comments and sync tombstones carry the row's unit (ADR 0075), so they go with
the target's rows whoever wrote them, and the history of another unit's row the
target wrote stays with that row, still naming the target in `actor_tenant_id`.
It refuses when another
tenant's row references one of the target's rows, since that key's `ON DELETE`
would change or delete it with RLS out of the way.

A purge keeps every `user` row: its members lose the membership and the grants
in its domain, not their account. `delete_users=true` (query or JSON body,
purge only) also deletes, through the same `deleteUser` as `DELETE
/api/users/:id` — sessions, API keys revoked, grants in every domain, a
`user.deleted` audit row — each member left with **no membership in any tenant
and no Casbin rule outside the purged domain**. A membership in an archived
tenant counts (archiving is reversible), and so does any grant: the default
tenant has no membership row, so a grant is what tells its users apart from an
empty account. Never deleted: the requester, god, an instance admin. It runs in
a transaction of its own after the purge's has committed, one savepoint per
user; the answer adds
`users: { deleted: [id], kept: [{ id, reason }], failed: [{ id, error }] }`,
`reason` one of `self`, `god`, `instance_admin`, `other_tenant`, `other_grants`.
A failed user has already lost their sessions and grants and keeps the row.

---

## 6. The TWO things called "RLS" — the largest source of confusion

Both independent audits so far arrived here, by different routes.

| | **Postgres RLS** | **Product row rules** |
|---|---|---|
| What it is | Policies on `tenant_id` | Rows in `zvd_rls_policies` |
| Written by | The engine, at collection creation | The tenant administrator, from the Studio |
| Example | "see only your organisation's rows" | "see only what you created" |
| Enforced by | Postgres | Postgres **and** the engine |

The second is a product layer that **compiles into** RESTRICTIVE Postgres
policies, alongside the engine-side filtering. The generated form:

```sql
CREATE POLICY zv_row_rules        ON "zvd_<name>" AS RESTRICTIVE FOR SELECT USING (<exempt OR rules>);
CREATE POLICY zv_row_rules_insert ON "zvd_<name>" AS RESTRICTIVE FOR INSERT WITH CHECK (<rules>);
CREATE POLICY zv_row_rules_update ON "zvd_<name>" AS RESTRICTIVE FOR UPDATE USING (<rules>) WITH CHECK (<rules>);
CREATE POLICY zv_row_rules_delete ON "zvd_<name>" AS RESTRICTIVE FOR DELETE USING (<rules>);
```

One policy per command, because the exemption (`zveltio.rls_bypass`, published
for a holder of `data:view_all`) covers reads only (ADR 0037). A single `FOR ALL`
policy with the exemption in `USING` alone was measured and refused: a delete
has no new row to check, so delete stayed exempt. The write policies stand down
only when `rls_bypass` is on **and** `zveltio.actor` is not, a state only the
engine's own work (tenant purge) produces. `SELECT … FOR UPDATE` meets the
`UPDATE` policy.

`RESTRICTIVE` combines with AND over the permissive tenant policy — so it cannot
widen anything, only narrow.

### The index a rule reads by

A rule that compares a field with the caller (`eq` with `user_id` or `user_email`) filters every read of its collection. The engine gives
that field an index, `(<field>, tenant_id, created_at DESC, id DESC)`, or `lower(<field>)` first for an email. Without it a person's list walked
everyone's records: on 320 000 records of 500 people, 24 ms for one of them and 73 ms for a newcomer with five records, and 5 ms for both
with it. It is built by the DDL queue, `CONCURRENTLY`, when the rule is
written, when a collection a `*` rule covers is made or changed, and at boot for rules that were there before. A field already marked
`indexed` is not indexed twice. A rule on a role or a fixed value gets none: it matches too much of the table for an index to help. The
index stays when the rule is deleted.

### The same rule is rendered in FOUR places

```
applyRlsFilters        Kysely WHERE, against the live table
buildRowRulePredicate  SQL text, as a RESTRICTIVE policy
matchesRlsFilters      JavaScript, in process, for realtime fan-out
rlsJsonConditions      SQL over jsonb snapshots, for `?as_of=`
```

The history matters to an auditor, because this is the defect class that has
occurred most often here:

- an independent audit found **7 divergences** among the first three; one was a
  leak — `neq` on a NULL column: absent from `/api/data`, **delivered over SSE**;
- the fourth was not compared against anything until 31 August 2026. Added to
  the differential suite, it produced **18 failures out of 56 on unchanged
  code**, twelve of which were the SAME leak, still live on `?as_of=`.

Both are re-checkable:
`bun test packages/engine/src/tests/harness/row-rules-four-interpreters.test.ts`
runs the matrix.

**That is why the four no longer decide anything.** The semantics live in one
place, `lib/tenancy/rule-operators.ts`, and each of the four renders it. The
`check-rule-interpreters` gate fails if a fifth hand-written reading appears.

Two rules from that file are worth reading before reporting anything about them,
because they are counter-intuitive and have been written wrongly more than once:

1. **Comparison is TEXTUAL.** A rule's value is always a string. On an integer
   column the engine sends the string and Postgres converts it, so `code = '5'`
   matches the row where code is 5. `5 === '5'` in JavaScript does not.
2. **A missing value ELIMINATES the row, on every operator, negatives included.**
   `NULL <> 'x'` is NULL, not TRUE, and a `WHERE` discards what it cannot
   confirm. In-memory code reasoning `undefined !== 'x'` **keeps** a row the
   database hides. That was the leak.

### When a rule is withdrawn — per source, not uniformly

`getRlsFilters` skips a rule **only** if the value resolves to `null`, which
only an unknown source does:

```
user_id     → user.id                  ''  does NOT skip
user_email  → user.email ?? ''         absent does NOT skip (matches no owner)
user_role   → resolved role ?? ''      absent does NOT skip
static:VAL  → VAL
```

An API key has no email, and the WebSocket and SSE paths build their user
without one. `''` keeps an `owner_email eq user_email` rule in force for them
and matches no real owner; `null` would drop the rule on exactly those doors.

The generated policy must do the same, or the two layers say different things.
It did it wrongly until 31 August: it skipped on any empty setting, so a rule on
`user_role` — meaning **any** rule on role, because Better-Auth does not populate
`session.user.role` — had the engine hiding everything and the policy showing
everything. The policy was more permissive than the engine, on precisely the
layer that exists for the handler that forgot its filters.

### API keys

A key is not known when `tenantMiddleware` publishes identity — it is resolved
in the handler. `validateApiKey` publishes the actor itself, **not its callers**:
there are two callers, and the second (`routes/edge-functions.ts`) used the
result only as a boolean. A key can be exempted from row rules on reads, per key
(`zv_api_keys.rls_bypass`; its writes meet the rules as its issuer's do, ADR
0037), and the exemption is read from `zveltio.rls_bypass` —
a published decision, not a role-name comparison inside a predicate.

Who mints them: the administrator of a tenant manages that tenant's keys at
`/api/api-keys` (Studio → API Keys), whatever `member_api_keys` says (ADR 0046);
the root tenant's keys, which act wherever their issuer is a member in force,
only the instance administrator. Every handler there works in the request's
tenant, and `zv_api_keys` is under FORCE RLS besides (migration 065). A key
minted in tenant A is refused in tenant B (`apiKeyActsIn`) on every door, and
acts as its author (ADR 0028). Members mint their own at `/api/me/api-keys` only
while `member_api_keys` is on.

---

## 7. Extensions

Extensions load **at instance level**, in a single process. "Load the extension
only for tenant B" does not exist and is not a finding — per-tenant activation
is a gate at execution time, not a separate load.

An extension's migrations are DDL for the whole instance, so they run only on
god's decision: enabling or updating the extension. A firm's row can keep the
code loaded while god's default is off, but a load that only a firm's row asks
for (boot, another replica's sync, the outage resync) refuses while any
migration is pending and records why in `last_load_error`; a firm's
`POST /api/marketplace/<name>/activate` answers `409` and leaves no row behind.
When that activate's load fails for any other reason it answers `422`, keeps the
row on (the next boot or sync retries, as after a failed enable) and records the
reason in `last_load_error`; before boot finishes it answers `202` with
`queued: true`, and the queued sync loads or refuses once the engine is up.

`/ext/*` traffic goes through the **same** `tenantMiddleware`, so an extension
handler's `host.collections` calls carry the request's tenant.

A declared extension (2.x, ADR 0002) runs no SQL: its collections are created
by the engine and reached through the data API under the caller's grants, row
rules and the tenant, like any other collection. No extension runs SQL (ADR 0062 d4). `ctx.db`, `ctx.adminDb` and `ctx.reqDb(c)`
are retired: each throws on first use, and an extension reaches data through
`host.collections`, under the caller's grants, row rules and the tenant. The
extension SQL analyzer, the per-extension database roles and the role windows
that switched into them are deleted.

No SQL crosses from extension code running in a worker (RFC
extension-model-v3 decision 2, phase D slice 4): the host refuses every
`db:query`. The roles the removed SQL bridge and flow `query_db` ran as,
`zveltio_worker` (with one `zveltio_wrk_…` role per worker extension) and
`zveltio_flow_reader`, are retired by migration 136: it revokes everything they
hold in the database and drops each role once no other database on the cluster
still depends on it. The engine no longer creates, grants or switches into them.

The extension roles are retired by migration 152 the same way (ADR 0062 step
6): the shared `zveltio_ext` (and its `BYPASSRLS` twin `zveltio_ext_bypass`)
and this database's `zveltio_ext_<name>_<hash>` roles (`zveltio_extb_…` for the
twin). It revokes everything they hold in the database and drops each role once
no other database on the cluster depends on it; the engine no longer creates,
grants or switches into them. A role the engine may not drop (its role lacks
`CREATEROLE`, or `ADMIN` on the role) stays, holding nothing here; disabling an
extension still strips its own roles and uninstalling drops them
(`revokeExtensionDbRoles`, `lib/extensions/ext-db-role.ts`).

Where the request role is `zveltio_rls`, it reads but cannot
write the rule tables — `zvd_permissions`, `zvd_column_permissions`,
`zvd_rls_policies`, `zv_extension_registry`, `zv_extension_forward_approvals`,
`zv_roles`, `zv_settings` — nor `"user"`, whose `role` column is god status; the
engine writes those as their owner, on the pool or through the Casbin triggers
(`SECURITY DEFINER`, migration 080, EXECUTE revoked from PUBLIC in 082), and
`"user"` inside the request's transaction by stepping out of `zveltio_rls` for
the statement (`asEngineRole`, `lib/role-window.ts`).

The request role `zveltio_rls` may not create temporary objects. Postgres gives
`TEMPORARY` to `PUBLIC`, and a temp table is searched before `public` and
outlives an engine role window on a pooled connection, so one statement planted
through the request role could plant a table the engine's next query on that
connection reads or writes as the engine role. At every boot the engine grants `TEMPORARY` to its
own role and revokes it from `PUBLIC` (`lib/tenancy/temp-privilege.ts`). That
needs the database owner — which `scripts/bootstrap-db-role.sh` makes the
engine role — or a superuser. On a database the engine does not own, the boot
log says so; run, as the owner:

```sql
GRANT TEMPORARY ON DATABASE <db> TO <engine role>;
REVOKE TEMPORARY ON DATABASE <db> FROM PUBLIC;
```

Until then the engine discards temp objects after an extension's statement
before it returns a connection to the pool. Other login roles on the same database (reporting,
backup) lose `TEMPORARY` too; grant it back to them by name if they need it.

A boot reconciler rewrites every extension-owned tenant table onto the host
predicate, which makes tenant isolation something the host guarantees rather
than something every extension author has to get right.

---

## 8. What the model is NOT — corrections for frequent assumptions

- **It is not schema-per-tenant, nor schema-per-environment.** Creating a
  tenant or an environment makes no `tenant_<slug>` or `tenant_<slug>_<env>`
  schema any more: nothing ever read one (no route, no `search_path`), and the
  request no longer carries a `tenantSchema`. An environment is a row in
  `zv_environments` whose `schema_name` is NULL (since migration 043; the API's
  `schema` field is kept and answers `null`). Installs from before keep their
  schemas, untouched, until the tenant is purged. Nothing switches
  `search_path` any more: schema-branch previews (`branch_*`) were removed with
  the branches (ADR 0049).
- **It is not database-per-tenant.**
- **`enableRLS` and `applyTenantRLS` are not dead duplicates** — both are called,
  from different places (`routes/tenants.ts`, `lib/data/ddl-queue.ts`). They now
  emit the same predicate; they did not always, and that divergence was a real
  finding.
- **`tenantDbMiddleware` really is defined and unmounted**
  (`middleware/tenant-guard.ts`). That observation is correct.
- **The header is `x-tenant-slug`**, not `x-tenant-id`. An `x-tenant-id` used as
  a source of truth **is** a defect; one was found and fixed in extension
  installation.
- **God is not checked by role name inside a predicate.** It was, it was dead
  code, and it is a permission now (`data:view_all`). A comparison against
  `'god'` in a predicate would be a real regression — but check it, do not assume
  it.
- **Collection tables have no foreign key on `tenant_id`.** Correct, and
  deliberate.
- **`zv_mail_oauth_states` has a primary key on `state` with no `tenant_id`.**
  Legitimate: it is an anti-CSRF nonce, and the OAuth provider returns only that,
  without knowing the tenant. The row carries `tenant_id` and the table has
  `FORCE RLS`.

---

## 9. Where the invariants live — as tests, not as documentation

```
tests/harness/row-rules-four-interpreters.test.ts   one rule, four renderings, the whole matrix
tests/unit/rule-operators-single-source.test.ts     each rendering really reads the table
tests/harness/row-rules-in-database.test.ts         rules apply with the WHERE deliberately FORGOTTEN
tests/harness/god-enforced-by-database.test.ts      god passes THROUGH the policies, not around them
tests/harness/second-reservation.test.ts            no request takes a second connection
tests/harness/unique-keys-tenant-scoped.test.ts     no unique key without tenant_id
tests/harness/*tenant-isolation*.test.ts            per table and per route
tests/harness/tenant-isolation-doors.test.ts        every door, in one table — see tenant-isolation.md
tests/harness/tenant-purge.test.ts                  a purge leaves no row of the tenant but its audit trail, and every other tenant's
tests/harness/tenant-purge-users.test.ts            delete_users removes only the members left with nothing
tests/harness/migration-144-satellites-backfill.test.ts  satellites move to the row's unit; a purge takes its rows' and no one else's
```

The claims worth trying to break:

1. A request from tenant A cannot read and cannot write tenant B's rows —
   **not even if the handler forgets its filters entirely**.
2. There is **exactly one** `god` per instance, and it sees across tenants
   **through** the policies, not by stepping outside them.
3. A row rule means **exactly the same thing** in all four renderings.
4. A request holds **one** connection.
5. An extension disabled for tenant B **does not act** for B, on any of the paths
   by which it can act.
6. What cannot be expressed in the database is **not half-enforced** — either
   fully or not at all, and it says which.

---

## 10. How to verify what this document says

```bash
DB=zv_$(date +%H%M)
psql -U postgres -h localhost -d postgres -c "CREATE DATABASE $DB"
psql -U postgres -h localhost -d $DB -c "CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE EXTENSION IF NOT EXISTS vector;"

export TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/$DB
export ZVELTIO_REGISTRATION_ENABLED=1     # without it, ~240 tests fail for an unrelated reason

bun test packages/engine/src/tests/harness
bun run audit:gates                        # every gate, proved by planting a violation
```

**A VIRGIN database, created in the current session.** This is not hygiene, it is
the condition for the numbers to mean anything. Measured, on the same code
revision:

| Database | Result | Duration |
|---|---|---|
| Used, 10,933 accumulated users | 907 pass / **108 fail** | 783 s |
| Created that morning | 1025 pass / **0 fail** | **58 s** |

The 108 are mass `403`s on the data routes — **they look exactly like an
authorization regression**. They were not. The second signal is as good: thirteen
times slower.

And **before any long run**: `pgrep -af "bun test packages"`. A run left over
from an earlier session holds the database and corrupts everything measured after
it, without saying anything.
