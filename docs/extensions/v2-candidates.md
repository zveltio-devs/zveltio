# extension-api v2 candidates

extension-api v2 is written down in `packages/sdk/extension-api/v2.d.ts` and the
samples beside it, and CI checks both
([what stays stable](authoring.md#what-stays-stable-extension-api-v2)). v1 is
gone. This page is how v2 came to be: what v1 taught us, so that v2 was designed
from it rather than from memory. **v2 is frozen since 2027-01-01**, as published in
3.0.0-beta.158 (ADR 0108). A finding that needs a breaking change is still
written here, marked for v3, and is not made before the owner decides on a v3.
Two kinds of entry:

- **Breaking** — a change v1's freeze forbade.
- **Stopgap** — something added to v1 additively because it was needed now,
  in a shape v2 should replace or own properly.

Each entry says what happened, what v1 did, and what v2 should do.

**How v2 froze.** On evidence, not on a date. Three proof apps were built
from the public documentation and the published packages only, with no access
to engine or extension source: one on a database adopted with `byod`, one with
a job that makes an external call, and one free choice. Every detour is a
finding, and every finding that needed a breaking change became an entry here.
v2 froze when the last run, on the published 3.0.0-beta.158, added no breaking
entry.

## 1. Cross-replica broadcast — stopgap (3.0.0-beta.90), removed

**What happened.** `ai` caches each firm's providers in memory. Saving a
provider dropped the cache on the replica that served the request only; every
other replica kept the old providers until it restarted. Extensions had no way
onto the realtime bus the engine uses for its own caches.

**What v1 does.** `ctx.broadcast` — an optional member of the register-style
`ExtensionContext`, inline extensions only:
`publish(name, data?)`, `on(name, handler)`, `onMissed(handler)`. The engine
owns the envelope (one bus event, the extension's name, its current tenant),
delivers to every replica including the publisher after the commit, runs each
handler in the publisher's tenant transaction, refuses a message over the
pg_notify limit at `publish`, and calls `onMissed` when a replica's bus
reconnects. A worker-isolated extension is refused it by name.

**What v2 should do.**

- Put it on the v2 host (the action/job `host`, or whatever replaces
  `register(app, ctx)`), not on the legacy context.
- Carry it across the runner protocol, so a worker-isolated extension can use
  it too.
- Declare messages in the manifest (name, payload schema), so the engine can
  validate `data` and a review can see what an extension sends.
- Decide whether invalidation should be a first-class, declarative cache
  (`host.cache(key, load)` with engine-owned invalidation across replicas)
  instead of a message an extension has to remember to send.
- A publisher whose own send fails (the bus down at `publish`) only logs; no
  receiver learns of it. v2 should say what delivery it guarantees.

**Shipped (owner, 2026-11-28; ADR 0063).** Removed, not ported: no extension
ever called `ctx.broadcast` (`ai`, the case that prompted it, keeps no
cross-replica cache today), and ADR 0062 d1 runs every extension on the
runner, where it never worked. `ctx.broadcast`, the `ExtensionBroadcast` type
and the bus event behind them are gone. A real need comes back as a v2 host
capability with declared messages, per the list above.

## 2. API-key `execute` is per extension — breaking, shipped

**What happened.** A key's scopes name resources. For an extension the
resource is `$ext:<name>`, so `execute` on it admits every manifest action of
the extension whose permission action is `execute`. A key meant for one action
(send an invoice) can run all of them (cancel, storno, …).

**What v1 does.** Keeps the per-extension scope, documented in
[developer-guide.md](developer-guide.md). An extension that needs a narrower
key gives the action its own permission action (`approve`, `storno`) and the
key names that action. Studio's API-key page offers only `execute`; a custom
permission action is typed into the scope by hand.

**What v2 should do** (amended by ADR 0058 decision 5, 2026-11-17).

- Name an action only inside an API key's `$ext:<name>` scope entry (for
  example `{ collection: "$ext:invoicing", actions: ["send"] }` naming the
  manifest action). An action is never a Casbin object of its own and never
  appears in `GET /api/admin/resources`: ADR 0002 keeps the engine objects
  closed, and ADR 0015 already refused the action-as-object option.
- `$ext:<name>` with `execute` keeps meaning "every action" (a wildcard)
  once actions can be named in the scope (owner, 2026-11-28): existing keys
  keep working, and a narrower key names its actions.
- Job subjects (`apikey:job:<ext>:<job>`) stay an accepted exception: they
  are minted by the engine for a declared job and gated by the job's declared
  capabilities, not by an admin-written scope.

**Shipped (ADR 0063).** A `$ext:<name>` entry may name a manifest action:
`POST /ext/<name>/actions/<action>` admits a key holding the action's
permission action or its name (`actionKeyActions`, `lib/data/auth.ts`), and
`GET /api/actions` lists what the route admits. The issuer must still hold the
action's permission. A name spelled like a key verb (`read`, `create`,
`update`, `delete`, `write`, `execute`, `*`) never names an action, so neither
`create` nor `execute` widens. Key creation accepts any name, as `$rpc` and
`$edge` do: one no installed action carries opens nothing, and a key may be
minted before its extension is installed. Proof:
`tests/harness/ext-actions-api-key.test.ts`.

## 3. Free-string extension objects — breaking, shipped (ADR 0063)

**What happened.** Collections and extension objects share one bare Casbin
namespace. Manifest `resources` let an extension invent object names, so a
collection created under one of those names inherited the extension's grants,
and its drop had to guess which rules were the collection's (`since`,
`keepGrants`, `nonCollectionObjects`, `adopt_rules`). Under
[RFC v3](../engine/rfc-extension-model-v3.md) extensions only declare
collections and actions, and a bare object is a collection, apart from the
engine objects `admin`, `data`, `$edge` and `*`.

