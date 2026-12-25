/**
 * The nightly GC fails flow runs left in 'running'.
 *
 * A run is marked done by the process executing it. When that process died
 * mid-run, or its final UPDATE failed (flow-executor-bookkeeping-warn), the row
 * said 'running' forever: nothing ever swept it, and the run list showed a flow
 * still executing days later.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { runGarbageCollector } from '../../lib/runtime/index.js';
import { _setTuningForTests } from '../../lib/tuning.js';
import { asDefaultTenant, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

d('runGarbageCollector — abandoned flow runs', () => {
  let db: Database;
  let flowId = '';

  beforeAll(async () => {
    ({ db } = await getTestApp());
    const flow = await asDefaultTenant(
      db,
      sql<{ id: string }>`
      INSERT INTO zv_flows (name, trigger_type, trigger_config, is_active)
      VALUES (${`gc-abandoned-${Date.now()}`}, 'manual', '{}'::jsonb, true)
      RETURNING id::text AS id
    `,
    );
    flowId = flow.rows[0]!.id;
  });

  afterAll(async () => {
    if (db) await asDefaultTenant(db, sql`DELETE FROM zv_flows WHERE id = ${flowId}`);
  });

  async function insertRun(status: string, startedHoursAgo: number): Promise<string> {
    const r = await sql<{ id: string }>`
      INSERT INTO zv_flow_runs (flow_id, status, started_at)
      VALUES (${flowId}, ${status}, NOW() - (${startedHoursAgo}::int || ' hours')::interval)
      RETURNING id::text AS id
    `.execute(db);
    return r.rows[0]!.id;
  }

  it('fails an old running run, leaves a recent one and finished ones alone', async () => {
    const abandoned = await insertRun('running', 7);
    const live = await insertRun('running', 0);
    const done = await insertRun('success', 30);

    await runGarbageCollector(db);

    const rows = await sql<{ id: string; status: string; error: string | null; fin: boolean }>`
      SELECT id::text AS id, status, error, finished_at IS NOT NULL AS fin
      FROM zv_flow_runs WHERE flow_id = ${flowId}
    `.execute(db);
    const byId = new Map(rows.rows.map((r) => [r.id, r]));

    expect(byId.get(abandoned)).toMatchObject({ status: 'failed', fin: true });
    expect(byId.get(abandoned)!.error).toContain('abandoned');
    expect(byId.get(live)).toMatchObject({ status: 'running', fin: false });
    expect(byId.get(done)!.status).toBe('success');

    // A failed run is in the dead letters, whoever found that it failed.
    const letters = await sql<{ run: string; data: unknown; error: string }>`
      SELECT payload->>'run_id' AS run, payload->'trigger_data' AS data, error
        FROM zv_flow_dlq WHERE flow_id = ${flowId}`.execute(db);
    expect([...letters.rows]).toEqual([
      { run: abandoned, data: {}, error: byId.get(abandoned)!.error! },
    ]);
  });

  it('drops finished runs and dead letters past the window, once one is set', async () => {
    const old = await insertRun('success', 24 * 40);
    const recent = await insertRun('failed', 24 * 2);
    const running = await insertRun('running', 1);
    await sql`UPDATE zv_flow_runs SET finished_at = started_at
               WHERE id IN (${old}::uuid, ${recent}::uuid)`.execute(db);
    await sql`INSERT INTO zv_flow_dlq (flow_id, payload, error, created_at) VALUES
      (${flowId}, '{}'::jsonb, 'old letter', NOW() - INTERVAL '40 days'),
      (${flowId}, '{}'::jsonb, 'recent letter', NOW() - INTERVAL '2 days')`.execute(db);
    const left = async () => {
      const runs = await sql<{ id: string }>`
        SELECT id::text AS id FROM zv_flow_runs WHERE flow_id = ${flowId}`.execute(db);
      const letters = await sql<{ error: string }>`
        SELECT error FROM zv_flow_dlq WHERE flow_id = ${flowId}`.execute(db);
      return [...runs.rows.map((r) => r.id), ...letters.rows.map((l) => l.error)];
    };

    await runGarbageCollector(db);
    expect(await left()).toEqual(expect.arrayContaining([old, 'old letter']));

    _setTuningForTests({ flow_run_retention_days: 30 });
    try {
      await runGarbageCollector(db);
    } finally {
      _setTuningForTests({});
    }
    const after = await left();
    expect(after).toEqual(expect.arrayContaining([recent, running, 'recent letter']));
    expect(after).not.toContain(old);
    expect(after).not.toContain('old letter');
  });
});
