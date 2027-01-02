/**
 * DDL Queue — pg-boss-backed job queue for DDL operations.
 *
 * Previously this file hosted a hand-rolled `zv_ddl_jobs` table + polling
 * loop + retry/requeue passes (~324 lines). pg-boss replaces all of that
 * machinery with: persistent jobs, SKIP-LOCKED claims, exponential backoff
 * retries, DLQ for exhausted retries, dead-job archive, observability
 * tooling — all backed by Postgres so no new infrastructure.
 *
 * Public surface preserved (callers don't change):
 *   - `initDDLQueue(db)` — boots pg-boss, registers handlers.
 *   - `enqueueDDLJob(db, type, payload)` — returns a jobId string.
 *   - `getDDLJob(db, jobId)` — returns `{ id, type, payload, status, ... }`
 *     in the same shape Studio + tests expect.
 *
 * Behind the scenes:
 *   - pg-boss creates its own schema (`pgboss.*`) on first start via its
 *     bundled migrator. We let it run idempotently.
 *   - Each DDL type is a separate queue name (`ddl.create_collection` etc.)
 *     so retries / DLQ are scoped per operation.
 *   - The old `zv_ddl_jobs` table is preserved for historical queries but
 *     no longer receives new rows. A future migration can drop it.
 *
 * Why per-type queues instead of one queue + switch:
 *   - pg-boss's worker pool sizing is per queue. CREATE COLLECTION should
 *     run serially (lock contention) but ADD FIELD can fan out. Keeping
 *     them separate lets us tune concurrency without code changes.
 */

import { nodeEnv } from '../operational-modes.js';
import { sql } from 'kysely';
import { sqlState } from '../../db/bun-sql-quirks.js';
import { PgBoss, systemClock } from 'pg-boss';
import { type Database, recycleActivePool } from '../../db/index.js';
import { DDLManager } from './ddl-manager.js';
import { broadcastSchemaChange, type SchemaChangeAction } from '../../routes/ws.js';
import {
  realtimeBus,
  runsBackgroundWork,
  SCHEMA_CHANGED_EVENT,
  schemaJobs,
} from '../runtime/index.js';
import { onAfterCommit, runOutsideTenantContext } from '../tenancy/index.js';
import { recordSchemaMigration, scheduleSchemaWrite } from '../schema-artifact/dev-writer.js';
import { auditLog } from '../audit.js';
import type { FieldChange } from './field-changes.js';
import { missingRuleIndexes } from './rule-indexes.js';

// pg-boss 12+ is ESM-only and exposes `PgBoss` as a NAMED export (not
// default). Prior versions had a default export; the previous unwrap
// (`PgBossMod.default ?? PgBossMod`) broke on Bun 1.3.14 where the
// fallback resolved to a non-constructible namespace object.
type PgBossInst = InstanceType<typeof PgBoss>;

let _db: Database;
let _boss: PgBossInst | null = null;

/** Map our public type names to pg-boss queue names. Kept identical for grep-ability. */
const QUEUE_NAMES = {
  create_collection: 'ddl.create_collection',
  drop_collection: 'ddl.drop_collection',
  add_field: 'ddl.add_field',
  remove_field: 'ddl.remove_field',
  build_index: 'ddl.build_index',
  // Schema work whose length grows with the table: a 202 and a job (DR-36).
  alter_field: 'ddl.alter_field',
  apply_schema: 'ddl.apply_schema',
} as const;
type DdlJobType = keyof typeof QUEUE_NAMES;

interface PublicJobShape {
  id: string;
  type: DdlJobType;
  payload: unknown;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'dlq';
  started_at: Date | null;
  completed_at: Date | null;
  error: string | null;
  /** What the job's handler answered once it completed: the body its route used to answer. */
  result: unknown;
  retry_count: number;
  max_retries: number;
  created_at: Date;
}

/**
 * Per-queue retention matching the pg-boss 10 defaults we relied on: completed
 * jobs auto-delete after 7 days (was archiveCompletedAfterSeconds), created and
 * retrying ones after 30 (was retentionDays). Extension job queues use it too.
 */