**What v1 does.** Keeps `resources`, `sensitiveResources` and
`ctx.checkPermission` on any string. Additively, an action's
`permission.resource` may also name a collection the manifest's actions or
jobs read or write. The engine grants `execute` on it once the collection
exists, and the grant goes with the collection. So an extension can leave
`resources` behind before v2.

**What v2 should do.**

- Remove manifest `resources` and `sensitiveResources`. An extension withholds
  one of its declared collections from the default grants with
  `"defaultGrants": false` in the collection's schema file (shipped 2026-10-29).
- Remove `ctx.checkPermission` on a free string. A check names a collection
  the extension declares, or an engine object through `host.*`.
- Then refuse a rule on anything that is not `*`, an engine object or an
  existing collection, let a drop delete all of the collection's rules, and
  delete the machinery that guesses (`since`, `keepGrants`,
  `nonCollectionObjects`, `adopt_rules`).

**Decided 2026-10-25.** Pre-GA there are no installs and no external
extension authors, so this entry does not wait for a separate v2: it ships
with the official extension migration wave, which moves every first-party
manifest to collections and actions. Ownership then becomes a column the
engine writes when it creates a declared collection, so nothing has to infer
it from a manifest. Entry 4 ships with it.

**Shipped (ADR 0063).** First the rules (ADR 0002 step 5): the engine refuses
a rule on anything that is not `*`, an engine object, a registered extension's
`$ext:<name>` or an existing collection (migration 116), a drop deletes all of
the collection's rules, and `since`, `keepGrants`, `nonCollectionObjects` and
`adopt_rules` are deleted. Then the surface: a manifest with `resources` or
`sensitiveResources`, empty too, does not load, and the refusal says what
replaces the key; `ctx.checkPermission` is gone. A collection that a manifest
already on record lists in `sensitiveResources` still gets no default grant,
so an engine upgrade opens nothing.

## 4. An action gated on a collection the extension does not own — breaking, shipped (ADR 0063)

**What happened.** Entry 3's additive rule lets an action's
`permission.resource` name any collection the manifest's actions or jobs read
or write. Reading or writing a collection is not owning it: an extension can
gate an action on a collection another extension or an operator created, and
the engine then grants the default `execute` there to `tenant_member`. v1 has
no signal for ownership. `contributes.collections` exists in the manifest
schema, but no extension sets it, and "writes only" would wrongly withhold the
grant from a read-only action (a report) on the extension's own collection.

**What v1 does.** Grants the default `execute` on any collection an action is
gated on and the manifest reads or writes, as entry 3 describes. Pre-GA, with
no external installs, the exposure is an action of the extension itself.

**What v2 should do.** Under
[RFC v3](../engine/rfc-extension-model-v3.md) an extension declares its
collections through schema-as-code and the engine creates them, so the engine
knows the owner. Require an action's `permission.resource` to be a collection
the extension declares, refuse the manifest otherwise, and grant the default
`execute` only there.

