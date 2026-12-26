/**
 * Flow Scheduler — polls for cron-triggered flows that are due and executes them.
 *
 * Uses a simple 60-second interval and compares `next_run_at` against NOW().
 * A due flow is claimed by moving its `next_run_at` to the next occurrence, in a
 * short transaction (FOR NO KEY UPDATE SKIP LOCKED), and runs after the commit:
 * one occurrence runs at most once, whatever the number of replicas and however
 * long the run. Step execution is delegated to flow-executor.ts so that
 * manual triggers (flows.ts POST /:id/run) and cron triggers share identical behaviour.
 */

import type { Database } from '../../db/index.js';
import { nextCronRun } from './cron.js';
import { executeFlow } from './flow-executor.js';
import { closeInterruptedRuns } from './run-beat.js';
import { scheduleGarbageCollector } from '../runtime/index.js';
import { withEveryTenant, withTenantIsolation } from '../tenancy/index.js';
import { withSavepoint } from '../savepoint.js';
import { scheduleBackups } from '../backup/scheduler.js';
import { scheduleAuditAnchor } from '../audit-anchor.js';
import { sweepExpiredUploads } from '../resumable-uploads.js';
import { tryAdvisoryLock } from '../../db/advisory-lock.js';
import { resolveDumpTarget } from '../../routes/backup.js';
import { sql } from 'kysely';

const SCHEDULER_POLL_MS = 60_000; // How often the scheduler polls for due flows
const DEFAULT_CRON_INTERVAL_MS = 60_000; // Default interval when trigger_config.interval_seconds is absent

let _db: Database | null = null;
let _running = false;
let _timer: ReturnType<typeof setInterval> | null = null;
let _stopGC: (() => void) | null = null;
let _stopTrashPurge: (() => void) | null = null;
let _stopBackups: (() => void) | null = null;
let _stopAnchor: (() => void) | null = null;
let _uploadSweep: ReturnType<typeof setInterval> | null = null;
/** Flows this process is running: the next occurrence waits for this one. */
const _inFlight = new Set<string>();
let _executeFlowOverride: typeof executeFlow | null = null;

