/**
 * The thing that makes a backup schedule a schedule.
 *
 * Until now `zv_backup_schedules` stored a cron expression that nothing read.
 * A row looked exactly like a working nightly backup — the API answered 201, the
 * audit log recorded `backup.scheduled`, the UI listed it — and nothing ever
 * ran. No installer closed the gap either: `install/install.sh` writes a systemd
 * unit for the engine and the word "backup" does not appear in it.
 *
 * ── Why in-process rather than a system cron ────────────────────
 *
 * The obvious alternative is for the installer to drop a crontab entry and for
 * the admin UI to edit it. That would mean the engine writing to `/etc/cron.d`,
 * which is the process that serves HTTP gaining the ability to run commands as
 * root. This codebase spent a lot of effort going the other way — see
 * `scripts/bootstrap-db-role.sh`, whose entire point is that the engine is not a
 * superuser.
 *
 * In-process needs none of that: the UI edits rows, which is what a UI should
 * do, and the engine reads them. It is also the pattern already here —
 * `scheduleGarbageCollector` and `scheduleTrashPurge` are started the same way
 * from `flowScheduler.start()`.
 *
 * The cost is honest and worth stating: a schedule only fires while an engine is
 * running. A machine that is off at 03:00 misses that night, and there is no
 * catch-up — see `SKIP_MISSED` below.
 */

import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { sendEmail } from '../email.js';
import { refreshMailSettings } from '../mail-settings.js';
import { nextCronRun } from '../flows/index.js';
import {
  type DumpTarget,
  failInterruptedBackups,
  runScheduledBackup,
} from './run-scheduled-backup.js';

/**
 * How often to look for due schedules.
 *
 * One minute, because cron's own resolution is one minute and a coarser tick
 * would silently round every schedule. The query is one indexed read against a
 * table that holds a handful of rows.
 */
const TICK_MS = 60_000;

/**
 * A schedule whose time passed while the engine was down runs at the next tick,
 * ONCE, not once per missed occurrence.
 *
 * The alternative — replaying every missed slot — turns a weekend of downtime
 * into a burst of full database dumps at boot, which is the moment a machine can
 * least afford them.
 */
const SKIP_MISSED = true;

interface DueRow {
  id: string;
  name: string;
  cron_expression: string;
  next_run_at: Date | null;
  storage_destination: 'local' | 's3' | 'both';
  s3_prefix: string | null;
  notify_on_failure: boolean;
  notify_emails: string[];
}

/** Mail the schedule's addresses: nobody watches an unattended backup. */
async function tellFailure(s: DueRow, problem: string): Promise<void> {
  if (!s.notify_on_failure) return;
  const text = `The scheduled backup "${s.name}" did not succeed.\n\n${problem}`;
  for (const to of s.notify_emails) {
    try {
      await sendEmail({
        to,
        subject: `Backup "${s.name.replace(/[\r\n]+/g, ' ')}" did not succeed`,
        text,
        html: `<p>${Bun.escapeHTML(text).replaceAll('\n', '<br>')}</p>`,
      });
    } catch (err) {
      console.error(`[backup-scheduler] "${s.name}": could not mail ${to}:`, err);
    }
  }
}

/**
 * `zveltio backup-alert`: the copy off the server (`install/offsite-backup.sh`) runs
 * outside the engine and fails there, so its unit calls this. The addresses are the
 * ones the backup schedules warn. Returns how many were mailed; throws when none was.
 */
export async function mailOffsiteAlert(db: Database, kind: 'failed' | 'test'): Promise<number> {
  await refreshMailSettings(db);
  const { rows } = await sql<{ email: string }>`
    SELECT DISTINCT unnest(notify_emails) AS email FROM zv_backup_schedules
     WHERE is_active AND notify_on_failure
  `.execute(db);
  if (rows.length === 0) throw new Error('no active backup schedule has an address to warn');
  const [subject, text] =
    kind === 'test'
      ? [
          'Test: the daily copy off the server can warn you',
          'The daily copy of Zveltio off its server is set up. You get a mail here if it fails.',
        ]
      : [
          'The daily copy off the server did not succeed',
          'The daily copy of Zveltio off its server did not succeed. The copies made before are kept.\n\n' +
            'The reason is on the server: journalctl -u zveltio-offsite -n 50',
        ];
  let sent = 0;
  let last: unknown;
  for (const { email } of rows) {
    try {
      await sendEmail({ to: email, subject, text });
      sent++;
    } catch (err) {
      last = err;
      console.error(`[backup-alert] could not mail ${email}:`, (err as Error).message);
    }
  }
  if (sent === 0) throw last;
  return sent;
}