export const QUEUE_RETENTION = {
  deleteAfterSeconds: 7 * 24 * 60 * 60,
  retentionSeconds: 30 * 24 * 60 * 60,
};

const DEFAULT_RETRY = {
  retryLimit: 3,
  retryDelay: 5, // seconds — initial backoff
  retryBackoff: true, // exponential
} as const;

/**
 * A retype or an apply runs once, for as long as it takes. A retype that failed
 * on the rows fails the same way again, and a retry only delays the answer the
 * caller is polling for; pg-boss fails a job whose handler outlives its expiry
 * (15 minutes by default) while the work goes on, and a retype rewrites a table
 * at about 10 s per million rows.
 */
const RUN_ONCE = { retryLimit: 0, expireInSeconds: 6 * 60 * 60 } as const;

/**
 * Boot pg-boss against the existing Postgres connection. Creates the
 * `pgboss.*` schema on first run, then registers per-queue handlers
 * that dispatch into DDLManager.
 *
 * Failure is non-fatal at startup: we warn and continue without queue
 * functionality. Enqueue calls will throw with a clear message until the
 * queue is operational.
 */
export async function initDDLQueue(db: Database): Promise<void> {
  _db = db;

  // pg-boss needs its own connection string. Derive from DATABASE_URL.
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.warn('[ddl-queue] DATABASE_URL not set — pg-boss not started; DDL enqueues will fail');
    return;
  }

  try {
    // pg-boss 12 removed the top-level `archiveCompletedAfterSeconds` /
    // `retentionDays` constructor options that pg-boss 10 accepted. Job
    // retention is now configured per-queue via `createQueue({ retentionDays })`
    // — applied below — and supervise runs maintenance automatically.
    _boss = new PgBoss({
      connectionString,
      // Each worker sleeps `interval - (now() - started)` between polls. On the
      // wall clock, a poll that began before a step back (NTP, or a test moving
      // `Date.now`) measured a negative duration and slept the whole step:
      // every DDL job then sat queued (ddl-queue-clock-jump.test.ts). Durations
      // need a clock that only moves forward.
      // pg-boss 12.38.1 to 12.44.1 time the poll on `Date.now` whatever clock they are
      // given, so the version is held at 12.38.0.
      clock: { ...systemClock, now: () => performance.timeOrigin + performance.now() },
      // ZVELTIO_ROLE=api enqueues only: no cron monitor, no maintenance sweep.
      ...(runsBackgroundWork() ? {} : { schedule: false, supervise: false }),
    });
    _boss.on('error', (err: Error) => {
      console.warn('[ddl-queue] pg-boss error:', err.message);
    });
    await _boss.start();

    for (const qname of Object.values(QUEUE_NAMES)) {
      // One active build per index (its name is the singletonKey), on any replica.
      const policy = qname === QUEUE_NAMES.build_index ? { policy: 'singleton' } : {};
      await _boss.createQueue(qname, { ...QUEUE_RETENTION, ...policy }).catch(() => {
        /* already exists */
      });
    }

    // One-time recovery: reindex any CREATE INDEX CONCURRENTLY that left an
    // INVALID index behind (process crash during a previous run). Carried
    // over from the legacy poller because this is a Postgres-level concern,
    // not a queue concern. In the background: REINDEX CONCURRENTLY waits on
    // every transaction touching the table, which must not hold up boot.
    void reindexInvalid(db).catch(() => {});

    // ZVELTIO_ROLE=api: the one gate for every consumer. Listeners (webhooks,
    // flows, extension jobs) get a handle whose `work` and `schedule` do nothing;
    // `createQueue` and `send` still work, so this process can enqueue.
    const consuming = runsBackgroundWork();
    if (consuming) await registerHandlers(_boss, db);
    const handle = consuming ? _boss : enqueueOnly(_boss);
    for (const fn of startListeners) {
      await fn(handle).catch((err: Error) =>
        console.warn('[ddl-queue] start listener:', err.message),
      );
    }
    console.log('✅ DDL queue (pg-boss) started');
  } catch (err) {
    console.warn('[ddl-queue] failed to start pg-boss:', (err as Error).message);
    _boss = null;
  }
}