**Shipped (ADR 0063).** A manifest with an action gated on a name outside its
`collections` does not load. The default `execute` goes only to a collection
the extension owns (`zvd_collections.owner_extension`), whatever the manifest
on record says: a collection of the same name that an operator or another
extension made gets none.

## 5. `storage` hands an extension the instance's S3 keys — breaking, shipped

**What happened.** The `storage` capability puts the instance's object-storage
settings in `ctx.config.objectStorage`, access key and secret included. With
them an extension reads and writes the whole bucket directly, past every rule
the engine's storage routes enforce: tenancy, the private and public
namespaces. Nothing limited the capability to first-party code: a third party
that declared it and got operator consent received the keys, in its worker too
(the init message clones the config).

**What v1 does.** Narrowed now, an owner exception to the freeze (2026-11-07),
like entries 3 and 4: the keys go only to a first-party extension, and anyone
else reads `undefined`, as on an instance without object storage. First-party
is the tier the publisher-tier gate verified (the extension runs inline), not
its name. The only declarer is `storage/cloud`.

**What v2 should do.** Move `storage/cloud` onto an engine file API that applies
the engine's storage rules, then retire the `storage` capability and
`ctx.config.objectStorage`: no extension holds instance credentials.

**Shipped (ADR 0063).** `storage/cloud` 3.0.0 stores through `host.files`
(ADR 0052) and declares no `storage`. The capability is gone (a manifest
declaring it is refused as unknown, capability contract 13) and
`ExtensionConfig` has no `objectStorage` nor `ObjectStorageConfig`.

## 6. The legacy `ZVELTIO_EXT_<NAME>_<KEY>` spelling — breaking, shipped (ADR 0063)

**What happened.** `ctx.config.vars` read `ZVELTIO_EXT_<NAME>_<KEY>`, with no
delimiter between name and key, so one variable spells two extensions' settings
(`ZVELTIO_EXT_BILLING_STRIPE_WEBHOOK_SECRET` is `billing`'s `STRIPE_WEBHOOK_SECRET`
and `billing-stripe`'s `WEBHOOK_SECRET`). #1597 withholds such a key from both,
judged against the extensions the process knows at load, which cannot cover an
overlapping extension installed after the first one loaded.

**What v1 does.** ADR 0030 adds `ZVELTIO_EXT_<NAME>__<KEY>`: the last `__` ends
the name and the key has none, so a variable names one extension whatever else
is installed. The legacy spelling is still read, logged at load with its new
name, and loses to the delimited one; a variable with `__` after
`ZVELTIO_EXT_` is never read as a legacy key.

**What v2 should do.** Stop reading the single-underscore spelling, and drop the
withholding logic that exists only for it.

## 7. `forwardCredentials` matches a path for every method — narrowing

**What happens.** A `forwardCredentials` entry is keyed by a `publicRoutes`
path, so an approved header reaches every method on that path: approving
`authorization` for `POST /scim/*` forwards it to `DELETE /scim/*` too. No
first-party extension uses `forwardCredentials` (checked 2026-11-14).

**What v1 does.** Nothing (ADR 0048, owner 2026-11-14): restricting it by method
narrows what an approved manifest forwards, and narrowings wait for v2.

**What v2 should do.** Carry the forwarded headers on the declared route entry
(ADR 0039), which already names its method, and drop the path-keyed map.

**Shipped** (2026-11-28, ADR 0063). A declared public route names its own
headers, `routes[].forwardCredentials: ["authorization"]`; the worker receives
them on that method and path only. The operator's approval is keyed the same
way (`{ "POST /scim/Users": ["authorization"] }`), so an approval recorded by
path matches no route and forwards nothing until approved again. The top-level
`forwardCredentials` map is refused at load and by `zveltio extension
validate`. No migration: the approval table holds the map as JSON.

## 8. `addField` inside an open request builds a unique key under the lock — narrowing, shipped

**What happens.** A `unique` field added by the engine's own routes builds its
key with `CREATE UNIQUE INDEX CONCURRENTLY`, so the table keeps taking writes
(DR-37). An extension that calls `addField` inside a request it holds open
cannot do that: a concurrent build would wait on the request's own virtual
transaction id and deadlock. So the key is built in the request's transaction,
and the table refuses writes while it is built (about 400 ms per million rows).

**What v1 does.** Nothing (owner, 2026-11-15): refusing a `unique` `addField`
inside an open request narrows what v1 accepts, and narrowings wait for v2.

**What v2 should do.** Refuse a `unique` field added inside an open request,
or take it out of the request: the engine builds the key after the request
commits, as the routes do.

**Shipped (ADR 0063).** Refused. `ctx.DDLManager.addField` with a `unique`
field, `addUniqueKey`, and `setFieldKeys` or `setTenantUniqueKey` building a
key answer 409 `unique_key_in_request` while a request is open, before any
DDL; the request goes on. Building the key after the commit was not taken:
the field is already published and writable by then, a duplicate written in
between fails the build, and the request that asked has already answered,
where the routes build it before the field is published and fail the request
when it fails. A field declared in the collection's file is unaffected (the
engine builds its key online), and so is a call where no request is open (a
job). `setFieldKeys` and `setTenantUniqueKey` had failed in a request anyway,
aborting its transaction.