export const flowScheduler = {
  /**
   * Start the scheduling loop.
   * Optionally accepts a db reference; if omitted the scheduler uses whatever
   * was previously set (for extension back-compat).
   */
  async start(db?: Database): Promise<void> {
    if (_running) return;
    if (db) _db = db;
    _running = true;

    // Every SCHEDULER_POLL_MS, and once at the end of this function. Errors are
    // logged but don't crash the scheduler loop — a single bad flow row
    // shouldn't take the whole scheduler down on every tick.
    _timer = setInterval(() => {
      this._tick().catch((err) => {
        console.error('[FlowScheduler] tick failed:', err);
      });
      if (_db) {
        closeInterruptedRuns(_db).catch((err) => {
          console.error('[FlowScheduler] interrupted-run sweep failed:', (err as Error).message);
        });
      }
    }, SCHEDULER_POLL_MS);

    // Garbage collector — runs daily at 03:00
    if (_db) {
      _stopGC = scheduleGarbageCollector(_db);
      // Trash purge — runs daily at 03:30. Store the stopper so that stop()
      // can cancel the pending setTimeout and prevent multiple timers from
      // accumulating across restarts.
      _stopTrashPurge = scheduleTrashPurge(_db);
      // Backup schedules — the rows in `zv_backup_schedules` carried a cron
      // expression that nothing read until this line existed.
      _stopBackups = scheduleBackups(_db, resolveDumpTarget);
      // Audit chain heads written outside the database, hourly (ADR 0060 d5).
      _stopAnchor = scheduleAuditAnchor(_db);
      // Expired uploads, hourly (ADR 0083 d10): each holds its size of a quota.
      const uploadsDb = _db;
      _uploadSweep = setInterval(() => {
        tryAdvisoryLock(uploadsDb, 'zveltio:upload-sweep', () =>
          sweepExpiredUploads(uploadsDb),
        ).catch((err) => console.error('[uploads] sweep failed:', (err as Error).message));
      }, 3_600_000);
    }

    // Last: it returns when the flows due now have run, and `stop()` must find
    // every timer above meanwhile.
    await this._tick().catch((err) => {
      console.error('[FlowScheduler] tick (initial) failed:', err);
    });
  },

  stop(): void {
    _running = false;
    if (_timer) {
      clearInterval(_timer);
      _timer = null;
    }
    if (_stopGC) {
      _stopGC();
      _stopGC = null;
    }
    if (_stopBackups) {
      _stopBackups();
      _stopBackups = null;
    }
    if (_stopTrashPurge) {
      _stopTrashPurge();
      _stopTrashPurge = null;
    }
    if (_uploadSweep) {
      clearInterval(_uploadSweep);
      _uploadSweep = null;
    }
    if (_stopAnchor) {
      _stopAnchor();
      _stopAnchor = null;
    }
  },

  getStatus(): { running: boolean; active: boolean } {
    return { running: _running, active: _db !== null };
  },

  async _tick(): Promise<void> {
    const db = _db;
    if (!db) return;

    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    let claimed: any[];
    try {
      const now = new Date();
      // One transaction claims every firm's due flows. `zv_flows` is under the
      // tenant policy (migration 027): on the bare pool a non-superuser
      // database answered this for the default firm only, and every other
      // firm's schedule silently never fired. `withEveryTenant` publishes every
      // firm as the reach.
      claimed = await withEveryTenant(db, async (trx) => {
        const due = await trx
          .selectFrom('zv_flows')
          .selectAll()
          .where('is_active', '=', true)
          .where('trigger_type', '=', 'cron')
          .where((eb) => eb.or([eb('next_run_at', 'is', null), eb('next_run_at', '<=', now)]))
          // Only firms that are running. A suspended (or deleted) firm's due
          // flows are not claimed, so `next_run_at` stays where it was and they
          // resume on reactivation — once, at the first tick, because a claim
          // takes a flow once and the advance counts from that run, not from
          // the missed ones. Skip-and-advance was the alternative; it loses the
          // run a reactivated firm is owed and buys nothing, as there is no
          // burst to avoid.
          .where(
            'tenant_id',
            'in',
            trx.selectFrom('zv_tenants').select('id').where('status', '=', 'active'),
          )
          // NO KEY: a run being recorded for the flow takes FOR KEY SHARE on
          // this row through its foreign key, which FOR UPDATE would skip.
          .forNoKeyUpdate()
          .skipLocked()
          .execute();

        const mine = [];
        for (const flow of due) {
          // ponytail: per process. With several workers, a run longer than its
          // own interval can still overlap the next one on another worker.
          if (_inFlight.has(flow.id)) continue;
          if (await claim(trx, flow)) mine.push(flow);
        }
        return mine;
      });
    } catch (err) {
      // Tick-level error — e.g. transaction failed because the pool is
      // exhausted. Nothing was claimed; the next tick tries again.
      console.error('[FlowScheduler] tick error:', err);
      return;
    }

    // After the commit. The runs used to hold the claiming transaction open:
    // one longer than `idle_in_transaction_session_timeout` (60 s) had it ended
    // by Postgres, `next_run_at` never moved, and a daily flow that took two
    // minutes ran every minute from then on.
    //
    // Together: one slow flow does not delay its siblings.
    await Promise.all(
      claimed.map((flow) =>
        this._executeScheduledFlow(flow).catch((err) => {
          // Individual flow failures shouldn't poison the tick — surface
          // them so they show up in operator logs and metrics.
          console.error('[FlowScheduler] _executeScheduledFlow failed', {
            flow: flow?.id,
            name: flow?.name,
            error: (err as Error)?.message,
          });
        }),
      ),
    );
  },

  /** Runs a flow already claimed. */
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  async _executeScheduledFlow(flow: any): Promise<void> {
    if (!_db) return;
    console.log(`[FlowScheduler] executing flow`, { flow: flow.id, name: flow.name });

    _inFlight.add(flow.id);
    let result: Awaited<ReturnType<typeof executeFlow>>;
    try {
      result = await (_executeFlowOverride ?? executeFlow)(_db, flow.id, {
        trigger: 'cron',
        flow_id: flow.id,
      });
    } finally {
      _inFlight.delete(flow.id);
    }

    if (result.status === 'success') {
      console.log(`[FlowScheduler] flow completed`, {
        flow: flow.id,
        name: flow.name,
        run: result.runId,
      });
    } else {
      console.error(`[FlowScheduler] flow failed`, {
        flow: flow.id,
        name: flow.name,
        run: result.runId,
        error: result.error,
      });
    }
  },
};

