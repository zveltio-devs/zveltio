/**
 * The Advisor (ADR 0096): what this instance leaves open, lacks or lets fail, each
 * with where it is repaired. It reads only. A result is kept an hour; health reads
 * it too, so an instance somebody watches is examined hourly, with no clock of its own.
 */
import { type RawBuilder, sql } from 'kysely';
import type { Database } from '../db/index.js';
import { stoppedChains } from './audit.js';
import { isProduction } from './operational-modes.js';
import { withEveryTenant } from './tenancy/index.js';

export type AdvisorLevel = 'critical' | 'warning' | 'info';

export interface AdvisorItem {
  /** Names the item within its check, the same on every run: what an accepted item is kept by. */
  id: string;
  /** What a person calls it: a collection, a key's name, an address. */
  label: string;
  /** Facts of this item, for the text beside it. */
  detail?: Record<string, string | number | string[] | null>;
  /** The unit it belongs to, where it belongs to one. */
  tenant?: string;
  /** An administrator said this one is meant. */
  accepted: boolean;
}

export interface AdvisorFinding {
  check: string;
  level: AdvisorLevel;
  /** Items not accepted, and how many of all there are; `items` holds at most `ITEM_LIMIT`. */
  open: number;
  total: number;
  items: AdvisorItem[];
}

export interface AdvisorReport {
  ranAt: string;
  findings: AdvisorFinding[];
  /** Checks that could not run, with the reason: silence would read as "nothing found". */
  failed: { check: string; error: string }[];
}

type Row = Omit<AdvisorItem, 'accepted'>;
interface Check {
  check: string;
  level: AdvisorLevel;
  run: (db: Database) => Promise<Row[]>;
}

export const ADVISOR_ACCEPTED_KEY = 'advisor_accepted';
const ITEM_LIMIT = 100;
const HOUR_MS = 3_600_000;
const LEVELS: AdvisorLevel[] = ['critical', 'warning', 'info'];

const rows = async (db: Database, query: RawBuilder<Row>): Promise<Row[]> =>
  (await query.execute(db)).rows;

/** The grants of the anonymous visitor (`public`, ADR 0017) that hold one of `actions`. */
const openTo = (db: Database, actions: string[]) =>
  rows(
    db,
    sql<Row>`
      SELECT p.v1 || ':' || p.v2 AS id, p.v2 AS label,
             jsonb_build_object('actions', jsonb_agg(DISTINCT p.v3)) AS detail,
             COALESCE(t.name, NULLIF(p.v1, '*')) AS tenant
        FROM zvd_permissions p LEFT JOIN zv_tenants t ON t.id::text = p.v1
       WHERE p.ptype = 'p' AND p.v0 = 'public' AND p.v3 = ANY(${actions})
       GROUP BY p.v1, p.v2, t.name`,
  );

const usableKey = sql`k.is_active AND (k.expires_at IS NULL OR k.expires_at > now())`;
const keys = (db: Database, detail: RawBuilder<unknown>, where: RawBuilder<unknown>) =>
  rows(
    db,
    sql<Row>`
      SELECT k.id::text AS id, k.name AS label, ${detail} AS detail, t.name AS tenant
        FROM zv_api_keys k LEFT JOIN zv_tenants t ON t.id = k.tenant_id
       WHERE ${usableKey} AND ${where}
       ORDER BY k.created_at`,
  );

/** Someone who administers: the instance, or a unit. */
const administrates = sql`(u.role = 'god'
  OR EXISTS (SELECT 1 FROM zv_tenant_users m
              WHERE m.user_id = u.id AND m.role IN ('owner', 'admin'))
  OR EXISTS (SELECT 1 FROM zvd_permissions g
              WHERE g.ptype = 'g' AND g.v0 = u.id AND g.v1 IN ('admin', 'tenant_admin')))`;
const withoutFactor = (db: Database, who: RawBuilder<unknown>) =>
  rows(
    db,
    sql<Row>`
      SELECT u.id, u.email AS label FROM "user" u
       WHERE u.banned IS NOT TRUE AND ${who}
         AND NOT EXISTS (SELECT 1 FROM passkey p WHERE p."userId" = u.id)
         AND NOT (u."twoFactorEnabled" AND EXISTS (
           SELECT 1 FROM "twoFactor" f WHERE f."userId" = u.id AND f.verified))
       ORDER BY u.email`,
  );