## 9. `"*"` in an action is first-party only — narrowing

**What happened.** ADR 0047 let an action list `"*"` in `reads` / `writes` and
reach any collection as its caller, consented as `collections:any:read` /
`collections:any:write`. A third-party extension holding that consent reaches
every collection the person running it can, which is more than any review of
its manifest can bound.

**What v1 does.** Narrowed now, an owner exception to the freeze (ADR 0053
decision 5, 2026-11-15), like entries 3, 4 and 5: an extension may list `"*"`
only when the publisher-tier gate verified it first-party, never by its name.
Any other extension listing it is refused at load with a `lastLoadError`
naming the action. On the runner the tier comes from the signature (ADR 0062
d2): a registry signature that states the first-party tier is level 0 and
may list it; an operator key (level 3) or any other registry tier (level 2)
may not. No external author used `"*"`; the first-party users are
`analytics/quality`, `content/drafts`, `data/export`, `data/import`,
`developer/api-docs` and `integrations/migrators`.

**What v2 should do.** Nothing more. Resolved (owner, 2026-11-28): `"*"`
stays a first-party privilege; no reviewed third party is granted it. The v1
narrowing above is final.

## 10. `deriveTokenHash` keys on the auth secret — breaking, shipped

**What happens.** `ctx.internals.deriveTokenHash` returns an HMAC of a token
under the current `BETTER_AUTH_SECRET`. It existed so `auth/scim` could store
SCIM bearer tokens hashed; SCIM tokens became API keys (ADR 0045), and no
first-party extension calls it any more (checked 2026-11-18). A hash it
returned matches only while the secret that made it is current: rotating the
secret (DR-17) leaves every stored hash unmatched, and unlike API keys
(#1777) the engine cannot rewrite them, because they live in the extension's
own tables.

**What v1 does.** Nothing. Removing the member or changing its output breaks
v1; rotation destroys these hashes, as `docs/platform/security.md` says.

**What v2 should do.** Remove `deriveTokenHash`. An extension that stores a
token issues it as an API key, or hashes it under a secret it declares itself.

**Shipped (ADR 0063).** `ctx.internals.deriveTokenHash` is gone, with the
engine's `hmacAuthSecret` behind it; `secrets` covers `encryptSecret` and
`decryptSecret` only (capability contract 14).

## 11. Identity-provider identifiers reach the audit trail in clear — narrowing, shipped

**What happens.** The `auth/ldap` (retired, ADR 0064) and `auth/saml` sign-in path hands the
engine the identity provider's `subject` (an LDAP DN, a SAML NameID), and
`signInRefused` carries the `identifier` the person typed. Both are written
into `zv_audit_log` as given, and either may be an email or a name. ADR 0060
keeps ids only in the trail (amendment 2026-11-21).

**What v1 does.** Nothing. The fields are part of the frozen contract.

**What v2 should do.** The engine stores a keyed hash of `subject` and
`identifier` (enough to correlate attempts, not to read the value), and the
contract says so.

**Shipped (ADR 0063).** The sign-in audit rows carry `subject_hash` and
`identifier_hash` in place of `subject` and `identifier`: HMAC-SHA256 under the
current auth secret, scoped to the tenant whose trail holds the row
(`idpIdentifierHash` in `lib/extensions/sign-in.ts`). Attempts with one value
correlate within that trail; rotating the secret starts new hashes, so
correlation does not cross a rotation. Rows written before keep the value until
retention removes them (the trail is append-only). `signIn` and `signInRefused`
take the same input.

## 12. `ctx.internals.audit` accepts any metadata — narrowing, shipped

**What happens.** An extension may put any JSON into an audit row's metadata
through `ctx.internals.audit`, personal data included. ADR 0060 keeps ids only
in the trail (amendment 2026-11-21).

**What v1 does.** Logs a warning when the metadata holds a value that is not
an id, a number, a boolean or an enum-like token (to be added in v1, additive).

**What v2 should do.** Refuse such metadata with a problem the extension sees.

**Shipped (ADR 0063).** v1 never gained the warning; v2 refuses directly.
Metadata is a flat object of token keys whose values are ids, numbers,
booleans, enum-like tokens, `null`, or lists of those; anything else rejects
the call with `audit_metadata_refused` (422), naming the keys, and writes no
row. The rule is a heuristic (a single-word name passes as a token). The
engine's own rows through the same writer, sign-in and `asSystem` (whose
`reason` is the extension's free text), are not judged by it. `data/export`
was the one first-party caller refused (its filter expression); it records
`filtered` instead.


## 13. Unbound field ciphertext from the extension surfaces — narrowing, shipped

**What happens.** Field values are sealed to their row since ADR 0059
(amendment 2026-11-21): `enc:v2:` carries a key id, and AES-GCM associated data
names the tenant, collection, field and record, so a copy elsewhere does not
decrypt. Three extension-facing writers name no row and are documented as
producing `enc:v1:`, which binds nothing: `ctx.internals.encryptSecret` (field
keyring), `ctx.internals.maybeEncrypt`, and an inline extension's `ctx.db`
update whose `WHERE` is not a single `id =` (one value for many rows). Both
`encryptSecret` and `maybeEncrypt` also return a value that already carries an
envelope untouched, so ciphertext copied from anywhere passes through them.

**What v1 does.** Keeps all three on `enc:v1:` under the current key of
`FIELD_ENCRYPTION_KEYS`, and keeps the pass-through. `decryptSecret` and
`maybeDecrypt` read `enc:v1:` and refuse `enc:v2:` (they name no row). No
first-party extension calls any of them (checked 2026-11-21, again
2026-11-22); `rotate-keys` rewrites what they wrote into an `encrypted` or
`secret` column as `enc:v2:`, and reseals a whole value they wrote into any
other declared field in its own unbound format under the current key of its
keyring, the mail keyring's `aes256gcm:` included (ADR 0059 step 3).

**What v2 should do.** Remove `maybeEncrypt` / `maybeDecrypt` (the data API
seals and opens field values); make `encryptSecret` / `decryptSecret` take the
row they bind to, or remove them; refuse ciphertext as input; and refuse a
`ctx.db` update that sets an encrypted field without naming one row.

**Shipped.** With entry 20: an extension has no `ctx.internals` and no `ctx.db`, so no such writer is
left. A setting that must be sealed is a `secret` field of a collection the
extension declares, bound to its row like any other.

## 14. `engine.isolation` decides nothing — narrowing, shipped (ADR 0063)

**What happened.** The manifest's `engine.isolation` (`"inline"` / `"worker"`)
chose where an extension's code ran, against RFC extension-model-v3 l.53–55
(the extension never decides where it runs; ADR 0062 F2). ADR 0062 d1 made
every extension a worker, first-party included; inline loading is deleted (step 6).

**What v1 does.** Keeps parsing the field and ignores its value. The CLI's
`extension pack` / `validate` and the registry still read it (auto-injecting
`"worker"` for a community publisher); nothing in the engine does.

**What v2 should do.** Remove `engine.isolation` from the manifest schema, and
the CLI and registry checks of it.

**Shipped (ADR 0063).** The field is gone from `ManifestSchema` and the
generated JSON Schema; the engine still loads a pack that carries it (community
packs from the registry got `"worker"` injected), the key ignored. `extension
pack` neither injects nor clears it, `extension validate` refuses a manifest
that declares it, and the registry stopped enforcing the §2 isolation check and
ignores the field from old CLIs. `--first-party` on pack, validate and publish
is accepted and ignored so existing scripts keep working. Since entry 28 the
engine refuses the key too.

## 15. Six `ctx.internals` tenant facts leave with `analytics/dashboard` — narrowing, shipped (ADR 0065)

**What happened.** `countMembers`, `getDataStats`, `listRoles`, `getPublicSetting`,
`readAuditActivity` and `countAuditActivity` (and the `audit:read` capability that
gated the last) served one caller, `analytics/dashboard` (checked 2026-11-29).
ADR 0065 moves what they computed to `GET /api/tenants/current/overview`, under
the engine's tenant-admin rule.

**What v1 does.** Nothing: removing a member of `ExtensionInternals` narrows v1.

**Shipped (ADR 0065, beta.136).** The members are gone from `ExtensionInternals`
and the engine's bag (same route as entries 3, 4 and 10: no first-party extension
calls them). `audit:read` stays a declarable name that unlocks nothing.
`getUserRoles` and `checkPermission` stay: other code calls them.

