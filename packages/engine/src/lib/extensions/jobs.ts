/**
 * Extension jobs (RFC v3 "Jobs"): asynchronous work an action enqueues.
 *
 * The manifest declares each one — a JSON Schema input, the collections it reads
 * and writes, its retries — and the module implements it. `ActionHost.enqueue`
 * writes the job into pg-boss INSIDE the request transaction, so it commits or
 * rolls back with the action's own writes: an action that throws after
 * enqueueing leaves no job. pg-boss is the outbox; no table of our own.
 *
 * A job has no caller. It acts as the extension, with exactly its declared
 * collections: a key principal whose scopes are `reads` (read) and `writes`
 * (create, update, delete), through the data API — permissions, row rules,
 * column rules, hooks, revisions and audit are the route's, as for an API key.
 * That is authority no user handed it, so it needs `data:system` (owner
 * decision 2026-10-04). It runs in the tenant it was enqueued in, in a
 * transaction of its own; rows it writes are authored by the enqueuing user.
 *
 * A public route (an inbound signed webhook) enqueues too, through
 * `ctx.internals.enqueue`, for the jobs that name it in `fromPublicRoutes`
 * (ADR 0018): same outbox, same transaction, no user, so no author. And a job
 * enqueues the jobs its own `enqueues` lists (`JobHost.enqueue`, ADR 0107), each
 * as whoever enqueued the first.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CompiledQuery, sql } from 'kysely';
import type { z } from 'zod';
import type {
  ExpireRule,
  HostCollections,
  HostFiles,
  PdfRenderOptions,
  RequestUser,
  UpdateExpect,
} from '@zveltio/sdk/extension';
import { getDb } from '../../db/index.js';
import type { Database } from '../../db/index.js';
import { publishFlowChain, readFlowChain } from '../flow-chain.js';
import { auditLog } from '../audit.js';
import { isExtensionActiveAnywhere, tenantsWithExtension } from './activation.js';
import type { DataApiAnswer } from './host-types.js';
import {
  dataApiRead,
  DDLManager,
  dataApiWriteDetached,
  undoneIfRefused,
  type JobQueue,
  jobQueue,
  onJobQueueStart,
  QUEUE_RETENTION,
  rowAuthorId,
} from '../data/index.js';
import { problem } from '../problem.js';
import { asEngineRole } from '../role-window.js';
import { runsBackgroundWork } from '../runtime/index.js';
import { withSavepoint } from '../savepoint.js';
import { userBarred } from '../security/index.js';
import {
  createRequestScopedDb,
  effectiveTimeZone,
  beforeRequestTransactionEnds,
  issuerRowIdentity,
  keyIssuerRowActor,
  publishApiKeyActor,
  rowActor,
  runOutsideTenantContext,
  stillInTenant,
  withEveryTenant,
  withTenantIsolation,
} from '../tenancy/index.js';
import {
  compilePattern,
  type GatePrincipal,
  publicRouteRequest,
} from '../../middleware/extension-auth-gate.js';
import { compileInput, type DataIo, hostCollections, hostPdf, secretReveal } from './actions.js';
import {
  EGRESS_LIMITS,
  egressAllows,
  parseRequest,
  performEgress,
} from '../edge-functions/egress.js';
import { EGRESS_PREFIX, readGranted, slotBindings } from './consent.js';
import { type FileGrant, jobFiles } from './file-grants.js';
import { MAIL_LIMITS, sendJobMail } from './job-mail.js';
import {
  fromBase64Strict,
  type HostCall,
  allJobsWait,
  forgetRunnerWait,
  jobsWait,
  runJobProcess,
  runnerAnswers,
} from './job-runner.js';
import type { ExtensionManifest } from './manifest-schema.js';

export interface CompiledJob {
  name: string;
  input: z.ZodType;
  reads: ReadonlySet<string>;
  writes: ReadonlySet<string>;
  /** The public routes that may enqueue it (`fromPublicRoutes`), compiled as the gate's. */
  fromPublicRoutes: readonly RegExp[];
  retry: { limit: number; backoff: boolean };
  /** The jobs its `host.enqueue` may queue (ADR 0107). */
  enqueues: ReadonlySet<string>;
  /** The manifest's `schedule` (ADR 0048 decision 1): a cron the engine enqueues it on. */
  schedule?: string;
  /** Sends mail (`host.mail.send`, ADR 0092): each host call is its own transaction, as with egress. */
  mail: boolean;
  /** The manifest's `scheduleFor` (ADR 0093): the clock runs it once per person who created rows of it. */
  scheduleFor?: string;
  /** In the job runner (ADR 0022): the verified `jobs.js` and the run's ceilings. */
  runner: {
    code: Uint8Array;
    memoryMb: number;
    timeoutSeconds: number;
    /** Declared authorities; reachable only once consented as `egress:<authority>`. */
    egress: readonly string[];
    /** Declared slots (ADR 0026), by name; each reaches what an operator bound to it. */
    egressSlots: readonly string[];
    /** Those of `egressSlots` declared `kind: "tcp"`: reached by a relayed stream, not fetch. */
    tcpSlots: readonly string[];
  };
}

/** What a queued job carries: everything it runs as, recorded at enqueue. */
interface JobPayload {
  tenantId: string;
  /**
   * The enqueuing principal — a user id, `apikey:<uuid>`, `ext:<name>:schedule`,
   * or `ext:<name>:route` (ADR 0018), which also says whose links the run makes
   * (`fromRoute`). Kept across retries, and by the jobs this one queues (ADR 0107).
   */
  enqueuedBy: string;
  /** The `"user"` row the job's writes are authored by (`rowAuthorId` of the enqueuer). */
  author: string | null;
  /**
   * The stored files the enqueuing user handed this job in the action request
   * (ADR 0032), checked as them then and again at each call. Absent: none.
   * Written by the engine on its own role, which neither the job nor
   * `zveltio_rls` can reach, so it is as trusted as the fields above.
   */
  files?: FileGrant;
  /**
   * The collection the clock serves for `author` (`scheduleFor`, ADR 0093): the
   * run reaches only the author's rows of it. Absent: any other enqueue.
   */
  servesOwn?: string;
  /** The flows whose writes led to this job (ADR 0094), for the job's own. */
  flowChain?: string[];
  /** The id of the job that queued this one (ADR 0107). Absent: no job did. */
  parentJob?: string;
  input: unknown;
}

/**
 * Each loaded extension's jobs, whether it holds `data:system`, and the signal
 * its unload aborts, which kills its runs in the job runner.
 */
const registered = new Map<
  string,
  {
    jobs: ReadonlyMap<string, CompiledJob>;
    system: boolean;
    /** Holds `files`: its jobs reach the stored files their user hands them (ADR 0032). */
    files: boolean;
    /** Holds `files:expire`: its jobs delete stored files by folder and age (ADR 0091). */
    expire: boolean;
    /** Holds `mail:send`: its jobs that declare `mail` send it (ADR 0092). */
    mail: boolean;
    unload: AbortController;
  }
>();
/**
 * Queues this process works, each with the promise of its queue existing and its
 * worker started: a second start or register adds no second worker, and an
 * enqueue waits for the queue it writes into.
 */
const working = new Map<string, { ready: Promise<void> }>();
let listening = false;

/**
 * The job runner's queues, claimed by `pumpRunner` rather than a pg-boss
 * worker: a run is claimed only when a slot is free, so no job sits `active`
 * waiting for one — where `expireInSeconds` would end it and pg-boss retry it
 * while this instance still runs it, a side effect twice (ADR 0022 decision 6).
 */