function enqueueOnly(boss: PgBossInst): PgBossInst {
  const inert = new Set<string | symbol>(['work', 'schedule', 'unschedule']);
  return new Proxy(boss, {
    get: (t, k) => (inert.has(k) ? async () => undefined : (Reflect.get(t, k, t) as unknown)),
  });
}

async function reindexInvalid(db: Database): Promise<void> {
  const rows = await sql<{ schemaname: string; indexname: string }>`
    SELECT s.schemaname, s.indexrelname AS indexname
    FROM pg_stat_user_indexes s
    JOIN pg_index i ON i.indexrelid = s.indexrelid
    WHERE i.indisvalid = false
      AND s.schemaname = 'public'
      -- Not invalid but unfinished: another replica (or a build_index job) is
      -- still building it, and a REINDEX would race that build.
      AND NOT EXISTS (SELECT 1 FROM pg_stat_progress_create_index p
                       WHERE p.index_relid = i.indexrelid)
      AND (s.relname LIKE 'zvd_%' OR s.relname LIKE 'zv_%')
  `.execute(db);
  for (const row of rows.rows) {
    try {
      await sql
        // raw-ident-ok: both names come back from the `pg_index` / `pg_stat` query
        // above, filtered to schema `public` and `zv%` — they are identifiers
        // PostgreSQL itself is reporting, not names any caller supplied.
        .raw(`REINDEX INDEX CONCURRENTLY "${row.schemaname}"."${row.indexname}"`)
        .execute(db);
    } catch (err) {
      console.warn(`Failed to REINDEX invalid index ${row.indexname}:`, err);
    }
  }
}

/**
 * Tell the schema watchers (`SCHEMA_CHANNEL` in `routes/ws.ts`) that a
 * collection was created, altered or dropped — on this instance and, through
 * the realtime bus, on every other. Once the change is committed: from inside a
 * request transaction it waits for the commit, and a rollback drops it. No
 * tenant: collections are instance-wide.
 */
export function announceSchemaChange(collection: string, action: SchemaChangeAction): void {
  onAfterCommit(() => {
    // A pooled backend that prepared a `SELECT *` or `RETURNING *` over the
    // table's old shape — a flow's export, an extension's `ctx.db` — answers it
    // with 0A000 until it goes, inside a transaction as a failure: a new pool.
    // A drop leaves nothing to re-read; a create can reuse a dropped name.
    // The other replicas recycle on the message below (realtime-bus.ts).
    if (action !== 'drop') {
      recycleActivePool().catch((err: Error) => {
        console.error(`[ddl] ${collection}: pool recycle not applied:`, err.message);
      });
    }
    // A queued DDL job commits after its request answered.
    scheduleSchemaWrite();
    // A `*` rule already stands for a collection made now, or a field added to one.
    if (action !== 'drop') void queueRuleIndexes(_db, collection);
    broadcastSchemaChange(collection, action);
    return realtimeBus().publish({
      event: SCHEMA_CHANGED_EVENT,
      collection,
      data: { action },
      timestamp: new Date().toISOString(),
    });
  });
}

/**
 * Enqueue a DDL job. Returns the pg-boss job id (a uuid string).
 *
 * @param db       Engine DB (unused — pg-boss has its own pool; the param
 *                 is kept for back-compat with the old signature so call
 *                 sites don't change).
 * @param type     One of the DdlJobType keys.
 * @param payload  Job-specific payload — see processJob handlers.
 */
