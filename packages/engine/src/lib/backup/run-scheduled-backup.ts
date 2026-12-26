/**
 * Running one scheduled backup, in the one place that knows how.
 *
 * This body used to live inside `POST /schedules/:id/trigger`, which is why the
 * schedules feature had no scheduler: there was nothing to call. The route now
 * calls this, and so does `scheduleBackups`.
 *
 * The copy that stayed in the route also had its own idea of where the database
 * was — see `resolveDumpTarget` in `routes/backup.ts` for what that cost.
 */

import { chmod, mkdir, rm } from 'node:fs/promises';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { backupDir } from '../storage/index.js';
import { writeBackupArchive } from './dump.js';
import { uploadBackup } from './upload.js';
import { verifyArchive } from './verify-archive.js';

export interface DumpTarget {
  host: string;
  port: string;
  name: string;
  user: string;
  password: string;
  /** As `DATABASE_URL` says it; `pg_dump` decides for itself when absent. */
  sslmode?: string;
}

export interface ScheduledBackupOutcome {
  backupId: string;
  filename: string;
  status: 'completed' | 'failed';
  error?: string;
  /** The dump is on this machine, and its copy elsewhere was not made. */
  uploadError?: string;
}

/**
 * Delete every completed backup past the newest 20, row and file both.
 *
 * The only caller of this used to be `POST /api/backup` — the one-off "back up
 * now" button. `runScheduledBackup`, which both the cron scheduler and
 * `POST /schedules/:id/trigger` call, never pruned anything: measured live,
 * five scheduled runs against a real database left five rows in `zv_backups`
 * and five files on disk, with nothing capping either. The very feature this
 * file exists to make real — a schedule that actually fires unattended — is
 * the path that most needs a bound on what it leaves behind, since nobody is
 * there afterwards to notice or delete an old dump by hand.
 *
 * Each schedule keeps its own `retention_count` newest completed dumps
 * (`zv_backups.schedule_id`, migration 037); backups no schedule owns keep the
 * newest 20. The count was stored and never read until then.
 */
/** How many backups no schedule owns are kept. */
const UNSCHEDULED_KEEP = 20;

export async function cleanupOldBackups(db: Database): Promise<void> {
  try {
    // Each schedule keeps its own retention_count newest; backups no schedule
    // owns (the one-off button, or a deleted schedule's) keep the newest 20.
    const oldBackups = await sql<{ id: string; filename: string }>`
      SELECT id::text, filename FROM (
        SELECT b.id, b.filename,
               row_number() OVER (PARTITION BY b.schedule_id ORDER BY b.created_at DESC) AS n,
               COALESCE(s.retention_count, ${UNSCHEDULED_KEEP}) AS keep
          FROM zv_backups b
          LEFT JOIN zv_backup_schedules s ON s.id = b.schedule_id
         WHERE b.status = 'completed'
      ) ranked
      WHERE n > keep
    `.execute(db);

    for (const backup of oldBackups.rows) {
      if (!backup.filename.includes('..') && !backup.filename.includes('/')) {
        const filepath = `${backupDir()}/${backup.filename}`;
        if (await Bun.file(filepath).exists()) {
          const rmProc = Bun.spawn(['rm', '-f', filepath]);
          await rmProc.exited;
        }
      }
      await sql`DELETE FROM zv_backups WHERE id = ${backup.id}`.execute(db);
    }
  } catch (err) {
    console.error('Failed to cleanup old backups:', err);
  }
}

/**
 * Whether `filepath` is an archive `pg_dump` finished: it unpacks, and ends with the
 * line `pg_dump` writes last.
 */
async function isFinishedArchive(filepath: string): Promise<boolean> {
  if (!(await Bun.file(filepath).exists())) return false;
  const proc = Bun.spawn(['gzip', '-dc', filepath], { stdout: 'pipe', stderr: 'ignore' });
  let tail = '';
  const text = new TextDecoder();
  for await (const chunk of proc.stdout) {
    tail = (tail + text.decode(chunk.subarray(-1024))).slice(-1024);
  }
  return (await proc.exited) === 0 && tail.includes('-- PostgreSQL database dump complete');
}

/**
 * Mark failed every backup whose engine stopped while it was dumping, and delete the
 * file it left: the whole database up to there, which nothing else would remove.
 *
 * `pg_dump` names itself to the server, so none connected to this database means none
 * is running, on any replica. The quarter of an hour covers the moments around it when
 * a live backup has no `pg_dump`: before it connects and while its file is checked.
 *
 * A dump holds its own row as it was while it ran, `in_progress`. On a restored database
 * that row names the archive it was restored from, so a finished one is kept and marked
 * completed: deleting it took the only copy of what had just been restored.
 */
export async function failInterruptedBackups(db: Database): Promise<void> {
  const { rows } = await sql<{ id: string; filename: string; schedule_id: string | null }>`
    UPDATE zv_backups
       SET status = 'failed', error = 'The engine stopped before this backup finished.'
     WHERE status = 'in_progress'
       AND created_at < NOW() - INTERVAL '15 minutes'
       AND NOT EXISTS (
         SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND application_name = 'pg_dump')
    RETURNING id::text, filename, schedule_id::text
  `.execute(db);
  for (const { id, filename, schedule_id } of rows) {
    // The name alone, as when an old backup is deleted: never a path out of the directory.
    if (!filename.includes('..') && !filename.includes('/')) {
      const filepath = `${backupDir()}/${filename}`;
      if (await isFinishedArchive(filepath)) {
        await sql`
          UPDATE zv_backups
             SET status = 'completed', error = NULL, completed_at = NOW(),
                 size_bytes = ${Bun.file(filepath).size}
           WHERE id = ${id}::uuid
        `.execute(db);
        continue;
      }
      await rm(filepath, { force: true });
    }
    console.error(`[backup] ${filename} was interrupted: the engine stopped before it finished.`);
    if (schedule_id) {
      await sql`
        UPDATE zv_backup_schedules SET last_run_status = 'failed' WHERE id = ${schedule_id}::uuid
      `.execute(db);
    }
  }
}