const runnerQueues = new Map<string, { extName: string; job: string }>();
let RUNNER_CONCURRENCY = Math.max(1, Number(process.env.ZVELTIO_JOB_RUNNER_CONCURRENCY) || 4);
export function _setRunnerConcurrencyForTests(n: number): void {
  RUNNER_CONCURRENCY = n;
}
/** A claimed run's time beyond its `timeoutSeconds`: the tenant check, the transaction, the audit. */
const RUNNER_EXPIRE_MARGIN_S = 60;
let runnerBusy = 0;
/**
 * Runs of each extension now. One extension takes every slot but one (ADR 0056),
 * so another's jobs always find a slot however many the first enqueued.
 */
const runnerBusyByExt = new Map<string, number>();
let pumping = false;
let pumpTimer: ReturnType<typeof setInterval> | null = null;
let waitWarned: string | null = null;
const runnerDownWarned = new Set<string>();
const runnerWaitWarned = new Set<string>();

export const jobQueueName = (extName: string, job: string): string => `ext.${extName}.${job}`;

/**
 * Where the clock's ticks land (ADR 0048 decision 1): one pg-boss schedule per
 * scheduled job, keyed `<extension>/<job>`, sends a tick here, and `tick` turns
 * it into one job per tenant. pg-boss's timekeeper decides when: across
 * replicas it sends each occurrence once, and after downtime it sends one
 * catch-up (`missed: 'once'`), not one per missed occurrence.
 */
export const SCHEDULE_QUEUE = 'zv.ext-schedule';
export const scheduleKey = (extName: string, job: string): string => `${extName}/${job}`;

/**
 * Work the clock's ticks, from boot: whether or not any loaded extension has a
 * schedule, so the tick of an extension removed while the engine was down still
 * comes, and drops its schedule.
 */
export function startScheduleTicks(): void {
  onJobQueueStart(async (boss) => {
    await boss.createQueue(SCHEDULE_QUEUE, QUEUE_RETENTION);
    await boss.work<{ extName: string; job: string }>(SCHEDULE_QUEUE, ([j]) =>
      runOutsideTenantContext(async () => {
        await tick(boss, j!.data, j!.id);
      }),
    );
  });
}

/**
 * `engine/jobs.js` of the extension at `extDir`, when the manifest's
 * `integrity.jobsSha256` vouches for it; null when either is missing. Throws on
 * a mismatch: the bundle was changed after it was packed. Read once, at load:
 * every run gets a copy of THESE bytes, so a file replaced on disk never runs
 * against the definitions and grants it was not loaded with.
 */
export function verifiedJobsCode(
  extDir: string,
  manifest: ExtensionManifest | null,
): Uint8Array | null {
  const path = join(extDir, 'engine', 'jobs.js');
  const want = manifest?.integrity?.jobsSha256;
  if (!want || !existsSync(path)) return null;
  const code = readFileSync(path);
  const actual = createHash('sha256').update(code).digest('hex');
  if (actual !== want) {
    throw new Error(
      `engine/jobs.js hashes to ${actual}, not the manifest's integrity.jobsSha256 ${want}; ` +
        're-pack, or the bundle was tampered with',
    );
  }
  return new Uint8Array(code);
}

/**
 * Compile the manifest's jobs. Every job runs in the job runner from `jobsCode`
 * (ADR 0022 decision 1, ADR 0062); throws, refusing the load, when it is missing.
 */
export function compileJobs(
  extName: string,
  manifest: ExtensionManifest | null,
  jobsCode: Uint8Array | null,
): Map<string, CompiledJob> {
  const declared = manifest?.jobs ?? [];
  const out = new Map<string, CompiledJob>();
  if (declared.length === 0) return out;
  const refuse = (why: string): never => {
    throw new Error(`Extension "${extName}": ${why}`);
  };
  const common = (j: (typeof declared)[number], input: z.ZodType) => ({
    name: j.name,
    input,
    reads: new Set(j.reads),
    writes: new Set(j.writes),
    enqueues: new Set(j.enqueues),
    fromPublicRoutes: (j.fromPublicRoutes ?? []).map(compilePattern),
    retry: j.retry,
    ...(j.schedule ? { schedule: j.schedule } : {}),
    mail: j.mail,
    ...(j.scheduleFor ? { scheduleFor: j.scheduleFor } : {}),
  });
  if (!jobsCode) {
    refuse(
      `job "${declared[0]!.name}" runs in the job runner, which needs engine/jobs.js and ` +
        'integrity.jobsSha256 (`zveltio extension pack` builds both from engine/jobs.ts)',
    );
  }
  for (const j of declared) {
    out.set(j.name, {
      ...common(j, compileInput('job', j, refuse)),
      runner: {
        code: jobsCode!,
        memoryMb: j.memoryMb,
        timeoutSeconds: j.timeoutSeconds,
        egress: j.egress ?? [],
        egressSlots: (j.egressSlots ?? []).map((s) => (typeof s === 'string' ? s : s.name)),
        tcpSlots: (j.egressSlots ?? []).flatMap((s) =>
          typeof s !== 'string' && s.kind === 'tcp' ? [s.name] : [],
        ),
      },
    });
  }
  return out;
}

/** Make `extName`'s jobs runnable (and enqueueable), working their queues once pg-boss runs. */
export function registerJobs(
  extName: string,
  jobs: ReadonlyMap<string, CompiledJob>,
  capabilities: readonly string[],
): void {
  if (jobs.size === 0) return;
  registered.set(extName, {
    jobs,
    system: capabilities.includes('data:system'),
    files: capabilities.includes('files'),
    expire: capabilities.includes('files:expire'),
    mail: capabilities.includes('mail:send'),
    unload: new AbortController(),
  });
  // Subscribed on first use, not at import: in the compiled binary this module
  // can be evaluated before ddl-queue's, whose listener list is not there yet.
  if (!listening) {
    listening = true;
    onJobQueueStart(async (boss) => {
      working.clear();
      for (const name of registered.keys()) work(boss, name);
      await Promise.all([...working.values()].map((w) => w.ready));
    });
    return;
  }
  const boss = jobQueue();
  if (boss) work(boss, extName);
}

/** Stop working `extName`'s queues. Queued jobs stay, for when it loads again. */
export async function unregisterJobs(extName: string): Promise<void> {
  const reg = registered.get(extName);
  if (!reg) return;
  registered.delete(extName);
  forgetRunnerWait(extName);
  // Its runs in the job runner die first: each is a failed attempt, retried
  // when it loads again. Runner queues have no pg-boss worker to stop.
  reg.unload.abort();
  // A start still in flight sees it is no longer this registration's and
  // pumps nothing (`work`).
  for (const job of reg.jobs.keys()) {
    const q = jobQueueName(extName, job);
    working.delete(q);
    runnerQueues.delete(q);
  }
}

/**
 * Claim runner jobs while slots are free. Nothing is claimed from a runner
 * that says it has no Landlock where its jobs run (ADR 0062 d6; in development,
 * the engine's own kernel), nor in production without the extension runner to
 * run them on (ADR 0023 decision 2): the jobs wait in their queues, they are
 * not failed, and `jobsWait` says why (/api/admin/extensions/health).
 */