export async function enqueueDDLJob(
  _unusedDb: Database,
  type: DdlJobType | string,
  payload: unknown,
): Promise<string> {
  if (!_boss) throw new Error('DDL queue not initialized — call initDDLQueue() first');
  const queue = (QUEUE_NAMES as Record<string, string>)[type];
  if (!queue) throw new Error(`Unknown DDL job type: ${type}`);

  const once = type === 'alter_field' || type === 'apply_schema';
  const jobId = await _boss.send(queue, payload as object, once ? RUN_ONCE : DEFAULT_RETRY);
  if (!jobId) throw new Error(`Failed to enqueue ${type}: pg-boss returned no id`);

  // In test mode, the integration suite expects the job to be processed
  // synchronously after enqueue. pg-boss's worker is async; emulate by
  // polling until the job leaves the active state. Bounded to avoid hangs.
  if (nodeEnv() === 'test') {
    await waitForJobToSettle(queue, jobId);
  }

  return jobId;
}

/** An index build `deferIndexBuilds` held back; the only DDL a build_index job runs. */
const INDEX_BUILD =
  /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+"?([a-z0-9_]+)"?\s+ON\s+"?(zvd_[a-z0-9_]+)"?[\s(][^;]*$/i;

/** Up to this size a table is indexed under a plain lock: about a tenth of a second. */
const PLAIN_BUILD_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Hand the CONCURRENTLY builds an extension's schema change deferred to the DDL
 * queue, durably and now: the column they index is already committed, so a
 * crash or a rolled-back request must not leave it unindexed. Without a queue
 * they run after the commit, as they did before.
 */
export async function enqueueIndexBuilds(db: Database, indexes: string[]): Promise<void> {
  for (const ddl of indexes) {
    const name = INDEX_BUILD.exec(ddl)?.[1];
    try {
      if (!_boss || !name) throw new Error('DDL queue not running');
      await _boss.send(
        QUEUE_NAMES.build_index,
        { ddl },
        {
          ...DEFAULT_RETRY,
          singletonKey: name,
          // pg-boss's 15-minute default retried a long build while it still ran.
          expireInSeconds: 6 * 60 * 60,
        },
      );
    } catch (err) {
      console.warn(`[ddl-queue] index build not queued, running after commit (${ddl}):`, err);
      onAfterCommit(() =>
        buildIndexJob(db, { ddl }).catch((e) =>
          console.warn(`[ddl-queue] index build failed (${ddl}):`, (e as Error).message),
        ),
      );
    }
  }
}

/**
 * Queue the indexes the row rules of `collection` (of every one when left out)
 * lack: after a rule is written, a collection made or changed, and at boot.
 * Never fails its caller: without the index a read is slower, never wrong.
 */
export async function queueRuleIndexes(db: Database, collection?: string): Promise<void> {
  try {
    await enqueueIndexBuilds(
      db,
      await missingRuleIndexes(db, collection === '*' ? undefined : collection),
    );
  } catch (err) {
    console.warn('[ddl-queue] row rule indexes not queued:', (err as Error).message);
  }
}

/**
 * Build the index of a small table without CONCURRENTLY; false when the table is
 * large or busy, and the caller builds it the slow way.
 *
 * A CONCURRENTLY build waits for the transactions that were open before it, with
 * its lock on the table held. A field dropped meanwhile waits for that lock, and
 * PostgreSQL ended the drop with "deadlock detected". These builds follow a schema
 * change by a moment, just when the next change comes. A plain build takes one
 * lock and waits for nothing after it, so the two only queue.
 */
async function buildPlainIfSmall(db: Database, table: string, ddl: string): Promise<boolean> {
  try {
    return await db.transaction().execute(async (trx) => {
      await sql`SET LOCAL lock_timeout = '500ms'`.execute(trx);
      const size = await sql<{ small: boolean | null }>`
        SELECT pg_relation_size(to_regclass(format('public.%I', ${table}::text)))
               <= ${PLAIN_BUILD_MAX_BYTES}::bigint AS small`.execute(trx);
      if (!size.rows[0]?.small) return false;
      await sql.raw(ddl.replace(/\sCONCURRENTLY\s/i, ' ')).execute(trx);
      return true;
    });
  } catch (err) {
    // Writers held the table past the bound: they must not queue behind this.
    if (sqlState(err) === '55P03') return false;
    throw err;
  }
}

/**
 * Build one deferred index, idempotently: a valid index of that name is done;
 * an INVALID one — left by a build that was killed, failed or deadlocked — is
 * dropped and built again, because `IF NOT EXISTS` would keep it unusable.
 */
async function buildIndexJob(db: Database, job: { ddl: string }) {
  const [, name, table] = INDEX_BUILD.exec(job.ddl) ?? [];
  if (!name) throw new Error(`[ddl-queue] build_index refused a statement: ${job.ddl}`);
  const index = sql`to_regclass(format('public.%I', ${name}::text))`;
  const state = await sql<{ valid: boolean; building: boolean }>`
    SELECT indisvalid AS valid,
           EXISTS (SELECT 1 FROM pg_stat_progress_create_index p
                    WHERE p.index_relid = indexrelid) AS building
      FROM pg_index WHERE indexrelid = ${index}`.execute(db);
  const found = state.rows[0];
  if (found?.valid) return;
  // Another build of it is still running (a retry after expiry): not ours to drop.
  if (found?.building) throw new Error(`[ddl-queue] index ${name} is still being built`);
  // raw-ident-ok: `name` matched INDEX_BUILD's [a-z0-9_]+.
  if (found) await sql.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`).execute(db);
  try {
    if (await buildPlainIfSmall(db, table!, job.ddl)) return;
    await sql.raw(job.ddl).execute(db);
  } catch (err) {
    // The table or column went away since: nothing left to index, not a retry.
    if (['42P01', '42703'].includes(sqlState(err))) return;
    throw err;
  }
}

async function waitForJobToSettle(queue: string, id: string, timeoutMs = 30_000): Promise<void> {
  if (!_boss) return;
  const start = Date.now();
  let state = 'unknown';
  while (Date.now() - start < timeoutMs) {
    const job = await _boss.getJobById(queue, id).catch(() => null);
    if (!job) return;
    state = job.state;
    if (['completed', 'failed', 'cancelled'].includes(job.state)) return;
    await Bun.sleep(50);
  }
  // It used to return here as if the job had run, and the caller answered 202
  // over a table that did not exist yet. Say so, with what the database was
  // doing, so a stall in CI names its cause instead of a 30 s timeout.
  throw new Error(
    `[ddl-queue] ${queue} job ${id} still ${state} after ${timeoutMs} ms; ` +
      `backends: ${await describeBackends()}`,
  );
}

/** Every busy or blocked backend of this database, for a stall report. Bounded. */
async function describeBackends(): Promise<string> {
  const q = sql<Record<string, unknown>>`
    SELECT pid, state, wait_event_type, wait_event, pg_blocking_pids(pid) AS blocked_by,
           round(extract(epoch FROM now() - xact_start)) AS xact_s, left(query, 160) AS query
      FROM pg_stat_activity
     WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'
  `
    .execute(_db)
    .then((r) => JSON.stringify(r.rows));
  return Promise.race([q, Bun.sleep(5000).then(() => 'unavailable (query hung)')]).catch(
    (err) => `unavailable (${(err as Error).message})`,
  );
}

/**
 * Read a job's current state. Returns the shape Studio's polling code
 * expects, derived from pg-boss's internal columns.
 */
export async function getDDLJob(
  _unusedDb: Database,
  jobId: string,
): Promise<PublicJobShape | null> {
  if (!_boss) return null;
  // We don't know which queue the job belongs to from the id alone, so we
  // try each. pg-boss returns `null` for misses; first hit wins.
  for (const [type, queue] of Object.entries(QUEUE_NAMES)) {
    const job = await _boss.getJobById(queue, jobId).catch(() => null);
    if (job) return mapJobToPublic(job, type as DdlJobType);
  }
  return null;
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
function mapJobToPublic(job: any, type: DdlJobType): PublicJobShape {
  const stateMap: Record<string, PublicJobShape['status']> = {
    created: 'pending',
    retry: 'pending',
    active: 'running',
    completed: 'completed',
    failed: 'failed',
    cancelled: 'failed',
    expired: 'failed',
  };
  return {
    id: job.id,
    type,
    payload: job.data,
    status: stateMap[job.state] ?? 'pending',
    started_at: job.startedOn ? new Date(job.startedOn) : null,
    completed_at: job.completedOn ? new Date(job.completedOn) : null,
    error:
      job.state === 'completed'
        ? null
        : (job.output?.message ?? (typeof job.output === 'string' ? job.output : null)),
    result: job.state === 'completed' ? (job.output ?? null) : null,
    // camelCase, because that is what pg-boss returns. Its SELECT aliases every
    // snake_case column — `retry_count as "retryCount"`, `retry_limit as
    // "retryLimit"`, `created_on as "createdOn"` (plans.js:298-309 in the
    // installed 12.18.2). Reading `job.retrycount` therefore always found
    // `undefined`:
    //
    //   retry_count  always 0                — a job that had retried four times
    //                                          reported none, so the retry
    //                                          mechanism looked idle while working
    //   max_retries  always the local default — not the queue's actual limit
    //   created_at   `new Date(undefined)`   — Invalid Date, serialised as null
    //
    // The neighbouring `startedOn` / `completedOn` reads on the two lines above
    // were already correct, which is what makes this easy to miss on a read: the
    // block looks consistent and three of six fields are wrong.
    retry_count: job.retryCount ?? 0,
    max_retries: job.retryLimit ?? DEFAULT_RETRY.retryLimit,
    created_at: job.createdOn ? new Date(job.createdOn) : new Date(0),
  };
}

