// packages/engine/src/lib/tenant-context.ts
//
// Carries the current request's tenant DOMAIN for authorization, via
// AsyncLocalStorage. This lets `checkPermission(userId, resource, action)` and
// `getUserRoles(userId)` resolve the per-tenant Casbin domain WITHOUT threading
// a new argument through ~250 call sites (engine + 54 extensions).
//
// `tenantMiddleware` runs each request inside `runWithDomain(tenant.id, …)`.
// Outside a request (background jobs, CLI, boot), `getCurrentDomain()` returns
// the default tenant — and migrated policies live at domain '*', which matches
// every domain, so authorization is unchanged until per-tenant policies exist.

import { encodeApiKeyScopes, intersectGrants } from './collection-permissions.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from 'kysely';
import { setTraceOwnerResolver } from '../../db/connection-trace.js';
import type { Database } from '../../db/index.js';
import { joinedTransactionBuilder, withSavepoint } from '../savepoint.js';
import { DEFAULT_TENANT_ID, issuerSettings, type RlsIdentity } from './tenant-manager.js';
import type { ShareSets } from './tenant-scope.js';

/** Savepoint names for read-only joined scopes; unique so nesting is plain. */
let savepointSeq = 0;

// The store also carries the request/job tenant TRANSACTION (H-12) — the same
// `SET LOCAL "zveltio.current_tenant"` transaction the middleware opens — so an
// extension's `ctx.db` can resolve it WITHOUT the Hono context (which extension
// code called from a hook or background job doesn't have). `trx` is filled in
// AFTER the store is opened (the transaction is created inside `runWithDomain`),
// so the store value is a mutable object rather than a frozen `{ domain }`.
interface TenantStore {
  domain: string;
  trx?: Database;
  /**
   * The tenant `trx` was opened for: its `zveltio.current_tenant`. Not `domain`,
   * which a nested `withTenantIsolation` into another tenant leaves as it was.
   */
  trxTenant?: string;
  /**
   * True when this request's reach is exactly its own tenant — no hierarchy set
   * was published into `zveltio.visible_tenants`.
   *
   * Read by the data layer to add `tenant_id = <domain>` to a query as an
   * explicit predicate. That is a PERFORMANCE addition, never a security one:
   * the RLS policy is untouched and still decides what may be seen. The reason
   * it matters is that the policy reads `tenant_id = ANY (…)`, and `= ANY` over
   * an array the planner cannot see at plan time will not drive an ordered index
   * scan — so a paginated list scans `created_at` and throws away everyone
   * else's rows, at a cost proportional to how many tenants exist. Measured on
   * 300 000 rows: 1,94 ms and 6 408 rows discarded, against 0,08 ms and none
   * once the explicit equality lets `(tenant_id, created_at DESC)` be used.
   *
   * Undefined when a hierarchy IS in play, and then no filter is added — adding
   * one there would hide the other units' rows the request is entitled to.
   */
  singleTenant?: boolean;
  /**
   * The units the transaction's person writes data rows of besides `trxTenant`
   * (ADR 0075 decision 9), as the reach resolved them; absent for a `self`
   * writer, who writes the own unit only. See `inWriteUnit`.
   */
  writeUnits?: ReadonlySet<string>;
  /**
   * ADR 0080: the owner units the request's unit's live shares open, per
   * collection — every share (`shares`, also published as
   * `zveltio.share_tenants`) and the `read_write` ones (`shareWrites`, held only
   * here: no policy reads it). Absent when the unit holds no live share.
   */
  shares?: ShareSets;
  shareWrites?: ShareSets;
  /**
   * `userId`'s standing in `tenantId`, as the reach this transaction published
   * answered it — so the membership gate asks no second time. Absent when no
   * reach was resolved (no user, god, no tenant transaction).
   */
  membership?: { userId: string; tenantId: string; standing: MembershipStanding };
  /**
   * Whether `userId` — the user the transaction was opened for — is god, as
   * `withTenantIsolation` resolved it BEFORE taking its connection and published
   * it to the database (`zveltio.visible_tenants`). Every later `isGodUser` for
   * them in this transaction answers from here: a lookup on the pool while the
   * transaction holds its connection is a second connection, and at
   * `c = DB_POOL_MAX` none comes (DR-40).
   */
  god?: { userId: string; value: boolean };
  /**
   * Work that must not start until the transaction has COMMITTED.
   *
   * Four places used `setTimeout(…, 0)` for this — the request log, the god
   * audit, the slow-query log and the row-rule policy refresh — on the reasoning
   * that the transaction would be closed by the next tick. An independent audit
   * showed it is not: the timer fires with the transaction still open, so the
   * write takes a SECOND pooled connection, which is the thing all four were
   * changed to avoid.
   *
   * A queue drained after the commit says what was meant, instead of assuming
   * it.
   */
  afterCommit?: AfterCommitQueue;
  /** Set by `runAsTenantWithoutTransaction`; read by `poolOrRefusal`. */
  refuseUnscoped?: boolean;
  /** Who this transaction runs as. See `RequestActor`. */
  actor?: RequestActor;
  /**
   * Set while the transaction is a request's (`markRequestTransaction`): work
   * that joined it and must be over before it commits or rolls back.
   */
  requestEnd?: Array<() => Promise<unknown>>;
  /** Set by `settleRequestTransaction`: the request's transaction is ending or over. */
  requestOver?: boolean;
  /**
   * Set by `runWithoutTenantTrx`: the transaction this context still holds while
   * it works on the pool beside it. Read only by the connection trace.
   */
  heldTrx?: Database;
}