async function pumpRunner(): Promise<void> {
  const boss = jobQueue();
  if (pumping || !boss || runnerQueues.size === 0) return;
  pumping = true;
  try {
    const wait = allJobsWait();
    if (wait) {
      if (waitWarned !== wait) console.warn('[ext-jobs] runner jobs wait:', wait);
      waitWarned = wait;
      return;
    }
    waitWarned = null;
    // Asked once per extension per pass: a queue whose runner is down is not claimed from.
    const answers = new Map<string, Promise<'up' | 'wait' | 'idle' | 'down'>>();
    let claimed = true;
    while (claimed && runnerBusy < RUNNER_CONCURRENCY) {
      claimed = false;
      for (const [q, { extName, job }] of runnerQueues) {
        if (runnerBusy >= RUNNER_CONCURRENCY) break;
        if ((runnerBusyByExt.get(extName) ?? 0) >= Math.max(1, RUNNER_CONCURRENCY - 1)) continue;
        if (!answers.has(extName)) {
          answers.set(
            extName,
            runnerAnswers(
              extName,
              () => jobsWaiting(extName),
              () => void pumpRunner(),
            ),
          );
        }
        const runner = await answers.get(extName);
        // Stopped for idleness with nothing queued: left so (ADR 0062 d3).
        if (runner === 'idle') continue;
        // No Landlock where its jobs run: they wait, and `jobsWait` names it.
        if (runner === 'wait') {
          if (!runnerWaitWarned.has(extName)) {
            runnerWaitWarned.add(extName);
            console.warn(`[ext-jobs] ${extName}: its jobs wait: ${jobsWait()}`);
          }
          continue;
        }
        runnerWaitWarned.delete(extName);
        if (runner === 'down') {
          if (!runnerDownWarned.has(extName)) {
            runnerDownWarned.add(extName);
            console.warn(`[ext-jobs] ${extName}: its runner does not answer; its jobs wait`);
          }
          continue;
        }
        runnerDownWarned.delete(extName);
        const [j] = await boss.fetch<JobPayload>(q, { batchSize: 1 });
        if (!j) continue;
        // Only for a claimed run: a hold resets its idle timer, and this pass
        // comes every 2 s — held on every pass, an answering runner never idled.
        const release = await holdRunner(extName);
        claimed = true;
        runnerBusy++;
        runnerBusyByExt.set(extName, (runnerBusyByExt.get(extName) ?? 0) + 1);
        void runOutsideTenantContext(() => runJob(extName, job, j.id, j.data))
          .then(
            () => boss.complete(q, j.id),
            (err: Error) => boss.fail(q, j.id, { message: err?.message ?? String(err) }),
          )
          .catch((err: Error) => warn(extName, err))
          .finally(() => {
            release();
            runnerBusy--;
            const n = (runnerBusyByExt.get(extName) ?? 1) - 1;
            if (n > 0) runnerBusyByExt.set(extName, n);
            else runnerBusyByExt.delete(extName);
            void pumpRunner();
          });
      }
    }
  } catch (err) {
    console.warn('[ext-jobs] runner:', (err as Error)?.message ?? err);
  } finally {
    pumping = false;
  }
}

/**
 * Whether a job of `extName` is ready in one of its runner queues: asked only
 * when its runner does not answer, to start it for that job and for no other
 * reason (ADR 0062 d3).
 */
async function jobsWaiting(extName: string): Promise<boolean> {
  const queues = [...runnerQueues].filter(([, r]) => r.extName === extName).map(([q]) => q);
  if (queues.length === 0) return false;
  const r = await sql<{ ready: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM pgboss.job
       WHERE name = ANY(${queues}::text[]) AND state IN ('created', 'retry') AND start_after <= now()
    ) AS ready`.execute(getDb());
  return r.rows[0]?.ready === true;
}

let workerHostModule: typeof import('../worker-extension-host.js') | undefined;

/**
 * ADR 0062 d3: a run holds its extension's runner up — no idle stop under it.
 * The module is kept once imported, so the hold is taken in the same turn as
 * the claim it follows, before an idle timer can fire between them.
 */
async function holdRunner(extName: string): Promise<() => void> {
  workerHostModule ??= await import('../worker-extension-host.js');
  return (await workerHostModule.getWorkerHostIfInitialized()?.hold(extName)) ?? (() => {});
}

function work(boss: JobQueue, extName: string): void {
  for (const job of registered.get(extName)?.jobs.keys() ?? []) {
    const q = jobQueueName(extName, job);
    if (working.has(q)) continue;
    const entry = { ready: Promise.resolve() };
    entry.ready = (async () => {
      await boss.createQueue(q, QUEUE_RETENTION);
      // Unloaded while the queue was created (`unregisterJobs` took the entry): no worker.
      if (!registered.has(extName) || working.get(q) !== entry) return;
      if (!runsBackgroundWork()) return; // ZVELTIO_ROLE=api: queue exists, nobody works it
      runnerQueues.set(q, { extName, job });
      pumpTimer ??= setInterval(() => void pumpRunner(), 2000);
      pumpTimer.unref?.();
      void pumpRunner();
    })();
    working.set(q, entry);
    entry.ready.catch((err: Error) => {
      // Not left as worked: the next start or register tries again.
      if (working.get(q) === entry) working.delete(q);
      warn(extName, err);
    });
  }
  if (runsBackgroundWork())
    void syncSchedules(boss, extName).catch((err: Error) => warn(extName, err));
}

/**
 * Write `extName`'s schedules as this load declares them: an upsert per
 * scheduled job, and a removal for one of its jobs no longer scheduled. Not
 * undone at unload: an unload here (a restart, a reload) leaves the other
 * replicas running it. A disabled or removed extension's schedule is dropped
 * by its next tick (`tick`).
 */
async function syncSchedules(boss: JobQueue, extName: string): Promise<void> {
  const jobs = registered.get(extName)?.jobs;
  if (!jobs) return;
  await boss.createQueue(SCHEDULE_QUEUE, QUEUE_RETENTION);
  const keep = new Set<string>();
  for (const def of jobs.values()) {
    if (!def.schedule) continue;
    const key = scheduleKey(extName, def.name);
    keep.add(key);
    await boss.schedule(
      SCHEDULE_QUEUE,
      def.schedule,
      { extName, job: def.name },
      // Five minutes of tries. A tick's runs carry ids made from its own (`tick`), so one that
      // failed after they were committed queues none of them twice.
      { key, tz: 'UTC', missed: 'once', retryLimit: 20, retryDelay: 15 },
    );
  }
  for (const s of await boss.getSchedules(SCHEDULE_QUEUE)) {
    const owned = (s.data as { extName?: unknown } | null)?.extName === extName;
    if (owned && !keep.has(s.key)) await boss.unschedule(SCHEDULE_QUEUE, s.key);
  }
}

/**
 * One occurrence of a job's schedule: the job, enqueued once in each active
 * tenant where the extension is active, in one transaction, so a tick queues
 * every tenant's or none. No caller and no author: the job is the actor with
 * no identity (ADR 0040), as one a public route enqueues. With `scheduleFor`,
 * once per person it serves there instead, each its run's author (ADR 0093).
 * Answers how many runs it queued.
 *
 * Throws, and is tried again (`syncSchedules`), when the database cannot say
 * who has the extension on, and when this replica has not loaded it or runs a
 * version that does not schedule the job: another replica, or this one a moment
 * later, makes the occurrence. `tickId` is the tick's own job id, the same on
 * every try; a run's id is derived from it.
 */
async function tick(
  boss: JobQueue,
  { extName, job }: { extName: string; job: string },
  tickId: string,
): Promise<number> {
  const db = getDb();
  const key = scheduleKey(extName, job);
  const def = registered.get(extName)?.jobs.get(job);
  const scheduled = def?.schedule !== undefined;
  const active = scheduled ? await tenantsWithExtension(db, extName) : [];
  if (active.length === 0) {
    // Turned off everywhere (disabled, uninstalled, purged): its schedule goes too.
    if (!(await isExtensionActiveAnywhere(db, extName))) {
      await boss.unschedule(SCHEDULE_QUEUE, key);
    } else if (!scheduled && (await occurrenceStillOwed(boss, key, tickId))) {
      throw new Error(
        `${key}: on, but not loaded here with this schedule; its tick is tried again`,
      );
    }
    return 0;
  }
  const refuse = (why: string): never => {
    throw new Error(`${extName}: the schedule of job "${job}" could not enqueue it: ${why}`);
  };
  const by = `ext:${extName}:schedule`;
  const serves = def?.scheduleFor;
  const runs = serves
    ? await peopleServed(db, serves, active)
    : active.map((tenantId) => ({ tenantId, author: null }));
  await db.transaction().execute(async (trx) => {
    for (const { tenantId, author } of runs) {
      await sendJob(extName, job, {}, refuse, trx, tenantId, by, author, {
        servesOwn: serves,
        id: Bun.randomUUIDv5(`${tenantId}/${author ?? ''}`, tickId),
      });
    }
  });
  return runs.length;
}

/**
 * Whether the tick `tickId` must still be made: its schedule exists, and no later
 * tick of it waits. An extension back after many occurrences catches up once, as
 * after downtime (`missed: 'once'`).
 */
async function occurrenceStillOwed(boss: JobQueue, key: string, tickId: string): Promise<boolean> {
  if ((await boss.getSchedules(SCHEDULE_QUEUE, key)).length === 0) return false;
  const r = await sql<{ later: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM pgboss.job t JOIN pgboss.job j
          ON j.name = t.name AND j.data = t.data AND j.created_on > t.created_on
       WHERE t.name = ${SCHEDULE_QUEUE} AND t.id = ${tickId}::uuid
         AND j.state IN ('created', 'retry', 'active')
    ) AS later`.execute(getDb());
  return r.rows[0]?.later !== true;
}

