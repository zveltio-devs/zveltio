/**
 * The read gate: what one caller may read from one collection.
 *
 * Four mechanisms decide it — row policies (`getRlsFilters`), extension query
 * alters (`queryAlterRegistry`), extension entity-access checks
 * (`entityAccessRegistry`, op `view`) and column permissions
 * (`getColumnAccess`). Every read path used to call them one by one, and each
 * new path forgot one: `?as_of=` skipped entity access (#723) and alters
 * (#724); sync pull, `?expand=` and the realtime doors skipped alters and
 * entity access. A read path now asks for a `ReadScope` and uses it; the
 * mechanisms are resolved in one place, so a path cannot pick a subset.
 *
 * Writes are out of scope: they check `update`/`delete` and writable columns,
 * which is a different question.
 */

import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { asEngineRole } from '../role-window.js';
import { checkAccess } from './auth.js';
import { DDLManager } from './ddl-manager.js';
import { queryAlterRegistry } from './query-alter.js';
import { dynamicDb, isUuid, selectReadable } from './write-pipeline.js';
import { servedValues, withheldColumns } from './shape.js';
import type { DynamicRow, RequestUser } from './types.js';
import {
  accessGeneration,
  applyColumnAccess,
  applyRlsFilters,
  entityAccessRegistry,
  getColumnAccess,
  getRlsFilters,
  getSingleTenantId,
  matchesRlsFilters,
  principalReadFilters,
  principalRole,
  requestShareUnits,
  shapeTenantReach,
  type ColumnAccess,
  type RolePrincipal,
} from '../tenancy/index.js';

export type RlsFilter = Awaited<ReturnType<typeof getRlsFilters>>[number];
type ReadUser = Parameters<typeof getRlsFilters>[1];

export interface ReadScope {
  /** The physical table the alters and entity checks are registered against. */
  table: string;
  /**
   * `accessGeneration()` when resolution began. A realtime door delivers by
   * this scope only while it is current (`realtimeScopeCurrent`).
   */
  generation: number;
  /**
   * What this scope lets through, as text: the caller's role, the row filters
   * and the hidden columns. An answer kept for later is filed under it, so one
   * shaped by other rules is never found again, on any instance.
   */
  readonly fingerprint: string;
  /** Row policies, for readers that render them themselves (`?as_of=` in SQL). */
  rls: RlsFilter[];
  columns: ColumnAccess;
  /**
   * An extension alter changes what this caller reads. A reader that has rows
   * but no query (a `?as_of=` snapshot, a realtime event) cannot run an alter,
   * so it must refuse — `admits` does.
   */
  altersRestrict: boolean;
  /**
   * An extension entity-access rule judges this table's rows one by one in
   * code, so a reader that cannot call `keep`/`admits` per row (an Electric
   * shape, filtered by Postgres expressions) must refuse.
   */
  entityChecks: boolean;
  /** Alters + row policies onto a SELECT builder. */
  query<Q>(qb: Q): Q;
  /** The fetched rows entity access lets the caller `view`. */
  keep<R>(rows: R[]): Promise<R[]>;
  /**
   * One row that did not come through `query`: all three row gates in memory.
   * Synchronous unless an entity-access check has to run, so a fan-out with no
   * checks registered delivers in the same tick.
   */
  admits(row: Record<string, unknown>): boolean | Promise<boolean>;
  /**
   * One stored row as a stream may carry it: minus the hidden columns and what
   * REST serves only decrypted (`withheldColumns`), each value as REST answers it
   * (`servedValues`). `admits` judges the row before this, as it is stored.
   */
  shape<R extends Record<string, unknown>>(row: R): R;
  /**
   * Whether the caller may read this column — and so filter, sort or search on
   * it. A predicate reads a column as surely as selecting it: with `shape` alone,
   * `?filter={"secret":{"like":"a%"}}` and a row count gave the hidden value
   * back one character at a time.
   */
  readable(column: string): boolean;
  /** The fields served to no one (`password`, `secret`) that no column rule hides from this caller: it may be asked for them, never shown them. */
  unserved: readonly string[];
}