interface DueFlow {
  id: string;
  name: string;
  tenant_id?: string;
  trigger_config: unknown;
}

/**
 * Take one due occurrence: move `next_run_at` to the next one. False when the
 * flow is not to run: its schedule is unusable, or the row could not be written,
 * which leaves it due for the next tick.
 *
 * A cron expression means what it says. This used to read only
 * `interval_seconds` and fall back to 60s, so a flow scheduled `0 3 * * *` ran
 * 1440 times a day instead of once.
 *
 * The claim reads every firm, but the policy's WITH CHECK lets a write through
 * only for `zveltio.current_tenant`, so the setting goes out before each write.
 * In a savepoint because a refused write aborts the whole claim otherwise, and
 * every other flow's with it: a `.catch` in JavaScript does not undo that.
 */
async function claim(trx: Database, flow: DueFlow): Promise<boolean> {
  const { cron, interval_seconds } = (flow.trigger_config ?? {}) as {
    cron?: string;
    interval_seconds?: number;
  };
  const intervalMs = (interval_seconds ?? 0) * 1_000 || DEFAULT_CRON_INTERVAL_MS;
  const now = new Date();
  const next = cron ? nextCronRun(cron, now) : new Date(now.getTime() + intervalMs);
  if (!next) {
    // Unparseable, or a date that never occurs (`0 0 30 2 *`). Deactivate
    // rather than fall back to a default interval: running an unknown schedule
    // every minute is the failure this replaces, and an operator can see a
    // stopped flow.
    console.error(
      `[FlowScheduler] flow "${flow.name}" (${flow.id}) has an unusable cron ` +
        `expression "${cron}" — deactivating instead of guessing a schedule.`,
    );
  }
  try {
    await withSavepoint(
      trx,
      'flow_claim',
      async () => {
        if (flow.tenant_id) {
          await sql`SELECT set_config('zveltio.current_tenant', ${flow.tenant_id}, true)`.execute(
            trx,
          );
        }
        await trx
          .updateTable('zv_flows')
          .set(next ? { last_run_at: now, next_run_at: next } : { is_active: false })
          .where('id', '=', flow.id)
          .execute();
      },
      (err) => {
        throw err;
      },
    );
  } catch (err) {
    console.error('[FlowScheduler] failed to advance next_run_at', {
      flow: flow.id,
      error: (err as Error).message,
    });
    return false;
  }
  return next !== null;
}

/**
 * Runs a registered background handler once per tenant, inside that tenant's
 * transaction.
 *
 * The handler reads FORCE-RLS'd rows. Called with the raw engine handle and no
 * GUC — which is what this did — `zveltio_tenant_scope_ok` falls back to the
 * DEFAULT tenant, so it saw only the default tenant's rows and quietly did
 * nothing for every other company on the instance. For the trash purge that
 * meant expired files were deleted for one tenant and left in object storage
 * forever for the rest: no error, no log, a job reporting success.
 *
 * The same lesson is written into the quality scanner, which now ships with
 * the `analytics/quality` extension: "it must run inside a tenant transaction
 * (the GUC), or it sees zero rows." That one was learned by watching a scan
 * return nothing. This one was silent
 * because deleting nothing looks exactly like having nothing to delete.
 *
 * Sequential on purpose: `withTenantIsolation` holds a connection for the
 * duration, and a nightly job has no reason to hold several. One tenant's
 * failure must not stop the others, so each is caught on its own.
 */