/**
 * The caller a tenant transaction was opened for: what `withTenantIsolation` was
 * handed, enough to open another transaction as the same caller.
 *
 * Kept so work that crosses a boundary on the request's behalf — a
 * worker-isolated extension's query or service call, run by the host on ANOTHER
 * connection — runs as that caller instead of as nobody in its tenant.
 */
export interface RequestActor {
  userId: string | null;
  identity?: RlsIdentity;
}

/**
 * One transaction's after-commit work, and whether the transaction has settled.
 *
 * The state is what keeps a LATE job: a caller that does not await its own
 * promise can call `onAfterCommit` after the handler returned and the queue was
 * taken, still inside this transaction's async context. With only an array it
 * was pushed onto one nobody read again. Now it waits while the transaction is
 * `open` (the handler has returned, the COMMIT has not), runs at once when it
 * is `committed`, and is dropped when it `rolled-back` — the same fate as the
 * jobs queued in time.
 */
interface AfterCommitQueue {
  jobs: Array<() => void | Promise<void>>;
  /** What a rollback undoes outside the database (`onAfterRollback`). */
  undo: Array<() => void | Promise<void>>;
  state: 'open' | 'committed' | 'rolled-back';
  /** The context the jobs run in: the one outside the transaction's. */
  outer: TenantStore | undefined;
}

const store = new AsyncLocalStorage<TenantStore>();

export function runWithDomain<T>(domain: string, fn: () => T): T {
  return store.run({ domain }, fn);
}

/**
 * Run `fn` with a tenant transaction bound to the async context, opening a
 * store if there is not one already.
 *
 * `setCurrentTenantTrx` is a no-op outside a store, which is exactly the case
 * for background work: a request enters `runWithDomain` first and then fills in
 * the transaction, but a job has neither. So `ctx.db` — the proxy that resolves
 * this — fell through to the global pool inside every scheduled task, queue
 * worker and fire-and-forget job in the ecosystem, while being correctly scoped
 * in the handler that started them.
 *
 * With this, `ctx.db` means the same thing everywhere, and extensions no longer
 * need a second spelling for background code.
 *
 * A nested call inherits the enclosing store's domain, so a
 * `withTenantIsolation` inside a request does not lose it.
 */
export function runWithTenantTrx<T>(trx: Database, tenantId: string, fn: () => T): T {
  // ALWAYS a new context. Never mutate the one we are standing in.
  //
  // This used to take a second branch when a store already existed: assign
  // `existing.trx = trx`, call `fn()`, and restore the previous value in a
  // `finally`. That `finally` is SYNCHRONOUS and `fn` is not. `fn()` returns a
  // promise the instant it hits its first `await`, the `finally` runs right
  // then, and the transaction is put back to `undefined` before the handler has
  // issued a single query. Everything after that first await — which is all of
  // a request handler — ran with no tenant transaction at all.
  //
  // `ctx.db` resolves through `getCurrentTenantTrx()` and falls back to the
  // global pool, which on a standard install connects as a superuser, which RLS
  // does not apply to. So 302 `tenant_isolation` policies across 350 extension
  // tables were inert on the request path: reads crossed tenants, updates ran
  // without a tenant predicate, and every row an extension wrote landed in the
  // DEFAULT tenant because the column default reads a GUC that was never set.
  // An audit measured it as CRM returning 12 rows where the core returned 11,
  // and rode it all the way to deleting the instance administrator through a
  // SCIM token issued for an ordinary tenant.
  //
  // The branch existed for a good reason — background jobs have no store, and
  // `ctx.db` used to fall through to the global pool inside every scheduled
  // task — and it was written to reuse an open store so a nested call would not
  // lose the domain. It fixed the untested path and broke the tested one, then
  // went unnoticed because the branch that WORKS is the one jobs take, and jobs
  // are where the tests are.
  //
  // AsyncLocalStorage already does exactly what the manual save/restore was
  // reaching for, and does it per async context rather than per shared object,
  // so nesting is correct by construction. The domain of an enclosing store is
  // carried forward so the original intent — a nested `withTenantIsolation`
  // inside a request keeps its domain — still holds.
  const existing = store.getStore();
  return store.run(
    {
      domain: existing?.domain ?? tenantId,
      trx,
      trxTenant: tenantId,
      afterCommit: { jobs: [], undo: [], state: 'open', outer: existing },
    },
    fn,
  );
}