/**
 * Resolve the gate. Nothing is caught: a failed policy, role or column lookup
 * read as "nothing to filter" is how rows leaked before, so it refuses instead.
 *
 * The role is resolved HERE, from the id, and is the one every mechanism sees.
 * The realtime doors used to resolve it themselves and REST did not, so an
 * extension alter or entity rule read `member` on a socket and `undefined` on
 * `GET /api/data` — one rule, two answers. A role passed in is overwritten.
 */
export async function readScope(
  db: Database,
  collection: string,
  given: ReadUser,
  authType: 'session' | 'api_key' | 'anonymous',
): Promise<ReadScope> {
  // Before any lookup: one that straddles a change is resolved as already stale.
  const generation = accessGeneration();
  const role = await principalRole(given.id);
  const user = { ...given, role };
  const rls = await getRlsFilters(collection, user, authType, 'read');
  const columns = await getColumnAccess(db, collection, role, user);
  return scopeOf(db, collection, user, rls, columns, generation);
}

/**
 * ADR 0080 d5: the owner units whose rows of `collection` `tenantId`'s live
 * shares open, each with the instant its share expires (`Infinity`: never).
 * One indexed read of `zv_tenant_shares` as the engine: the request role reads
 * none of it, so inside a request transaction it runs in an engine role window
 * on that transaction (`asEngineRole`), never on a second connection.
 */
async function liveShares(
  db: Database,
  collection: string,
  tenantId: string,
): Promise<Map<string, number>> {
  if (!isUuid(tenantId)) return new Map();
  const r = await asEngineRole(db, () =>
    sql<{ u: string; exp: Date | null }>`
      SELECT owner_tenant_id::text AS u, expires_at AS exp FROM zv_tenant_shares
       WHERE grantee_tenant_id = ${tenantId}::uuid AND collection = ${collection}
         AND (expires_at IS NULL OR expires_at > now())`.execute(db),
  );
  return new Map(r.rows.map((x) => [x.u, x.exp ? new Date(x.exp).getTime() : Infinity]));
}

/**
 * The units a read of `collection` in `tenantId` reaches, for a reader that
 * filters outside the policy: `base` the reader's reach (or the tree, ADR 0074
 * §4), `shares` the owner units the unit's live shares add (ADR 0080 d5) and
 * when each closes. A tree already holds every unit a share can name (d3).
 */
async function reachOf(
  db: Database,
  collection: string,
  userId: string | null,
  tenantId: string,
): Promise<{ base: string[] | 'all'; shares: Map<string, number> }> {
  const def = await DDLManager.getCollection(db, collection);
  const tree = def?.read_reach === 'tree';
  const base = await shapeTenantReach(db, userId, tenantId, tree);
  const shares = base === 'all' || tree ? new Map() : await liveShares(db, collection, tenantId);
  return { base, shares };
}

/**
 * ADR 0074 §4: the units a read of `collection` reaches, for a reader that
 * filters outside the policy (an Electric shape, a realtime fan-out): the
 * request's tree for a `readReach: "tree"` collection, the reader's own reach
 * otherwise — the set the collection's policy uses — plus, ADR 0080 d5, the
 * owner units of the unit's live shares of `collection`. `until`: when the
 * earliest of those shares expires (`Infinity` when none does).
 */
export async function collectionReadTenants(
  db: Database,
  collection: string,
  userId: string | null,
  tenantId: string,
): Promise<{ tenants: string[] | 'all'; until: number }> {
  const { base, shares } = await reachOf(db, collection, userId, tenantId);
  if (base === 'all') return { tenants: 'all', until: Infinity };
  return {
    tenants: [...new Set([...base, ...shares.keys()])],
    until: Math.min(Infinity, ...shares.values()),
  };
}

/**
 * The same question inside a request's transaction: the explicit `tenant_id =`
 * a read of `collection` may add beside the policy (`getSingleTenantId`), or
 * null. Never for a tree collection, nor for one the request's unit holds a
 * live share of (ADR 0080 d5, from the store, no query): it would hide the
 * other units' rows.
 */
export async function collectionScopeId(db: Database, collection: string): Promise<string | null> {
  const def = await DDLManager.getCollection(db, collection);
  if (def?.read_reach === 'tree' || requestShareUnits(collection, 'read').length > 0) return null;
  return getSingleTenantId();
}

/** A realtime door's gate: the read gate plus the tenants whose writes it hears. */
export interface RealtimeScope extends ReadScope {
  /** Whether a write made in `tenantId` is one this caller reads (DR-33). */
  reaches(tenantId: string | null): boolean;
}