// ── Run now ───────────────────────────────────────────────────────────────────

/**
 * Create a collection on the pool, now: the table, its tenant RLS, the schema
 * announcement. The create_collection job runs this, and so does
 * `POST /api/admin/schema/apply`, which must see the table before its next step.
 */
export async function runCreateCollection(
  db: Database,
  definition: Parameters<typeof DDLManager.createCollection>[1],
  owner?: Parameters<typeof DDLManager.createCollection>[2],
  opts?: Parameters<typeof DDLManager.createCollection>[3],
): Promise<void> {
  // Tenant RLS is part of the create (DDLManager's `createIsolatedTable`): a
  // table it cannot isolate is not created, and the job fails.
  try {
    await DDLManager.createCollection(db, definition, owner, opts);
  } catch (err) {
    // POST /api/collections registers the row before it queues this job. A
    // create that failed left no table, and the row outlived the job: listed,
    // holding the name (409), and refused by DELETE as "not found". A retry
    // that succeeds writes it again.
    await sql`DELETE FROM zvd_collections WHERE name = ${definition.name}
                AND to_regclass(format('public.%I', ${`zvd_${definition.name}`}::text)) IS NULL`
      .execute(db)
      .then(async () => {
        DDLManager.invalidateCache(definition.name);
        // Its name out of the satellites' tree read (ADR 0075).
        const { reconcileSatelliteTreeRead } = await import('../tenancy/index.js');
        await reconcileSatelliteTreeRead(db);
      })
      .catch((e: Error) =>
        console.warn(`[ddl] ${definition.name}: row of a failed create kept:`, e.message),
      );
    throw err;
  }
  announceSchemaChange(definition.name, 'create');
}