/**
 * One occurrence of `job`'s schedule at once, as its clock would make it
 * (`tick`); the clock itself is not moved. Behind the development-only endpoint
 * of `zveltio extension run-job`. Answers how many runs were queued.
 */
export async function runScheduledJobNow(extName: string, job: string): Promise<number> {
  const reg = registered.get(extName);
  if (!reg) throw new Error(`Extension "${extName}" is not loaded, or declares no jobs`);
  const def = reg.jobs.get(job);
  if (!def) {
    throw new Error(
      `${extName} declares no job "${job}"; it declares: ${[...reg.jobs.keys()].join(', ')}`,
    );
  }
  if (!def.schedule) throw new Error(`Job "${job}" of ${extName} has no schedule`);
  const boss = jobQueue();
  if (!boss) throw new Error('The job queue is not running');
  return runOutsideTenantContext(() => tick(boss, { extName, job }, crypto.randomUUID()));
}

/** Who created rows of `collection` in each of `tenantIds` and may still act there (ADR 0093). */
async function peopleServed(
  db: Database,
  collection: string,
  tenantIds: string[],
): Promise<{ tenantId: string; author: string }[]> {
  const table = sql.table(DDLManager.getTableName(collection));
  const { rows } = await withEveryTenant(db, (trx) =>
    sql<{ tenantId: string; author: string }>`
      SELECT DISTINCT tenant_id::text AS "tenantId", created_by::text AS author FROM ${table}
       WHERE created_by IS NOT NULL AND tenant_id::text = ANY(${tenantIds}::text[])
    `.execute(trx),
  );
  return mayStillAct(db, rows);
}

/**
 * Those of `people` whose account is not barred and whom the tenant still
 * admits, by the rule every other door uses (`stillInTenant`). On the pool.
 */
async function mayStillAct<T extends { tenantId: string; author: string }>(
  db: Database,
  people: T[],
): Promise<T[]> {
  if (people.length === 0) return [];
  const accounts = await db
    .selectFrom('user')
    .select('id')
    .where('id', 'in', [...new Set(people.map((p) => p.author))])
    .where((eb) => eb.not(userBarred()))
    .execute();
  const open = new Set(accounts.map((u) => u.id));
  const conn = (p: T) => ({
    tenantId: p.tenantId,
    principal: { kind: 'session' as const, userId: p.author },
  });
  const inTenant = await stillInTenant(db, people.map(conn));
  return people.filter((p) => open.has(p.author) && inTenant(conn(p)));
}

/** Why a job was not queued: 400 for an input that came from the request, else a fault of the extension or the instance. */
const unqueued = (message: string, badInput?: true): Error =>
  badInput ? problem('invalid_input', 400, message) : new Error(message);

/**
 * `ActionHost.enqueue`: queue `job` for `extName` in the request transaction.
 * Refused unless the action lists the job in `enqueues`, the extension holds
 * `data:system`, and `input` matches the job's schema. `files`: the request's
 * `$files`, which the action passes to this one job (ADR 0032).
 */
export async function enqueueJob(
  extName: string,
  p: GatePrincipal,
  action: { name: string; enqueues: ReadonlySet<string> },
  job: string,
  input: unknown,
  files?: FileGrant,
): Promise<string> {
  const refuse = (why: string, badInput?: true): never => {
    throw unqueued(`action "${action.name}" could not enqueue job "${job}": ${why}`, badInput);
  };
  if (!action.enqueues.has(job)) refuse('its manifest does not list it in enqueues');
  return sendJob(extName, job, input, refuse, p.trx, p.tenantId, p.user.id, rowAuthorId(p.user), {
    files,
  });
}

/** Who enqueues from a public route: the extension, for whoever sent the request. */
const fromRoute = (extName: string): string => `ext:${extName}:route`;

/**
 * `ctx.internals.enqueue`: queue `job` for `extName` from a request to one of
 * its public routes, in that request's transaction and tenant (ADR 0018).
 * Refused unless `c` is that request, the job names the route in
 * `fromPublicRoutes`, and as `enqueueJob` otherwise. No user enqueued it, so
 * its writes have no author. Audited on the same transaction, so the row
 * exists exactly when the job does.
 */
export async function enqueueFromPublicRoute(
  extName: string,
  c: unknown,
  job: string,
  input: unknown,
): Promise<string> {
  const refuse = (why: string, badInput?: true): never => {
    throw unqueued(
      `ext:${extName}: ctx.internals.enqueue could not enqueue "${job}": ${why}`,
      badInput,
    );
  };
  const req = publicRouteRequest(c);
  if (!req || req.extName !== extName) {
    return refuse(
      "pass the request context `c` (or the declared handler's `Request`) of a request to one of this extension's public routes; " +
        'only such a request enqueues from a route (an action enqueues with host.enqueue)',
    );
  }
  const def = registered.get(extName)?.jobs.get(job);
  if (def && !def.fromPublicRoutes.some((re) => re.test(req.sub))) {
    refuse(`its manifest does not name this route (${req.route}) in the job's fromPublicRoutes`);
  }
  // Held open until the enqueue is done, before its first await: one the
  // handler did not await would otherwise send its INSERT after the COMMIT.
  // Refused once the request is ending (work left running after its answer).
  let done = () => {};
  const held = new Promise<void>((resolve) => {
    done = resolve;
  });
  if (!beforeRequestTransactionEnds(() => held)) refuse('its request is over');
  try {
    const enqueuedBy = fromRoute(extName);
    // No user, so no files (ADR 0032): nobody handed any.
    const id = await sendJob(extName, job, input, refuse, req.trx, req.tenantId, enqueuedBy, null);
    const { trx } = req;
    // `sendJob` refused a request without one; a failed audit INSERT must not abort the request.
    if (trx) {
      await withSavepoint(
        trx,
        'route_enqueue_audit',
        () =>
          auditLog(trx, {
            type: 'extension.job.enqueued',
            resourceType: 'extension_job',
            resourceId: `${extName}:${job}`,
            metadata: { extension: `ext:${extName}`, job, jobId: id, enqueuedBy, route: req.route },
          }),
        () => undefined,
      );
    }
    return id;
  } finally {
    done();
  }
}