/**
 * `readScope` for a realtime subscription opened in `tenantId`: a write is
 * delivered when its tenant is in the reach `GET` reads (ADR 0058 decision 6),
 * not only when it equals the subscriber's. The reach is resolved after the
 * generation is taken, so a tree or reach change — `reconcileRules`
 * fingerprints them — makes this scope stale like a rule change, and the sweep
 * re-resolves it. `null` (no tenant) matches only `null`. A share (ADR 0080)
 * adds its owner unit until the share expires; adding, changing or removing
 * one sweeps (`routes/tenants.ts`).
 */
export async function realtimeScope(
  db: Database,
  collection: string,
  user: ReadUser,
  authType: 'session' | 'api_key' | 'anonymous',
  tenantId: string | null,
): Promise<RealtimeScope> {
  const scope = await readScope(db, collection, user, authType);
  const { base, shares } =
    tenantId === null
      ? { base: [] as string[], shares: new Map<string, number>() }
      : await reachOf(db, collection, authType === 'session' ? user.id : null, tenantId);
  return Object.assign(scope, {
    reaches: (t: string | null) => {
      if (t === null || tenantId === null) return t === tenantId;
      if (base === 'all' || base.includes(t)) return true;
      // ADR 0080: a shared unit is heard until its share expires, with no sweep.
      return Date.now() < (shares.get(t) ?? 0);
    },
  });
}

/**
 * What a role principal (ADR 0004: a flow, a webhook, a data trigger) reads of
 * one record that did not come through a query — a write's outbound payload:
 * `null` when Casbin, a row rule or an extension gate hides it from the role,
 * otherwise the record minus the columns the role may not read. The payload is
 * that role's, never the writer's.
 */
export async function principalRecord(
  db: Database,
  collection: string,
  principal: RolePrincipal,
  record: Record<string, unknown>,
  /**
   * `record` is already a view this principal was admitted to (a replayed
   * webhook delivery): its row rules are not asked again of a record missing
   * the columns they read. The read grant and the columns still are.
   */
  admitted = false,
): Promise<Record<string, unknown> | null> {
  if (!principal.allows(collection, 'read')) return null;
  const generation = accessGeneration();
  const { identity } = principal;
  const user = { id: '', email: '', role: identity.role };
  const granted = identity.columnsAll
    ? { hidden: new Set<string>(), readOnly: new Set<string>() }
    : await getColumnAccess(db, collection, identity.role);
  const rls = await principalReadFilters(collection, identity);
  const scope = await scopeOf(db, collection, user, rls, granted, generation);
  return admitted || (await scope.admits(record)) ? scope.shape(record) : null;
}

async function scopeOf(
  db: Database,
  collection: string,
  user: ReadUser,
  rls: RlsFilter[],
  granted: ColumnAccess,
  generation: number,
): Promise<ReadScope> {
  const table = DDLManager.getTableName(collection);
  // A field no one is served (`password`) is hidden from every reader.
  const def = await DDLManager.getCollection(db, collection);
  const { unserved, sealed } = withheldColumns(def);
  const columns: ColumnAccess =
    unserved.length === 0
      ? granted
      : { ...granted, hidden: new Set([...granted.hidden, ...unserved]) };
  // Lazy: the probe runs every alter once more, which only a reader without a
  // query needs. Eager, every live read called each extension alter twice.
  let restricts: boolean | undefined;
  const altersRestrict = () =>
    (restricts ??= queryAlterRegistry.restricts(dynamicDb(db), table, user));
  const viewable = (row: unknown) => entityAccessRegistry.isAllowed(table, row, user, 'view');

  return {
    table,
    generation,
    get fingerprint() {
      return JSON.stringify([user.role, rls, [...columns.hidden].sort()]);
    },
    rls,
    columns,
    get altersRestrict() {
      return altersRestrict();
    },
    get entityChecks() {
      return entityAccessRegistry.hasChecksFor(table);
    },
    query: (qb) => applyRlsFilters(queryAlterRegistry.applyAll(qb, table, user), rls),
    keep: async (rows) => {
      if (!entityAccessRegistry.hasChecksFor(table)) return rows;
      const decisions = await Promise.all(rows.map(viewable));
      return rows.filter((_, i) => decisions[i] === true);
    },
    admits: (row) => {
      if (altersRestrict()) return false;
      if (rls.length > 0 && !matchesRlsFilters(row, rls)) return false;
      return entityAccessRegistry.hasChecksFor(table) ? viewable(row) : true;
    },
    shape: (row) => {
      const visible = applyColumnAccess(row, columns) as typeof row;
      if (!sealed.some((k) => k in visible)) return servedValues(visible, def) as typeof row;
      const out: Record<string, unknown> = { ...visible };
      for (const k of sealed) delete out[k];
      return servedValues(out, def) as typeof row;
    },
    readable: (column) => !columns.hidden.has('*') && !columns.hidden.has(column),
    unserved: granted.hidden.has('*') ? [] : unserved.filter((f) => !granted.hidden.has(f)),
  };
}

