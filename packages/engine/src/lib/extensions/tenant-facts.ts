/**
 * Read-only facts about the running tenant that extensions used to compute with
 * raw SQL on engine tables (`"user"`, `zv_tenant_users`, `zv_tenants`,
 * `zv_settings`, `pg_class`, `zvd_permissions`) — refused since #858.
 *
 * Each answer is scoped by the ENGINE to the tenant the work runs as (the
 * domain in the async context), never by an argument, so an extension cannot
 * ask about a tenant it is not serving. On a multi-tenant instance a number
 * that can only be computed instance-wide (the planner's row estimate) is
 * `null`, not another customer's total.
 */
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { getDb } from '../../db/index.js';
import { auditLog, trackAuditWrite } from '../audit.js';
import type { AuditEventType } from '../audit.js';
import { DDLManager } from '../data/index.js';
import { problem } from '../problem.js';
import {
  activeMembership,
  getCurrentDomainOrNull,
  getCurrentTenantTrx,
  getEnforcer,
  withTenantIsolation,
} from '../tenancy/index.js';

function runningTenant(helper: string): string {
  const tenant = getCurrentDomainOrNull();
  if (!tenant) throw new Error(`ctx.internals.${helper}: no tenant runs here`);
  return tenant;
}

/**
 * True when the instance holds one tenant. Then "the tenant" and "the
 * instance" are the same people, and a single-tenant install needs no
 * membership rows — so its headcount is the `user` table.
 */
async function instanceIsSingleTenant(db: Database): Promise<boolean> {
  const r = await sql<{ n: number }>`SELECT COUNT(*)::int AS n FROM zv_tenants`.execute(db);
  return (r.rows[0]?.n ?? 0) <= 1;
}

export interface MemberCounts {
  /** People with a membership in force in the running tenant. */
  total: number;
  /** Of those, the tenant's owners and admins. */
  admins: number;
}

export async function countMembers(db: Database = getDb()): Promise<MemberCounts> {
  const tenant = runningTenant('countMembers');
  if (await instanceIsSingleTenant(db)) {
    const r = await sql<{ total: number; admins: number }>`
      SELECT COUNT(*)::int AS total,
             (COUNT(*) FILTER (WHERE role IN ('god', 'admin')))::int AS admins
        FROM "user"
    `.execute(db);
    return { total: r.rows[0]?.total ?? 0, admins: r.rows[0]?.admins ?? 0 };
  }
  const r = await sql<{ total: number; admins: number }>`
    SELECT COUNT(*)::int AS total,
           (COUNT(*) FILTER (WHERE role IN ('owner', 'admin')))::int AS admins
      FROM zv_tenant_users
     WHERE tenant_id = ${tenant}::uuid AND ${activeMembership()}
  `.execute(db);
  return { total: r.rows[0]?.total ?? 0, admins: r.rows[0]?.admins ?? 0 };
}

export interface DataStats {
  /** Registered collections. */
  collections: number;
  /**
   * Planner estimate of rows across collection tables. `null` on a
   * multi-tenant instance: the estimate counts every tenant's rows.
   */
  records_estimate: number | null;
}

export async function getDataStats(db: Database = getDb()): Promise<DataStats> {
  runningTenant('getDataStats');
  const collections = (await DDLManager.getCollections(db)).length;
  if (!(await instanceIsSingleTenant(db))) return { collections, records_estimate: null };
  const r = await sql<{ n: string }>`
    SELECT COALESCE(SUM(GREATEST(reltuples, 0)), 0)::bigint AS n
      FROM pg_class
     WHERE relkind = 'r'
       -- Collection tables only: engine metadata (zvd_collections,
       -- zvd_permissions, …) shares the prefix and is not a customer record.
       AND relname IN (SELECT 'zvd_' || name FROM zvd_collections)
  `.execute(db);
  return { collections, records_estimate: Number(r.rows[0]?.n ?? 0) };
}

/**
 * Role names in force in the running tenant: grants made in it or in every
 * tenant (`'*'`), plus `member`. Not `god`: that is the `"user".role` instance
 * attribute, never granted, so nothing keyed on a role name ever matches it
 * (a layout saved for it applied to no one). `listAllRoles()` reads
 * every tenant's grants, which names another customer's custom roles.
 */