/**
 * Take ownership of one due occurrence, or find out someone else already has.
 *
 * The engine runs as several replicas — `DB_POOL_MAX`'s own comment sizes the
 * pool for exactly that — and every replica ticks. Before this, all of them read
 * the same due row and all of them started a dump: the only guard was `running`,
 * a `Set` that cannot see outside its own process. The result per occurrence was
 * N concurrent `pg_dump`s of the whole database, N rows in `zv_backups`, and N
 * uploads of the same bytes.
 *
 * The rest of the engine already fences replicas — `flow-scheduler.ts` with
 * `FOR UPDATE SKIP LOCKED`, `extension-utils.ts` and the migration runner with
 * advisory locks. This was the one scheduler without it, driving the single most
 * expensive operation the system has.
 *
 * The condition is `next_run_at <= NOW()`, NOT equality with the value this tick
 * read. Equality is the obvious form and it is a trap: the column is
 * `timestamptz(6)` while a JS `Date` carries milliseconds, so a value that
 * round-trips through any other writer would never match and the schedule would
 * silently never run again — a worse failure than the one being fixed. The
 * predicate needs no such agreement: whoever updates first moves the marker into
 * the future, and everyone else matches zero rows.
 *
 * Returns true if this caller won and should run the backup.
 */
async function claimOccurrence(db: Database, scheduleId: string, next: Date): Promise<boolean> {
  const claimed = await sql<{ id: string }>`
    UPDATE zv_backup_schedules
       SET next_run_at = ${next}, updated_at = NOW()
     WHERE id = ${scheduleId}
       AND is_active = true
       AND next_run_at IS NOT NULL
       AND next_run_at <= NOW()
    RETURNING id::text
  `.execute(db);
  return claimed.rows.length === 1;
}

/**
 * Compute and store the next occurrence for a schedule.
 *
 * A row whose `next_run_at` is NULL never becomes due. Exported for its test.
 */
export async function setNextRun(
  db: Database,
  scheduleId: string,
  cronExpression: string,
  from: Date = new Date(),
): Promise<Date | null> {
  const next = nextCronRun(cronExpression, from);
  await sql`
    UPDATE zv_backup_schedules SET next_run_at = ${next}, updated_at = NOW()
    WHERE id = ${scheduleId}
  `.execute(db);
  return next;
}

/** When the backup every instance starts with runs, on the engine's clock. */
const DAILY_BACKUP_CRON = '0 2 * * *';

/**
 * The daily backup an instance has from its first administrator on: a backup nobody
 * thought to schedule is missed only when it is needed. An ordinary schedule, theirs to
 * change, pause or delete; it is written once, so a deleted one does not come back.
 */
export async function scheduleDailyBackup(
  db: Database,
  admin: { id: string; email: string },
): Promise<void> {
  await sql`
    INSERT INTO zv_backup_schedules (name, cron_expression, notify_emails, next_run_at, created_by)
    SELECT 'Daily backup', ${DAILY_BACKUP_CRON}, ARRAY[${admin.email}]::text[],
           ${nextCronRun(DAILY_BACKUP_CRON, new Date())}, ${admin.id}
     WHERE NOT EXISTS (SELECT 1 FROM zv_backup_schedules)
  `.execute(db);
}

/**
 * Start the loop. Returns a stopper, like the other schedulers here.
 */