/**
 * The rows of `collection` with these ids that the caller may read, exactly as
 * a direct read of it answers: null without read on the collection. What a
 * relation shows of its target (`?expand=`) and what a new link needs of it
 * (ADR 0102) are this one question. `idsOnly`: the ids alone, when no
 * extension rule has to see the whole row.
 */
export async function readableRows(
  db: Database,
  collection: string,
  ids: string[],
  user: RequestUser,
  authType: Parameters<typeof readScope>[3],
  idsOnly = false,
): Promise<{ rows: DynamicRow[]; columns: ColumnAccess } | null> {
  if (!(await checkAccess(db, user, collection, 'read'))) return null;
  const scope = await readScope(db, collection, user, authType);
  let query = (await selectReadable(db, scope.table)).where('id', 'in', ids);
  if (idsOnly && !scope.entityChecks) query = query.clearSelect().select('id');
  const rows: DynamicRow[] = await scope.query(query).execute();
  return { rows: await scope.keep(rows), columns: scope.columns };
}

/**
 * Whether one stored record passes every row gate for this caller — the same
 * question `GET /api/data/:collection/:id` answers. Anything attached to a
 * record by id (comments) asks it first: a row the caller cannot fetch is one
 * whose attachments they cannot read or add to. Collection-level permission is
 * the caller's to check; this is the row.
 */
export async function recordReadable(
  db: Database,
  effectiveDb: Database,
  collection: string,
  id: string,
  user: ReadUser,
  authType: 'session' | 'api_key' | 'anonymous',
): Promise<boolean> {
  if (!isUuid(id) || !(await DDLManager.getCollection(db, collection))) return false;
  const scope = await readScope(db, collection, user, authType);
  const row = await scope
    .query((await selectReadable(effectiveDb, scope.table)).where('id', '=', id))
    .executeTakeFirst();
  return !!row && (await scope.keep([row])).length > 0;
}

/**
 * How long a queued verdict may take before it counts as a refusal. Without a
 * bound, one entity-access check that never settles held every later event
 * for that subscriber forever — the socket stayed open and silent, and the
 * queue grew with each write.
 */
export const VERDICT_TIMEOUT_MS = 5_000;

/**
 * Deliver in the order events arrived, even when some verdicts are async.
 *
 * A realtime fan-out is synchronous and per subscriber; an entity-access check
 * is async. Sending each event when its own check settles would let a later
 * write overtake an earlier one on the same socket. So once one verdict is
 * pending, every later event for that subscriber queues behind it. A verdict
 * that rejects, or does not settle within `timeoutMs`, drops the event: a check
 * that cannot answer does not admit.
 */
export function inOrder(
  queue: { pending?: Promise<void> },
  verdict: boolean | Promise<boolean>,
  send: () => void,
  timeoutMs = VERDICT_TIMEOUT_MS,
): void {
  if (verdict === false) return;
  if (verdict === true && !queue.pending) {
    send();
    return;
  }
  // Handled now, not when the queue reaches it: a verdict that rejects while an
  // earlier one is pending was an unhandled rejection, and the engine exits on
  // those.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const admitted = Promise.race([
    Promise.resolve(verdict).catch(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
  const next = (queue.pending ?? Promise.resolve())
    .then(() => admitted)
    .then((ok) => {
      if (ok) send();
    })
    .catch(() => {});
  queue.pending = next;
  void next.then(() => {
    if (queue.pending === next) queue.pending = undefined;
  });
}