/** The enqueue every door shares: the job, its capability, its input, then pg-boss's INSERT on `trx`. */
async function sendJob(
  extName: string,
  job: string,
  input: unknown,
  refuse: (why: string, badInput?: true) => never,
  trx: Database | undefined,
  tenantId: string | null,
  enqueuedBy: string,
  author: string | null,
  {
    files,
    servesOwn,
    parentJob,
    id: wanted,
  }: Pick<JobPayload, 'files' | 'servesOwn' | 'parentJob'> & {
    /** The job's id, when its enqueue may be repeated: a second one adds nothing. */
    id?: string;
  } = {},
): Promise<string> {
  const reg = registered.get(extName);
  const def = reg?.jobs.get(job);
  if (!reg || !def) return refuse(`${extName} declares no such job`);
  if (!reg.system) refuse('a job acts beyond its caller, which needs the data:system capability');
  const parsed = def.input.safeParse(input);
  if (!parsed.success) {
    refuse(
      `its input does not match the job's schema (${JSON.stringify(parsed.error.issues)})`,
      true,
    );
  }
  if (!trx) return refuse('this request holds no transaction');
  if (!tenantId) return refuse('this request runs in no tenant');
  const boss = jobQueue();
  if (!boss) return refuse('the job queue is not running');
  // Loaded a moment ago, its queue may still be being created.
  const queue = working.get(jobQueueName(extName, job));
  if (!queue) return refuse('its queue is not being worked');
  await queue.ready;
  const flowChain = await readFlowChain(trx);
  const payload: JobPayload = {
    tenantId,
    enqueuedBy,
    author,
    ...(files ? { files } : {}),
    ...(servesOwn ? { servesOwn } : {}),
    ...(parentJob ? { parentJob } : {}),
    ...(flowChain.length > 0 ? { flowChain } : {}),
    input: parsed.data,
  };
  // pg-boss's own INSERT, on the request transaction: committed or rolled back
  // with it. As the engine's role — `zveltio_rls` holds nothing on `pgboss`, and
  // granting it would let any tenant statement queue the engine's DDL jobs.
  const id = await asEngineRole(trx, () =>
    boss.send(jobQueueName(extName, job), payload as object, {
      ...(wanted ? { id: wanted } : {}),
      retryLimit: def.retry.limit,
      retryBackoff: def.retry.backoff,
      retryDelay: 1,
      // Claimed only when a runner slot is free (`pumpRunner`), so this bounds the run itself.
      expireInSeconds: def.runner.timeoutSeconds + RUNNER_EXPIRE_MARGIN_S,
      db: {
        executeSql: (text, values) =>
          trx.executeQuery(CompiledQuery.raw(text, values ?? [])) as Promise<{ rows: never[] }>,
      },
    }),
  );
  // No id back: with `wanted`, the job is already there (`ON CONFLICT DO NOTHING`).
  if (!id && !wanted) refuse('pg-boss returned no job id');
  return (id ?? wanted) as string;
}

/** The job's principal: the extension, as a key holding the job's declared collections. */
function jobPrincipal(extName: string, def: CompiledJob, author: string | null): RequestUser {
  return extensionPrincipal(
    `apikey:job:${extName}:${def.name}`,
    `${extName} job ${def.name}`,
    def,
    author,
  );
}

/**
 * The extension acting as itself: a key holding `reads` (read) and `writes`
 * (create, update, delete). `id` starts `apikey:job:`, which the checks read as
 * an extension bounded by its manifest, with no issuer (`keyIssuerAllows`).
 */
export function extensionPrincipal(
  id: `apikey:job:${string}`,
  name: string,
  def: { reads: Iterable<string>; writes: Iterable<string> },
  author: string | null,
): RequestUser {
  const scopes = new Map<string, string[]>();
  for (const c of def.reads) scopes.set(c, ['read']);
  for (const c of def.writes)
    scopes.set(c, [...(scopes.get(c) ?? []), 'create', 'update', 'delete']);
  return {
    // `apikey:` so every check treats it as a key: scopes, not Casbin; no `"user"` row.
    id,
    name,
    role: 'api_key',
    scopes: [...scopes].map(([collection, actions]) => ({ collection, actions })),
    rlsBypass: false,
    authorUserId: author,
  };
}

