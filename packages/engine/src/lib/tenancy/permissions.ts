import { createHmac, timingSafeEqual } from 'crypto';
import { Enforcer, Helper, newEnforcerWithClass, newModelFromString } from 'casbin';
import { type RawBuilder, sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { problem } from '../problem.js';
import {
  ACCESS_RULES_CHANGED_EVENT,
  busDeaf,
  getCache,
  POLICY_CHANGED_EVENT,
  realtimeBus,
} from '../runtime/index.js';
import {
  getCurrentDomain,
  getCurrentDomainOrNull,
  getCurrentTenantTrx,
  getResolvedGod,
  onAfterCommit,
  requestTransactionState,
  runWithoutTenantTrx,
} from './tenant-context.js';
import { DEFAULT_TENANT_ID, type RlsIdentity, withEveryTenant } from './tenant-manager.js';
import { withSavepoint } from '../savepoint.js';
import { currentAuthSecret } from '../security/index.js';

// Cache TTLs
const PERMISSION_CACHE_TTL = 60; // seconds

/**
 * The same memo, in process, for a deployment with no Valkey.
 *
 * `checkPermission` is one `enforce()` over every loaded policy, and measured on
 * a 7 208-policy instance that call costs **364 ms** — all of it single-threaded
 * CPU on the request thread. Nothing memoized it: asking twice for the same
 * resource cost the same twice. The Valkey branch below was the only thing
 * standing between that and every authenticated request, so an install without
 * a cache answered a plain 401 in 348 ms and served three requests a second, at
 * any concurrency.
 *
 * Deliberately active ONLY when there is no shared cache. A per-process memo in
 * a multi-instance deployment would answer from an instance that never saw the
 * revocation, and a revoked permission served for a whole TTL is a worse bug
 * than the one being fixed. With no Valkey the engine is single-instance
 * anyway — `realtime-bus` says so in as many words — so in-process invalidation
 * is complete invalidation, and every path that clears the shared cache clears
 * this one first.
 */
export const LOCAL_PERM_MAX = 10_000;
const _localPerm = new Map<string, { value: boolean; expires: number }>();

function localPermGet(key: string): boolean | null {
  const hit = _localPerm.get(key);
  if (!hit) return null;
  if (hit.expires <= Date.now()) {
    _localPerm.delete(key);
    return null;
  }
  return hit.value;
}

function localPermSet(key: string, value: boolean): void {
  // Bounded: a Map that only grows is a leak wearing a cache's clothes. Map
  // preserves insertion order, so the first key is the oldest written.
  if (_localPerm.size >= LOCAL_PERM_MAX) {
    const oldest = _localPerm.keys().next().value;
    if (oldest !== undefined) _localPerm.delete(oldest);
  }
  _localPerm.set(key, { value, expires: Date.now() + PERMISSION_CACHE_TTL * 1000 });
}

/**
 * Drop in-process permission answers — all of them, or one user's.
 *
 * Called from every path that invalidates the shared cache, INCLUDING the ones
 * that used to return early when no cache was configured. That early return is
 * exactly how a memo like this turns into a security bug.
 */
/**
 * Test seam: how many answers the memo is holding.
 *
 * Not part of the contract — it exists because the eviction cap is 10 000 and a
 * test that filled it honestly would need 10 000 uncached `enforce()` calls at
 * ~370 ms each. The bookkeeping is what a test can check cheaply; the cap itself
 * is four lines above and holds by construction.
 */
/**
 * Every `p.obj` the loaded policies actually name.
 *
 * The memo above rescues repeated checks, and a `checkPermission` that is asked
 * the SAME question twice is now free. It does nothing for a caller that varies
 * the question, and that is the shape of the attack: measured on the live
 * engine, hitting `/api/data/<random>` runs at **2 req/s with p50 5,5 s**, while
 * the same path with a fixed name runs at 67 req/s. Every distinct name is a
 * fresh 364 ms `enforce()`.
 *
 * The matcher makes the collapse safe. Object comparison is plain equality —
 *
 *   (r.obj == p.obj || (p.obj == '*' && p.act == '*'))
 *
 * — with no `keyMatch` and no pattern anywhere. So for any resource name that no
 * policy names literally, the only rules that can match are the `'*'` ones, and
 * the answer therefore does not depend on the name at all. All such names share
 * one memo entry per (domain, user, action), and the attack collapses to a
 * single `enforce()` no matter how many names are invented.
 *
 * `enforce()` is still called with the REAL resource — the collapse is in where
 * the answer is filed, never in how it is computed.
 */
const UNKNOWN_RESOURCE = '\u0000unnamed';
let _policyObjects: Set<string> | null = null;

/**
 * Bumped on every clear. An answer is memoized only if no clear happened while
 * it was being computed: the enforcer is read across awaits (role lookups are
 * async), so a revoke applied mid-check — by a bus message from another
 * instance, or a local write — would otherwise be cached AFTER the clear that
 * was meant to drop it, and served for the whole TTL.
 */
let _policyGen = 0;

/**
 * Where this process files its answers in the SHARED cache, and why it has one.
 *
 * Keys carry the instance and its policy generation, so a clear is a bump and
 * nothing more: the old keys are never read again and die by TTL. The shared
 * copy used to be purged with a SCAN on every instance for every change —
 * because a replica that had not heard yet wrote its stale answer back into the
 * shared key after the publisher purged it, and everyone then served it. An
 * instance now only ever reads what its own enforcer computed in its current
 * generation, and every change it applies bumps that generation.
 */
const INSTANCE_ID = crypto.randomUUID().slice(0, 8);
function cacheNamespace(): string {
  return `${INSTANCE_ID}.${_policyGen}`;
}

/** Test seam: the namespace cache keys are written under right now. */
export function __cacheNamespace(): string {
  return cacheNamespace();
}

/**
 * The current policy generation. A decision cached outside this module (the
 * WebSocket subscribe cache) is valid only while this still returns the value
 * read before the decision was computed.
 */
export function permissionGeneration(): number {
  return _policyGen;
}

/** Dropped whenever policies change, so a newly named resource stops collapsing. */
function invalidatePolicyObjectIndex(): void {
  _policyObjects = null;
}

async function policyObjectIndex(): Promise<Set<string>> {
  if (_policyObjects) return _policyObjects;
  const gen = _policyGen;
  const e = await getEnforcer();
  const index = new Set<string>();
  for (const rule of await e.getPolicy()) {
    const obj = rule[2];
    if (typeof obj === 'string') index.add(obj);
  }
  if (gen === _policyGen) _policyObjects = index;
  return index;
}

/**
 * Everything one subject may do in one domain, resolved once.
 *
 * `enforce()` is `some(where p.eft == allow)`, so it stops at the first policy
 * that matches — which is why a user WITH a matching role answers in 8 ms and a
 * user without one takes 364-885 ms: a denial has to read all 7 208 policies to
 * establish that none of them applies. Denials are the expensive case, and
 * denials are the case an attacker picks.
 *
 * Casbin's own `getImplicitPermissionsForUser` cannot be used to precompute this.
 * The `p` rules here carry `dom = '*'` and the matcher honours it —
 * `(p.dom == '*' || r.dom == p.dom)` — but the implicit API filters by exact
 * domain and knows nothing of the custom matcher. Asked for a `tenant_admin`'s
 * permissions it answers **zero**, and a permission set built on that would deny
 * everything. `getImplicitRolesForUser` IS trustworthy: it resolves role chains
 * and honours the domain matcher registered for `g`.
 *
 * So the set is built from the matcher's own terms, and
 * `permission-set-matches-enforce.test.ts` holds it to `enforce()` across the
 * real policy table — the fast path is only allowed to exist while it agrees.
 */
interface EffectivePermissions {
  /** A `('*','*')` rule: everything in this domain, whatever it is called. */
  all: boolean;
  /** `obj\u0000act` pairs. */
  exact: Set<string>;
  /** Objects granted with `act = '*'`. */
  anyAction: Set<string>;
  /** The table could not be read for unloaded roles: never memoized. */
  unread?: unknown;
}

const _effective = new Map<string, { perms: EffectivePermissions; expires: number }>();

/** Answer a check from a resolved set — the matcher, minus the scan. */
function allowedBy(perms: EffectivePermissions, resource: string, action: string): boolean {
  if (perms.all) return true;
  if (perms.anyAction.has(resource)) return true;
  return perms.exact.has(`${resource}\u0000${action}`);
}

async function effectivePermissions(userId: string, domain: string): Promise<EffectivePermissions> {
  const key = `${domain}\u0000${userId}`;
  const hit = _effective.get(key);
  if (hit && hit.expires > Date.now()) return hit.perms;

  const gen = _policyGen;
  const e = await getEnforcer();
  // Role chains and the `'*'` domain grant, resolved by casbin itself.
  const subjects = new Set<string>([userId]);
  for (const role of await e.getImplicitRolesForUser(userId, domain)) subjects.add(role);
  // Plus the rows the table holds and this model has not heard of yet — see
  // `unloadedRoles`. Chains expand from the live model, which already has them.
  let unread: unknown;
  try {
    for (const direct of await unloadedRoles(e, userId, domain)) {
      subjects.add(direct);
      for (const role of await e.getImplicitRolesForUser(direct, domain)) subjects.add(role);
    }
  } catch (err) {
    unread = err ?? new Error('role lookup failed');
  }

  const perms: EffectivePermissions = { all: false, exact: new Set(), anyAction: new Set() };
  for (const rule of await e.getPolicy()) {
    const [ps, pd, po, pa] = rule;
    if (ps === undefined || po === undefined || pa === undefined) continue;
    if (!subjects.has(ps)) continue;
    if (pd !== '*' && pd !== domain) continue;
    if (po === '*') {
      // Only `('*','*')` is a wildcard object in this matcher — `('*', 'read')`
      // matches nothing, and treating it as a grant would invent permissions.
      if (pa === '*') perms.all = true;
      continue;
    }
    if (pa === '*') perms.anyAction.add(po);
    else perms.exact.add(`${po}\u0000${pa}`);
  }

  if (unread !== undefined) return { ...perms, unread };
  if (gen !== _policyGen) return perms;
  if (_effective.size >= LOCAL_PERM_MAX) {
    const oldest = _effective.keys().next().value;
    if (oldest !== undefined) _effective.delete(oldest);
  }
  _effective.set(key, { perms, expires: Date.now() + PERMISSION_CACHE_TTL * 1000 });
  return perms;
}

/**
 * What a principal may do to collections, encoded for the database (R1).
 *
 * The same resolved set `checkPermission` answers from — role chains, the
 * tenant and `*` domains, the column role — so the policies check exactly what
 * the application would. `grants` is `,<resource>:<action>,…` with `:*` for an
 * object granted every action; `all` is the `('*','*')` rule a tenant admin
 * holds. Every resource is included, collection or not: a name that is not a
 * collection is never asked about. A god gets `all`, as `checkPermission`'s
 * god bypass answers yes to everything; `rls_bypass` cannot carry that, since
 * `data:view_all` publishes it too and the policies read it as `read` only.
 *
 * `subject` is a user id, or `public` for an anonymous request: that role's
 * grants in the running tenant.
 */
export async function collectionGrantsFor(
  subject: string,
): Promise<{ all: boolean; grants: string }> {
  // Unguarded: a failed god lookup throws, and the caller refuses the request.
  if (subject !== 'public' && (await lookupGod(subject))) return { all: true, grants: '' };
  return encodeGrants(await effectivePermissions(subject, getCurrentDomain()));
}

/** A resolved set as the collection-permission policies read it (R1). */
function encodeGrants(perms: EffectivePermissions): { all: boolean; grants: string } {
  const parts = [
    ...[...perms.anyAction].map((o) => `${o}:*`),
    ...[...perms.exact].map((k) => k.replace('\u0000', ':')),
  ].filter((p) => !p.includes(','));
  return { all: perms.all, grants: parts.length > 0 ? `,${parts.join(',')},` : '' };
}

/**
 * Test seam: the answer the resolved set gives, without going near `enforce()`.
 *
 * Exported so `permission-set-matches-enforce.test.ts` can hold the two against
 * each other over the real policy table. A fast authorization path that nobody
 * checks against the slow one is how a permission bug ships.
 */
export async function __allowViaSet(
  userId: string,
  domain: string,
  resource: string,
  action: string,
): Promise<boolean> {
  return allowedBy(await effectivePermissions(userId, domain), resource, action);
}

/** Test seam — how many resolved subjects are held. */
export function __effectivePermissionsSize(): number {
  return _effective.size;
}

export function __localPermissionCacheSize(): number {
  return _localPerm.size;
}

/**
 * In-process god flag, and the reason it exists is a connection, not a query.
 *
 * `isGodUser` is called from inside `checkPermission`, which runs on nearly every
 * authenticated request — and it reads `_db`, the POOL, while the request is
 * already holding its tenant transaction. That is a second connection per
 * request. At `c = DB_POOL_MAX` every connection is held by a transaction whose
 * owner is waiting for a second that can never arrive, which is why the instance
 * stops rather than slows at exactly that number. Measured: with DB_POOL_MAX=1 a
 * single `/api/webhooks` request never answers; with 2 it answers in 62 ms.
 *
 * The Valkey cache above already prevented this — for installs that run Valkey.
 * Self-hosted installs mostly do not, and they are the target deployment, so the
 * hot path went to the database every time.
 *
 * TTL is deliberately much shorter than the 300 s remote one: `invalidateGodCache`
 * DELs a shared key for every instance at once, while this map can only be
 * cleared on the instance that ran the change. Five seconds bounds how long a
 * demoted god keeps power on a sibling instance; the remote cache keeps its own
 * five minutes because DEL reaches it.
 */
const LOCAL_GOD_TTL_MS = 5_000;
const _localGod = new Map<string, { value: boolean; at: number }>();

/**
 * `g` rows of users whose `member` row the live model does not hold, read from
 * the table.
 *
 * A user created on another replica (or written while the bus was down) has
 * rows in `zvd_permissions` before this model hears of them — and a role given
 * here afterwards puts *a* row in this model, not the `member` row it missed,
 * so holding any row proves nothing. Roles are also
 * restrictions — a row rule keyed on `member` hides rows FROM members — so
 * "no rows yet" answered as "no roles" would serve what the rule hides. Five
 * seconds, like the god flag: every write and every applied bus change clears
 * it, and a pool read per request is what the memo exists to avoid.
 */
const _unloaded = new Map<string, { rows: Array<[string, string | null]>; at: number }>();

/** Test seam — how many god flags are held in process. */
export function __localGodCacheSize(): number {
  return _localGod.size;
}

export function clearLocalPermissionCache(userId?: string): void {
  _policyGen++;
  if (!userId) {
    _localPerm.clear();
    _effective.clear();
    _localGod.clear();
    _unloaded.clear();
    invalidatePolicyObjectIndex();
    return;
  }
  _localGod.delete(userId);
  _unloaded.delete(userId);
  // Key shape: `perm:${namespace}:${domain}:${userId}:${resource}:${action}`
  const needle = `:${userId}:`;
  for (const key of _localPerm.keys()) {
    if (key.includes(needle)) _localPerm.delete(key);
  }
  for (const key of _effective.keys()) {
    if (key.endsWith(`\u0000${userId}`)) _effective.delete(key);
  }
}
const ROLE_CACHE_TTL = 300; // seconds
const GOD_CACHE_TTL = 300; // seconds

// RBAC with domains (tenants). `dom` is the tenant id, or '*' for a policy/grant
// that applies in EVERY tenant (how all pre-existing global policies are migrated
// — see migration 008 — so authorization is unchanged until per-tenant policies
// are added). A `g` domain-matching function (initPermissions) makes '*' wildcard.
//
// Deny by default: what is not explicitly permitted is forbidden.
//
// `*` on the OBJECT is honoured only when the grant is TOTAL — when the action is
// `*` as well. Read the two aloud and the difference is obvious. "May do anything
// here" is a role: an owner, a tenant administrator, and it keeps working exactly
// as before. "May read anything" is not a decision anyone made about any
// particular resource; it is the absence of one, and it now grants nothing.
//
// That second form is how `tenant_member` was seeded, and it made every
// `permissionGate(ctx, '<resource>')` in twenty-three extensions inert — the
// wildcard answered yes before the resource name was ever considered. An audit
// drove it end to end: an ordinary member read a colleague's national ID, IBAN,
// salary and home address, and could edit them. The negative control was DELETE,
// which `tenant_member` does not hold and which correctly returned 403 — the
// guard did run, and could refuse. Only the policy's width decided the answer.
//
// The seeded partial wildcards are expanded into explicit per-resource rows by
// migration 034, and new resources get theirs from `materializeDefaultGrants`, so
// an upgrade changes who can reach what only where nobody had decided it.
// Afterwards every answer this enforcer gives traces to a row an operator can
// read, revoke, and audit — which a wildcard never was.
const CASBIN_MODEL = `
[request_definition]
r = sub, dom, obj, act

[policy_definition]
p = sub, dom, obj, act

[role_definition]
g = _, _, _

[policy_effect]
e = some(where (p.eft == allow))

[matchers]
m = g(r.sub, p.sub, r.dom) && (p.dom == '*' || r.dom == p.dom) && (r.obj == p.obj || (p.obj == '*' && p.act == '*')) && (r.act == p.act || p.act == '*')
`;

let _db: Database;
let _enforcer: Enforcer | null = null;

class KyselyCasbinAdapter {
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  async loadPolicy(model: any): Promise<void> {
    // No cache clear here: this only ever loads an enforcer nobody reads yet
    // (`buildEnforcer`), and the swap that installs it clears after itself.
    const policies = await sql<{
      ptype: string;
      v0: string | null;
      v1: string | null;
      v2: string | null;
      v3: string | null;
      v4: string | null;
      v5: string | null;
    }>`
      SELECT ptype, v0, v1, v2, v3, v4, v5
      FROM zvd_permissions
    `.execute(_db);

    for (const line of policies.rows) {
      const tokens = [line.ptype, line.v0, line.v1, line.v2, line.v3, line.v4, line.v5].filter(
        (v): v is string => v !== null,
      );
      // Helper.loadPolicyLine is the canonical adapter load path. The previous
      // `model.addPolicy(tokens)` called Model.addPolicy(sec, key, rule) with a
      // single array — it returned false and loaded NOTHING, so every policy in
      // zvd_permissions was silently ignored at boot and runtime grants only
      // lived until the next restart (deny-by-default afterwards).
      Helper.loadPolicyLine(tokens.join(', '), model);
    }
  }

  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  async savePolicy(model: any): Promise<boolean> {
    // Wrap TRUNCATE + INSERT in a single transaction so there's never a
    // window where zvd_permissions is empty. A crash in the middle would
    // otherwise wipe every Casbin policy and lock out all non-god users.
    // TRUNCATE is transactional in PostgreSQL and rolls back on failure.
    // Collect BOTH policy sections. The previous `model.getPolicy()` called
    // Model.getPolicy(sec, key) with no arguments — it returned nothing, so
    // savePolicy would TRUNCATE the table and re-insert zero rows, wiping every
    // policy AND role grant (the old loop also never read the 'g' section).
    const lines: string[][] = [];
    for (const section of ['p', 'g'] as const) {
      const astMap = model.model.get(section);
      if (!astMap) continue;
      for (const [ptype, ast] of astMap) {
        for (const rule of ast.policy) {
          lines.push([ptype, ...rule]);
        }
      }
    }
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    await (_db as any).transaction().execute(async (trx: Database) => {
      await sql`TRUNCATE TABLE zvd_permissions`.execute(trx);
      for (const [ptype, ...values] of lines) {
        await sql`
          INSERT INTO zvd_permissions (ptype, v0, v1, v2, v3, v4, v5)
          VALUES (${ptype}, ${values[0] ?? null}, ${values[1] ?? null}, ${values[2] ?? null},
                  ${values[3] ?? null}, ${values[4] ?? null}, ${values[5] ?? null})
        `.execute(trx);
      }
    });
    return true;
  }

  /** Resolves whether the table changed. */
  async addPolicy(_sec: string, ptype: string, rule: string[]): Promise<boolean> {
    // Every policy write reaches the database through this adapter, whichever
    // route or boot task called it — so this is the one place where dropping the
    // memo and the object index catches all of them.
    clearLocalPermissionCache();
    invalidatePolicyObjectIndex();
    // A row the table already holds is held, not an error: the `member` row a
    // trigger wrote with the account (migration 059), or one another replica
    // wrote before this model heard of it. `TableEnforcer` asks this also when
    // its model already holds the rule, since the table may not.
    // Granting a revoked default again takes back the revocation, in the same
    // statement (see `deleteRecordingRevokes`).
    const restore =
      ptype === 'p' && rule[1] === '*'
        ? sql`WITH restored AS (DELETE FROM zv_default_grant_revocations
                WHERE role = ${rule[0] ?? null} AND resource = ${rule[2] ?? null}
                  AND action = ${rule[3] ?? null}) `
        : sql``;
    const { rows } = await trackPolicyWrite(() =>
      sql`
        ${restore}INSERT INTO zvd_permissions (ptype, v0, v1, v2, v3, v4, v5)
        VALUES (${ptype}, ${rule[0] ?? null}, ${rule[1] ?? null}, ${rule[2] ?? null},
                ${rule[3] ?? null}, ${rule[4] ?? null}, ${rule[5] ?? null})
        ON CONFLICT DO NOTHING
        RETURNING 1
      `.execute(_db),
    );
    return rows.length > 0;
  }

  /** Resolves whether the table changed. */
  async removePolicy(_sec: string, ptype: string, rule: string[]): Promise<boolean> {
    clearLocalPermissionCache();
    invalidatePolicyObjectIndex();
    // An absent column is matched with IS NULL, not `= NULL`.
    //
    // This used to compare v0..v3 unconditionally, which is right for a `p`
    // rule (sub, dom, obj, act — four values) and wrong for every `g` rule,
    // which carries three. The fourth comparison became `v3 = NULL`, and in SQL
    // that is never true, so the DELETE removed nothing at all.
    //
    // Casbin removes the rule from the in-memory model either way, so
    // revocation LOOKED like it worked and kept working until the next policy
    // load. Measured against the real table:
    //
    //   granted owner        → table: tenant_owner
    //   demoted to member    → table: tenant_member, tenant_owner
    //     in memory now: owner=false member=true
    //   after a restart      → owner=true  member=true
    //
    // Three routes revoke this way: removing a member from a tenant, changing a
    // member's role (which deletes every prior grant before adding the new one),
    // and removing a role-inheritance edge. The effect rule is `some(allow)`, so
    // once the old row comes back the widest grant wins and the demotion is
    // undone.
    const conditions = [sql`ptype = ${ptype}`];
    for (let i = 0; i < 6; i++) {
      const column = sql.ref(`v${i}`);
      const value = rule[i];
      conditions.push(value === undefined ? sql`${column} IS NULL` : sql`${column} = ${value}`);
    }
    return (await trackPolicyWrite(() => deleteRecordingRevokes(conditions))) > 0;
  }

  async removeFilteredPolicy(
    _sec: string,
    ptype: string,
    fieldIndex: number,
    ...fieldValues: (string | undefined)[]
  ): Promise<void> {
    clearLocalPermissionCache();
    invalidatePolicyObjectIndex();
    // `fieldIndex` says which column the first value belongs to.
    //
    // It used to be ignored — the parameter was even named `_fieldIndex` — and
    // the values were pinned to v0, v1, v2, v3 whatever the caller meant. Casbin
    // uses this to ask questions like "every `g` rule whose SECOND column is this
    // role", which is how a role is taken away from everyone holding it. Asked
    // that way, this deleted `WHERE v0 = <role>` instead, which normally matches
    // nothing.
    //
    // The model updates either way, so the removal looked like it worked.
    // Measured, `removeFilteredGroupingPolicy(1, role)` on a live table:
    //
    //   before                      table: user→role   memory: ["role"]
    //   after                       table: user→role   memory: []
    //
    // Same shape as the `= NULL` comparison in `removePolicy`: right in memory,
    // untouched in the database, and back after the next policy load.
    //
    // An empty string is casbin's "any value in this column", so it is skipped
    // exactly like an absent one.
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const conditions: any[] = [sql`ptype = ${ptype}`];
    fieldValues.forEach((value, offset) => {
      const column = fieldIndex + offset;
      if (value === undefined || value === '' || column < 0 || column > 5) return;
      conditions.push(sql`${sql.ref(`v${column}`)} = ${value}`);
    });

    await trackPolicyWrite(() => deleteRecordingRevokes(conditions));
  }
}

/**
 * Delete the rules matching `conditions`, recording each default grant among
 * them in `zv_default_grant_revocations` so `materializeDefaultGrants` does not
 * write it back on the next boot or extension load. One statement, so the
 * revocation commits exactly when the delete does. Resolves how many rules went.
 *
 * Every adapter delete is an operator's: the routes, the Studio matrix's bulk
 * save, a schema apply. Engine cleanup (collection drop, tenant teardown) deletes
 * with its own SQL and tells the models through `forgetDeletedPolicies`, which
 * never reaches the adapter — and a tenant's rules are in its domain, never `*`.
 */
async function deleteRecordingRevokes(conditions: RawBuilder<unknown>[]): Promise<number> {
  const defaults = [...DEFAULT_ROLE_GRANTS, ...EXTENSION_RESOURCE_GRANTS].flatMap(
    ({ role, actions }) => actions.map((action) => sql`(${role}, ${action})`),
  );
  const sensitive = listSensitiveResources();
  const { rows } = await sql<{ n: number }>`
    WITH gone AS (
      DELETE FROM zvd_permissions WHERE ${sql.join(conditions, sql` AND `)}
      RETURNING ptype, v0, v1, v2, v3
    ), recorded AS (
      INSERT INTO zv_default_grant_revocations (role, resource, action)
      SELECT v0, v2, v3 FROM gone
       WHERE ptype = 'p' AND v1 = '*' AND v2 IS NOT NULL
         AND (v0, v3) IN (${sql.join(defaults)})
         ${sensitive.length > 0 ? sql`AND v2 NOT IN (${sql.join(sensitive)})` : sql``}
      ON CONFLICT DO NOTHING
    )
    SELECT count(*)::int AS n FROM gone
  `.execute(_db);
  return Number(rows[0]?.n ?? 0);
}

/**
 * Revoke the default grant (role, '*', resource, action) as DELETE
 * /api/permissions/policies does, and keep the revocation even where this
 * instance holds no such rule (a schema apply's collection whose defaults are
 * not written yet), where the adapter's delete removes nothing and so records
 * nothing. The resource must exist: the database refuses a revocation on
 * anything else (migration 116), so an extension is installed before a schema
 * apply revokes on its collections (ADR 0002). Recorded first, so a
 * `materializeDefaultGrants` running in between skips the triple instead of
 * writing it back after the delete.
 */
export async function revokeDefaultGrant(
  role: string,
  resource: string,
  action: string,
): Promise<void> {
  if (!isDefaultGrant(role, resource, action)) {
    throw new Error(`${role} ${resource} ${action} is not a default grant`);
  }
  await sql`INSERT INTO zv_default_grant_revocations (role, resource, action)
            VALUES (${role}, ${resource}, ${action}) ON CONFLICT DO NOTHING`.execute(_db);
  await (await getEnforcer()).removePolicy(role, '*', resource, action);
}

/**
 * An enforcer whose single-rule writes reach the table even when its model
 * already agrees with them.
 *
 * Casbin's `addPolicyInternal`/`removePolicyInternal` — under `addPolicy`,
 * `removePolicy`, `addRoleForUser`, `deleteRoleForUser` and every other
 * single-rule write — return false WITHOUT calling the adapter when the model
 * already holds (or already lacks) the rule. A model behind the table (another
 * replica's change not yet heard over the bus) then dropped the operator's write:
 * a re-grant left the other replica's revoke standing, a revoke left the row
 * granted and recorded no revocation, and the next reconcile loaded the table
 * back over both (`casbin-stale-model-write.test.ts`).
 *
 * The model is unchanged here, so there is nothing to apply in memory; when the
 * table did change, the other replicas hear of it like any other write.
 */
class TableEnforcer extends Enforcer {
  /** Always `buildEnforcer`'s adapter, whose writes report whether the table changed. */
  private get table(): KyselyCasbinAdapter {
    return this.adapter as unknown as KyselyCasbinAdapter;
  }

  protected override async addPolicyInternal(
    sec: string,
    ptype: string,
    rule: string[],
    useWatcher: boolean,
  ): Promise<boolean> {
    if (!this.model.hasPolicy(sec, ptype, rule)) {
      return super.addPolicyInternal(sec, ptype, rule, useWatcher);
    }
    const changed = await this.table.addPolicy(sec, ptype, rule);
    if (changed && useWatcher && this.autoNotifyWatcher) {
      await this.watcherEx?.updateForAddPolicy(sec, ptype, ...rule);
    }
    return changed;
  }

  protected override async removePolicyInternal(
    sec: string,
    ptype: string,
    rule: string[],
    useWatcher: boolean,
  ): Promise<boolean> {
    if (this.model.hasPolicy(sec, ptype, rule)) {
      return super.removePolicyInternal(sec, ptype, rule, useWatcher);
    }
    const changed = await this.table.removePolicy(sec, ptype, rule);
    if (changed && useWatcher && this.autoNotifyWatcher) {
      await this.watcherEx?.updateForRemovePolicy(sec, ptype, ...rule);
    }
    return changed;
  }
}

/**
 * A complete enforcer loaded from the table — built off to the side, never by
 * reloading the live one (see `casbin-reload-window.test.ts`).
 */
async function buildEnforcer(): Promise<Enforcer> {
  const e = await newEnforcerWithClass(
    TableEnforcer,
    newModelFromString(CASBIN_MODEL),
    new KyselyCasbinAdapter(),
  );
  // Make '*' a wildcard domain in role grants (g): a grant `(user, role, '*')`
  // then applies in every tenant. Validated against casbin 5.x.
  await e.addNamedDomainMatchingFunc('g', (r: string, p: string) => p === '*' || r === p);
  // Every enforcer write (admin routes, role grants, tenant membership) tells
  // the other instances — see `publishPolicyChange`.
  e.setWatcherEx(policyWatcherFor(e));
  return e;
}

export async function initPermissions(db: Database): Promise<void> {
  _db = db;
  // Read before the load, so a write landing in between makes the next
  // reconcile rebuild rather than trust a state that never held it.
  const fingerprint = await policyFingerprint();
  _enforcer = await buildEnforcer();
  _appliedFingerprint = fingerprint;
  clearLocalPermissionCache();

  // HMAC signing for the permission & god-role caches is keyed on the current auth secret
  // (BETTER_AUTH_SECRETS, else BETTER_AUTH_SECRET).
  // An empty/missing secret makes the HMAC trivially forgeable — an attacker who can write
  // to Redis could craft a valid signed value and escalate privileges.
  // Fail-closed: throw at startup rather than running insecurely.
  if (!currentAuthSecret()) {
    throw new Error(
      '[permissions] FATAL: BETTER_AUTH_SECRET env var is not set. ' +
        'Permission cache HMAC signatures would use an empty secret, making privilege escalation trivial. ' +
        'Set BETTER_AUTH_SECRET to a strong random value before starting the engine.',
    );
  }
}

/**
 * The Casbin objects the engine itself asks about that are not collections:
 * `admin` (`requireInstanceAdmin`, `isTenantAdmin`, every extension's
 * `checkPermission(uid, 'admin', '*')`) and `data` (`view_all`,
 * `view_all_columns`). Collections share the object column with them, so no
 * collection takes one of these names (`DDLManager.reservedName`); migration
 * 116 admits rules on them, `*` and `$edge` beside collections and `$ext:<name>`.
 * `engine-casbin-objects.test.ts` holds this to the literals the engine's
 * `checkPermission` calls name.
 */
export const ENGINE_CASBIN_OBJECTS: readonly string[] = ['admin', 'data'];

/**
 * Resources that do not receive a default grant when they come into existence.
 *
 * Under deny-by-default (see the matcher) every resource starts closed, and
 * `materializeDefaultGrants` opens the ordinary business ones for the standard
 * roles so that installing an extension or creating a collection does not
 * require an administrator to go and click something before anyone can work.
 * Withheld resources are excluded from that convenience: they stay closed until
 * a role is granted them explicitly, by name.
 *
 * The engine names no business data itself (owner, 2026-10-29: the hard-coded
 * list of 2026-08-07 is gone). Only the extension knows it stores salaries or
 * medical records, so it declares them: `defaultGrants: false` on a declared
 * collection (ADR 0012), or v1 `sensitiveResources` until the extension wave.
 */
/**
 * Each extension's `manifest.sensitiveResources`, by extension. They follow its
 * data: registered for every extension with a registry row, installed or soft
 * uninstalled (its tables stay), and forgotten when the row goes with a purge
 * (`forgetSensitiveResources`).
 */
const EXTENSION_SENSITIVE = new Map<string, ReadonlySet<string>>();

/**
 * `extension`'s sensitive resources. Replaces what it registered before, so a
 * version that drops a name drops it — for the loaded version, under its lock.
 * `merge` only adds: for a read of its manifest that may race a load of another
 * version, which must never take a name away.
 */
export function registerSensitiveResources(
  extension: string,
  resources: readonly string[],
  opts: { merge?: boolean } = {},
): void {
  const names = new Set(opts.merge ? EXTENSION_SENSITIVE.get(extension) : []);
  for (const r of resources) {
    const name = r.trim();
    if (name) names.add(name);
  }
  EXTENSION_SENSITIVE.set(extension, names);
}

/** `extension` and its data are gone (purged): its names are ordinary again, unless another declares them. */
export function forgetSensitiveResources(extension: string): void {
  EXTENSION_SENSITIVE.delete(extension);
}

/**
 * The collections whose extension's file says `defaultGrants: false` (ADR 0012),
 * and the virtual ones, as `zvd_collections` read them last (`loadWithheldCollections`).
 */
let WITHHELD_COLLECTIONS = new Set<string>();

export function setWithheldCollections(names: Iterable<string>): void {
  WITHHELD_COLLECTIONS = new Set(names);
}

/** Test seam + introspection for the settings UI. */
export function listSensitiveResources(): string[] {
  const all = new Set(WITHHELD_COLLECTIONS);
  for (const names of EXTENSION_SENSITIVE.values()) for (const n of names) all.add(n);
  return [...all].sort();
}

/** Whether a resource is withheld from default grants. */
export function isSensitiveResource(name: string): boolean {
  if (WITHHELD_COLLECTIONS.has(name)) return true;
  for (const names of EXTENSION_SENSITIVE.values()) if (names.has(name)) return true;
  return false;
}

/**
 * What the seeded partial wildcards granted, written out.
 *
 * Deliberately identical to migration 009's intent — this is a change in how the
 * rule is expressed, not in who may do what. Owners and tenant admins are absent
 * because their grant is total (`'*', '*', '*'`) and still matches everything;
 * they are roles, not resource lists.
 */
export const DEFAULT_ROLE_GRANTS: ReadonlyArray<{ role: string; actions: readonly string[] }> = [
  { role: 'tenant_member', actions: ['read', 'create', 'update'] },
  { role: 'tenant_viewer', actions: ['read'] },
];

/**
 * What a resource an extension declares gets on top of `DEFAULT_ROLE_GRANTS`:
 * `execute`, the action an extension action's `permission` asks for unless its
 * manifest names another. Without it every action was administrator-only out of
 * the box. A collection gets it only when an installed extension's action is
 * gated on it (extension model v3) — no data handler asks `execute` — and viewers never do.
 */
export const EXTENSION_RESOURCE_GRANTS: ReadonlyArray<{
  role: string;
  actions: readonly string[];
}> = [{ role: 'tenant_member', actions: ['execute'] }];

/**
 * A grant the engine gives by itself: `materializeDefaultGrants` writes it for
 * every resource that is not sensitive, when the resource is created and again
 * on every boot — unless an operator revoked it (`zv_default_grant_revocations`).
 */
export function isDefaultGrant(role: string, resource: string, action: string): boolean {
  // ponytail: `execute` counts as default on any resource, collections included —
  // only extension resources and action-gated collections get it, but this cannot
  // tell them apart; on any other collection it does nothing (no data handler asks it).
  return (
    !isSensitiveResource(resource) &&
    [...DEFAULT_ROLE_GRANTS, ...EXTENSION_RESOURCE_GRANTS].some(
      (d) => d.role === role && d.actions.includes(action),
    )
  );
}

/** A role some default grant goes to; a schema plan never creates or removes one. */
export function isDefaultGrantRole(role: string): boolean {
  return [...DEFAULT_ROLE_GRANTS, ...EXTENSION_RESOURCE_GRANTS].some((d) => d.role === role);
}

export async function getEnforcer(): Promise<Enforcer> {
  if (!_enforcer) throw new Error('Permissions not initialized. Call initPermissions() first.');
  return _enforcer;
}

/**
 * HMAC helpers shared by god-role cache and permission result cache.
 * Both caches sign their values with HMAC-SHA256 (keyed on `currentAuthSecret`)
 * to prevent privilege escalation via direct Redis key manipulation.
 */
function _permHmac(key: string, value: '1' | '0'): string {
  const secret = currentAuthSecret();
  if (!secret)
    throw new Error(
      '[permissions] BETTER_AUTH_SECRET is not set — cannot sign permission cache entry',
    );
  return createHmac('sha256', secret).update(`perm:${key}:${value}`).digest('hex');
}

function _encodePermCache(key: string, allowed: boolean): string {
  const value = allowed ? '1' : '0';
  return `${value}:${_permHmac(key, value)}`;
}

/** Returns `true/false` if HMAC valid, `null` if tampered. */
function _decodePermCache(key: string, raw: string): boolean | null {
  const sep = raw.indexOf(':');
  if (sep === -1) return null;
  const value = raw.slice(0, sep);
  const storedHmac = raw.slice(sep + 1);
  if (value !== '1' && value !== '0') return null;
  try {
    const expected = Buffer.from(_permHmac(key, value as '1' | '0'), 'hex');
    const stored = Buffer.from(storedHmac, 'hex');
    if (stored.length !== expected.length) return null;
    if (!timingSafeEqual(stored, expected)) return null;
  } catch {
    return null;
  }
  return value === '1';
}

/**
 * HMAC helpers for the god-role cache.
 *
 * Threat model: an attacker who can write arbitrary keys into Valkey could
 * set `god:{userId}` to `'1'` and bypass all authorization.  Signing the
 * cached value with HMAC-SHA256 (keyed on `currentAuthSecret`) makes the
 * value unforgeable without knowledge of the application secret.
 *
 * Format stored in cache: `${value}:${hmac}` e.g. `1:a3f9...`
 * If HMAC verification fails, we return `null` → DB fallback (fail-closed).
 */
function _godHmac(userId: string, value: '1' | '0'): string {
  const secret = currentAuthSecret();
  if (!secret)
    throw new Error(
      '[permissions] BETTER_AUTH_SECRET is not set — cannot sign god-role cache entry',
    );
  return createHmac('sha256', secret).update(`god:${userId}:${value}`).digest('hex');
}

function _encodeGodCache(userId: string, isGod: boolean): string {
  const value = isGod ? '1' : '0';
  return `${value}:${_godHmac(userId, value)}`;
}

/** Returns `true/false` if HMAC is valid, `null` if tampered / invalid format. */
function _decodeGodCache(userId: string, raw: string): boolean | null {
  const sep = raw.indexOf(':');
  if (sep === -1) return null;
  const value = raw.slice(0, sep);
  const storedHmac = raw.slice(sep + 1);
  if (value !== '1' && value !== '0') return null;
  try {
    const expected = Buffer.from(_godHmac(userId, value as '1' | '0'), 'hex');
    const stored = Buffer.from(storedHmac, 'hex');
    if (stored.length !== expected.length) return null;
    if (!timingSafeEqual(stored, expected)) return null;
  } catch {
    return null;
  }
  return value === '1';
}

/**
 * Checks if a user has the "god" role — directly from DB, independent of Casbin.
 * Cached for performance. Fail-closed: returns false if DB is unavailable.
 * Cache values are HMAC-signed to prevent Valkey-injection privilege escalation.
 */
/**
 * The role to evaluate this request as — read from the database, not the
 * session.
 *
 * `session.user.role` is always undefined: `role` is not declared in
 * better-auth's `additionalFields`. `lib/data/auth.ts` already says the field
 * is unreliable and routes authorization through `checkPermission()` for that
 * reason — but every column-permission and expand call site kept reading it,
 * falling back to `'public'`. So a rule written for a NAMED role matched
 * nobody (the column it should have hidden stayed visible), while an
 * administrator missed getColumnAccess's admin short-circuit and could be
 * blinded by a `public` rule. Both directions wrong, from one undefined field.
 *
 * An explicitly-set role wins: the API-key pseudo-user carries `role:
 * 'api_key'`, which is constructed rather than read from a session and must not
 * be overwritten by a lookup that would find nothing.
 *
 * ONE role, for the consumers keyed on one (column permissions, a `user_role`
 * row-rule source): `god` (the instance attribute in
 * `"user".role`, never a Casbin role) > `member` (a Casbin `g <user> member *`
 * row) > `public`. `member` outranks every other role on purpose: column rules
 * are restrictions keyed by role, and a member who also holds `editor` read as
 * `editor` would escape every `member` column rule. Role-set consumers (row
 * rules, grants) see the whole Casbin set via `getUserRoles`. When the database
 * cannot answer, it THROWS.
 *
 * It used to answer `'public'` as "the least-privileged role", but there is no
 * such role here: column rules and row rules are restrictions keyed BY role, so
 * a rule written for `member` hides a column from members and from nobody
 * else. A member read as `public` escaped every `member` rule — the fallback
 * opened exactly what it was meant to close. `isGodUser` can fail to `false`
 * because god is a grant; a role is not, so a caller that cannot learn it
 * must refuse, the way the REST data path already does on any lookup error.
 */
export async function resolveUserRole(user: { id?: string; role?: string }): Promise<string> {
  if (user.role) return user.role;
  const userId = user.id;
  if (!userId || userId === ANONYMOUS_SUBJECT || userId.startsWith('apikey:')) return 'public';
  if (await lookupGod(userId)) return 'god';
  const e = await getEnforcer();
  const domain = getCurrentDomain();
  const held = new Set(await e.getImplicitRolesForUser(userId, domain));
  for (const direct of await unloadedRoles(e, userId, domain)) {
    held.add(direct);
    for (const role of await e.getImplicitRolesForUser(direct, domain)) held.add(role);
  }
  return held.has(MEMBER_ROLE) ? MEMBER_ROLE : 'public';
}

/**
 * The anonymous caller's Casbin subject: the tenant's `public` role itself, so
 * its grants are exactly what an operator gave that role (R1, ADR 0017).
 */
export const ANONYMOUS_SUBJECT = 'public';

/**
 * The anonymous visitor as the database policies read it: no user, but an actor
 * all the same, the running tenant's `public` role and that role's grants (R1).
 * Published by the tenant middleware for a request without a session, and by a
 * public route's read for a visitor who has one (ADR 0020).
 */
export async function publicRlsIdentity(): Promise<RlsIdentity> {
  const collections = await collectionGrantsFor(ANONYMOUS_SUBJECT);
  return {
    userId: '',
    email: '',
    role: ANONYMOUS_SUBJECT,
    roles: [ANONYMOUS_SUBJECT],
    bypass: false,
    collectionGrants: collections.grants,
    collectionAll: collections.all,
    anonymous: true,
  };
}

/**
 * The principal a flow, a webhook or a data trigger runs as (ADR 0004): an
 * account holding `role` in the running tenant and the baseline `member` every
 * account holds — no wider than anyone its author could hand the role to, and
 * no user. So a row rule's `user_id` and `user_email` own nothing for it (as for
 * an authorless job, ADR 0028), its column role is `member` as `resolveUserRole`
 * answers for such an account, and its grants, bypass and column exemption are
 * the two roles' (and what they inherit). `identity` is what the database reads
 * (`withTenantIsolation`, `asIdentityOn`); `allows` the same set in the engine.
 *
 * Asked inside `runWithDomain(<the flow's tenant>)`. A role table that cannot be
 * read throws: a principal missing a grant is not one missing a restriction.
 */
export async function rolePrincipal(role: string): Promise<{
  identity: RlsIdentity;
  allows: (resource: string, action: string) => boolean;
}> {
  const domain = getCurrentDomain();
  const subject = roleSubject(role);
  const perms = await effectivePermissions(subject, domain);
  if (perms.unread !== undefined) throw perms.unread;
  const roles = await unloadedRoles(await getEnforcer(), subject, domain);
  const allows = (resource: string, action: string) => allowedBy(perms, resource, action);
  const { all, grants } = encodeGrants(perms);
  return {
    allows,
    identity: {
      userId: '',
      email: '',
      role: MEMBER_ROLE,
      roles,
      bypass: allows('data', 'view_all'),
      columnsAll: allows('data', 'view_all_columns'),
      collectionGrants: grants,
      collectionAll: all,
      anonymous: true,
    },
  };
}

export type RolePrincipal = Awaited<ReturnType<typeof rolePrincipal>>;

/**
 * The role a flow or webhook saved without one runs as, and the one migration
 * 117 gave the existing rows: the tenant's member role (ADR 0004). The saver
 * must hold it like any other.
 */
export const DEFAULT_RUN_AS_ROLE = 'tenant_member';

/**
 * Whether `userId` may save a flow or webhook to run as `role` in the running
 * tenant (ADR 0004), or call an SQL function that asks for it (`routes/rpc.ts`):
 * a role it holds, directly or through a role it holds.
 *
 * A tenant admin (a god included) may pick any role: they can assign
 * themselves any role in the tenant anyway, so asking them to hold it first
 * protects nothing, and on a fresh install it left nobody able to save a flow
 * or a webhook at all (owner, 2026-11-10). The run still reads as the chosen
 * role, never as the admin.
 */
export async function holdsRole(userId: string, role: string): Promise<boolean> {
  if (await isTenantAdmin(userId)) return true;
  const domain = getCurrentDomain();
  const e = await getEnforcer();
  const held = new Set(await getUserRoles(userId));
  for (const r of [...held]) {
    for (const inherited of await e.getImplicitRolesForUser(r, domain)) held.add(inherited);
  }
  return held.has(role);
}

/** The baseline Casbin role every account is given (`g <user> member *`). */
export const MEMBER_ROLE = 'member';

/**
 * Grant the baseline role. Every path that creates an account calls it.
 *
 * A no-op in a process with no live model (`create-god`, `migrate`): the row
 * itself is written by the trigger on "user" (migration 059), and an enforcer
 * built later loads it from the table. Only loading it into a model that exists
 * can fail, and that failure still reaches the caller.
 */
export async function grantMemberRole(userId: string): Promise<void> {
  if (!_enforcer) return;
  await _enforcer.addRoleForUser(userId, MEMBER_ROLE, '*');
}

/** Whether a `g` rule is the baseline grant — not power anyone chose to give. */
export function isMemberBaseline(rule: string[]): boolean {
  return rule[1] === MEMBER_ROLE && rule[2] === '*';
}

/**
 * The roles `userId` holds in `domain` per `zvd_permissions`, when the live
 * model does not hold their `member` row (see `_unloaded`); `[]` otherwise —
 * the model answers then. Gods hold none, so theirs is read too, memoized.
 * Throws when the table cannot be read.
 *
 * Inside a request transaction the miss is read ON it: a pool read there was a
 * second connection, and the target of an admin or identity call is nobody the
 * prefetch could warm. Under a savepoint, so a failed read throws without
 * aborting the caller's transaction; and not memoized, since it can see that
 * transaction's uncommitted rows. `zvd_permissions` has no RLS and the request,
 * worker and flow roles all read it, so the answer is the pool's.
 */
async function unloadedRoles(e: Enforcer, userId: string, domain: string): Promise<string[]> {
  if (userId === 'public' || userId.startsWith('apikey:')) return [];
  // No row says it: a role subject holds its role and `member`, with what they inherit.
  if (isRoleSubject(userId)) {
    const held = new Set<string>();
    for (const own of [userId.slice(ROLE_SUBJECT.length), MEMBER_ROLE]) {
      for (const direct of [own, ...(await unloadedRoles(e, own, domain))]) {
        held.add(direct);
        for (const role of await e.getImplicitRolesForUser(direct, domain)) held.add(role);
      }
    }
    return [...held];
  }
  if (e.getModel().hasPolicy('g', 'g', [userId, MEMBER_ROLE, '*'])) return [];
  let hit = _unloaded.get(userId);
  if (!hit || Date.now() - hit.at >= LOCAL_GOD_TTL_MS) {
    const gen = _policyGen;
    const trx = getCurrentTenantTrx();
    const read = (db: Database) =>
      sql<{ ptype: string; v0: string; v1: string; v2: string | null }>`
        SELECT ptype, v0, v1, v2 FROM zvd_permissions WHERE ptype = 'g' AND v0 = ${userId}
      `.execute(db);
    const r = trx
      ? await withSavepoint(
          trx,
          'zv_unloaded_roles',
          () => read(trx),
          (err) => {
            throw err;
          },
        )
      : await read(_db);
    // Re-checked here so a stub answering every `zvd_permissions` read with the
    // whole table cannot hand a user everyone's roles.
    const own = r.rows.filter((row) => row.ptype === 'g' && row.v0 === userId);
    hit = { rows: own.map((row) => [row.v1, row.v2]), at: Date.now() };
    // Not filed across a clear: the clear may be the write this read missed.
    if (!trx && gen === _policyGen) {
      if (_unloaded.size >= LOCAL_PERM_MAX) {
        const oldest = _unloaded.keys().next().value;
        if (oldest !== undefined) _unloaded.delete(oldest);
      }
      _unloaded.set(userId, hit);
    }
  }
  return hit.rows.filter(([, d]) => d === '*' || d === domain).map(([role]) => role);
}

/**
 * A principal's direct role, from its id alone — never `user.role` off the
 * caller's object, which REST, WS, SSE and sync each built differently: REST's
 * session user has none, so the same rule saw `member` on a socket and nothing
 * on `GET /api/data`. A key is `api_key` by construction (lib/data/auth.ts);
 * `resolveUserRole` would answer `public` for it.
 */
export function principalRole(userId: string): Promise<string> {
  return userId.startsWith('apikey:')
    ? Promise.resolve('api_key')
    : resolveUserRole({ id: userId });
}

/**
 * Read a `"user"` row on the request's transaction when one is open, else on the
 * pool; and say which.
 *
 * On the pool while a request holds its transaction, the read is a second
 * connection, and at `c = DB_POOL_MAX` none comes: the whole pool sits `idle in
 * transaction` until the acquire timeout (DR-40, measured in LV-20). So inside
 * one it is read ON it, under a savepoint so a failed read throws without
 * aborting the caller's transaction. Only a REQUEST's: it runs as `zveltio_rls`,
 * which reads `"user"` by design (the boot grant in tenant-manager.ts); a job's
 * or a flow's may run as a role that may not, and is not holding a request.
 *
 * On the pool, deliberately NOT savepoint-guarded: `SAVEPOINT` there answers
 * `25P01`, and a version that wrapped it anyway showed thirteen consecutive
 * 25P01s followed by a `25P02` on an unrelated request. See lib/savepoint.ts.
 */
export async function readUserRow<T>(
  read: (db: Database) => Promise<T>,
): Promise<{ value: T; onTrx: boolean }> {
  const trx = requestTransactionState() === 'open' ? getCurrentTenantTrx() : undefined;
  if (!trx) return { value: await read(_db), onTrx: false };
  const value = await withSavepoint(
    trx,
    'zv_user_row',
    () => read(trx),
    (err) => {
      throw err;
    },
  );
  return { value, onTrx: true };
}

export async function isGodUser(userId: string): Promise<boolean> {
  try {
    return await lookupGod(userId);
  } catch {
    return false; // Fail closed — if DB is down, do NOT grant god access
  }
}

/** `isGodUser` without the fallback: a failed database read throws. */
async function lookupGod(userId: string): Promise<boolean> {
  // A key is no row in "user" and never god. Asked anyway (god-audit asks it of
  // every request's principal), it read the pool inside the transaction. Nor is
  // the anonymous caller: a "user" row that happened to be called `public`
  // must not make every visitor god.
  if (isApiKeySubject(userId) || isRoleSubject(userId) || userId === ANONYMOUS_SUBJECT) {
    return false;
  }
  // The user this tenant transaction was opened for: answered once, before it
  // took its connection, and that answer stands for the transaction (DR-40).
  const pinned = getResolvedGod(userId);
  if (pinned !== undefined) return pinned;
  // Checked before the remote cache: the point is to touch neither the pool nor
  // the network while a request holds its tenant transaction.
  const local = _localGod.get(userId);
  if (local && Date.now() - local.at < LOCAL_GOD_TTL_MS) return local.value;

  const cache = getCache();
  const cacheKey = `god:${userId}`;

  if (cache) {
    try {
      // GET — O(1): single key lookup by exact name, no scan.
      const raw = await cache.get(cacheKey);
      if (raw !== null) {
        const decoded = _decodeGodCache(userId, raw);
        // null = HMAC mismatch → fall through to DB (do not trust cached value)
        if (decoded !== null) {
          _localGod.set(userId, { value: decoded, at: Date.now() });
          return decoded;
        }
      }
    } catch {
      /* cache unavailable */
    }
  }

  const { value: result, onTrx } = await readUserRow((db) =>
    sql<{ role: string }>`SELECT role FROM "user" WHERE id = ${userId} LIMIT 1`.execute(db),
  );

  const isGod = result.rows[0]?.role === 'god';
  // Not memoized from the transaction: it can see its own uncommitted rows.
  if (onTrx) return isGod;
  _localGod.set(userId, { value: isGod, at: Date.now() });

  if (cache) {
    try {
      // SETEX — O(1): write HMAC-signed value + TTL on a single known key.
      await cache.setex(cacheKey, GOD_CACHE_TTL, _encodeGodCache(userId, isGod));
    } catch {
      /* cache unavailable */
    }
  }

  return isGod;
}

/**
 * Invalidates the god-role cache for a user (call when user role changes).
 *
 * Complexity breakdown:
 *   DEL god:{userId}  — O(1): deletes exactly one key by its full name.
 *                       No keyspace scan is performed. KEYS-based alternatives
 *                       would be O(N) over the total number of keys in Valkey,
 *                       blocking the server during the scan.
 */
export async function invalidateGodCache(userId: string): Promise<void> {
  clearLocalPermissionCache(userId);
  const cache = getCache();
  if (!cache) return;
  try {
    // BOTH keys, because both cache the same fact under different names.
    //
    // `god:<id>` answers "is this user god"; `urole:<id>` answers "what is this
    // user's role", and `resolveUserRole` reads it. Only the first was dropped,
    // so the second kept saying `god` for the rest of its 300 s TTL. Measured
    // against a live Valkey, demoting a god and then invalidating:
    //
    //   cached           → god:=set     urole:=["god"]
    //   after invalidate → god:=absent  urole:=["god"]
    //   resolveUserRole  → god
    //
    // That is not a stale display. `routes/rpc.ts` passes `resolveUserRole`
    // straight into `userHasRole`, which returns true unconditionally for
    // `'god'` — so the demoted holder keeps a full RPC bypass for five minutes.
    // The one caller of this function is the recovery flow, whose entire premise
    // is that the previous holder has lost control.
    //
    // The in-process copies were already cleared above; Valkey is shared, so
    // leaving it behind affects every instance including this one, which reads
    // the shared value the moment its own 5 s memo lapses.
    await cache.del(`god:${userId}`, `urole:${userId}`);
  } catch {
    /* cache unavailable */
  }
}

/**
 * `god`: whether `"user".role` is `god`, as a caller holding a transaction read it
 * on that transaction — for a principal other than the request's own, whose
 * flag nothing warmed: the lookup reads the pool, a second connection while the
 * transaction holds one. Only ever that column, never a guess.
 */
export async function checkPermission(
  userId: string,
  resource: string,
  action: string,
  god?: boolean,
): Promise<boolean> {
  // An API key is no Casbin subject: its grant is its scopes AND its issuer's
  // (`checkAccess`, `keyIssuerAllows`). A row naming `apikey:<uuid>` — the role
  // routes used to take any string — must not answer for it, here or through
  // `isTenantAdmin`/`requireInstanceAdmin`, which ask this.
  if (isApiKeySubject(userId)) return false;
  // ═══ HARDCODED GOD BYPASS ═══
  // Independent of Casbin — even if ALL policies are deleted,
  // a user with role='god' will ALWAYS have full access.
  const gen = _policyGen;
  let godLookupError: unknown;
  try {
    if (god ?? (await lookupGod(userId))) return true;
  } catch (err) {
    godLookupError = err ?? new Error('god lookup failed');
  }
  const { allowed, unread } = await casbinAllows(userId, resource, action, gen);
  // A failed god or role lookup is not "not god" / "no role". A grant Casbin
  // holds without them decides alone; a refusal cannot be told apart from an
  // unreadable column, so it THROWS.
  // Still a refusal to every request-path caller (none reads a throw as yes),
  // while the realtime sweeps read it as "retry", not as a revoke that ends a
  // god's streams on a database blip.
  const lookupError = godLookupError ?? unread;
  if (allowed || lookupError === undefined) return allowed;
  // 503 + Retry-After, not a bare 500: the caller is told the check is
  // temporarily impossible and can retry, rather than that it was refused.
  const err = problem(
    'permission.unavailable',
    503,
    `Permission for ${action} on "${resource}" cannot be checked right now; retry shortly.`,
  );
  err.retryAfter = 5;
  err.cause = lookupError;
  throw err;
}

/**
 * May the person who issued API-key principal `key` do `action` on `resource`
 * here, now? A key acts for its issuer and never beyond them, so every grant a
 * key's scope makes is also asked of the issuer — `checkPermission` itself, so
 * god, the request's domain and every cache invalidation are the issuer's own.
 * Without it a key outlived its issuer's demotion with every scope it was minted
 * with.
 *
 * `apikey:job:<ext>:<job>` (lib/extensions/jobs.ts) has no issuer: it is an
 * extension holding `data:system`, bounded by its manifest's declared reads and
 * writes; its enqueue was already asked of the enqueuer. Any other key principal
 * without an issuer is refused.
 */
export async function keyIssuerAllows(
  key: { id: string; authorUserId?: string | null },
  resource: string,
  action: string,
): Promise<boolean> {
  if (key.id.startsWith('apikey:job:')) return true;
  return !!key.authorUserId && checkPermission(key.authorUserId, resource, action);
}

/** The Casbin half of `checkPermission`: memo, shared cache, resolved set. */
async function casbinAllows(
  userId: string,
  resource: string,
  action: string,
  gen: number,
): Promise<{ allowed: boolean; unread?: unknown }> {
  const domain = getCurrentDomain();
  const cache = getCache();
  // A name no policy mentions cannot change the answer — see `policyObjectIndex`.
  // Filing every such name under one key is what stops an invented-name flood
  // from costing one full `enforce()` each.
  const named = (await policyObjectIndex()).has(resource) ? resource : UNKNOWN_RESOURCE;
  const cacheKey = `perm:${cacheNamespace()}:${domain}:${userId}:${named}:${action}`;

  if (cache) {
    try {
      const cached = await cache.get(cacheKey);
      if (cached !== null) {
        // Verify HMAC signature — null means tampered, fall through to DB
        const decoded = _decodePermCache(cacheKey, cached);
        if (decoded !== null) return { allowed: decoded };
      }
    } catch {
      /* cache unavailable */
    }
  } else {
    // No shared cache — see the note on `_localPerm`. No HMAC here: the value
    // never leaves this process, so there is nothing to tamper with in transit.
    const local = localPermGet(cacheKey);
    if (local !== null) return { allowed: local };
  }

  // Resolved once per (user, domain), then answered by lookup — see
  // `effectivePermissions`. `enforce()` stops at the first matching policy, so a
  // granted question was already cheap; it was the DENIALS that read all 7 208
  // rules to conclude nothing applied, at 364-885 ms each. Those are the answers
  // an attacker asks for, and now they cost a Set miss.
  const perms = await effectivePermissions(userId, domain);
  const result = allowedBy(perms, resource, action);
  // Without the column role: a grant holds, a refusal is not an answer to file.
  if (perms.unread !== undefined) return { allowed: result, unread: perms.unread };
  // Computed across a policy change: right for this request, not for the next.
  if (gen !== _policyGen) return { allowed: result };

  if (cache) {
    try {
      // Store HMAC-signed value — prevents privilege escalation via Redis writes.
      // Not tracked per user: a change bumps the namespace, so this key is never
      // read again after one and dies by TTL — see `invalidateUserPermCache`.
      await cache.setex(cacheKey, PERMISSION_CACHE_TTL, _encodePermCache(cacheKey, result));
    } catch {
      /* cache unavailable */
    }
  } else {
    localPermSet(cacheKey, result);
  }

  return { allowed: result };
}

/**
 * Instance-level admin gate for whole-instance power tools (raw SQL, code
 * deploy, role grants, RLS/DDL, extension install, global settings).
 *
 * `checkPermission(uid, 'admin', '*')` alone is NOT sufficient here: the
 * `tenant_owner`/`tenant_admin` Casbin policies grant `('*','*','*')` inside a
 * tenant's domain, so `obj='admin'` matches and a delegated tenant admin would
 * pass — then reach a global-pool SQL editor and `UPDATE "user" SET role='god'`.
 * Require the admin grant AND that it comes from the ROOT tenant domain (the
 * single-tenant default, where admin == instance owner) OR the god role. In
 * single-tenant deployments the domain is always the root, so this is a no-op.
 * `god` as in `checkPermission`.
 */
export async function requireInstanceAdmin(userId: string, god?: boolean): Promise<boolean> {
  if (god ?? (await isGodUser(userId))) return true;
  // `getCurrentDomainOrNull`, not `getCurrentDomain`: the latter answers
  // DEFAULT_TENANT_ID when no store was ever opened, so a request whose tenant
  // could not be resolved read as "we are in the root tenant" and a delegated
  // tenant_admin passed this gate. No context is not the root tenant.
  const domain = getCurrentDomainOrNull();
  if (domain !== DEFAULT_TENANT_ID) return false;
  return checkPermission(userId, 'admin', '*', god);
}

/**
 * Admin gate for TENANT-SCOPED resources — media, drafts, documents, revisions,
 * saved queries and the like, where "admin" should mean "administers the tenant
 * this request belongs to".
 *
 * A delegated `tenant_admin` passes, and that is the intended behaviour: the row
 * is already confined to their tenant by RLS, so letting them override a
 * per-record ownership check inside it is what an administrator is for.
 *
 * This is exactly what `checkPermission(uid, 'admin', '*')` already did. The
 * point of the named helper is that the bare call meant two different things at
 * different call sites — an instance-wide gate at some, a tenant-scoped override
 * at others — and nothing distinguished them. That ambiguity is why a whole
 * class of routes was gated by a check that a tenant admin passes, and why the
 * obvious "sweep them all to requireInstanceAdmin" fix would have broken
 * multi-tenancy instead. Every call site now has to say which one it means, and
 * scripts/admin-gate-check.ts fails the build if the bare form comes back.
 */
export async function isTenantAdmin(userId: string, god?: boolean): Promise<boolean> {
  return checkPermission(userId, 'admin', '*', god);
}

/**
 * HMAC helpers for the roles cache.
 *
 * Threat model: an attacker with Redis write access could inject a crafted
 * roles list (e.g. '["admin"]') at key `roles:{userId}`, causing Casbin to
 * believe the user has elevated roles.  Signing with HMAC-SHA256 prevents
 * this — any tampered value will fail verification and fall through to DB.
 *
 * Format stored in cache: `${rolesJson}:${hmac64hexChars}`
 * SHA-256 hex is always exactly 64 characters, so the last 65 bytes
 * (`:` + 64 hex) are unambiguous regardless of the JSON content.
 */
function _rolesHmac(cacheKey: string, userId: string, rolesJson: string): string {
  const secret = currentAuthSecret();
  if (!secret)
    throw new Error('[permissions] BETTER_AUTH_SECRET is not set — cannot sign roles cache entry');
  // The KEY is signed, not just the user and the value.
  //
  // These entries live under two different keys — `roles:<domain>:<user>` and
  // `urole:<user>` — and the signature used to cover only the user and the JSON.
  // So a value this engine wrote for one key verified under any other: an
  // attacker with cache write access, which is the threat these HMACs exist for,
  // could copy a user's `roles:<tenantA>:<user>` entry to
  // `roles:<tenantB>:<user>` and the copy would pass verification, carrying
  // their tenant-A roles into tenant B. The user id is bound, so this never
  // crossed between people — it crossed between tenants, which is the boundary
  // the product is built on.
  //
  // `_permHmac`, forty lines up, signs its full key already. This is the same
  // decision, made the same way, in the function that spans domains.
  return createHmac('sha256', secret)
    .update(`roles:${cacheKey}:${userId}:${rolesJson}`)
    .digest('hex');
}

function _encodeRolesCache(cacheKey: string, userId: string, roles: string[]): string {
  const json = JSON.stringify(roles);
  return `${json}:${_rolesHmac(cacheKey, userId, json)}`;
}

/** Returns the roles array if HMAC is valid, `null` if tampered / malformed. */
function _decodeRolesCache(cacheKey: string, userId: string, raw: string): string[] | null {
  // HMAC is always 64 hex chars; separator is ':'
  const HMAC_LEN = 64;
  if (raw.length < HMAC_LEN + 2) return null; // at minimum '[]' + ':' + 64 chars
  const storedHmac = raw.slice(raw.length - HMAC_LEN);
  const json = raw.slice(0, raw.length - HMAC_LEN - 1); // strip ':' + hmac
  try {
    const expected = Buffer.from(_rolesHmac(cacheKey, userId, json), 'hex');
    const stored = Buffer.from(storedHmac, 'hex');
    if (stored.length !== expected.length) return null;
    if (!timingSafeEqual(stored, expected)) return null;
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/**
 * Return every role known to the Casbin enforcer (the union of all role
 * names assigned to any user). Used by routes that need to validate a
 * caller-supplied role name (e.g. dashboard sharing) before persisting
 * it, so we don't store dead references to roles that don't exist.
 */
export async function listAllRoles(): Promise<string[]> {
  const e = await getEnforcer();
  // ptype='g' grouping policies — each row is [user, role]. Take the
  // second column as the role set.
  const policies: string[][] = (await e.getNamedGroupingPolicy('g')) ?? [];
  const set = new Set<string>();
  for (const row of policies) {
    if (row.length >= 2 && row[1]) set.add(row[1]);
  }
  return [...set];
}

/**
 * The subject a flow writes as (ADR 0094): `role:<name>`, an account holding that
 * role and the baseline `member`, and nobody: no `"user"` row, never god, and the
 * author of nothing. Every check answers for it as for a user id, so a flow's
 * write is asked what a person's is.
 */
const ROLE_SUBJECT = 'role:';
export const roleSubject = (role: string): string => `${ROLE_SUBJECT}${role}`;
export const isRoleSubject = (subject: string): boolean => subject.startsWith(ROLE_SUBJECT);

/** `apikey:<uuid>` and `apikey:job:…`: principals Casbin holds nothing for. */
export const isApiKeySubject = (subject: string): boolean => subject.startsWith('apikey:');

export async function getUserRoles(userId: string): Promise<string[]> {
  if (isApiKeySubject(userId)) return []; // see `checkPermission`
  const domain = getCurrentDomain();
  const cache = getCache();
  const gen = _policyGen;
  const cacheKey = `roles:${cacheNamespace()}:${domain}:${userId}`;

  if (cache) {
    try {
      // GET — O(1): direct key lookup.
      const cached = await cache.get(cacheKey);
      if (cached !== null) {
        // Verify HMAC — null means tampered, fall through to DB (fail-closed)
        const decoded = _decodeRolesCache(cacheKey, userId, cached);
        if (decoded !== null) return decoded;
      }
    } catch {
      /* cache unavailable */
    }
  }

  const e = await getEnforcer();
  // Roles the user holds in this domain. Casbin's getRolesForUser(user, domain)
  // honours the '*' domain-matching func, so global grants are included. Plus
  // rows the model has not loaded yet. Not caught: a list missing `member`
  // would stand down every rule keyed on it.
  const roles = [
    ...new Set([
      ...(await e.getRolesForUser(userId, domain)),
      ...(await unloadedRoles(e, userId, domain)),
    ]),
  ];

  // Same rule as `checkPermission`: never file an answer computed across a change.
  if (cache && gen === _policyGen) {
    try {
      // SETEX — O(1): HMAC-signed roles under a namespaced key, untracked like
      // the permission answers.
      await cache.setex(cacheKey, ROLE_CACHE_TTL, _encodeRolesCache(cacheKey, userId, roles));
    } catch {
      /* cache unavailable */
    }
  }

  return roles;
}

/**
 * Invalidates all permission and role cache entries for a single user.
 *
 * The permission and role answers need no DEL: `clearLocalPermissionCache`
 * bumps this instance's namespace, so none of its old keys is read again, and
 * another instance's keys answer from its own model, which only its own bump
 * (bus or reconcile) moves. They used to be tracked in `user:perm-keys:<id>`
 * and deleted here, but every change left the set holding dead-namespace keys
 * and every write refreshed its TTL, so it grew for as long as the user stayed
 * active. `god:` and `urole:` are not namespaced — they cache the "user" row,
 * not the model — and are deleted by name. The set itself is deleted in case a
 * version that still wrote it left one behind.
 *
 * Open subscriptions are swept on every instance, once the change is visible —
 * after the commit — with the caches dropped again first. The sweep used to run
 * here, inside the request that UPDATEs "user", so it read the old role back
 * and filed it again (a demoted god stayed god, and kept its streams); and it
 * ran on this instance only, so no replica re-checked at all.
 */
export async function invalidateUserPermCache(userId: string): Promise<void> {
  await dropUserPermCaches(userId);
  if (getCurrentTenantTrx()) {
    onAfterCommit(async () => {
      await dropUserPermCaches(userId);
      revalidateSocketsEverywhere(userId);
    });
  } else revalidateSocketsEverywhere(userId);
}

async function dropUserPermCaches(userId: string): Promise<void> {
  clearLocalPermissionCache(userId);
  const cache = getCache();
  if (cache) {
    try {
      await cache.del(`god:${userId}`, `urole:${userId}`, `user:perm-keys:${userId}`);
    } catch {
      /* cache unavailable */
    }
  }
  // The query cache holds rows already RLS-filtered + column-masked for this
  // user's role — a role grant/revoke must drop them too, or the change is
  // served stale for up to the TTL.
  const { invalidateUserQueryCache } = await import('../data/index.js');
  await invalidateUserQueryCache(userId);
}

/** `principals`: only re-ask whether each connection's session or key still holds. */
export type SweepScope = 'all' | 'principals';

let _sweep: Promise<void> | null = null;
let _sweepAgain: SweepScope | null = null;
let _sweepGen = 0;
let _sweepRetry: ReturnType<typeof setTimeout> | null = null;
/** First retry after a failed sweep; doubles per consecutive failure, capped. */
const SWEEP_RETRY_MS = 5_000;
const SWEEP_RETRY_MAX_MS = 60_000;
let _sweepRetryMs = SWEEP_RETRY_MS;

/**
 * Re-check every open realtime subscription — WebSocket and SSE — against the
 * policy as it now is. Only after the change is applied, never from the adapter
 * (which runs before the model moves). One sweep at a time; a change during a
 * sweep runs one more. Dynamic imports avoid a tenancy → routes cycle.
 *
 * Each door keeps a subscription whose re-check threw (a lookup error is not a
 * revoke) and says so; then one retry sweep is scheduled, for both doors, so a
 * revoke still lands once lookups recover.
 */
/** Test seam: settles once no realtime sweep is running. */
export function __sweepIdle(): Promise<void> {
  return _sweep ?? Promise.resolve();
}

/** Test seam: drops a retry an earlier file's failed sweep left pending, and its backoff. */
export function __resetSweepRetry(): void {
  if (_sweepRetry) clearTimeout(_sweepRetry);
  _sweepRetry = null;
  _sweepRetryMs = SWEEP_RETRY_MS;
}

/**
 * Moves on every sweep request. A connection authenticated before a revocation
 * and registered after the sweep it triggered compares this across the two and
 * asks for another sweep — the sweep that ran could not see it.
 */
export function sweepGeneration(): number {
  return _sweepGen;
}

/**
 * Moves on every rule or permission change this instance applies or hears of
 * (a sweep of everything, not of principals). A realtime read scope carries the
 * value it was resolved at; see `realtimeScopeCurrent`.
 */
let _accessGen = 0;

export function accessGeneration(): number {
  return _accessGen;
}

/**
 * May a realtime read scope resolved at `generation` deliver a record event now
 * (ADR 0036 decision 2)? Not if a rule or permission changed since — the sweep
 * re-resolves it, and until then the event is dropped, not delivered by the old
 * rules — and not while the bus is down, when a change on another instance
 * cannot reach this one. `GET` has neither window: Postgres applies the change
 * with its commit.
 */
export function realtimeScopeCurrent(generation: number): boolean {
  return generation === _accessGen && !busDeaf();
}

/**
 * `change`: false for a sweep asked for by something that is not a rule or
 * permission change (a subscribe that straddled a sweep, a retry), which must
 * not silence every other subscription until it ends.
 */
export function revalidateSockets(scope: SweepScope = 'all', change = true): void {
  _sweepGen++;
  if (scope === 'all' && change) _accessGen++;
  if (_sweep) {
    if (_sweepAgain !== 'all') _sweepAgain = scope;
    return;
  }
  // Never on the caller's transaction: a sweep asked for from inside a request
  // would read "user" and the key table as `zveltio_rls` and abort it.
  _sweep = runWithoutTenantTrx(async () => {
    let failed = false;
    let next: SweepScope | null = scope;
    while (next) {
      const principalsOnly = next === 'principals';
      _sweepAgain = null;
      // Who first: a connection closed for its principal is not re-checked.
      const door = async (who: () => Promise<boolean>, what: () => Promise<boolean>) => {
        const whoFailed = await who();
        return (!principalsOnly && (await what())) || whoFailed;
      };
      // Electric long-polls hold no subscription to re-check: end them, and
      // the next poll is authorized afresh.
      await import('../../routes/electric.js').then(
        (m) => m.interruptLivePolls(),
        () => undefined,
      );
      failed = await Promise.all([
        import('../../routes/ws.js').then((m) =>
          door(m.closeUnauthenticatedWs, m.revalidateWsSubscriptions),
        ),
        import('../../routes/realtime.js').then((m) =>
          door(m.closeUnauthenticatedSse, m.revalidateSseStreams),
        ),
        import('../data/index.js').then((m) => !principalsOnly && m.revalidatePresence()),
      ]).then(
        (doors) => doors.includes(true),
        // A door that threw re-resolved nothing: its stale scopes stay silent
        // until a sweep does, so it is retried like a failed lookup.
        () => true,
      );
      next = _sweepAgain;
    }
    // An outage that outlasts one retry is not hammered every five seconds for
    // its whole length: each consecutive failure doubles the wait, up to a
    // minute, and a clean sweep resets it.
    if (!failed) _sweepRetryMs = SWEEP_RETRY_MS;
    else if (!_sweepRetry) {
      const delay = _sweepRetryMs;
      _sweepRetryMs = Math.min(delay * 2, SWEEP_RETRY_MAX_MS);
      _sweepRetry = setTimeout(() => {
        _sweepRetry = null;
        revalidateSockets('all', false);
      }, delay);
      _sweepRetry.unref?.();
    }
  }).finally(() => {
    _sweep = null;
    // A request that arrived after the loop's last look, while `_sweep` was
    // still set, queued itself and found nobody to run it. Its bump is done.
    const again = _sweepAgain;
    _sweepAgain = null;
    if (again) revalidateSockets(again, false);
  });
}

/**
 * `revalidateSockets`, here and on every other instance: for a row rule or
 * column permission change, which lives in the table and the shared cache but
 * in each instance's open subscriptions too. Call once the change is committed
 * and the shared caches are dropped — a receiver re-resolves from them at once.
 *
 * `userId`, for a change to that user's own row: a receiver also drops its
 * in-process memos of them, and with them every socket's cached subscribe
 * decision. It names whom to re-read, never what they may do.
 */
export function revalidateSocketsEverywhere(userId?: string, scope: SweepScope = 'all'): void {
  revalidateSockets(scope);
  realtimeBus()
    .publish({
      event: ACCESS_RULES_CHANGED_EVENT,
      collection: '',
      data: userId || scope !== 'all' ? { ...(userId ? { userId } : {}), scope } : undefined,
      timestamp: new Date().toISOString(),
    })
    .catch((err: Error) => {
      console.error('[permissions] could not publish a rule change:', err.message);
    });
}

/**
 * A session or API key was revoked, a user barred or deleted, or a tenant
 * archived, suspended or purged: close what it opened, on every instance. Now,
 * outside a transaction or for a revocation already visible (`visibleNow`:
 * sessions deleted on the pool), and after the caller's commit for one still
 * inside its transaction (a ban, a key's `is_active`). Not now for that one:
 * receivers would re-read the old state, and the publish took a second
 * connection while the request held one.
 *
 * `scope` `'all'` when what changed is what the principal may read (a key's
 * scopes): a permission change, so every subscription is re-resolved and stays
 * silent until it is (ADR 0036 decision 2).
 */
export function revalidatePrincipalsEverywhere(
  visibleNow = false,
  scope: SweepScope = 'principals',
): void {
  const inTrx = Boolean(getCurrentTenantTrx());
  if (!inTrx || visibleNow) revalidateSocketsEverywhere(undefined, scope);
  if (inTrx) onAfterCommit(() => revalidateSocketsEverywhere(undefined, scope));
}

/**
 * Drop every cached permission answer after a policy change whose reach is not
 * one user, and re-check the WebSocket subscriptions it may have revoked.
 *
 * The bump in `clearLocalPermissionCache` moves this instance to a fresh cache
 * namespace, so the shared copy needs no purge — see `cacheNamespace`.
 * `{ shared: true }` is the operator's manual flush, which also drops the god
 * and role flags a raw SQL edit of "user" leaves behind.
 */
export async function invalidateAllPermissionCaches(opts?: { shared?: boolean }): Promise<void> {
  // First and unconditionally — see `_localPerm`.
  clearLocalPermissionCache();
  revalidateSockets();
  const cache = getCache();
  if (!cache || !opts?.shared) return;
  try {
    const allKeys: string[] = [];
    for (const pattern of ['perm:*', 'roles:*', 'god:*', 'urole:*', 'user:perm-keys:*']) {
      let cursor = '0';
      do {
        const [nextCursor, batch] = await cache.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
        cursor = nextCursor;
        allKeys.push(...batch);
      } while (cursor !== '0');
    }
    if (allKeys.length > 0) await cache.del(...allKeys);
  } catch {
    /* cache unavailable */
  }
}

// ── Cross-instance policy propagation ───────────────────────────────────────
//
// Casbin holds its policies in memory, loaded once at boot. A write reached the
// database and the memory of the instance that ran it, and no other: a revoked
// grant stayed honoured on every other replica until it restarted (the shared
// cache was purged, and the stale replica wrote its stale answer straight back
// into it), and a collection created on one replica answered 403 on the rest.
//
// Each write now goes out on the realtime bus. The message names the rules; it
// does not carry authority. The Valkey channel can be written by anyone who can
// write the cache — the threat every cache HMAC in this file exists for — so the
// receiver re-reads the named rules from `zvd_permissions` and makes its model
// agree with the table. A forged message can therefore only make a replica
// re-read what is already true, and messages may arrive in any order.
//
// Applied incrementally (`selfAddPolicy`/`selfRemovePolicy`: model plus role
// links, no adapter, no re-publish), never `loadPolicy()` — see
// `casbin-reload-window.test.ts` for what a live reload does to requests in flight.
//
// The bus is lossy (a Valkey reconnect, a dropped NOTIFY), so it is only the
// fast path: `reconcilePolicies` compares a fingerprint of the table against the
// state this instance last loaded, on a timer and on every bus reconnect, and
// rebuilds the enforcer from the table when they differ.

interface PolicyChange {
  sec: 'p' | 'g';
  ptype: string;
  /** Concrete rules added or removed. */
  rules?: string[][];
  /** A `removeFilteredPolicy` call, re-evaluated against the receiver's own model. */
  fieldIndex?: number;
  fieldValues?: string[];
}

/** Rules per message — keeps each one far below pg_notify's 8 KB cap. */
const RULES_PER_MESSAGE = 50;
let _publishChain: Promise<void> = Promise.resolve();

/**
 * Tell the other instances that these rules changed. Fire-and-forget, in order:
 * casbin does not await its watcher, and a remove followed by a re-add of the
 * same rule must not be reordered on the way out.
 */
export function publishPolicyChange(change: PolicyChange): void {
  const rules = change.rules ?? [];
  const batches: Array<string[][] | undefined> = [];
  for (let i = 0; i < rules.length; i += RULES_PER_MESSAGE) {
    batches.push(rules.slice(i, i + RULES_PER_MESSAGE));
  }
  if (batches.length === 0) batches.push(undefined);
  for (const batch of batches) {
    const data: PolicyChange = { ...change, rules: batch };
    _publishChain = _publishChain
      .then(() =>
        realtimeBus().publish({
          event: POLICY_CHANGED_EVENT,
          collection: '',
          data,
          timestamp: new Date().toISOString(),
        }),
      )
      .catch((err: Error) => {
        console.error('[permissions] could not publish a policy change:', err.message);
      });
  }
}

function policyWatcherFor(owner: Enforcer) {
  const changed = (change: PolicyChange) => {
    publishPolicyChange(change);
    // A request that fetched the enforcer before a reconcile swapped it wrote to
    // the table and to a model nobody reads any more. The table is right; bring
    // the live enforcer to it now rather than at the next tick.
    if (owner !== _enforcer) void reconcilePolicies();
  };
  return {
    async updateForAddPolicy(sec: string, ptype: string, ...rule: string[]) {
      changed({ sec: sec as 'p' | 'g', ptype, rules: [rule] });
    },
    async updateForRemovePolicy(sec: string, ptype: string, ...rule: string[]) {
      changed({ sec: sec as 'p' | 'g', ptype, rules: [rule] });
    },
    async updateForAddPolicies(sec: string, ptype: string, ...rules: string[][]) {
      changed({ sec: sec as 'p' | 'g', ptype, rules });
    },
    async updateForRemovePolicies(sec: string, ptype: string, ...rules: string[][]) {
      changed({ sec: sec as 'p' | 'g', ptype, rules });
    },
    async updateForRemoveFilteredPolicy(
      sec: string,
      ptype: string,
      fieldIndex: number,
      ...fieldValues: string[]
    ) {
      changed({ sec: sec as 'p' | 'g', ptype, fieldIndex, fieldValues });
    },
    // `savePolicy` rewrites the whole table and nothing calls it at runtime.
    async updateForSavePolicy() {
      return false;
    },
  };
}

function parsePolicyChange(data: unknown): PolicyChange | null {
  if (!data || typeof data !== 'object') return null;
  const c = data as Record<string, unknown>;
  const sec = c.sec;
  // One policy type per section in this model, named after it.
  if ((sec !== 'p' && sec !== 'g') || c.ptype !== sec) return null;
  const isRule = (r: unknown): r is string[] =>
    Array.isArray(r) && r.length >= 1 && r.length <= 6 && r.every((v) => typeof v === 'string');
  const rules = c.rules === undefined ? [] : c.rules;
  if (!Array.isArray(rules) || !rules.every(isRule)) return null;
  if (c.fieldIndex === undefined) return { sec, ptype: sec, rules };
  if (
    !Number.isInteger(c.fieldIndex) ||
    (c.fieldIndex as number) < 0 ||
    (c.fieldIndex as number) > 5 ||
    !Array.isArray(c.fieldValues) ||
    !c.fieldValues.every((v) => typeof v === 'string')
  ) {
    return null;
  }
  return {
    sec,
    ptype: sec,
    rules,
    fieldIndex: c.fieldIndex as number,
    fieldValues: c.fieldValues as string[],
  };
}

async function reconcilePolicyChange(change: PolicyChange): Promise<void> {
  const e = await getEnforcer();
  const { sec, ptype } = change;
  const candidates = [...(change.rules ?? [])];
  if (change.fieldIndex !== undefined) {
    candidates.push(
      ...e
        .getModel()
        .getFilteredPolicy(sec, ptype, change.fieldIndex, ...(change.fieldValues ?? [])),
    );
  }
  if (candidates.length === 0) return;

  const subjects = [...new Set(candidates.map((r) => r[0]!))];
  const rows = await sql<{
    v0: string | null;
    v1: string | null;
    v2: string | null;
    v3: string | null;
    v4: string | null;
    v5: string | null;
  }>`
    SELECT v0, v1, v2, v3, v4, v5 FROM zvd_permissions
    WHERE ptype = ${ptype} AND v0 = ANY(${subjects})
  `.execute(_db);
  const held = new Set(
    rows.rows.map((r) =>
      JSON.stringify([r.v0, r.v1, r.v2, r.v3, r.v4, r.v5].filter((v) => v !== null)),
    ),
  );

  // Synchronous from here to the clear (bar casbin's in-memory role-link
  // awaits), so no request reads a half-applied change and caches it.
  const touched = new Set<string>();
  for (const rule of candidates) {
    const want = held.has(JSON.stringify(rule));
    if (want === e.getModel().hasPolicy(sec, ptype, rule)) continue;
    if (want) await e.selfAddPolicy(sec, ptype, rule);
    else await e.selfRemovePolicy(sec, ptype, rule);
    touched.add(rule[0]!);
  }
  if (touched.size === 0) return;
  _appliedFingerprint = null; // as in `trackPolicyWrite`

  // After the model, not before: a check that ran in between would re-cache
  // the old answer.
  // Local only — see `cacheNamespace`. The bump also voids every socket's
  // cached subscribe decision, role link or rule alike.
  await invalidateAllPermissionCaches();
}

let _receiveChain: Promise<void> = Promise.resolve();

/** Apply a policy change another instance published. Serialized, never throws. */
export function receivePolicyChange(data: unknown): Promise<void> {
  const change = parsePolicyChange(data);
  if (!change) return _receiveChain;
  _receiveChain = _receiveChain
    .then(() => reconcilePolicyChange(change))
    .catch((err: Error) => {
      console.error(
        '[permissions] could not apply a policy change from another instance:',
        err.message,
      );
    });
  return _receiveChain;
}

/**
 * `p` rules a caller deleted with its own SQL, now committed: this instance's
 * model, and every other's through the bus, are brought to the table for exactly
 * these rules. Checked against the table, not removed outright, so a rule
 * written again since stays.
 */
export function forgetDeletedPolicies(rules: string[][]): Promise<void> {
  if (rules.length === 0) return _receiveChain;
  const change: PolicyChange = { sec: 'p', ptype: 'p', rules };
  publishPolicyChange(change);
  return receivePolicyChange(change);
}

// ── Periodic full reconcile ────────────────────────────────────────────────

/** The table's fingerprint when the live enforcer was loaded from it. */
let _appliedFingerprint: string | null = null;
/** Bumped when a policy write starts AND when it ends; see `trackPolicyWrite`. */
let _writeGen = 0;
let _writesInFlight = 0;

/**
 * Run a write to `zvd_permissions`. A rebuild that overlaps one cannot know
 * whether its load saw the row, so it does not swap — see `rebuildEnforcer`.
 */
export async function trackPolicyWrite<T>(write: () => Promise<T>): Promise<T> {
  _writeGen++;
  _writesInFlight++;
  try {
    return await write();
  } finally {
    _writesInFlight--;
    _writeGen++;
    // The model moved with the table, so the table returning to the applied
    // fingerprint (a trigger or psql undoing this write) is a change, not none.
    _appliedFingerprint = null;
  }
}

/**
 * Changes on any insert, delete or edit; `id` is left out so equal tables agree.
 * `COLLATE "C"`: a locale sort took 40 ms over 7 359 rules, a byte sort 16.
 */
async function policyFingerprint(): Promise<string> {
  const r = await sql<{ fp: string | null }>`
    SELECT md5(string_agg(t, E'\n' ORDER BY t COLLATE "C")) AS fp
    FROM (SELECT json_build_array(ptype, v0, v1, v2, v3, v4, v5)::text AS t
          FROM zvd_permissions) s
  `.execute(_db);
  return r.rows[0]?.fp ?? '';
}

/**
 * Whether the live model already holds exactly the table. The bus usually
 * delivered every change, and comparing costs ~15 ms where a rebuild costs
 * ~400 ms of loading and role-link building (measured, 7 359 rules).
 */
async function liveModelMatchesTable(e: Enforcer): Promise<boolean> {
  const rows = await sql<{
    ptype: string;
    v0: string | null;
    v1: string | null;
    v2: string | null;
    v3: string | null;
    v4: string | null;
    v5: string | null;
  }>`SELECT ptype, v0, v1, v2, v3, v4, v5 FROM zvd_permissions`.execute(_db);
  const table = new Set(
    rows.rows.map((r) =>
      JSON.stringify([r.ptype, r.v0, r.v1, r.v2, r.v3, r.v4, r.v5].filter((v) => v !== null)),
    ),
  );
  let held = 0;
  for (const sec of ['p', 'g']) {
    for (const rule of e.getModel().getPolicy(sec, sec)) {
      if (!table.has(JSON.stringify([sec, ...rule]))) return false;
      held++;
    }
  }
  return held === table.size;
}

async function rebuildEnforcer(): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    // Before the load: a write landing between the two leaves them unequal, and
    // the next tick rebuilds again instead of trusting a load that missed it.
    const fingerprint = await policyFingerprint();
    if (fingerprint === _appliedFingerprint) return false;
    const writes = _writeGen;
    const settled = () => _writesInFlight === 0 && writes === _writeGen;
    if (await liveModelMatchesTable(await getEnforcer())) {
      if (settled()) _appliedFingerprint = fingerprint;
      return false;
    }
    const fresh = await buildEnforcer();
    // A local write overlapped the load and may have gone to the old model
    // only. Try again rather than swap it away.
    if (!settled()) continue;
    _enforcer = fresh;
    _appliedFingerprint = fingerprint;
    // After the swap: bumps the generation, so a check that read the old
    // enforcer across it is not cached.
    await invalidateAllPermissionCaches();
    return true;
  }
  return false;
}

/**
 * Bring this instance's enforcer to what `zvd_permissions` holds, if the table
 * changed since it was loaded. Serialized with the bus receiver; never throws.
 * Resolves `true` when it swapped in a rebuilt enforcer.
 */
export function reconcilePolicies(): Promise<boolean> {
  const run = _receiveChain.then(rebuildEnforcer);
  _receiveChain = run.then(
    () => undefined,
    (err: Error) => {
      console.error('[permissions] policy reconcile failed:', err.message);
    },
  );
  return run.catch(() => false);
}

/**
 * `zvd_rls_policies` + `zvd_column_permissions`, and the tenant tree and reach,
 * as last seen by `reconcileRules`.
 */
let _rulesFingerprint: string | null = null;

/**
 * The tree and the reach (`parent_id`, `status`, `read_scope`, `scope_list`),
 * and which collections read the tree (ADR 0074), decide which tenants a
 * realtime subscriber hears (DR-33). `/api/tenants` sweeps
 * when it changes them; a change by SQL sends no event, and this catches it.
 * They are summed as row hashes, not aggregated in order:
 * memberships can be many, and this runs every tick on every instance.
 */
async function rulesFingerprint(): Promise<string> {
  const r = await sql<{ fp: string | null }>`
    SELECT md5(coalesce((SELECT string_agg(row_to_json(p)::text, E'\n' ORDER BY p.id)
                         FROM zvd_rls_policies p), '')
            || E'\n--\n' ||
               coalesce((SELECT string_agg(row_to_json(c)::text, E'\n' ORDER BY c.id)
                         FROM zvd_column_permissions c), '')
            || E'\n--\n' ||
               (SELECT count(*) || ':' || coalesce(sum(hashtextextended(
                         concat_ws('|', t.id, t.parent_id, t.status), 0)), 0)
                  FROM zv_tenants t)
            || E'\n--\n' ||
               (SELECT count(*) || ':' || coalesce(sum(hashtextextended(
                         concat_ws('|', u.id, u.read_scope, u.scope_list), 0)), 0)
                  FROM zv_tenant_users u)
            || E'\n--\n' ||
               coalesce((SELECT string_agg(c.name, ',' ORDER BY c.name)
                           FROM zvd_collections c WHERE c.read_reach = 'tree'), '')) AS fp
  `.execute(_db);
  return r.rows[0]?.fp ?? '';
}

/**
 * Re-check open subscriptions if a row rule or column permission changed since
 * the last look. The `access.rules` bus event normally carries that; this
 * catches one lost while the bus stayed up, which `reconcilePolicies` does for
 * Casbin. The first call only records the baseline. Never throws.
 */
export async function reconcileRules(): Promise<boolean> {
  try {
    const fp = await rulesFingerprint();
    const changed = _rulesFingerprint !== null && fp !== _rulesFingerprint;
    _rulesFingerprint = fp;
    if (changed) revalidateSockets();
    return changed;
  } catch (err) {
    console.error('[permissions] rule reconcile failed:', (err as Error).message);
    return false;
  }
}

// 30-60 s: jittered so replicas do not all rebuild on the same second.
const RECONCILE_BASE_MS = 30_000;
let _reconcileTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * `tick` is a test seam; production runs `reconcilePolicies` and `reconcileRules`,
 * and re-asks every open connection's principal and its tenant membership: a
 * session or key that expired on its own, or a membership whose `valid_to`
 * passed, sends no event, and neither does a revocation whose bus message was
 * lost.
 */
export function startPolicyReconcile(
  tick: () => Promise<unknown> = () => {
    revalidateSockets('principals');
    return Promise.all([reconcilePolicies(), reconcileRules()]);
  },
): void {
  if (_reconcileTimer) return;
  // Baseline now, so a change before the first tick is not taken as the start.
  void reconcileRules();
  const arm = () => {
    const timer = setTimeout(
      async () => {
        try {
          await tick();
        } finally {
          if (_reconcileTimer === timer) arm();
        }
      },
      RECONCILE_BASE_MS + Math.random() * RECONCILE_BASE_MS,
    );
    timer.unref?.();
    _reconcileTimer = timer;
  };
  arm();
}

export function stopPolicyReconcile(): void {
  if (_reconcileTimer) clearTimeout(_reconcileTimer);
  _reconcileTimer = null;
}

/**
 * Display names for a set of user ids.
 *
 * Exists because extensions need to render "who asked for this" and had no
 * legitimate way to get it. `workflow/approvals` joined the Better-Auth `user`
 * table directly — `leftJoin('user as u', 'u.id', 'r.requested_by')` at three
 * sites — which worked only because the SQL guard of the day checked the FROM
 * table and never the JOIN. #499 closed that hole (the same gap handed
 * `session.token` to a zero-capability extension), and the join started
 * answering 500. The guard is gone (ADR 0062 d4); this stays the way to read names.
 *
 * A grant on `user` was the cheap answer and the wrong one: it would hand the
 * extension `email`, `role` and everything else the table grows, to render a
 * name. This returns ids mapped to names and nothing else, so the extension
 * gets exactly what it renders.
 *
 * Unknown ids are simply absent from the result — callers fall back to the id.
 * Reads the POOL handle for the same reason `resolveUserRole` does: this is
 * instance-level identity, not tenant rows, and `SAVEPOINT` against the pool
 * answers 25P01 (see the note there).
 */
export async function getUserNames(userIds: string[]): Promise<Record<string, string>> {
  const ids = [...new Set(userIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (ids.length === 0) return {};

  const result = await sql<{ id: string; name: string | null }>`
    SELECT id, name FROM "user" WHERE id = ANY(${ids})
  `.execute(_db);

  const out: Record<string, string> = {};
  for (const row of result.rows) {
    if (row.name) out[row.id] = row.name;
  }
  return out;
}

/**
 * Deletes a custom role: its grants, its inheritance, every assignment to it
 * and its `zv_roles` row. `DELETE /api/admin/roles/:id` and a schema
 * migration's `dropRole` both run this.
 */
export async function deleteRole(db: Database, name: string): Promise<void> {
  // First, so a failure leaves the role standing: every flow and webhook that
  // ran as it runs as nothing until saved with a role again (ADR 0004). A role
  // re-created under the name must not inherit them — see below.
  await withEveryTenant(db, async (trx) => {
    for (const table of ['zv_flows', 'zvd_webhooks']) {
      const { rows } = await sql<{ t: string }>`
        SELECT DISTINCT tenant_id::text AS t FROM ${sql.table(table)} WHERE run_as_role = ${name}
      `.execute(trx);
      for (const { t } of rows) {
        // The tenant policy's WITH CHECK admits a write for the current tenant only.
        await sql`SELECT set_config('zveltio.current_tenant', ${t}, true)`.execute(trx);
        await sql`
          UPDATE ${sql.table(table)} SET run_as_role = NULL
           WHERE run_as_role = ${name} AND tenant_id = ${t}::uuid
        `.execute(trx);
      }
    }
  });
  const e = await getEnforcer();
  await e.deletePermissionsForUser(name);
  await e.deleteRole(name);
  // And take it away from the people holding it.
  //
  // `deleteRole` removes the role's own grants — what it inherits and what it
  // may do — but not the assignments TO it, so every holder kept a membership
  // in a role that no longer exists. Harmless while the name stays gone, since
  // the permissions went with it; the moment an administrator creates a role
  // with the same name again, every old holder is silently a member of the new
  // one. A name is not an identity here.
  await e.removeFilteredGroupingPolicy(1, name);
  await db.deleteFrom('zv_roles').where('name', '=', name).execute();
  await invalidateAllPermissionCaches();
}

/**
 * Roles the engine seeds into Casbin only (migrations 001/009), with no
 * `zv_roles` row — migration 017's list, plus the intranet/portal/CRM roles
 * 001 grants policies to (`employee`, `manager`, `client`), which a fresh
 * install holds with no member and would otherwise read as orphans.
 */
export const ENGINE_SEEDED_ROLES = [
  'admin',
  'client',
  'employee',
  'manager',
  'member',
  'tenant_owner',
  'tenant_admin',
  'tenant_manager',
  'tenant_member',
  'tenant_viewer',
];

/**
 * The seeded roles that may do everything. A schema file that does not name one
 * says nothing of it; a pull always names them, so one that lost its grant is
 * written with none.
 */
export const FULL_ROLES = ['admin', 'tenant_admin', 'tenant_owner'];

/**
 * Is `name` a role someone can hold? One made in Studio (`zv_roles`), one the
 * engine seeds, or one a rule or a grant names in Casbin: a role needs no
 * `zv_roles` row unless it has a description.
 */
export async function roleExists(db: Database, name: string): Promise<boolean> {
  if (ENGINE_SEEDED_ROLES.includes(name)) return true;
  const { rows } = await sql`
    SELECT 1 FROM zv_roles WHERE name = ${name}
    UNION ALL
    SELECT 1 FROM zvd_permissions p
     WHERE ((p.ptype = 'g' AND p.v1 = ${name}) OR (p.ptype = 'p' AND p.v0 = ${name}))
       AND NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id = ${name})
     LIMIT 1`.execute(db);
  return rows.length > 0;
}