export async function listRoles(): Promise<string[]> {
  const tenant = runningTenant('listRoles');
  const e = await getEnforcer();
  const set = new Set<string>(['member']);
  for (const row of ((await e.getNamedGroupingPolicy('g')) ?? []) as string[][]) {
    const [, role, domain] = row;
    if (role && (domain === tenant || domain === '*' || domain === undefined)) set.add(role);
  }
  return [...set].sort();
}

/**
 * A setting the instance publishes (`is_public`). Non-public settings hold
 * credentials (SMTP, storage, AI keys) and stay engine-only.
 */
export async function getPublicSetting(key: string, db: Database = getDb()): Promise<unknown> {
  const r = await sql<{ value: unknown }>`
    SELECT value FROM zv_settings WHERE key = ${key} AND is_public = true
  `.execute(db);
  if (r.rows.length === 0) return null;
  const raw = r.rows[0]?.value;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export interface ExtensionAuditEvent {
  type: string;
  userId?: string;
  resourceId?: string;
  resourceType?: string;
  metadata?: Record<string, unknown>;
  ip?: string;
}

/**
 * Write an audit row for an extension. `metadata.extension` is the engine's
 * record of who wrote it — set after the caller's metadata, so an extension
 * cannot write a row that reads as another's (or as the engine's own).
 *
 * The row belongs to the running tenant, written in a transaction of its own
 * for it (the policy admits a tenant row only from that tenant's transaction),
 * and not in the caller's: a failed audit write must not abort the request.
 * Where no tenant runs it is an instance-level row.
 */
export function auditAs(caller: string, event: ExtensionAuditEvent): Promise<void> {
  if (typeof event?.type !== 'string' || event.type.length === 0 || event.type.length > 100) {
    return Promise.reject(new Error('ctx.internals.audit: event.type must be a 1-100 char string'));
  }
  // Named fields, not a spread: a `tenantId` the type does not declare reached
  // auditLog and wrote the row into that tenant's trail.
  const row = {
    type: event.type as AuditEventType,
    userId: event.userId,
    resourceId: event.resourceId,
    resourceType: event.resourceType,
    ip: event.ip,
    metadata: { ...(event.metadata ?? {}), extension: caller },
  };
  const tenant = getCurrentDomainOrNull();
  // Tracked from the start: the write inside the transaction registers only
  // once the transaction has begun.
  return tenant
    ? trackAuditWrite(withTenantIsolation(tenant, (trx) => auditLog(trx, row)))
    : auditLog(getDb(), row);
}

/**
 * An id (`u_…`, a uuid, `apikey:<uuid>`) or an enum-like token (`csv`,
 * `invoice.paid`): no space, `@`, `+`, quote or `=`, so an email, a name, a
 * phone number written `+40…` or a filter expression does not pass.
 * ponytail: a heuristic; a single-word name or a bare digit string still reads
 * as a token. A declared metadata schema per event type is the upgrade path.
 */
const ID_OR_TOKEN = /^[A-Za-z0-9][\w.:/-]{0,199}$/;

const idOrScalar = (v: unknown): boolean =>
  v === null ||
  typeof v === 'boolean' ||
  (typeof v === 'number' && Number.isFinite(v)) ||
  (typeof v === 'string' && ID_OR_TOKEN.test(v));

/**
 * `ctx.internals.audit`: an extension's own audit row (extension-api v2 entry
 * 12). The trail keeps ids only (ADR 0060 decision 2), so metadata is a flat
 * object whose keys are tokens and whose values are ids, numbers, booleans,
 * enum-like tokens, `null`, or lists of those; anything else is refused before
 * a row is written. The refusal names the keys, never the values.
 *
 * Here and not in `auditAs`: the engine's own rows through it (`sign-in.ts`,
 * `as-system.ts`) carry the user agent and IdP subject ADR 0060's amendment
 * keeps, and `asSystem`'s `reason` (v2 entry 11 and its own contract).
 */
export function auditForExtension(caller: string, event: ExtensionAuditEvent): Promise<void> {
  const metadata: unknown = event?.metadata ?? {};
  const bad =
    typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)
      ? ['(metadata is not an object)']
      : Object.entries(metadata)
          .filter(
            ([k, v]) =>
              !ID_OR_TOKEN.test(k) || !(Array.isArray(v) ? v.every(idOrScalar) : idOrScalar(v)),
          )
          .map(([k]) => (ID_OR_TOKEN.test(k) ? k : '(a key that is not a token)'));
  if (bad.length > 0) {
    return Promise.reject(
      problem(
        'audit_metadata_refused',
        422,
        `ctx.internals.audit: metadata ${bad.join(', ')} holds a value that is not an id, a number, ` +
          'a boolean or an enum-like token; the audit trail keeps ids only (ADR 0060)',
        { keys: bad },
      ),
    );
  }
  return auditAs(caller, event);
}