export function scheduleBackups(db: Database, resolveTarget: () => DumpTarget): () => void {
  // A chained `setTimeout`, not `setInterval` — the shape `scheduleTrashPurge`
  // and `scheduleGarbageCollector` already use here.
  //
  // It also keeps ticks from overlapping: the next one is armed after the last
  // finishes, so a dump that runs longer than the interval delays the following
  // check instead of stacking a second one behind it. `setInterval` would have
  // queued them.
  //
  // (There is a second reason, found by a test rather than by thinking:
  // `flow-scheduler-cron-failed` mocks `setInterval` globally and keeps whichever
  // callback was registered LAST. A second `setInterval` in this file silently
  // stole that capture and the test started asserting against the wrong tick.)
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  /** Ids currently running, so a slow dump cannot be started twice. */
  const running = new Set<string>();

  async function tick(): Promise<void> {
    if (stopped) return;

    await failInterruptedBackups(db).catch((err) =>
      console.error('[backup-scheduler] could not look for interrupted backups:', err),
    );

    let due: DueRow[];
    try {
      const rows = await sql<DueRow>`
        SELECT id::text, name, cron_expression, next_run_at,
               storage_destination, s3_prefix, notify_on_failure, notify_emails
          FROM zv_backup_schedules
         WHERE is_active = true
           AND next_run_at IS NOT NULL
           AND next_run_at <= NOW()
         ORDER BY next_run_at
      `.execute(db);
      due = rows.rows;
    } catch (err) {
      // A tick that cannot read the table must not kill the loop: the database
      // may be restarting, and the next tick is a minute away.
      console.error('[backup-scheduler] could not read schedules:', err);
      return;
    }

    for (const s of due) {
      if (stopped) return;

      // Move the marker BEFORE running, not after.
      //
      // A dump can take longer than a tick. If the next occurrence were written
      // afterwards, the following tick would find the same row still due and
      // start a second dump of the same database — the `running` guard below
      // stops that within one process, but a restart mid-dump would not be
      // covered by it. Advancing first means the worst case is a missed run,
      // not a duplicated one.
      // Computed before anything is written, so that a database error while
      // advancing the marker is no longer mistaken for an unusable cron. It used
      // to be: `setNextRun` failing returned null through the catch below, and
      // null meant "unparseable", so one transient write failure deactivated a
      // perfectly good schedule and told the operator its cron was invalid.
      const next = nextCronRun(s.cron_expression, new Date());
      if (next === null) {
        // An unparseable cron expression would otherwise be retried every minute
        // forever. Deactivate it and say so — loudly, because the operator
        // believes this schedule is running.
        await sql`
          UPDATE zv_backup_schedules SET is_active = false, last_run_status = 'invalid_cron'
          WHERE id = ${s.id}
        `
          .execute(db)
          .catch(() => {});
        console.error(
          `[backup-scheduler] "${s.name}" has an unusable cron expression ` +
            `(${s.cron_expression}) and has been deactivated. No backup will run for it.`,
        );
        continue;
      }

      // Move the marker BEFORE running, and make moving it the claim.
      //
      // A dump can take longer than a tick, so if the next occurrence were
      // written afterwards the following tick would find the same row still due
      // and start a second dump. Advancing first means the worst case is a
      // missed run rather than a duplicated one — and doing it conditionally
      // means that holds across replicas, not just within this process.
      let won: boolean;
      try {
        won = await claimOccurrence(db, s.id, next);
      } catch (err) {
        // Leave the marker where it is: the row is still due, and the next tick
        // tries again. Deactivating here would punish a schedule for a database
        // hiccup.
        console.error(`[backup-scheduler] ${s.id}: could not advance next_run_at:`, err);
        continue;
      }
      if (!won) {
        // Another replica took this occurrence. Nothing is wrong, and this is
        // the normal case on every instance but one.
        continue;
      }

      if (running.has(s.id)) {
        console.warn(`[backup-scheduler] "${s.name}" is still running; skipping this occurrence.`);
        continue;
      }

      running.add(s.id);
      try {
        const out = await runScheduledBackup(db, {
          scheduleId: s.id,
          scheduleName: s.name,
          target: resolveTarget(),
          actorId: null,
          note: `Scheduled: ${s.name}`,
          destination: s.storage_destination,
          s3Prefix: s.s3_prefix,
        });
        console.log(
          `[backup-scheduler] "${s.name}" ${out.status}` +
            (out.error ? ` — ${out.error.split('\n')[0]}` : '') +
            `; next at ${next.toISOString()}`,
        );
        if (out.status === 'failed') {
          await tellFailure(s, out.error ?? 'Unknown error');
        } else if (out.uploadError) {
          await tellFailure(
            s,
            `The backup is on the engine's machine, but its copy was not uploaded: ${out.uploadError}`,
          );
        }
      } catch (err) {
        // Not even recorded as failed. The schedules after it still run.
        console.error(`[backup-scheduler] "${s.name}" failed:`, err);
        await tellFailure(s, err instanceof Error ? err.message : String(err));
      } finally {
        running.delete(s.id);
      }
    }
  }

  /**
   * Give every active schedule a `next_run_at` at startup.
   *
   * Every row in every existing install has NULL there — nothing ever computed
   * it — so without this the scheduler would start and find nothing due, for
   * ever, which is indistinguishable from the bug it fixes.
   */
  async function primeAtStart(): Promise<void> {
    try {
      const rows = await sql<{ id: string; cron_expression: string }>`
        SELECT id::text, cron_expression FROM zv_backup_schedules
         WHERE is_active = true AND next_run_at IS NULL
      `.execute(db);
      let primed = 0;
      for (const r of rows.rows) {
        const next = await setNextRun(db, r.id, r.cron_expression).catch(() => null);
        if (next) {
          primed++;
          continue;
        }
        // An expression that cannot be parsed leaves `next_run_at` NULL, and the
        // due query skips NULL — so the row would sit there active and never
        // run, for ever, without ever being mentioned again. The API warns once
        // at creation; nobody reads that warning a month later.
        //
        // Deactivating it is what makes the state visible: an operator looking
        // at the list sees a schedule that is off with a reason, rather than one
        // that is on and idle.
        await sql`
          UPDATE zv_backup_schedules SET is_active = false, last_run_status = 'invalid_cron'
          WHERE id = ${r.id}
        `
          .execute(db)
          .catch(() => {});
        console.error(
          `[backup-scheduler] schedule ${r.id} has an unusable cron expression ` +
            `(${r.cron_expression}) and has been deactivated. No backup will run for it.`,
        );
      }
      if (primed > 0) {
        console.log(`[backup-scheduler] primed ${primed} schedule(s) with a next run.`);
      }
    } catch (err) {
      console.error('[backup-scheduler] could not prime schedules:', err);
    }
  }

  function armNext(): void {
    if (stopped) return;
    timer = setTimeout(() => {
      void tick().finally(armNext);
    }, TICK_MS);
  }

  void primeAtStart()
    .then(() => (!stopped && SKIP_MISSED ? tick() : undefined))
    .finally(armNext);

  return () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
}