async function runPerTenant(
  db: Database,
  label: string,
  handler: (db: Database) => Promise<unknown>,
): Promise<void> {
  const tenants = await sql<{ id: string }>`
    SELECT id::text AS id FROM zv_tenants WHERE status = 'active' ORDER BY created_at
  `.execute(db);

  let ok = 0;
  const failed: string[] = [];
  for (const { id } of tenants.rows) {
    try {
      await withTenantIsolation(id, (trx) => handler(trx));
      ok++;
    } catch (err) {
      failed.push(id);
      console.error(`[${label}] tenant ${id} failed:`, err);
    }
  }

  // Say how many, so "it ran" and "it ran everywhere" stop looking the same in
  // the log. That difference is the whole bug this function exists to fix.
  console.log(
    `[${label}] ${ok}/${tenants.rows.length} tenant(s) processed` +
      (failed.length ? `, ${failed.length} failed` : ''),
  );
}

/**
 * Runs the registered trash-purge handler once per active tenant.
 *
 * It used to be `await handler(db)` — the raw engine handle, no GUC — which is
 * the exact call `runPerTenant` was written to replace. `runPerTenant` was then
 * never called from anywhere: declared, documented with this defect, and dead.
 * The handler (`storage/cloud`) deletes from `zv_media_files` with no tenant
 * predicate of its own, relying on RLS, so with no GUC it saw the DEFAULT
 * tenant and quietly purged nothing for every other company on the instance.
 *
 * Deleting nothing looks exactly like having nothing to delete, which is why a
 * job reporting success could be wrong for years.
 */
async function runTrashPurge(db: Database): Promise<void> {
  // Lazy: a static import closed data → flows → extensions → data, and a file
  // importing lib/data first met `DDLManager` uninitialized in register.ts.
  const { extensionRegistry } = await import('../extensions/index.js');
  const handler = extensionRegistry.getTrashPurgeHandler();
  if (!handler) return;
  await runPerTenant(db, 'Trash', (tenantDb) => handler(tenantDb));
}

/**
 * Schedules the cloud trash purge to run daily at 03:30.
 * The actual purge is performed by whichever extension registers a handler
 * via extensionRegistry.registerTrashPurgeHandler().
 */
function scheduleTrashPurge(db: Database): () => void {
  let _timeout: ReturnType<typeof setTimeout> | null = null;
  let _stopped = false;

  function scheduleNext(): void {
    if (_stopped) return;
    const now = new Date();
    const next = new Date(now);
    next.setHours(3, 30, 0, 0);
    if (next <= now) next.setDate(next.getDate() + 1);

    _timeout = setTimeout(async () => {
      if (_stopped) return;
      try {
        await runTrashPurge(db);
      } catch (err) {
        console.error('[Trash] Error during trash purge:', err);
      }
      scheduleNext();
    }, next.getTime() - now.getTime());
  }

  scheduleNext();

  // Returns a stopper so flowScheduler.stop() can cancel the pending timeout.
  return () => {
    _stopped = true;
    if (_timeout) {
      clearTimeout(_timeout);
      _timeout = null;
    }
  };
}

/** Test seam — never import outside src/tests/. */
export const _internalForTests = {
  scheduleTrashPurge,
  runTrashPurge,
  setExecuteFlowForTests(fn: typeof executeFlow | null): void {
    _executeFlowOverride = fn;
  },
};