export interface AuditActivity {
  id: string;
  event_type: string;
  user_id: string | null;
  resource_type: string | null;
  resource_id: string | null;
  created_at: Date;
}

export interface AuditActivityQuery {
  /** At most 100; 20 when absent. */
  limit?: number;
  eventType?: string;
  resourceType?: string;
  /** Only rows at or after this instant. */
  since?: Date | string;
}

const AUDIT_ACTIVITY_MAX = 100;

/**
 * The running tenant's recent audit rows, newest first. No `metadata` and no
 * `ip`: those carry what the writer chose to record, which is not this
 * extension's to read.
 *
 * Read inside a tenant transaction — the caller's, or one opened for the
 * running tenant — so the policy binds on a plain-role install, where the pool
 * would see the default firm only. The explicit `tenant_id` filter narrows a
 * wider reach (god's, a subtree's) to the running tenant, and keeps out the
 * instance-level rows a superuser connection would otherwise return.
 */
export async function readAuditActivity(query: AuditActivityQuery = {}): Promise<AuditActivity[]> {
  const tenant = runningTenant('readAuditActivity');
  const limit = Math.min(
    Math.max(Math.trunc(Number(query.limit ?? 20)) || 1, 1),
    AUDIT_ACTIVITY_MAX,
  );
  const since = auditSince('readAuditActivity', query.since);
  const read = (trx: Database) => {
    let q = trx
      .selectFrom('zv_audit_log')
      .select(['id', 'event_type', 'user_id', 'resource_type', 'resource_id', 'created_at'])
      .where('tenant_id', '=', tenant)
      .orderBy('created_at', 'desc')
      .limit(limit);
    if (query.eventType) q = q.where('event_type', '=', query.eventType);
    if (query.resourceType) q = q.where('resource_type', '=', query.resourceType);
    if (since) q = q.where('created_at', '>=', since);
    return q.execute();
  };
  const trx = getCurrentTenantTrx();
  return trx ? read(trx) : withTenantIsolation(tenant, read);
}

function auditSince(helper: string, value: Date | string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const since = new Date(value);
  if (Number.isNaN(since.getTime()))
    throw new Error(`ctx.internals.${helper}: since is not a date`);
  return since;
}

/**
 * How many of the running tenant's audit rows match — a number, so ungated
 * like the other facts: no row, actor or resource leaves. Same tenant filter
 * and transaction as `readAuditActivity`; `since` is required, so the count is
 * a range scan on `(tenant_id, created_at)` (migration 041), never the
 * tenant's whole history.
 */
export async function countAuditActivity(query: {
  since: Date | string;
  eventType?: string;
  resourceType?: string;
}): Promise<number> {
  const tenant = runningTenant('countAuditActivity');
  const since = auditSince('countAuditActivity', query?.since);
  if (!since) throw new Error('ctx.internals.countAuditActivity: since is required');
  const count = async (trx: Database) => {
    let q = trx
      .selectFrom('zv_audit_log')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('tenant_id', '=', tenant)
      .where('created_at', '>=', since);
    if (query.eventType) q = q.where('event_type', '=', query.eventType);
    if (query.resourceType) q = q.where('resource_type', '=', query.resourceType);
    return Number((await q.executeTakeFirst())?.n ?? 0);
  };
  const trx = getCurrentTenantTrx();
  return trx ? count(trx) : withTenantIsolation(tenant, count);
}