/**
 * Add a field on the pool, now. `POST /api/admin/schema/apply` runs this; the
 * `add_field` job calls `addField` the same way. The column is altered in place
 * at any size (ADR 0041).
 */
export async function runAddField(
  db: Database,
  collection: string,
  field: Parameters<typeof DDLManager.addField>[2],
  /** The extension whose apply this is (ADR 0012), when it is one. */
  by?: string,
): Promise<void> {
  const { schemaChangeRefusal } = await import('./field-changes.js');
  const refusal = await schemaChangeRefusal(db, collection, 'add', by, field);
  if (refusal) throw refusal;
  await DDLManager.addField(db, collection, field);
  announceSchemaChange(collection, 'alter');
}

/**
 * Change a field as `PATCH /api/collections/:name/fields/:field` asks, and
 * record the migration: in the request, or in the `alter_field` job when it
 * retypes. The caller writes the audit entry (`fieldChangeAudit`), where the
 * audit gate can see it.
 */
export async function runAlterField(
  db: Database,
  collection: string,
  fieldName: string,
  change: FieldChange,
  userId: string | undefined,
) {
  const { alterField } = await import('./field-changes.js');
  const { refuseRequiredKey } = await import('./relations.js');
  if (change.required === true) await refuseRequiredKey(db, collection, fieldName);
  const result = await alterField(db, collection, fieldName, change);
  // The type changes under the old name, then the field is renamed.
  recordSchemaMigration(
    ...(result.actions.some((a) => a.startsWith('type '))
      ? [{ op: 'changeFieldType' as const, collection, field: fieldName, to: result.field.type }]
      : []),
    ...(result.field.name !== fieldName
      ? [{ op: 'renameField' as const, collection, from: fieldName, to: result.field.name }]
      : []),
  );
  return result;
}