## 16. `ctx.internals.introspectSchema` leaves with the unmanaged mode — narrowing, shipped (ADR 0054)

**What happened.** `introspectSchema` registered the tables of a PostgreSQL
schema as unmanaged collections: a registry row with `is_managed = false`
served from a `security_invoker` view over the source table, outside tenancy,
row rules, column guard and masking. One caller, `developer/byod` 2.x. ADR 0054
replaces it with `zveltio adopt`, which copies a database into managed
collections through the public API.

**What v1 does.** Nothing: removing a member of `ExtensionInternals` narrows v1.

**Shipped (ADR 0054 slice 4, beta.140).** `introspectSchema` is gone from
`ExtensionInternals` and the engine's bag, with every `is_managed = false` path;
migration 140 adopts the unmanaged collections an instance still holds into
managed ones, and `zvd_collections` refuses `is_managed = false` from then on.
byod 3.0.0 has no engine code. The `introspection` capability stays: it still
gates `extensionRegistry` and `runQualityScan`.

## 17. A `host.collections` refusal by the database carries its SQLSTATE as `code` — breaking, shipped

**What happened.** ADR 0072 names a database refusal of the data API by its slug
(`409 unique_violation`) and drops the SQLSTATE from the HTTP answer. An action's
`host.collections` write threw the data API's `code`, which for a database
refusal was the SQLSTATE: `content/drafts` and `operations/inventory` catch
`err.code === '23505'`.