const CHECKS: Check[] = [
  { check: 'public_change', level: 'critical', run: (db) => openTo(db, ['update', 'delete', '*']) },
  {
    // An instance in its first week is still being set up.
    check: 'backup_missing',
    level: 'critical',
    run: (db) =>
      rows(
        db,
        sql<Row>`
          SELECT 'instance' AS id, '' AS label, jsonb_build_object('last', b.last) AS detail
            FROM (SELECT max(created_at) AS last FROM zv_backups WHERE status = 'completed') b
           WHERE COALESCE(b.last, '-infinity') < now() - interval '7 days'
             AND (SELECT min("createdAt") FROM "user") < now() - interval '7 days'`,
      ),
  },
  {
    // The retention purge stops there, and only somebody past the append-only trigger deletes one.
    check: 'audit_row_missing',
    level: 'critical',
    run: async (db) => {
      const names = new Map(
        (await db.selectFrom('zv_tenants').select(['id', 'name']).execute()).map((t) => [
          t.id,
          t.name,
        ]),
      );
      return (await stoppedChains(db)).map((s) => ({
        id: s.audit_id,
        label: s.audit_id,
        detail: { entry: s.seq },
        ...(s.tenant_id ? { tenant: names.get(s.tenant_id) ?? s.tenant_id } : {}),
      }));
    },
  },
  { check: 'public_create', level: 'warning', run: (db) => openTo(db, ['create']) },
  {
    check: 'backup_failed',
    level: 'warning',
    run: (db) =>
      rows(
        db,
        sql<Row>`
          SELECT id::text, name AS label, jsonb_build_object('last', last_run_at) AS detail
            FROM zv_backup_schedules WHERE is_active AND last_run_status = 'failed'`,
      ),
  },
  {
    check: 'backup_on_this_machine_only',
    level: 'warning',
    run: (db) =>
      rows(
        db,
        sql<Row>`
          SELECT 'instance' AS id, '' AS label
           WHERE EXISTS (SELECT 1 FROM zv_backups WHERE status = 'completed')
             AND NOT EXISTS (
               SELECT 1 FROM zv_backup_uploads
                WHERE status = 'completed' AND destination <> 'local'
                  AND created_at > now() - interval '30 days')`,
      ),
  },
  {
    check: 'admin_without_second_factor',
    level: 'warning',
    run: (db) => withoutFactor(db, administrates),
  },
  {
    check: 'key_passes_row_rules',
    level: 'warning',
    run: (db) => keys(db, sql`NULL::jsonb`, sql`(k.rls_bypass OR k.permissions_mode = 'god')`),
  },
  {
    check: 'webhook_failing',
    level: 'warning',
    // Each delivery is one row, whatever its attempts. Its last three, all failed.
    run: (db) =>
      withEveryTenant(db, (trx) =>
        rows(
          trx,
          sql<Row>`
            SELECT w.id::text, w.name AS label,
                   jsonb_build_object('since', min(d.created_at), 'error', max(d.error)) AS detail,
                   t.name AS tenant
              FROM zvd_webhooks w
              LEFT JOIN zv_tenants t ON t.id = w.tenant_id
             CROSS JOIN LATERAL (
               SELECT created_at, status, error FROM zvd_webhook_deliveries
                WHERE webhook_id = w.id ORDER BY created_at DESC LIMIT 3) d
             WHERE w.active
             GROUP BY w.id, w.name, t.name
            HAVING count(*) = 3 AND bool_and(COALESCE(d.status, 0) NOT BETWEEN 200 AND 299)`,
        ),
      ),
  },
  {
    // A foreign key of a collection that no index starts with, alone or after the unit's column:
    // each delete on the other side, and each list by it, reads the whole table.
    check: 'relation_without_index',
    level: 'warning',
    run: (db) =>
      rows(
        db,
        sql<Row>`
          SELECT r.relname || '.' || a.attname AS id,
                 regexp_replace(r.relname, '^zvd_', '') || '.' || a.attname AS label,
                 jsonb_build_object('rows', GREATEST(r.reltuples, 0)::bigint, 'sql',
                   format('CREATE INDEX CONCURRENTLY ON %I (%I);', r.relname, a.attname)) AS detail
            FROM pg_constraint c
            JOIN pg_class r ON r.oid = c.conrelid
            JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum = c.conkey[1]
           WHERE c.contype = 'f' AND cardinality(c.conkey) = 1
             AND r.relnamespace = 'public'::regnamespace
             AND (r.relname IN (SELECT 'zvd_' || name FROM zvd_collections WHERE is_managed)
               OR r.relname IN (SELECT junction_table FROM zvd_relations))
             AND a.attname NOT IN ('tenant_id', 'created_by', 'updated_by')
             AND NOT EXISTS (
               SELECT 1 FROM pg_index i
                LEFT JOIN pg_attribute f ON f.attrelid = r.oid AND f.attnum = i.indkey[0]
                WHERE i.indrelid = r.oid AND i.indisvalid AND i.indpred IS NULL
                  AND (i.indkey[0] = a.attnum
                    OR (f.attname = 'tenant_id' AND i.indnkeyatts > 1 AND i.indkey[1] = a.attnum)))
           ORDER BY r.reltuples DESC`,
      ),
  },
  {
    // Anyone on the internet may make an account here, and hold what every member holds.
    check: 'registration_open',
    level: 'info',
    run: async (db) => {
      const { isRegistrationEnabled } = await import('../routes/settings.js');
      return (await isRegistrationEnabled(db)) ? [{ id: 'instance', label: '' }] : [];
    },
  },
  {
    // The Console and the App on one host share a session: a script that gets into
    // a page of the App can act as the administrator who is signed in (ADR 0006).
    check: 'console_shares_host',
    level: 'info',
    run: async () =>
      isProduction() && !process.env.ZVELTIO_CONSOLE_HOST
        ? [{ id: 'instance', label: '' }]
        : [],
  },
  { check: 'public_read', level: 'info', run: (db) => openTo(db, ['read']) },
  {
    // `ZVELTIO_PUBLIC` lets anyone call it (routes/edge-functions.ts); what it does is its code's.
    check: 'public_function',
    level: 'info',
    run: (db) =>
      withEveryTenant(db, (trx) =>
        rows(
          trx,
          sql<Row>`
            SELECT f.id::text, f.name AS label, t.name AS tenant
              FROM zv_edge_functions f LEFT JOIN zv_tenants t ON t.id = f.tenant_id
             WHERE f.is_active AND 'true' = CASE jsonb_typeof(f.env_vars)
                     WHEN 'string' THEN (f.env_vars #>> '{}')::jsonb ->> 'ZVELTIO_PUBLIC'
                     ELSE f.env_vars ->> 'ZVELTIO_PUBLIC' END
             ORDER BY f.name`,
        ),
      ),
  },
  {
    // From the gate itself, so it is what this process serves, not what a manifest on disk says.
    check: 'public_extension_route',
    level: 'info',
    run: async () => {
      const { publicExtensionRoutes } = await import('../middleware/extension-auth-gate.js');
      return publicExtensionRoutes().map((route) => ({ id: route, label: route }));
    },
  },
  {
    // Only an index someone asked for on a field: the engine's own cannot be taken off.
    check: 'index_unused',
    level: 'info',
    run: (db) =>
      rows(
        db,
        sql<Row>`
          SELECT s.relname || '.' || a.attname AS id, c.name || '.' || a.attname AS label,
                 jsonb_build_object('collection', c.name, 'field', a.attname::text,
                   'bytes', sum(pg_relation_size(s.indexrelid))::bigint) AS detail
            FROM pg_stat_user_indexes s
            JOIN pg_index i ON i.indexrelid = s.indexrelid
            JOIN zvd_collections c ON s.relname = 'zvd_' || c.name
            JOIN pg_attribute t ON t.attrelid = s.relid AND t.attname = 'tenant_id'
            JOIN pg_attribute a ON a.attrelid = s.relid AND a.attnum =
                 CASE WHEN i.indkey[0] = t.attnum THEN i.indkey[1] ELSE i.indkey[0] END
           CROSS JOIN LATERAL jsonb_array_elements(c.fields) f
           WHERE s.schemaname = 'public' AND NOT i.indisunique
             AND f->>'name' = a.attname AND (f->>'indexed')::boolean
             AND (SELECT COALESCE(stats_reset, '-infinity') FROM pg_stat_database
                   WHERE datname = current_database()) < now() - interval '30 days'
           GROUP BY s.relname, c.name, a.attname
          HAVING COALESCE(max(s.last_idx_scan), '-infinity') < now() - interval '30 days'
             AND sum(pg_relation_size(s.indexrelid)) > 10 * 1024 * 1024
           ORDER BY sum(pg_relation_size(s.indexrelid)) DESC`,
      ),
  },
  {
    check: 'key_old',
    level: 'info',
    run: (db) =>
      keys(
        db,
        sql`jsonb_build_object('created', k.created_at)`,
        sql`k.created_at < now() - interval '1 year'`,
      ),
  },
  {
    check: 'key_unused',
    level: 'info',
    run: (db) =>
      keys(
        db,
        sql`jsonb_build_object('last', k.last_used_at)`,
        sql`COALESCE(k.last_used_at, k.created_at) < now() - interval '90 days'`,
      ),
  },
  {
    // A sign-out deletes the session, so the audit trail is read beside it.
    check: 'account_idle',
    level: 'info',
    run: (db) =>
      rows(
        db,
        sql<Row>`
          SELECT u.id, u.email AS label,
                 jsonb_build_object('created', u."createdAt") AS detail
            FROM "user" u
           WHERE u.banned IS NOT TRUE AND u."createdAt" < now() - interval '90 days'
             AND NOT EXISTS (SELECT 1 FROM session s
               WHERE s."userId" = u.id AND s."updatedAt" > now() - interval '90 days')
             AND NOT EXISTS (SELECT 1 FROM zv_audit_log l
               WHERE l.user_id = u.id AND l.event_type = 'auth.login_success'
                 AND l.created_at > now() - interval '90 days')
           ORDER BY u.email`,
      ),
  },
  {
    check: 'person_without_second_factor',
    level: 'info',
    run: (db) => withoutFactor(db, sql`NOT ${administrates}`),
  },
];