export function getCurrentDomain(): string {
  return store.getStore()?.domain ?? DEFAULT_TENANT_ID;
}

/**
 * The domain, or `null` when no tenant context was ever established.
 *
 * `getCurrentDomain()` answers DEFAULT_TENANT_ID for both "we are in the root
 * tenant" and "nobody opened a store", which is right for authorization DOMAIN
 * resolution — a background job should read the root tenant's policies — and
 * wrong for any check that asks WHICH tenant we are in.
 *
 * `requireInstanceAdmin` asked the second question with the first spelling, and
 * that was an escalation: a request whose tenant could not be resolved has no
 * store, reads as the root tenant, and a delegated `tenant_admin` then passes
 * the instance-wide gate. Measured 2026-09-04 against `/api/admin/rls` — the
 * route that manages the row policies — 403 with a real tenant slug and 200
 * with one that does not exist.
 */
export function getCurrentDomainOrNull(): string | null {
  return store.getStore()?.domain ?? null;
}

/**
 * Record the current request/job tenant transaction in the ALS store. Called by
 * the tenant middleware (and the job-context factory) right after
 * `withTenantIsolation` opens the transaction. No-op outside a store (boot/CLI).
 */
export function setCurrentTenantTrx(trx: Database): void {
  const s = store.getStore();
  if (s) s.trx = trx;
}

/**
 * The active request/job tenant transaction, or `undefined` when there is none
 * (boot, CLI, or a background path that didn't establish tenant context).
 * An extension's `ctx.db` resolves this so its queries are RLS-scoped to the
 * current tenant; callers fall back to the global pool when it's undefined.
 */
/**
 * Run `fn` as if no tenant transaction were open.
 *
 * For work that must NOT run under `zveltio_rls`: reading Better Auth's tables.
 * `session`, `account`, `user`, `verification` and `twoFactor` carry no RLS by
 * design (migration 044) and `zveltio_rls` is deliberately not granted SELECT on
 * them — an extension holding that role must never read `session.token`.
 *
 * So a session lookup inside the tenant transaction asks a role that is
 * forbidden to answer, and `permission denied` does not merely fail the lookup:
 * it ABORTS the transaction, so every later statement on that connection answers
 * "current transaction is aborted". One forbidden read poisons the rest of the
 * request — measured under load as 35 permission errors and 84 aborted-transaction
 * errors in a single run, surfacing as 401s and 500s on requests that had nothing
 * to do with any of it.
 *
 * Applied once, around `getSession` in `initAuth`, rather than at the 55 engine
 * and 99 extension call sites that ask for a session.
 *
 * `store.run` with a fresh object, never mutation — for the reason written above
 * `runWithTenantTrx`: a synchronous `finally` restoring a mutated field fires at
 * `fn`'s first await, long before it is done.
 */
export function runWithoutTenantTrx<T>(fn: () => T): T {
  const s = store.getStore();
  if (!s?.trx) return fn();
  return store.run({ ...s, trx: undefined, trxTenant: undefined, heldTrx: s.trx }, fn);
}

/**
 * Run `fn` outside every tenant context: no domain, no transaction, no
 * after-commit queue — what background work started at boot runs in.
 *
 * For a loop that must never act for a request, whatever context it is resumed
 * in. The pg-boss DDL workers are one: on the pg-driver CI lane a worker was
 * measured running its handler inside a request's `withTenantIsolation` store,
 * long after that transaction had committed, so `ctx.db` resolved to the dead
 * transaction and every job failed on "Transaction is already committed".
 */
export function runOutsideTenantContext<T>(fn: () => T): T {
  return store.exit(fn);
}

/**
 * Stands in for the pool where an unscoped query must not run. Every use throws,
 * so an extension's `ctx.db` cannot fall through to the pool — which answers for
 * no firm (DR-03), or for every firm on a superuser. `then` stays undefined so
 * the handle is not mistaken for a promise.
 */