async function runJob(extName: string, job: string, id: string, data: JobPayload): Promise<void> {
  let failure: string | undefined;
  let tenantExists = true;
  /** Messages this run handed to the mail server. */
  let mailed = 0;
  try {
    const reg = registered.get(extName);
    const def = reg?.jobs.get(job);
    // Retried: the extension may be loading again.
    if (!reg || !def) throw new Error(`${extName} has no job "${job}" loaded`);
    if (!reg.system) throw new Error(`${extName} no longer holds data:system`);
    const input = def.input.parse(data.input);
    const { tenantId } = data;
    // Purged or suspended since the enqueue: not run, and not retried — a
    // retry cannot bring the tenant back. Recorded as a failure below.
    const tenant = await getDb()
      .selectFrom('zv_tenants')
      .select('status')
      .where('id', '=', tenantId)
      .executeTakeFirst();
    if (tenant?.status !== 'active') {
      tenantExists = tenant !== undefined;
      failure = `tenant ${tenantId} is ${tenant?.status ?? 'gone'}; the job did not run`;
      return;
    }
    const { author: servedAuthor, servesOwn } = data;
    // Barred, or out of the tenant, since the tick: not run, and not retried.
    if (servesOwn && servedAuthor) {
      if ((await mayStillAct(getDb(), [{ tenantId, author: servedAuthor }])).length === 0) {
        failure = `${servedAuthor} may no longer act in tenant ${tenantId}; the job did not run`;
        return;
      }
    }
    const user = jobPrincipal(extName, def, data.author);
    const forPublic = data.enqueuedBy === fromRoute(extName);
    // On the pool, as the status above: the job's transaction runs as the tenant.
    const timezone = await effectiveTimeZone(getDb(), tenantId);
    // Whom its row rules' `user_id`/`user_email` resolve to (ADR 0028): the
    // enqueuing user, `''` for a job with none — and that user's own row rules,
    // ANDed on as a member key's issuer's are, so the job never sees past them.
    // Before any transaction, on the pool.
    const [author, issuerRows] = await Promise.all([rowActor(user), keyIssuerRowActor(user)]);
    const issuer = issuerRowIdentity(issuerRows);
    // Outside any tenant context (`work`), so the transaction's domain is this
    // tenant, not one inherited from wherever pg-boss resumed.
    const { runner } = def;
    // This attempt's `host.files` (ADR 0032), across its transactions: the byte
    // budget, and whether it has put its one file.
    const fileRun = { bytes: 0, put: false };
    // In `tenantId`'s transaction, as the job's principal: the run's, or one per call.
    // A put's bytes follow the transaction: removed if it rolls back.
    const inTenant = async <T>(fn: (h: JobCallHost) => Promise<T>): Promise<T> => {
      const effects = txEffects();
      let out: T;
      try {
        out = await withTenantIsolation(tenantId, async (trx) => {
          await publishApiKeyActor(user.id, false, user.scopes, undefined, '', issuer, author);
          if (data.flowChain) await publishFlowChain(trx, data.flowChain);
          return fn({
            collections: hostCollections(
              `job "${job}"`,
              def,
              servesOwn && servedAuthor
                ? ownRowsOf(servesOwn, servedAuthor, jobData(user, trx, tenantId, extName))
                : jobData(user, trx, tenantId, extName, forPublic),
              secretReveal(trx, tenantId, extName),
            ),
            files: jobFiles({
              extName,
              held: reg.files,
              mayExpire: reg.expire,
              trx,
              tenantId,
              jobId: id,
              enqueuedBy: data.enqueuedBy,
              author: data.author,
              grant: data.files,
              run: fileRun,
              onRollback: effects.afterRollback,
              onCommit: effects.afterCommit,
            }),
            // In the transaction of this call, as everything this run may be: the same
            // enqueuer (a public route's stays bound as one), author and rows served.
            // Its files stay with it.
            enqueue: (next, nextInput) => {
              const refuse = (why: string): never => {
                throw new Error(`job "${job}" could not enqueue job "${next}": ${why}`);
              };
              if (!def.enqueues.has(next)) refuse('its manifest does not list it in enqueues');
              const { enqueuedBy, author: by } = data;
              return sendJob(extName, next, nextInput, refuse, trx, tenantId, enqueuedBy, by, {
                servesOwn,
                parentJob: id,
              });
            },
          });
        });
      } catch (err) {
        await effects.settle(false);
        throw err;
      }
      await effects.settle(true);
      return out;
    };
    // At most two file calls of a run at once: each holds its bytes whole.
    const fileCalls = limiter(Number.POSITIVE_INFINITY, 2, 'file calls');
    const call = (h: JobCallHost, name: HostCall, args: unknown[]) =>
      name.startsWith('files.') ? fileCalls(() => jobCall(h, name, args)) : jobCall(h, name, args);
    const pdf = hostPdf(extName);
    const render = async (a: unknown[]) =>
      Buffer.from(await pdf.render(a[0] as string, a[1] as PdfRenderOptions)).toString('base64');
    const run = (call: (n: HostCall, a: unknown[]) => Promise<unknown>) =>
      runJobProcess({
        extName,
        code: runner.code,
        job,
        input,
        timezone,
        memoryMb: runner.memoryMb,
        timeoutSeconds: runner.timeoutSeconds,
        signal: reg.unload.signal,
        // Reaches no row, so it holds no transaction of its own.
        call: (name, args) => (name === 'pdf.render' ? render(args) : call(name, args)),
      });
    // Nothing leaves the engine: one transaction for the run, as inline. A failure rolls it all back.
    if (runner.egress.length === 0 && runner.egressSlots.length === 0 && !def.mail) {
      await inTenant((h) =>
        run((name, args) =>
          name === 'fetch'
            ? Promise.reject(new Error('this job declares no egress'))
            : call(h, name, args),
        ),
      );
      return;
    }
    // Egress (ADR 0022 decision 4) or mail (ADR 0092): a run can last minutes, and
    // what left cannot be rolled back, so no transaction spans it; each host call opens its own, in the tenant, never on the pool,
    // after checking the tenant is still active.
    const fetches = limiter(EGRESS_LIMITS.requests, EGRESS_LIMITS.inFlight, 'requests');
    // Each call holds a pool connection: a run must not take the pool from every other tenant.
    const dbCalls = limiter(Number.POSITIVE_INFINITY, 2, 'host calls');
    const mails = limiter(MAIL_LIMITS.messages, MAIL_LIMITS.inFlight, 'messages');
    const writing = new Set<Promise<unknown>>();
    const tenantActive = async (): Promise<void> => {
      const now = await getDb()
        .selectFrom('zv_tenants')
        .select('status')
        .where('id', '=', tenantId)
        .executeTakeFirst();
      if (now?.status !== 'active') throw new Error(`tenant ${tenantId} is no longer active`);
    };
    // Created by the run's first connect; every stream it opened is closed when the run ends.
    const streams: { relay: import('./tcp-relay.js').TcpRelay | null } = { relay: null };
    const tcp = async (name: HostCall, args: unknown[]): Promise<unknown> => {
      if (name === 'tcp.connect') {
        const slot = args[0];
        if (typeof slot !== 'string' || !runner.tcpSlots.includes(slot)) {
          throw new Error(`tcp.connect: job "${job}" declares no tcp slot "${String(slot)}"`);
        }
        // The consent as recorded now, as for a fetch: a rebinding cuts the next connect.
        const binding = slotBindings(await readGranted(getDb(), extName), new Set([slot])).get(
          slot,
        );
        if (!binding) throw new Error(`tcp.connect: slot "${slot}" is not bound`);
        const mod = await loadTcpRelay();
        const target = mod.parseTarget(args[1]);
        // Ended while this connect waited: no relay is created after closeAll.
        if (ended.signal.aborted) throw new Error('tcp.connect: the run has ended');
        streams.relay ??= new mod.TcpRelay();
        return streams.relay.connect(target, binding);
      }
      const relay = streams.relay;
      if (!relay) throw new Error(`${name}: no open stream`);
      switch (name) {
        case 'tcp.read': {
          const bytes = await relay.read(args[0], args[1]);
          return bytes === null ? null : Buffer.from(bytes).toString('base64');
        }
        case 'tcp.write':
          if (typeof args[1] !== 'string') throw new Error('tcp.write: data is base64 text');
          await relay.write(args[0], Buffer.from(args[1], 'base64'));
          return null;
        case 'tcp.startTls':
          await relay.startTls(args[0]);
          return null;
        case 'tcp.close':
          relay.close(args[0]);
          return null;
      }
      throw new Error(`${name} is not a tcp call`);
    };
    const ended = new AbortController();
    const abort = () => ended.abort();
    reg.unload.signal.addEventListener('abort', abort);
    try {
      await run(async (name, args) => {
        if (name === 'fetch') {
          return fetches(async () => {
            // The consent as recorded now, not as it was at load (ADR 0023
            // decision 4): a revocation or a rebinding cuts the next fetch. On
            // the pool, as the tenant check below: an instance row, read before
            // the fetch, so no transaction is held across it. No row
            // (uninstalled) or no consent recorded: no egress — it is never
            // grandfathered.
            const { allowed, privateList } = jobEgress(runner, await readGranted(getDb(), extName));
            return jobFetch(allowed, privateList, args[0], ended.signal, (host, url) =>
              egressRefusal(extName, job, runner, host, url),
            );
          });
        }
        if (name.startsWith('tcp.')) return tcp(name, args);
        if (name === 'mail.send') {
          if (!def.mail) throw new Error(`mail.send: job "${job}" does not declare "mail"`);
          if (!reg.mail) {
            throw problem(
              'capability_required',
              403,
              `host.mail.send: "${extName}" does not hold the "mail:send" capability`,
            );
          }
          // Among `writing`: a run that is killed still waits for a message on its way.
          const sent = mails(async () => {
            await tenantActive();
            await sendJobMail(args[0], args[1]);
            mailed++;
            return null;
          });
          writing.add(sent);
          void sent.finally(() => writing.delete(sent)).catch(() => undefined);
          return sent;
        }
        if (name === 'egress.slot') {
          const slot = args[0];
          if (typeof slot !== 'string' || !runner.egressSlots.includes(slot)) {
            throw new Error(`egress.slot: job "${job}" declares no egress slot "${String(slot)}"`);
          }
          const granted = await readGranted(getDb(), extName);
          return slotBindings(granted, new Set([slot])).get(slot)?.authorities ?? [];
        }
        const p = (name.startsWith('files.') ? fileCalls : passThrough)(() =>
          dbCalls(async () => {
            await tenantActive();
            return inTenant((h) => jobCall(h, name, args));
          }),
        );
        writing.add(p);
        void p.finally(() => writing.delete(p)).catch(() => undefined);
        return p;
      });
    } finally {
      reg.unload.signal.removeEventListener('abort', abort);
      ended.abort();
      streams.relay?.closeAll();
      // Their transactions commit on their own: the outcome is recorded after
      // the last one settles, so a retry never starts beside a write still landing.
      await Promise.allSettled([...writing]);
    }
  } catch (err) {
    failure = (err as Error)?.message ?? String(err);
    throw err;
  } finally {
    await auditRun(extName, job, id, data, failure, tenantExists, mailed);
  }
}