**What v1 does.** The data API body keeps a `sqlstate` member the problem
envelope never sends, and `host.collections` throws it as `code`
(`lib/extensions/actions.ts`, `ok`): `23505`, `23503`, `23502`, `23514`,
`22P02`, `42703`, `42501` as before. The thrown error's `errors` are the
ADR 0072 entries (`{ pointer, detail, code }`, `code` the slug).

**v2.** `code` is the slug, as over HTTP; first-party extensions switch on
`unique_violation` (or read `errors[].code`).

**Shipped.** `host.collections` throws the slug, in actions, jobs and routes. The SQLSTATE stays inside the engine.

## 18. `ctx.DDLManager.registerRelation` accepts a foreign `junction_table` — narrowing, shipped

**What happens.** An m2m's links live in an engine junction (`zvd_jnc_*`): the
engine creates it, gives it the source collection's policies (ADR 0079 d5) and
reads, writes and filters it through the data API. `registerRelation` (extension
api v1) still records whatever `junction_table` it is handed, so an extension can
register an m2m whose links sit in a table the engine did not make and cannot
govern.

**What v1 does.** Accepts it, and serves nothing from it: the field is omitted
from every answer, a write naming it is 422 `relation_not_served`, a filter on it
answers as an unknown field (ADR 0079 d1). No first-party extension registers
an m2m (crm dropped its junction in the wave).

**What v2 should do.** Refuse an m2m `junction_table` that is not the engine's,
or drop the parameter: an m2m is declared in a schema file and the engine makes
its junction.

**Shipped.** With entry 20: `ctx.DDLManager` is gone, and an m2m is declared in a schema file.

## 19. `ctx.db` drops an m2m value without saying so — narrowing, shipped

**What happens.** An m2m field has no column; the data API (and
`host.collections`) writes it as the row's link set (ADR 0079 d3). An inline
extension's `ctx.db` writes columns only.

**What v1 does.** Leaves an m2m value out of the write and answers as if the row
were written as sent, with its links unchanged. Refusing the key would narrow a
frozen surface.

**What v2 should do.** Refuse a write that names an m2m field
(`relation_not_served`, with its pointer), and point at `host.collections`,
which writes links under the caller.

**Shipped.** With entry 20: `ctx.db` is gone; `host.collections` writes the links.

## 20. The inline `ctx` surface reaches nothing — narrowing, shipped