const UNSCOPED_REFUSED = new Proxy({} as Database, {
  get(_target, prop) {
    if (prop === 'then' || typeof prop === 'symbol') return undefined;
    throw new Error(
      'no tenant transaction is open here: wrap this database work in ' +
        'withTenantIsolation (ctx.internals.withTenantIsolation in an extension)',
    );
  },
});

/**
 * Run `fn` as `tenantId` with NO transaction open, for work that waits on
 * something slow between its database calls — an AI task waiting on the model.
 *
 * A transaction held across that wait sits `idle in transaction` and is killed
 * at `idle_in_transaction_session_timeout`, so such work opens a short
 * `withTenantIsolation` around each stretch of database work instead. The
 * domain stays `tenantId`, so permission checks resolve that firm, and an
 * extension's `ctx.db` outside those stretches is refused (`poolOrRefusal`)
 * rather than quietly unscoped.
 *
 * Not a stand-in in `trx`: "is a transaction open" is what `onAfterCommit`,
 * the event bus and the webhook trigger ask of that field, and here none is.
 */
export function runAsTenantWithoutTransaction<T>(tenantId: string, fn: () => T): T {
  return store.run({ domain: tenantId, refuseUnscoped: true }, fn);
}

/**
 * `pool` outside every tenant context, and inside a transaction; refused in a
 * context that names a firm and holds no transaction — a `TXN_SKIP_PREFIXES`
 * route, the outer context an `onAfterCommit` job runs in, or one marked so
 * (above). There an insert made for firm B once took the column default and
 * landed in root.
 *
 * The root firm too (DR-03): the pool answered for it only while no tenant
 * meant the root tenant. It now means none, so the pool would read nothing and
 * a write would fail on the policy, with a message that names neither the cause
 * nor the remedy this one does.
 */
export function poolOrRefusal(pool: Database): Database {
  const s = store.getStore();
  if (!s || s.trx) return pool;
  return UNSCOPED_REFUSED;
}

/**
 * Run `fn` once the request's transaction has committed.
 *
 * Outside a transaction there is nothing to wait for, so it runs immediately —
 * which is what a background job or a boot reconciler wants, and what a route
 * the tenant middleware opens no transaction for gets: its store has a domain
 * and no transaction, and work queued there used to wait for a commit that
 * would never come.
 */
export function onAfterCommit(fn: () => void | Promise<void>): void {
  const current = store.getStore();
  const queue = current?.trx ? current.afterCommit : undefined;
  if (!queue) {
    void runAfterCommitJob(fn);
    return;
  }
  if (queue.state === 'open') queue.jobs.push(fn);
  else if (queue.state === 'committed') {
    // Late: the queue has been run. Run this one now, outside the finished
    // transaction, exactly where the queued ones ran.
    const run = () => void runAfterCommitJob(fn);
    if (queue.outer) store.run(queue.outer, run);
    else store.exit(run);
  }
  // 'rolled-back': dropped, like everything queued before the rollback.
}

/**
 * Run `fn` if the current transaction rolls back: what it wrote outside the
 * database (an extension route's stored bytes, ADR 0034) goes with its rows.
 * Outside a transaction, or once it committed, nothing is undone.
 */
export function onAfterRollback(fn: () => void | Promise<void>): void {
  const current = store.getStore();
  const queue = current?.trx ? current.afterCommit : undefined;
  if (queue?.state === 'open') queue.undo.push(fn);
  else if (queue?.state === 'rolled-back') void runAfterCommitJob(fn);
}

/** The queue of the transaction in the current context. For `withTenantIsolation`. */
export function currentAfterCommitQueue(): AfterCommitQueue | undefined {
  return store.getStore()?.afterCommit;
}

/**
 * Mark the transaction settled and take what it queued: after a rollback, only
 * what `onAfterRollback` queued. Synchronous with the state change, so a job queued from here on is
 * run or dropped by `onAfterCommit` itself and none falls between the two.
 */
export function settleAfterCommit(
  queue: AfterCommitQueue,
  committed: boolean,
): Array<() => void | Promise<void>> {
  queue.state = committed ? 'committed' : 'rolled-back';
  const { jobs, undo } = queue;
  queue.jobs = [];
  queue.undo = [];
  return committed ? jobs : undo;
}

/**
 * One follow-up, isolated: the transaction is already committed and the caller
 * already has its answer, so a failure is logged and goes no further.
 */