/** The audit entry of a field change; the route and the job each write it. */
export function fieldChangeAudit(
  collection: string,
  from: string,
  result: { actions: string[]; field: { name: string } },
  userId: string | undefined,
) {
  return {
    type: 'settings.changed' as const,
    userId,
    resourceId: collection,
    resourceType: 'collection_field',
    metadata: { actions: result.actions, from, to: result.field.name },
  };
}

// ── Per-type handlers ──────────────────────────────────────────────────────

async function registerHandlers(boss: PgBossInst, db: Database): Promise<void> {
  // Every job runs outside any request, whatever context pg-boss resumes its
  // worker loop in. `db` is the request-scoped proxy: inside a request's tenant
  // store it resolves to that request's transaction. On the pg-driver CI lane a
  // worker was caught running its handler inside a `withTenantIsolation` store
  // whose transaction had long committed: every job failed on "Transaction is
  // already committed", pg-boss retried it with backoff, and the request
  // waiting on it answered 400 after 30 s — a create_collection worker stayed
  // that way for the rest of the run. A job is not part of any request.
  const work = ((name: string, ...args: unknown[]) => {
    const handler = args.pop() as (...a: unknown[]) => unknown;
    return (boss.work as (...a: unknown[]) => Promise<string>)(
      name,
      ...args,
      async (...a: unknown[]) => {
        // Not `job`: a scrape adds that label itself.
        const type = name.slice('ddl.'.length);
        try {
          const result = await runOutsideTenantContext(() => handler(...a));
          schemaJobs.inc({ type, status: 'success' });
          return result;
        } catch (err) {
          schemaJobs.inc({ type, status: 'failed' });
          throw err;
        }
      },
    );
  }) as PgBossInst['work'];

  // CREATE COLLECTION is handed the pool: DDLManager.createCollection opens its
  // own transaction, then writes the default grants, which refuse one.
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  await work(QUEUE_NAMES.create_collection, async ([job]: any[]) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    await runCreateCollection(db, job.data as any);
  });

  // The rest run inside a tx for atomicity (errors roll back partial DDL).
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  await work(QUEUE_NAMES.drop_collection, async ([job]: any[]) => {
    const payload = job.data as { name: string; force?: boolean };
    const rules = await db
      .transaction()
      .execute((trx) =>
        DDLManager.dropInTransaction(trx, payload.name, { force: payload.force === true }),
      );
    // This transaction is the queue's own, which `onAfterCommit` cannot see, so
    // the grants leave the live permission model here, once it has committed.
    await DDLManager.forgetDroppedCollection(payload.name, rules);
    announceSchemaChange(payload.name, 'drop');
  });

  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  await work(QUEUE_NAMES.add_field, async ([job]: any[]) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const payload = job.data as { collection: string; field: any };
    // On the pool, like create_collection: addField builds the field's indexes
    // CONCURRENTLY, which Postgres refuses inside a transaction block. Handed a
    // transaction, every indexed field failed with 25001 and pg-boss retried
    // the same failure until it gave up; the column never appeared.
    await DDLManager.addField(db, payload.collection, payload.field);
    announceSchemaChange(payload.collection, 'alter');
  });

  await work<{ ddl: string }>(QUEUE_NAMES.build_index, ([job]) => buildIndexJob(db, job!.data));

  // On the pool, like add_field: a key or an index the change asks for is
  // built CONCURRENTLY. What each returns is the job's `result`.
  await work<AlterFieldJob>(QUEUE_NAMES.alter_field, async ([job]) => {
    const { collection, field, change, userId } = job!.data;
    const result = await runAlterField(db, collection, field, change, userId);
    await auditLog(db, fieldChangeAudit(collection, field, result, userId));
    return { success: true, ...result };
  });
  await work<ApplySchemaJob>(QUEUE_NAMES.apply_schema, async ([job]) => {
    const { applySchema } = await import('../schema-artifact/apply.js');
    const { SCHEMA_FORMAT } = await import('../schema-artifact/export.js');
    const { files, userId, allowDestructive } = job!.data;
    const steps = await applySchema(db, files, userId, { allowDestructive });
    return { format: SCHEMA_FORMAT, steps };
  });

  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  await work(QUEUE_NAMES.remove_field, async ([job]: any[]) => {
    const payload = job.data as { collection: string; fieldName: string };
    await db
      .transaction()
      .execute((trx) => DDLManager.removeField(trx, payload.collection, payload.fieldName));
    await DDLManager.forgetFieldRules(payload.collection);
    announceSchemaChange(payload.collection, 'alter');
  });
}