**What happens.** Every extension runs as a worker (ADR 0062 d1), and inline
loading is deleted (step 6). A worker's `register()` gets an app and a `ctx`
that refuse every use; its routes, actions and jobs reach the engine through
`host`. So nothing of the v1 inline surface is served: `ctx.db`, `ctx.adminDb`,
`ctx.reqDb(c)` and `ctx.DDLManager` (each a handle that refuses on first use), `ctx.internals`
(the engine no longer builds `asSystem`, `caller`, `withTenantIsolation`,
`writeValidationRule` or `writeValidationRuleGroup` at all), and the module's
`getMigrations()`, `schedules()` and `registerFieldTypes()`, which the loader
never calls (an `engine/migrations/*.sql` directory refuses the load).

**What v1 does.** Keeps every one of them in the SDK types, so an extension
written against v1 still compiles. `defineExtension`'s capability narrowing of
`ctx.internals` and the `CAPABILITY_MEMBERS` table stay as they are.

**What v2 should do.** Drop `ZveltioExtension`'s `register(app, ctx)`,
`getMigrations`, `schedules` and `registerFieldTypes`, the `ExtensionContext`
members above and `ExtensionInternals`, and the capabilities that only gated
them (`tenant:enter`, `db:admin`), leaving the declared model: manifest
`collections`, `actions`, `jobs` and `routes`, reaching data through `host`.

**Shipped.** The SDK's `ZveltioExtension` is `actions`, `jobs` and `routes`. Gone
from `@zveltio/sdk/extension`: `ExtensionContext`, `ExtensionInternals`,
`defineExtension` and the capability types, `permissionGate`, `readMultipart`,
`toJsonb`, and every type only they used; `@zveltio/sdk/ddl`; the mock `ctx`,
`createTestApp` and `withTestDb` of `@zveltio/sdk/testing` (`testHost` stays);
and `zveltio extension types`. The old capability names stay declarable and
unlock nothing. `register`, `name`, `category` and `mountStrategy` stayed as
optional members, because engines up to 3.0.0-beta.154 refuse a module without
`register`; entry 26 removed them.

## 21. A `date` field reads as an instant — breaking, shipped

**What happened.** The first proof extensions built from the public documentation (2026-12-28) wrote `2026-12-01` to a `date` field and
read back `2026-12-01T00:00:00.000Z`, in a mail to a customer. Comparing with `todayIn(host.timezone)` held for `<` and never for `===` or for `<=` on the
same day. `testHost` gave the plain day, so their unit tests passed.

**What v1 did.** `host.collections` and `/api/data` answered what the driver reads, midnight UTC.

**Shipped** (ADR 0104). A `date` field reads as it is written, `YYYY-MM-DD`, everywhere the engine answers a record: the data API, aggregates,
history, events, webhooks, flows and `host.collections`. A `datetime` field stays an instant. Code that takes the first ten characters, or gives the
value to `new Date()`, needs no change.

## 22. `ZveltioExtension.jobs` can never run — narrowing, shipped

**What happens.** Every extension is a worker, and a worker's jobs run in the
job runner from `engine/jobs.js`, which `extension pack` builds from
`engine/jobs.ts` (ADR 0022, ADR 0062). Jobs exported from `engine/index.ts` run
nowhere: with no `engine/jobs.ts` the engine refuses the load, and with one it
ignores them. Four pages of the documentation taught the wrong place, and
`pack` and `validate` passed the extension the enable then refused.

**What v1 does.** The type offers `jobs`, with a comment that says to use it.

**What v2 should do.** Drop it from the type. The job itself (`ExtensionJob`,
`JobHost`) stays as it is.

**Shipped.** `ZveltioExtension` is `actions` and `routes`. `extension pack` and
`extension validate` refuse a manifest that declares jobs beside no
`engine/jobs.ts`, and say what to write. An extension already packed keeps
running: the engine never read the member.

## 23. Manifest keys that nothing reads — narrowing, shipped

**What happens.** `publicRoutes` opened a path at the `/ext/*` gate, but only
declared `routes` are mounted, so it opened nothing. `globalRoutes` and
`globalRoutesDynamic` described `ctx.registerPublicRoute`, gone with entry 20.
`capabilityContract` promised that a wrong version refuses the load, and nothing
checked it: 999 passed. `contributes.stepTypes` and `contributes.collections`
had no reader.

**What v1 does.** Accepts all six.

**What v2 should do.** Remove them. Frozen, a key that does nothing has to be
kept, and one that starts to do something is a breaking change.