export function runAfterCommitJob(job: () => void | Promise<void>): Promise<void> {
  return new Promise<void>((resolve) => resolve(job())).catch((err: Error) => {
    console.warn('[after-commit] queued work failed:', err?.message);
  });
}

/**
 * Mark the open tenant transaction as the request's: `tenantMiddleware`, which
 * ends it with the answer. A job's or a reconciler's is never marked.
 */
export function markRequestTransaction(): void {
  const s = store.getStore();
  if (s?.trx) s.requestEnd = [];
}

/**
 * Have `end` run before the request's transaction commits or rolls back. False
 * outside a request's transaction, and once it is ending: there is none to join.
 */
export function beforeRequestTransactionEnds(end: () => Promise<unknown>): boolean {
  const ends = store.getStore()?.requestEnd;
  if (!ends) return false;
  ends.push(end);
  return true;
}

/** Run what `beforeRequestTransactionEnds` queued; `tenantMiddleware`, before it ends it. */
export async function settleRequestTransaction(): Promise<void> {
  const s = store.getStore();
  const ends = s?.requestEnd;
  if (!s || !ends) return;
  s.requestEnd = undefined;
  s.requestOver = true;
  await Promise.allSettled(ends.map((end) => end()));
}

/**
 * The current transaction as a request's: `open` while work may join it, `over`
 * once it is ending or ended, `none` when it is not a request's (a job, boot).
 */
export function requestTransactionState(): 'open' | 'over' | 'none' {
  const s = store.getStore();
  if (s?.requestOver) return 'over';
  return s?.requestEnd ? 'open' : 'none';
}

export function getCurrentTenantTrx(): Database | undefined {
  return store.getStore()?.trx;
}
// The connection trace charges a request only what its own transaction's context
// takes, including what it takes outside its transaction while holding it (a
// session read under `runWithoutTenantTrx`): that is a second connection too.
export function traceOwner(): Database | undefined {
  const s = store.getStore();
  return s?.trx ?? s?.heldTrx;
}
setTraceOwnerResolver(traceOwner);

/** The tenant the open tenant transaction writes as, or `null` outside one. */
export function getCurrentTrxTenant(): string | null {
  const s = store.getStore();
  return (s?.trx && s.trxTenant) || null;
}

/** Mark this request's reach as its own tenant alone. See `TenantStore`. */
export function setSingleTenantScope(single: boolean): void {
  const current = store.getStore();
  if (current) current.singleTenant = single;
}

/** Record the units this transaction's person may write. See `TenantStore.writeUnits`. */
export function setWriteUnits(tenantId: string, units: readonly string[]): void {
  const current = store.getStore();
  if (current?.trxTenant === tenantId) current.writeUnits = new Set(units);
}

/** Record the request unit's live shares. See `TenantStore.shares`. */
export function setShareSets(
  tenantId: string,
  shares: ShareSets | null,
  shareWrites: ShareSets | null,
): void {
  const current = store.getStore();
  if (current?.trxTenant !== tenantId) return;
  current.shares = shares ?? undefined;
  current.shareWrites = shareWrites ?? undefined;
}

/**
 * The owner units the open tenant transaction's live shares of `collection`
 * open (`read`: every share; `read_write`: those that also write), or none: no
 * share, another transaction, or no tenant transaction. Answered from the store:
 * no query.
 */
export function requestShareUnits(
  collection: string,
  access: 'read' | 'read_write',
): readonly string[] {
  const s = store.getStore();
  if (!s?.trx) return [];
  return (access === 'read' ? s.shares : s.shareWrites)?.get(collection) ?? [];
}

/**
 * Whether the open tenant transaction, opened for `requestUnit`, may write data
 * rows of `rowUnit` in `collection` — a unit of its person's
 * `write_scope: "subtree"` (any collection), or the owner unit of a live
 * `read_write` share of `collection` the request's unit holds (ADR 0080 d7) —
 * or false: neither, another transaction, or a unit outside both. `collection`
 * null (a file route, which writes no collection) asks the write scope alone.
 */
export function mayWriteUnit(
  requestUnit: string,
  rowUnit: string,
  collection: string | null,
): boolean {
  const s = store.getStore();
  if (!s?.trx || s.trxTenant !== requestUnit) return false;
  if (s.writeUnits?.has(rowUnit)) return true;
  return collection !== null && s.shareWrites?.get(collection)?.includes(rowUnit) === true;
}

/**
 * Whether the open tenant transaction's person writes any unit but its own in
 * `collection`: a wider write scope, or a live `read_write` share of it.
 */
