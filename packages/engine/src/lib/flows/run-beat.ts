import { sql } from 'kysely';
import type { Database } from '../../db/index.js';

/**
 * A run is alive while the process executing it says so, in
 * `zv_flow_runs.beat_at` (migration 160). When a process stops in the middle of
 * a run, nobody else would know: the run is closed as interrupted and listed as
 * a dead letter. It is never started again by itself, since its first steps may
 * have run and steps send mail.
 */
const BEAT_MS = 15_000;
const SILENT_SECONDS = 60;

/** Say the run is alive until the returned function is called. */
export function startRunBeat(db: Database, runId: string, everyMs = BEAT_MS): () => void {
  const timer = setInterval(() => {
    sql`UPDATE zv_flow_runs SET beat_at = NOW() WHERE id = ${runId} AND status = 'running'`
      .execute(db)
      .catch((err: Error) => console.warn(`[flows] beat of run ${runId} failed:`, err.message));
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** The runs that were silent at the last sweep. */
let suspects: string[] = [];

/**
 * Close the runs whose process is gone. A run is closed when two sweeps in a row
 * find it silent: after the database was away for a while every run looks silent,
 * and the live ones need a moment to say otherwise.
 */
export async function closeInterruptedRuns(db: Database): Promise<number> {
  const seen = suspects;
  suspects = [];
  const silent = sql`status = 'running' AND beat_at < NOW() - make_interval(secs => ${SILENT_SECONDS}::int)`;
  let closed = 0;
  if (seen.length > 0) {
    const r = await sql<{ n: number }>`
      WITH d AS (
        UPDATE zv_flow_runs
           SET status = 'failed', finished_at = NOW(),
               error = 'interrupted: the engine process running it stopped'
         WHERE ${silent} AND id IN (${sql.join(seen)})
        RETURNING id, flow_id, trigger_data, error
      ), listed AS (
        INSERT INTO zv_flow_dlq (flow_id, payload, error)
        SELECT flow_id, jsonb_build_object('run_id', id, 'trigger_data', COALESCE(trigger_data, '{}')), error
          FROM d
      )
      SELECT COUNT(*)::int AS n FROM d
    `.execute(db);
    closed = r.rows[0]?.n ?? 0;
    if (closed > 0) console.warn(`[flows] ${closed} interrupted run(s) marked failed`);
  }
  const now = await sql<{ id: string }>`
    SELECT id::text AS id FROM zv_flow_runs WHERE ${silent} ORDER BY beat_at LIMIT 1000
  `.execute(db);
  suspects = now.rows.map((r) => r.id);
  return closed;
}