/**
 * The run's audit row, on the pool after the job's transaction, so a failure's
 * row survives its rollback. `auditLog` swallows a failed write, so nothing it
 * would refuse is handed to it: `user_id` references `"user"`, and the author
 * may have been deleted since the enqueue — the ids go in the metadata always.
 */
async function auditRun(
  extName: string,
  job: string,
  id: string,
  data: JobPayload,
  failure: string | undefined,
  tenantExists: boolean,
  mailed: number,
): Promise<void> {
  const author = data.author
    ? await getDb()
        .selectFrom('user')
        .select('id')
        .where('id', '=', data.author)
        .executeTakeFirst()
        .then((r) => r?.id)
        .catch(() => undefined)
    : undefined;
  await auditLog(getDb(), {
    type: 'extension.job.executed',
    // A key enqueuer with no issuer row: `auditLog` moves `apikey:…` into the metadata.
    userId: author ?? (data.enqueuedBy.startsWith('apikey:') ? data.enqueuedBy : undefined),
    resourceType: 'extension_job',
    resourceId: `${extName}:${job}`,
    metadata: {
      extension: extName,
      job,
      jobId: id,
      enqueuedBy: data.enqueuedBy,
      author: data.author,
      tenantId: data.tenantId,
      outcome: failure === undefined ? 'success' : 'failure',
      ...(data.parentJob ? { parentJob: data.parentJob } : {}),
      ...(mailed > 0 ? { mailed } : {}),
      ...(failure === undefined ? {} : { error: failure.slice(0, 500) }),
    },
    // A purged tenant's trail went with it; the instance's keeps this row.
    tenantId: tenantExists ? data.tenantId : null,
  });
}

/**
 * The relay module, imported on the first `tcp.connect` of a bound slot (ADR
 * 0026 amendment, decision 4): an engine with no tcp binding never loads it.
 */
let tcpRelayModule: Promise<typeof import('./tcp-relay.js')> | null = null;
const loadTcpRelay = () => (tcpRelayModule ??= import('./tcp-relay.js'));
/** Tests: whether any run has loaded the relay. */
/** The queues the runner pump claims from (`work`). */
export const _runnerQueuesForTests = (): string[] => [...runnerQueues.keys()];
export const _tcpRelayLoadedForTests = (): boolean => tcpRelayModule !== null;

/** A `limiter` that limits nothing. */
const passThrough = <T>(fn: () => Promise<T>): Promise<T> => fn();

/** Seconds one fetch may take, its body included. */
const FETCH_TIMEOUT_S = 30;

/**
 * One run's budget for a kind of call: at most `max` in all and `inFlight` at
 * once (the rest wait). Fetches get the edge function's (50, 6).
 */
function limiter(max: number, inFlight: number, what: string) {
  let total = 0;
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (++total > max) throw new Error(`[egress] more than ${max} ${what} in one run`);
    while (active >= inFlight) await new Promise<void>((r) => waiting.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

/**
 * What a run of the job may reach under `granted`: each declared authority
 * consented as `egress:<authority>`, and each authority bound to a declared
 * slot (ADR 0026). `privateList` holds the bound ones marked private.
 */
export function jobEgress(
  runner: { egress: readonly string[]; egressSlots: readonly string[] },
  granted: readonly string[] | null,
): { allowed: string[]; privateList: string[] } {
  const set = new Set(granted ?? []);
  const bound = [...slotBindings(granted, new Set(runner.egressSlots)).values()];
  return {
    allowed: [
      ...new Set([
        ...runner.egress.filter((a) => set.has(`${EGRESS_PREFIX}${a}`)),
        ...bound.flatMap((b) => b.authorities),
      ]),
    ],
    privateList: bound.filter((b) => b.private).flatMap((b) => b.authorities),
  };
}

/**
 * Why a job may not reach `url`: its manifest names the host and an
 * administrator has not approved it, or nothing names it. The first is the
 * operator's to act on, the second the author's.
 */
export function egressRefusal(
  extName: string,
  job: string,
  runner: { egress: readonly string[]; egressSlots: readonly string[] },
  host: string,
  url: URL,
): string {
  const waiting = runner.egress.find((a) => egressAllows([a], url));
  if (waiting) {
    return (
      `[egress] ${host} waits for approval: "${extName}" declares it, and an administrator ` +
      `has not approved the capability ${EGRESS_PREFIX}${waiting}`
    );
  }
  const slots = runner.egressSlots.length
    ? ` and is bound to none of its slots (${runner.egressSlots.join(', ')})`
    : '';
  return `[egress] ${host} is not in the "egress" of job "${job}"${slots}`;
}

/**
 * The job's `fetch`: the edge-function egress bridge's request, held to the
 * job's CONSENTED authorities on every redirect hop, the SSRF guard, and an
 * address pinned even behind a configured proxy. Answers the bridge's answer
 * without its id; a refusal is the job's error.
 */
async function jobFetch(
  allowed: readonly string[],
  privateList: readonly string[],
  arg: unknown,
  signal: AbortSignal,
  refusal: (host: string, url: URL) => string,
): Promise<unknown> {
  const req = parseRequest(JSON.stringify({ ...(arg as object), id: 0 }));
  if (!req) throw new Error('fetch: malformed request');
  const a = await performEgress(
    req,
    allowed,
    AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_S * 1000)]),
    true,
    privateList,
    refusal,
  );
  if (!a.ok) throw new Error(a.error);
  const { id: _, ...answer } = a;
  return answer;
}

/**
 * One host call from the job runner, as the inline job would make it. The
 * arguments come from code the operator did not write: each is checked for the
 * type the data API expects before it gets there. Who the call acts as is
 * already bound in `c`.
 */