/**
 * Take a dump for one schedule and record the outcome in both places.
 *
 * `actorId` is the user for a manual trigger and null when the scheduler runs
 * it. `zv_backups.created_by` is `text` and nullable, so an unattended run is
 * recorded as having no actor rather than borrowing one — a backup nobody asked
 * for should not name somebody who did not ask for it.
 *
 * Awaited, unlike the route's old fire-and-forget: the scheduler needs to know
 * whether the run finished before it decides anything about the next one.
 */
export async function runScheduledBackup(
  db: Database,
  opts: {
    scheduleId: string;
    scheduleName: string;
    target: DumpTarget;
    actorId: string | null;
    note?: string;
    /** `local` keeps the dump here; `s3`/`both` also copy it off. */
    destination?: 'local' | 's3' | 'both';
    s3Prefix?: string | null;
  },
): Promise<ScheduledBackupOutcome> {
  const { scheduleId, scheduleName, target, actorId } = opts;
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `backup-schedule-${scheduleId}-${timestamp}.sql.gz`;
  const dir = backupDir();
  const filepath = `${dir}/${filename}`;
  const note = opts.note ?? `Triggered by schedule: ${scheduleName}`;

  const inserted = await sql<{ id: string }>`
    INSERT INTO zv_backups (filename, status, created_by, notes, schedule_id)
    VALUES (${filename}, 'in_progress', ${actorId}, ${note}, ${scheduleId}::uuid)
    RETURNING id::text
  `.execute(db);
  const backupId = inserted.rows[0]!.id;

  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });

    // The engine's roles, then pg_dump's own gzip output (dump.ts): no gzip
    // process, and no pipe copied through this process.
    const dump = await writeBackupArchive(db, target, filepath);
    if (dump.exitCode !== 0) {
      throw new Error(`pg_dump failed (exit ${dump.exitCode}): ${dump.stderr}`);
    }

    // The file and its size — see verify-archive.ts for what each one catches.
    const size = await verifyArchive(filepath, dump.rolesBytes);

    // 0600: the file holds the whole database, password hashes and customer data
    // included, and the usual umask would leave it world-readable.
    if (process.platform !== 'win32') {
      // `chmod` from node:fs/promises, not `Bun.spawn(['chmod', …]).exited.catch()`.
      // `.exited` RESOLVES with the exit code and never rejects, so that `.catch`
      // caught nothing: a chmod that failed was indistinguishable from one that
      // worked, on a file holding the entire database. This rejects, and the
      // failure is fatal to the backup — a dump the umask left world-readable is
      // not a backup that succeeded.
      await chmod(filepath, 0o600);
    }

    // The backup's status and the schedule's `last_run_status` are one outcome
    // written twice. Split, they can disagree — the schedule saying `completed`
    // while the backup row says nothing was written, or the reverse — and both
    // readings are worse than an error, because both are believed.
    await db.transaction().execute(async (trx) => {
      await sql`
        UPDATE zv_backups SET status = 'completed', size_bytes = ${size}, completed_at = NOW()
        WHERE id = ${backupId}
      `.execute(trx);
      await sql`
        UPDATE zv_backup_schedules SET last_run_at = NOW(), last_run_status = 'completed'
        WHERE id = ${scheduleId}
      `.execute(trx);
    });

    // Upload AFTER the local dump is recorded complete, and never in a way that
    // can undo it.
    //
    // The two are separate facts: the dump exists on this disk, and a copy of it
    // does or does not exist elsewhere. Folding the second into the first would
    // report a perfectly good local backup as failed because a bucket was
    // unreachable — and an operator who believes last night failed behaves very
    // differently from one who knows the copy did.
    let uploadError: string | undefined;
    if (opts.destination === 's3' || opts.destination === 'both') {
      const up = await uploadBackup(db, {
        backupId,
        filepath,
        filename,
        prefix: opts.s3Prefix ?? null,
      });
      if (!up.uploaded) {
        uploadError = up.error ?? 'unknown error';
        console.error(`[backup] ${filename} was written locally but not uploaded: ${uploadError}`);
      }
    }

    // Same prune the one-off "back up now" button already runs after a
    // success — without it a firing schedule has no cap on what it leaves
    // behind, on disk or in `zv_backups`. See `cleanupOldBackups` for why.
    await cleanupOldBackups(db);

    return { backupId, filename, status: 'completed', uploadError };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[backup] schedule ${scheduleId} failed:`, msg);
    await db
      .transaction()
      .execute(async (trx) => {
        await sql`UPDATE zv_backups SET status = 'failed', error = ${msg} WHERE id = ${backupId}`.execute(
          trx,
        );
        await sql`
          UPDATE zv_backup_schedules SET last_run_at = NOW(), last_run_status = 'failed'
          WHERE id = ${scheduleId}
        `.execute(trx);
      })
      // A failure to RECORD the failure must not replace it: the original
      // message is what an operator needs, and it is already returned below.
      .catch((e) => console.error('[backup] could not record the failure:', e));

    return { backupId, filename, status: 'failed', error: msg };
  }
}
