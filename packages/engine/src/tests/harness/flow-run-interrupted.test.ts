/**
 * A flow run whose process stopped is closed within minutes, once, and listed as
 * a dead letter; a run that still beats, or that an older engine started, is not.
 * Before: such a run said 'running' until the nightly clean-up, six hours or more.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { executeFlow } from '../../lib/flows/index.js';
import { closeInterruptedRuns, startRunBeat } from '../../lib/flows/run-beat.js';
import { asDefaultTenant, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

d('flow runs whose process stopped', () => {
  let db: Database;
  let flowId = '';

  beforeAll(async () => {
    ({ db } = await getTestApp());
    const flow = await asDefaultTenant(
      db,
      sql<{ id: string }>`
      INSERT INTO zv_flows (name, trigger_type, trigger_config, is_active, run_as_role)
      VALUES (${`interrupted-${Date.now()}`}, 'manual', '{}'::jsonb, true, 'member')
      RETURNING id::text AS id`,
    );
    flowId = flow.rows[0]!.id;
  });

  afterAll(async () => {
    if (db) await asDefaultTenant(db, sql`DELETE FROM zv_flows WHERE id = ${flowId}`);
  });

  /** A running row, silent for that long; null = an engine that writes no beat. */
  async function insertRun(silentSeconds: number | null): Promise<string> {
    const r = await sql<{ id: string }>`
      INSERT INTO zv_flow_runs (flow_id, status, trigger_data, beat_at)
      VALUES (${flowId}, 'running', '{"n":1}'::jsonb, NOW() - make_interval(secs => ${silentSeconds}::int))
      RETURNING id::text AS id`.execute(db);
    return r.rows[0]!.id;
  }

  const run = async (id: string) =>
    (
      await sql<{ status: string; error: string | null; beat: boolean; age: number }>`
        SELECT status, error, beat_at IS NOT NULL AS beat,
               EXTRACT(EPOCH FROM NOW() - beat_at)::float8 AS age
          FROM zv_flow_runs WHERE id = ${id}`.execute(db)
    ).rows[0]!;

  const letters = async (id: string) => [
    ...(
      await sql<{ data: unknown; error: string }>`
          SELECT payload->'trigger_data' AS data, error FROM zv_flow_dlq
           WHERE flow_id = ${flowId} AND payload->>'run_id' = ${id}`.execute(db)
    ).rows,
  ];

  it('closes the silent run at the second sweep and leaves the others', async () => {
    const dead = await insertRun(120);
    const back = await insertRun(120);
    const live = await insertRun(5);
    const older = await insertRun(null);

    await closeInterruptedRuns(db);
    expect((await run(dead)).status).toBe('running');

    // The database was away and this process is alive: it beats before the next sweep.
    const stop = startRunBeat(db, back, 20);
    for (let i = 0; i < 100 && (await run(back)).age > 60; i++) await Bun.sleep(20);
    stop();

    await closeInterruptedRuns(db);
    await closeInterruptedRuns(db);

    const closed = await run(dead);
    expect(closed.status).toBe('failed');
    expect(closed.error).toStartWith('interrupted');
    expect(await letters(dead)).toEqual([{ data: { n: 1 }, error: closed.error! }]);
    for (const id of [back, live, older]) {
      expect((await run(id)).status).toBe('running');
      expect(await letters(id)).toEqual([]);
    }
  });

  it('takes the letter back when the run finishes after all', async () => {
    const id = await insertRun(120);
    await closeInterruptedRuns(db);
    await closeInterruptedRuns(db);
    expect(await letters(id)).toHaveLength(1);

    await executeFlow(db, flowId, { n: 1 }, id);
    expect(await run(id)).toMatchObject({ status: 'success', error: null });
    expect(await letters(id)).toEqual([]);
  });

  it('lists a run once when it fails after it was closed', async () => {
    await sql`INSERT INTO zv_flow_steps (flow_id, step_order, name, type, config)
              VALUES (${flowId}, 0, 'boom', 'webhook', '{"url":"not a url"}'::jsonb)`.execute(db);
    const id = await insertRun(120);
    await closeInterruptedRuns(db);
    await closeInterruptedRuns(db);
    await executeFlow(db, flowId, { n: 1 }, id);
    expect((await run(id)).status).toBe('failed');
    expect(await letters(id)).toHaveLength(1);
  });

  it('a new run carries a beat from its start', async () => {
    const result = await executeFlow(db, flowId, {});
    expect(result.status).toBe('failed');
    expect((await run(result.runId)).beat).toBe(true);
    expect(await letters(result.runId)).toHaveLength(1);
  });
});