export function writesOtherUnits(collection: string | null): boolean {
  const s = store.getStore();
  if (!s?.trx) return false;
  if ((s.writeUnits?.size ?? 0) > 1) return true;
  return collection !== null && (s.shareWrites?.get(collection)?.length ?? 0) > 0;
}

/**
 * A user's membership rows in one tenant: none at all, some but none in force
 * (withdrawn — the reach is NO_UNITS), or one in force.
 */
export type MembershipStanding = 'none' | 'lapsed' | 'active';

/** Record the membership the reach resolved. See `TenantStore.membership`. */
export function setResolvedMembership(
  userId: string,
  tenantId: string,
  standing: MembershipStanding,
): void {
  const current = store.getStore();
  if (current) current.membership = { userId, tenantId, standing };
}

/** Record the god flag the transaction was opened with. See `TenantStore.god`. */
export function setResolvedGod(userId: string, value: boolean): void {
  const current = store.getStore();
  if (current) current.god = { userId, value };
}

/** `userId`'s god flag as this transaction resolved it, or `undefined`. */
export function getResolvedGod(userId: string): boolean | undefined {
  const g = store.getStore()?.god;
  return g && g.userId === userId ? g.value : undefined;
}

/** Record who the current tenant transaction runs as. See `RequestActor`. */
export function setRequestActor(actor: RequestActor): void {
  const current = store.getStore();
  if (current) current.actor = actor;
}

/** Who the current tenant transaction runs as, or `undefined` outside one. */
export function getRequestActor(): RequestActor | undefined {
  return store.getStore()?.actor;
}

/**
 * `userId`'s standing in `tenantId` by the reach this transaction resolved, or
 * `undefined` when it resolved none for them there.
 */
export function getResolvedMembership(
  userId: string,
  tenantId: string,
): MembershipStanding | undefined {
  const m = store.getStore()?.membership;
  return m && m.userId === userId && m.tenantId === tenantId ? m.standing : undefined;
}

/**
 * The tenant to add as an explicit equality, or `null` when one must not be
 * added — no store, no tenant, or a hierarchy is in play.
 */
export function getSingleTenantId(): string | null {
  const current = store.getStore();
  if (!current?.singleTenant) return null;
  return current.domain || null;
}

/**
 * A `Database` that resolves the CURRENT request's tenant transaction, falling
 * back to the pool when there is none. What `ctx.db` has meant for extensions
 * since H-12; core routes never got it.
 *
 * The dialect reserves a pooled connection when a transaction BEGINs and serves
 * every other query through `pool.unsafe()`. So a request inside
 * `withTenantIsolation` has pinned one connection, and each raw-pool query it
 * then makes has to find another free one. At a concurrency near the pool size
 * every request holds one and waits for one, and nothing can release.
 */
/**
 * How many times a request-scoped handle fell through to the raw pool.
 *
 * `createRequestScopedDb` resolves `getCurrentTenantTrx() ?? pool`. That `??` is
 * the quietest failure in the engine: with no transaction open, every
 * `db.selectFrom(...)` runs on the unscoped pool as the engine's own role, so a
 * tenant-scoped read returns every tenant's rows — and nothing throws, warns, or
 * logs. The caller gets data and believes it.
 *
 * The fallback is not itself a bug: boot code and extension load-time work
 * legitimately hold this handle with no request around them. What was missing is
 * any way to TELL the two apart, which is why "just open the transaction later"
 * has never been a small change — getting it wrong is invisible.
 *
 * So: count it, and let a test assert the count. That turns a class of silent
 * cross-tenant reads into a red test, and it is the precondition for Block A,
 * where the transaction stops being held for the whole request.
 *
 * `ZVELTIO_STRICT_TENANT_SCOPE=1` turns the count into a throw, for anyone who
 * wants the failure immediately rather than at the end of a test. Off by
 * default, deliberately: this ships as a diagnostic, not as a behaviour change,
 * and a throw here on a legitimate boot-time call would take a deployment down.
 */
let _unscopedFallbacks = 0;

/** Number of unscoped fallbacks since the last reset. See `_unscopedFallbacks`. */
export function getUnscopedFallbackCount(): number {
  return _unscopedFallbacks;
}

/** Reset the counter — for a test that wants to measure one stretch of work. */
export function resetUnscopedFallbackCount(): void {
  _unscopedFallbacks = 0;
}

/**
 * Kysely entry points that name a table. Only these are counted: reading
 * `db.fn`, `db.dynamic` or an internal property resolves nothing about a tenant
 * and would drown the signal in noise.
 */
const TABLE_ENTRY_POINTS = new Set([
  'selectFrom',
  'insertInto',
  'updateTable',
  'deleteFrom',
  'with',
]);