/** The `alter_field` job's payload: the route's path and body, and who asked. */
export type AlterFieldJob = {
  collection: string;
  field: string;
  change: FieldChange;
  userId?: string;
};
/** The `apply_schema` job's payload: the files and options `POST /api/admin/schema/apply` got. */
export type ApplySchemaJob = {
  files: Record<string, unknown>;
  userId?: string;
  allowDestructive: boolean;
};

export type JobQueue = PgBossInst;
const startListeners: ((boss: PgBossInst) => Promise<void>)[] = [];

/** The started pg-boss, shared with extension jobs (lib/extensions/jobs.ts); null until then. */
export function jobQueue(): PgBossInst | null {
  return _boss;
}

/**
 * Run `fn` with pg-boss once it starts — at once, if it has. Extensions load
 * before the queue starts at boot, and after it when enabled at runtime.
 */
export function onJobQueueStart(fn: (boss: PgBossInst) => Promise<void>): void {
  startListeners.push(fn);
  if (_boss)
    void fn(runsBackgroundWork() ? _boss : enqueueOnly(_boss)).catch((err: Error) =>
      console.warn('[ddl-queue] start listener:', err.message),
    );
}

/** Whether the pg-boss DDL queue worker is started (health probe, H-1.4). */
export function isDDLQueueStarted(): boolean {
  return _boss !== null;
}

/** Stop pg-boss gracefully. Call from process shutdown. */
export async function stopDDLQueue(): Promise<void> {
  if (_boss) {
    try {
      await _boss.stop({ graceful: true });
    } catch {
      /* */
    }
    _boss = null;
  }
}

/**
 * Swap the module's pg-boss handle and return what was there. Test-only.
 *
 * The guards below (`isDDLQueueStarted`, `enqueueDDLJob`, `getDDLJob`) answer
 * from module state, and `bun test` runs every file in ONE process — so a
 * harness file that boots the app starts the queue for everybody, and the tests
 * that pin "what happens when the queue is not running" then measure a running
 * queue instead. They did: `enqueueDDLJob` really enqueued and the case sat
 * there until its 30s deadline.
 *
 * Stopping the queue would fix those three by breaking whatever file boots next,
 * so this hands a test the handle instead: set null, assert, put the old one
 * back.
 */
export function _setBossForTests(boss: unknown): unknown {
  const previous = _boss;
  _boss = boss as PgBossInst | null;
  return previous;
}

// Internal helpers exposed for tests only.
export const _internalForTests = {
  mapJobToPublic,
  QUEUE_NAMES,
  reindexInvalid,
};