export async function hostCall(c: HostCollections, name: HostCall, a: unknown[]): Promise<unknown> {
  const str = (i: number, what: string): string => {
    if (typeof a[i] !== 'string') throw new Error(`${name}: ${what} must be a string`);
    return a[i] as string;
  };
  const obj = (i: number, what: string): Record<string, unknown> => {
    const v = a[i];
    if (v === null || typeof v !== 'object' || Array.isArray(v)) {
      throw new Error(`${name}: ${what} must be an object`);
    }
    return v as Record<string, unknown>;
  };
  switch (name) {
    case 'collections.read':
      return c.read(str(0, 'collection'), str(1, 'id'));
    case 'collections.list':
      return c.list(str(0, 'collection'), obj(1, 'query'));
    case 'collections.insert':
      return c.insert(str(0, 'collection'), obj(1, 'data'));
    case 'collections.update': {
      const { expect } = obj(3, 'options');
      const scalar = (v: unknown) =>
        v === null || ['string', 'number', 'boolean'].includes(typeof v);
      if (
        expect !== undefined &&
        (expect === null ||
          typeof expect !== 'object' ||
          !Object.values(expect).every((vs) => Array.isArray(vs) && vs.every(scalar)))
      ) {
        throw new Error(`${name}: options.expect maps fields to lists of scalars`);
      }
      return c.update(str(0, 'collection'), str(1, 'id'), obj(2, 'data'), {
        expect: expect as UpdateExpect | undefined,
      });
    }
    case 'collections.delete':
      return c.delete(str(0, 'collection'), str(1, 'id'));
    case 'collections.catalog':
      if (!c.catalog) throw new Error(`${name}: only an action whose reads list "*" has it`);
      return c.catalog();
    case 'fetch':
      throw new Error('fetch is not a collection call');
    case 'egress.slot':
      throw new Error('this job declares no egress slot');
    case 'tcp.connect':
    case 'tcp.read':
    case 'tcp.write':
    case 'tcp.startTls':
    case 'tcp.close':
      throw new Error('this job declares no tcp slot');
    case 'files.put':
    case 'files.get':
    case 'files.expire':
    case 'pdf.render':
      throw new Error(`${name} is not a collection call`);
    case 'mail.send':
      throw new Error('this job does not declare "mail"');
    case 'enqueue':
      throw new Error('enqueue is not a collection call');
  }
}

/** What one host call of a run reaches, in the transaction it runs in. */
interface JobCallHost {
  collections: HostCollections;
  files: HostFiles;
  enqueue: (job: string, input: unknown) => Promise<string>;
}

/**
 * One job runner call: `files.*` to `h.files`, its bytes as base64 on the
 * channel; `enqueue` to `h.enqueue`; the rest to `hostCall`.
 */
async function jobCall(h: JobCallHost, name: HostCall, a: unknown[]): Promise<unknown> {
  if (name === 'enqueue') {
    if (typeof a[0] !== 'string') throw new Error('enqueue: job must be a string');
    return h.enqueue(a[0], a[1]);
  }
  if (!name.startsWith('files.')) return hostCall(h.collections, name, a);
  const str = (i: number, what: string): string => {
    if (typeof a[i] !== 'string') throw new Error(`${name}: ${what} must be a string`);
    return a[i] as string;
  };
  switch (name) {
    case 'files.put':
      return h.files.put(fromBase64Strict(str(0, 'bytes'), 'files.put: bytes'));
    case 'files.get': {
      const f = await h.files.get(str(0, 'id'));
      return f && { ...f, bytes: Buffer.from(f.bytes).toString('base64') };
    }
    case 'files.expire':
      return h.files.expire(a[0] as ExpireRule);
  }
  throw new Error(`${name} is not a files call`);
}

/**
 * What follows a transaction outside it, run once it settles: a rollback undoes
 * a put's bytes, a commit removes an expired file's. One registered after its
 * outcome runs at once, after the other never.
 */
function txEffects() {
  type Fn = () => Promise<unknown>;
  let state: 'open' | 'committed' | 'rolled-back' = 'open';
  const queued: Fn[] = [];
  const committing: Fn[] = [];
  const run = (fns: Fn[]) =>
    Promise.all(
      fns.map((fn) =>
        fn().catch((err: Error) => console.warn('[ext-jobs] host.files:', err?.message ?? err)),
      ),
    );
  return {
    afterRollback: (fn: Fn) => {
      if (state === 'open') queued.push(fn);
      else if (state === 'rolled-back') void run([fn]);
    },
    afterCommit: (fn: Fn) => {
      if (state === 'open') committing.push(fn);
      else if (state === 'committed') void run([fn]);
    },
    settle: async (committed: boolean) => {
      state = committed ? 'committed' : 'rolled-back';
      await run(committed ? committing : queued);
    },
  };
}

/**
 * The data API as `user`, an extension's principal, in `trx`. Writes carry
 * `writtenBy` (a job's: its extension's mark; a route's: none). `forPublic`: a
 * public route queued the job, so a new link needs a target `public` may read
 * (ADR 0102): the route writes nothing itself, and the ids may be a stranger's.
 * Or one this run created, such as the order its lines belong to.
 */
export function jobData(
  user: RequestUser,
  trx: Database,
  tenantId: string,
  writtenBy: string | undefined,
  forPublic = false,
): DataIo {
  const db = createRequestScopedDb(getDb());
  const who = { user, authType: 'api_key' as const, trx, tenantId, fresh: true };
  const created = forPublic ? new Set<string>() : undefined;
  const write = async (
    op: 'create' | 'update' | 'delete',
    collection: string,
    id: string,
    data: Record<string, unknown>,
    expect?: UpdateExpect,
  ) => {
    // Undone when refused: a job that lists the document it could not store and
    // goes on would lose the whole run, at every run.
    return undoneIfRefused(trx, () =>
      dataApiWriteDetached(op, db, {
        ...who,
        collection,
        id,
        body: async () => data,
        expect,
        writtenBy,
        forPublic,
        created,
      }),
    );
  };
  const read = async (collection: string, id: string | null, query?: object) => {
    const res = await dataApiRead(db, who, collection, id, query);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return {
    read: (collection, id) => read(collection, id),
    list: (collection, query) => read(collection, null, query),
    create: async (collection, data) => {
      const made = await write('create', collection, '', data);
      if (made.status === 201) created?.add(`${collection}:${made.body.id}`);
      return made;
    },
    update: (collection, id, data, expect) => write('update', collection, id, data, expect),
    delete: async (collection, id) => {
      const gone = await write('delete', collection, id, {});
      // An `m2a` link has no foreign key to miss it.
      if (gone.status === 200) created?.delete(`${collection}:${id.toLowerCase()}`);
      return gone;
    },
  };
}

/**
 * `io`, reaching in `collection` only the rows `author` created (ADR 0093). Row
 * rules do not say it for everyone: an administrator's bind nothing, and their
 * run would serve every colleague's rows and store what it finds as their own.
 */
function ownRowsOf(collection: string, author: string, io: DataIo): DataIo {
  const own = async (id: string) => {
    const a = await io.read(collection, id);
    if (a.status >= 400 || a.body.created_by === author) return a;
    return { status: 404, body: { error: 'Record not found' } };
  };
  return {
    ...io,
    read: (c, id) => (c === collection ? own(id) : io.read(c, id)),
    list: (c, query) => {
      if (c !== collection) return io.list(c, query);
      const asked = typeof query?.filter === 'string' ? JSON.parse(query.filter) : query?.filter;
      return io.list(c, { ...query, filter: { ...asked, created_by: author } });
    },
    update: async (c, id, data, expect) => {
      if (c === collection) {
        const a = await own(id);
        if (a.status >= 400) return a;
      }
      return io.update(c, id, data, expect);
    },
    delete: async (c, id) => {
      if (c === collection) {
        const a = await own(id);
        if (a.status >= 400) return a;
      }
      return io.delete(c, id);
    },
  };
}

function warn(extName: string, err: Error): void {
  console.warn(`[ext-jobs] ${extName}:`, err?.message ?? err);
}
