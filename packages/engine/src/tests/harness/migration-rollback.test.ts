/**
 * `zveltio rollback` then the next start re-applies what was rolled back.
 *
 * It did not: the rollback kept the `zv_schema_versions` row (marked
 * `rolled_back_at`), `applyMigration` found the row and returned "already
 * applied", and the rolled-back schema never came back — nor could it, since
 * `version` is UNIQUE and the insert that would have re-recorded it failed into
 * a warning.
 */

import { describe, expect, it, spyOn } from 'bun:test';
import { SQL } from 'bun';
import { sql } from 'kysely';
import {
  assertChainCompatible,
  getAppliedMigrations,
  getLastAppliedMigration,
  rollbackMigration,
  runPending,
} from '../../db/migrations/index.js';
import { getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

d('migration rollback', () => {
  it('refuses to roll back the GA baseline, before any DOWN runs', async () => {
    const { db } = await getTestApp();
    const latest = await getLastAppliedMigration(db);
    const res = await rollbackMigration(db, 61);
    expect(res.success).toBe(false);
    expect(res.error).toContain('is the baseline of');
    expect(await getLastAppliedMigration(db)).toBe(latest);
  }, 60_000);

  it('rolls the latest migration back once, and the next run re-applies it', async () => {
    const { db } = await getTestApp();
    // The newest one with a DOWN: the baseline has none.
    const latest = Number(
      (await getAppliedMigrations(db))
        .filter((m) => !m.filename.endsWith('_ga_baseline.sql'))
        .at(-1)?.version,
    );
    expect(latest).toBeGreaterThan(176);

    try {
      expect(await rollbackMigration(db, latest - 1, { ignoreBaseline: true })).toEqual({
        success: true,
      });
      expect((await getAppliedMigrations(db)).map((m) => Number(m.version))).not.toContain(latest);
      // Already rolled back: nothing left above the target to undo.
      expect((await rollbackMigration(db, latest - 1, { ignoreBaseline: true })).success).toBe(
        false,
      );

      // Editing a rolled-back migration is the point of rolling back: the boot
      // guard must not read the stale row's checksum as a divergence.
      await sql`UPDATE zv_schema_versions SET checksum = 'edited-since'
                 WHERE version = ${latest}`.execute(db);
      await assertChainCompatible(db);
    } finally {
      // A failure above must not leave the shared database a migration short.
      await runPending(db);
    }
    await assertChainCompatible(db);
    const row = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM zv_schema_versions
       WHERE version = ${latest} AND rolled_back_at IS NULL`.execute(db);
    expect(row.rows[0]?.n).toBe(1);
  }, 60_000);

  // CI failed with 40P01 at 128 statement 4/9 after a rollback: autovacuum's
  // ANALYZE held SHARE UPDATE EXCLUSIVE on zv_audit_log and then waited on
  // 128's transaction (its GRANT rewrote the table's pg_class row) while 128's
  // CREATE POLICY waited for ACCESS EXCLUSIVE behind it. Postgres aborted the
  // migration and `runPending` threw. The holder below is that ANALYZE.
  it('runs a migration again when autovacuum deadlocks it, instead of failing', async () => {
    const { db } = await getTestApp();
    const holder = new SQL(process.env.TEST_DATABASE_URL as string, { max: 1 });
    const warn = spyOn(console, 'warn');
    let tx: Awaited<ReturnType<typeof holder.reserve>> | undefined;
    try {
      expect(await rollbackMigration(db, 127, { ignoreBaseline: true })).toEqual({ success: true });
      tx = await holder.reserve();
      await tx`BEGIN`;
      await tx`LOCK TABLE zv_audit_log IN SHARE UPDATE EXCLUSIVE MODE`;

      const run = runPending(db).then(
        (applied) => applied[0],
        (e: Error) => e.message,
      );
      // 128 has GRANTed and now queues for ACCESS EXCLUSIVE behind the holder.
      for (let i = 0; i < 100; i++) {
        const r = await sql<{ n: number }>`
          SELECT count(*)::int AS n FROM pg_locks
           WHERE relation = 'zv_audit_log'::regclass
             AND mode = 'AccessExclusiveLock' AND NOT granted`.execute(db);
        if (r.rows[0].n) break;
        await Bun.sleep(50);
      }
      // ANALYZE rewrites the pg_class row 128 rewrote: it waits on 128, 128 on it.
      await tx.unsafe('ANALYZE zv_audit_log');
      await tx`COMMIT`;
      tx.release();
      tx = undefined;

      expect(await run).toBe('128_audit_log_append_only.sql');
      expect(warn.mock.calls.some((c) => String(c[0]).includes('deadlock victim'))).toBe(true);
    } finally {
      warn.mockRestore();
      if (tx) {
        await tx`ROLLBACK`;
        tx.release();
      }
      await holder.close();
      // A failure above must not leave the shared database migrations short.
      await runPending(db);
    }
  }, 120_000);
});