export const ADVISOR_CHECKS = CHECKS.map((c) => c.check);

async function acceptedItems(db: Database): Promise<Set<string>> {
  const row = await db
    .selectFrom('zv_settings')
    .select('value')
    .where('key', '=', ADVISOR_ACCEPTED_KEY)
    .executeTakeFirst();
  const value: unknown = row?.value;
  return new Set(Array.isArray(value) ? value.map(String) : []);
}

/** `check:item`, as an accepted item is stored. */
export const acceptedId = (check: string, item: string): string => `${check}:${item}`;

async function examine(db: Database): Promise<AdvisorReport> {
  const accepted = await acceptedItems(db);
  const findings: AdvisorFinding[] = [];
  const failed: AdvisorReport['failed'] = [];
  // One at a time: this may run beside people's requests, on their pool.
  for (const { check, level, run } of CHECKS) {
    try {
      const items = (await run(db)).map((r) => ({
        ...r,
        accepted: accepted.has(acceptedId(check, r.id)),
      }));
      if (!items.length) continue;
      items.sort((a, b) => Number(a.accepted) - Number(b.accepted));
      findings.push({
        check,
        level,
        open: items.filter((i) => !i.accepted).length,
        total: items.length,
        items: items.slice(0, ITEM_LIMIT),
      });
    } catch (err) {
      failed.push({ check, error: err instanceof Error ? err.message : String(err) });
    }
  }
  findings.sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level));
  return { ranAt: new Date().toISOString(), findings, failed };
}

let last: { at: number; report: Promise<AdvisorReport> } | null = null;

/** The last examination, or a new one when it is an hour old or `fresh` is asked. `db` is the pool. */
export function advise(db: Database, fresh = false): Promise<AdvisorReport> {
  if (fresh || !last || Date.now() - last.at > HOUR_MS) {
    const report = examine(db);
    last = { at: Date.now(), report };
    // One that could not start is not kept for an hour.
    report.catch(() => {
      if (last?.report === report) last = null;
    });
  }
  return last.report;
}