/**
 * Tables that carry `tenant_id`, learned from the live schema at boot.
 *
 * The counter needs this or it is useless. Its first run flagged three call
 * sites — `middleware/rate-limit.ts` reading `zv_rate_limit_configs`,
 * `ddl-manager.getCollections` reading `zvd_collections`, `routes/tenants.ts`
 * reading `zv_tenants` — and all three are CORRECT: Block B classified every one
 * of those as instance-level, shared across tenants by design. A counter that
 * cannot tell a shared table from a tenant-scoped one reports working code as a
 * leak, which is how a gate gets switched off.
 *
 * Read from `information_schema` rather than a generated list: the answer is
 * derivable from the database itself, so there is nothing to keep in sync and
 * nothing to go stale. Until it is populated the counter stays silent, which is
 * the right answer for boot-time work anyway.
 */
let _tenantScopedTables: Set<string> | null = null;

/** Publish the tenant-scoped table set. Called once at boot, after migrations. */
export function setTenantScopedTables(tables: Iterable<string>): void {
  _tenantScopedTables = new Set([...tables].map((t) => t.toLowerCase()));
}

/** `selectFrom('zvd_x as a')` and `selectFrom('public.zvd_x')` both name `zvd_x`. */
function tableNameOf(arg: unknown): string | null {
  if (typeof arg !== 'string') return null;
  const first = arg.trim().split(/\s+/)[0] ?? '';
  const bare = first.split('.').pop() ?? '';
  return bare ? bare.replace(/"/g, '').toLowerCase() : null;
}

export function createRequestScopedDb(pool: Database): Database {
  return new Proxy({} as Database, {
    get(_dummy, prop: string | symbol) {
      const trx = getCurrentTenantTrx();
      const target = trx ?? pool;

      // `db.transaction()` JOINS the request's transaction instead of nesting.
      //
      // Kysely refuses `transaction()` on a Transaction — "calling the
      // transaction method for a Transaction is not supported" — and nine core
      // route files open one of their own: invitations, flows, insights, the
      // SQL editor, ERD layout, collections, relations, templates, config.
      // Handing them the request's transaction therefore turned every one of
      // those routes into a 500.
      //
      // That is what the first attempt at this got wrong, and it is worth
      // recording HOW: 28 harness tests failed, the failing names were
      // tenants / invitations / SQL editor / backup / saved queries, and the
      // conclusion drawn from the NAMES was "these routes must escape tenant
      // isolation, so this needs a per-route campaign". The change was reverted
      // on that reasoning. Reading the actual error showed something else
      // entirely: not one of those failures was about isolation, they were all
      // this one message, and the fix is here rather than in twenty routes.
      //
      // Joining is also the correct semantics. The route's work becomes part of
      // the transaction the request already has: it commits with it, rolls back
      // with it, and stays inside the same tenant scope — which is more
      // atomic than the separate transaction it used to open, not less.
      //
      // A savepoint only for a read-only scope (see `joinedTransactionBuilder`);
      // otherwise the route's work runs in the request's transaction as before.
      if (prop === 'transaction' && trx) {
        return () =>
          joinedTransactionBuilder(trx, trx, (body, scoped) =>
            scoped
              ? withSavepoint(trx, `zv_req_trx_${++savepointSeq}`, body, (err) => {
                  throw err;
                })
              : body(),
          );
      }

      // `unknown`, not `any`: a proxy reading an arbitrary key off Kysely knows
      // nothing about what comes back, and saying so keeps the narrowing below
      // honest rather than waving the checker through.
      // The fallback, made visible — but only for a table that actually carries a
      // tenant. See `_tenantScopedTables`: the first version counted every call
      // and flagged three pieces of correct code reading shared tables.
      if (!trx && typeof prop === 'string' && TABLE_ENTRY_POINTS.has(prop) && _tenantScopedTables) {
        const inner = (target as unknown as Record<string, (...a: unknown[]) => unknown>)[prop];
        if (typeof inner === 'function') {
          return (...args: unknown[]) => {
            const table = tableNameOf(args[0]);
            if (table && _tenantScopedTables?.has(table)) {
              _unscopedFallbacks++;
              if (process.env.ZVELTIO_STRICT_TENANT_SCOPE === '1') {
                throw new Error(
                  `[tenant-scope] \`db.${prop}('${table}')\` ran with no tenant transaction ` +
                    'open, so it would have used the unscoped pool — and the engine connects as ' +
                    'a superuser, which bypasses row-level security entirely. Open one with ' +
                    'withTenantIsolation(), or reach for the raw pool deliberately. ' +
                    '(ZVELTIO_STRICT_TENANT_SCOPE=1)',
                );
              }
            }
            return inner.apply(target, args);
          };
        }
      }

      const value = (target as unknown as Record<string | symbol, unknown>)[prop];
      if (typeof value !== 'function') return value;

      // Bind, then carry the original's own properties across.
      //
      // Some of what Kysely exposes is a CALLABLE OBJECT, not a plain method:
      // `db.fn` can be invoked as `fn('now', [])` and also carries `fn.count`,
      // `fn.sum` and friends. `Function.prototype.bind` returns a fresh function
      // and copies none of that, so `db.fn.count(...)` became "db.fn.count is
      // not a function" — a failure that looks like the route is wrong and is
      // entirely this proxy's doing.
      const bound = value.bind(target);
      Object.assign(bound, value);
      return bound;
    },
  });
}

/**
 * Publish an API key's identity to the row-rule policies.
 *
 * Sessions are published by `tenantMiddleware` before the transaction opens. A
 * key is not known then — it is resolved inside the handler — so this writes the
 * same settings onto the transaction already in hand. No new connection, one
 * small statement, and only for key traffic.
 *
 * `role` is `api_key`, the same string the engine gives such a caller, so a rule
 * written against `user_role` means the same thing on both sides.
 * `zveltio.user_id` is the key and `zveltio.user_email` empty: who is calling,
 * for the engine's own policies. A row rule's `user_id` and `user_email` resolve
 * to `author` instead (ADR 0028, `rowActor` in rls.ts): the key's issuer, the
 * job's enqueuing user — `''` when it has none, so it owns no row, as
 * `getRlsFilters` resolves them.
 *
 * `issuerRole` is the issuer's role whose column rules bind the key as well
 * (`keyColumnAccess`); `''` when none do — no issuer, or one exempt from them.
 * `issuer` is the issuer whose row rules bind it (`getRlsFilters`), as
 * `RlsIdentity.issuer` describes; absent when none do. `filesAll` is
 * `RlsIdentity.filesAll`: never for a job (ADR 0031).
 */
export async function publishApiKeyActor(
  userId: string,
  bypass: boolean,
  scopes?: unknown,
  issuerGrants?: { all: boolean; grants: string },
  issuerRole = '',
  issuer?: RlsIdentity['issuer'],
  author: { id: string; email: string } = { id: '', email: '' },
  filesAll = false,
): Promise<void> {
  const trx = getCurrentTenantTrx();
  if (!trx) return;
  // The key's scopes, for the collection-permission policies (R1) — met with
  // its issuer's grants when it has one (`validateApiKey`); a job has none.
  const own = encodeApiKeyScopes(scopes);
  const { all, grants } = issuerGrants ? intersectGrants(own, issuerGrants) : own;
  const rows = issuerSettings(issuer);
  await sql`
    SELECT set_config('zveltio.user_id', ${userId}, true),
           set_config('zveltio.user_email', '', true),
           set_config('zveltio.row_user_id', ${author.id}, true),
           set_config('zveltio.row_user_email', ${author.email}, true),
           set_config('zveltio.user_role', 'api_key', true),
           set_config('zveltio.user_roles', 'api_key', true),
           set_config('zveltio.issuer_role', ${issuerRole}, true),
           set_config('zveltio.issuer_rows', ${rows.mode}, true),
           set_config('zveltio.issuer_user_id', ${rows.userId}, true),
           set_config('zveltio.issuer_user_email', ${rows.email}, true),
           set_config('zveltio.issuer_user_role', ${rows.role}, true),
           set_config('zveltio.issuer_user_roles', ${rows.roles}, true),
           set_config('zveltio.actor', 'on', true),
           set_config('zveltio.rls_bypass', ${bypass ? 'on' : 'off'}, true),
           set_config('zveltio.files_all', ${filesAll ? 'on' : 'off'}, true),
           set_config('zveltio.collection_grants', ${grants}, true),
           set_config('zveltio.collection_all', ${all ? 'on' : 'off'}, true),
           set_config('zveltio.columns_all', 'off', true)
  `.execute(trx);
  // Replaced, not mutated: a record taken before this (a worker invocation
  // already dispatched) keeps what it was taken as.
  const current = store.getStore();
  if (current?.actor) {
    current.actor = {
      ...current.actor,
      identity: {
        userId,
        email: '',
        role: 'api_key',
        roles: ['api_key'],
        bypass,
        collectionGrants: grants,
        collectionAll: all,
        issuerRole,
        issuer,
        rowActor: author,
        filesAll,
      },
    };
  }
}