**Shipped** (ADR 0108). `extension pack` and `extension validate` refuse a
manifest that has one, and so does the engine: that extension does not load, and
the engine and the other extensions start as usual. The error names the
extension, the key and what to take out. This differs from entry 14, where the
engine loads the package and ignores the key. No first-party manifest had one.

## 24. Permissions that open nothing — narrowing, shipped

**What happens.** `db:admin`, `tenant:enter`, `ddl`, `secrets`, `auth:users`,
`audit:read`, `notifications`, `edge-functions`, `introspection`, `cron` and
`field-types` gated members of the `ctx` that entry 20 removed. `database`,
`settings` and `network` were labels. `net:<host>` was documented as granting a
destination, and no code read it: a job's network is its `egress`. An
administrator was asked to approve names that meant nothing.

**What v1 does.** Accepts them all in `permissions`.

**What v2 should do.** Take only the names that open something: `auth:session`,
`identity:provision`, `data:write`, `data:system`, `files`, `files:expire`,
`mail:send` and `documents`.

**Shipped** (ADR 0108), and refused as in entry 23. `extension validate` now
also refuses a name that never existed, which only the engine did. The list is
`PERMISSIONS` in `@zveltio/sdk/manifest`. No first-party manifest had one of the
removed names.

## 25. A link to a collection that does not exist refuses the enable — narrowing, shipped

**What happened.** An extension's collection file could name a link target that
did not exist: the enable succeeded and the field was missing, and nobody was
told.

**What v1 did.** Enabled the extension without the field.

**Shipped** (3.0.0-beta.157, zveltio #2640). The enable is refused, and the
error names the field and the target.

## 26. Module members that did nothing, and Studio's types in `/extension` — breaking, shipped

**What happened.** `ZveltioExtension` kept `name`, `category`, `mountStrategy`
and `register` as optional members (entry 20), and the engine read none of them.
`@zveltio/sdk/extension` also exported the types of Studio's own registries
(`StudioExtensionAPI`, `StudioRoute`, `StudioFieldType`, `AssetPreviewHandler`,
`SlotContribution`, `FormAlterHook`, `FormAlterAPI`, `FormSchema`, `FormField`),
though no extension code runs in a browser (ADR 0042).

**What v1 did.** Kept them all.

**What v2 should do.** Leave `@zveltio/sdk/extension` with what an extension's
engine code uses.

**Shipped** (ADR 0108). The four members are gone from `ZveltioExtension`, which
is `actions` and `routes`. Of the Studio types, `FormSchema` and `FormField` are in
`@zveltio/sdk/studio`; the others left the SDK with the registries they described
(ADR 0109). A packed bundle that still has the members loads as
before: the engine ignores them, and refuses a `register` that uses what it is
handed.

## 27. Collection files said nothing about a key nobody reads — narrowing, shipped

**What happened.** Writing the samples of v2 showed two gaps. A validation rule
without a `message` passed `extension validate`, and the load then failed on a
database constraint. An unknown key in a rule, a relation, an index or a field
was accepted and did nothing, and in a list entry the next load planned the same
change again.

**What v1 did.** Accepted both.

**What v2 should do.** Refuse them by name, at `validate` and at load.

**Shipped** (zveltio #2654). `message` is required in a `validation` entry. An
unknown key is refused in every list entry, in a validation group's rules, and
in a field of an extension's collection file. No file in the catalogue had one.

## 28. A manifest key that nothing reads, and any unknown key — narrowing, shipped

**What happened.** The engine kept every key it did not know, so `permision`
passed without a word. `contributes.studio`, `client`, `fieldTypes`, `slots`,
`clientComponents`, `studioComponents`, `quotas.migrationsMax`, `runtime` and
`integrity.archiveSha256` were read by nothing. `engine.routes` was read in one
place, to tell whether the files are on disk, and was documented nowhere.

**What v1 did.** Loaded the extension and ignored the key.

**What v2 should do.** Refuse the key, at every level of the manifest.

**Shipped** (ADR 0108, owner 2026-12-31), and refused as in entry 23, with
`engine.isolation` (entry 14). `$schema`, `displayName`, `description`,
`author`, `package`, `studio` and `integrity.sourceSha256` were in use and are
now declared. The keys inside an action's or a job's `input` and in
`peerDependencies` stay free. Every first-party version from before 2026-12-31
has `contributes.studio` and must be updated.
