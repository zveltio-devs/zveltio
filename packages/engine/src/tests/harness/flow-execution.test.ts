/**
 * Phase C — actual flow EXECUTION, driven through the in-process app.
 *
 * Covers lib/flows/flow-executor.ts (275 uncovered lines), the biggest untested
 * logic module reachable without external services. This suite inserts runnable
 * steps DIRECTLY into zv_flow_steps (the canonical shape the executor reads,
 * including the legacy `code` key of run_script), then triggers POST /:id/run.
 *
 * The run route fires executeFlow fire-and-forget (202), so we WAIT for the run
 * row to reach a terminal state before asserting — that's what pulls the
 * executor into coverage. condition (CEL) + run_script (sandboxed JS) run
 * in-process with no network.
 *
 * Skips without a test database.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import {
  asDefaultTenant,
  createGodSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

async function insertStep(
  db: Database,
  flowId: string,
  order: number,
  type: string,
  config: Record<string, unknown>,
  onError: 'stop' | 'continue' | 'retry' = 'continue',
): Promise<void> {
  await sql`
    INSERT INTO zv_flow_steps (flow_id, step_order, name, type, config, on_error)
    VALUES (${flowId}, ${order}, ${type}, ${type}, ${JSON.stringify(config)}::jsonb, ${onError})
  `.execute(db);
}

/** Poll zv_flow_runs until a run for this flow reaches a terminal status. */
async function waitForRun(db: Database, flowId: string, timeoutMs = 8000): Promise<string | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const row = await sql<{ status: string }>`
      SELECT status FROM zv_flow_runs WHERE flow_id = ${flowId}
      ORDER BY started_at DESC NULLS LAST LIMIT 1
    `.execute(db);
    const status = row.rows[0]?.status;
    if (status && ['completed', 'failed', 'error', 'success'].includes(status)) return status;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

d('flow execution (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;
  let godUserId = '';
  let flowId = '';
  let failFlowId = '';
  let notifyFlowId = '';

  const createFlow = async (name: string): Promise<string> => {
    const res = await app.request('/api/flows', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ name, trigger: { type: 'manual' }, steps: [], is_active: true }),
    });
    const body = (await res.json()) as { flow: { id: string } };
    return body.flow.id;
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    const row = await sql<{
      id: string;
    }>`SELECT id FROM "user" WHERE role = 'god' ORDER BY "createdAt" DESC LIMIT 1`.execute(db);
    godUserId = row.rows[0]!.id;

    // A flow whose steps all run cleanly in-process.
    flowId = await createFlow('Harness Run Flow');
    await insertStep(db, flowId, 0, 'condition', { expression: '1 < 2' });
    await insertStep(db, flowId, 1, 'run_script', { code: 'return { doubled: 21 * 2 };' });
    // A `condition` step used to sit here, and this suite asserted the run
    // succeeded — which it did, because the executor had no `condition` case
    // and its `default` arm returned success. The test encoded the bug as the
    // expected behaviour. The type is no longer storable (migration 042) and
    // the executor now throws on anything it does not implement, so the step
    // is gone rather than expected-to-fail: what this flow is for is the
    // condition + run_script path.

    // Notification + webhook + email arms of the executor.
    notifyFlowId = await createFlow('Harness Notify Flow');
    await insertStep(db, notifyFlowId, 0, 'send_notification', {
      user_id: godUserId,
      title: 'Flow ping',
      message: 'from harness',
    });
    await insertStep(db, notifyFlowId, 1, 'webhook', {
      url: 'https://example.com/',
      method: 'POST',
      body: { ok: true },
      timeout_ms: 5000,
    });
    await insertStep(db, notifyFlowId, 2, 'send_email', {
      to: 'user@example.com',
      subject: 'Harness',
      body: 'hi',
    });

    // A flow whose condition cannot decide (not a boolean) — exercises the
    // executor's error arm + on_error handling.
    failFlowId = await createFlow('Harness Fail Flow');
    await insertStep(db, failFlowId, 0, 'condition', { expression: '"yes"' }, 'stop');
  });

  afterAll(async () => {
    for (const id of [flowId, failFlowId, notifyFlowId]) {
      if (db && id) {
        await sql`DELETE FROM zv_flow_runs WHERE flow_id = ${id}`.execute(db).catch(() => {});
        await sql`DELETE FROM zv_flow_steps WHERE flow_id = ${id}`.execute(db).catch(() => {});
        await asDefaultTenant(db, sql`DELETE FROM zv_flows WHERE id = ${id}`).catch(() => {});
      }
    }
  });

  it('triggers a multi-step flow and runs it to completion', async () => {
    const res = await app.request(`/api/flows/${flowId}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: '{}',
    });
    expect(res.status).toBe(202);

    const status = await waitForRun(db, flowId);
    expect(status).not.toBeNull();
    // condition + run_script both succeed → a successful run.
    expect(['completed', 'success']).toContain(status as string);
  });

  it('records a failed run when a step throws', async () => {
    const res = await app.request(`/api/flows/${failFlowId}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: '{}',
    });
    expect(res.status).toBe(202);

    // The executor's error arm runs (the condition is refused); the run is
    // recorded failed, not successful.
    const status = await waitForRun(db, failFlowId);
    expect(status).toBe('failed');
  });

  it('a run by hand cannot say that a stranger started it', async () => {
    const id = await createFlow('Harness Marked By Hand Flow');
    const res = await app.request(`/api/flows/${id}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ note: 'kept', public_origin: { linkable: 5 } }),
    });
    expect(res.status).toBe(202);
    expect(['completed', 'success']).toContain((await waitForRun(db, id)) as string);
    const run = await asDefaultTenant(
      db,
      sql<{ given: unknown }>`SELECT trigger_data AS given FROM zv_flow_runs WHERE flow_id = ${id}`,
    );
    expect(run.rows).toEqual([{ given: { trigger: 'manual', note: 'kept' } }]);
  });

  it('lists the run history for the flow (GET /:id/runs)', async () => {
    const res = await app.request(`/api/flows/${flowId}/runs`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runs?: unknown[] };
    const runs = body.runs ?? (body as unknown as unknown[]);
    expect(Array.isArray(runs)).toBe(true);
  });

  it('runs notification, webhook, and email step types', async () => {
    const res = await app.request(`/api/flows/${notifyFlowId}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: '{}',
    });
    expect(res.status).toBe(202);

    const status = await waitForRun(db, notifyFlowId, 15_000);
    expect(status).not.toBeNull();
    expect(['completed', 'success']).toContain(status as string);
  }, 20_000);

  it('a failed run is a dead letter with what it was given, and a retry runs it once more', async () => {
    const id = await createFlow('Harness Dead Letter Flow');
    const letters = async () => {
      const res = await app.request(`/api/flows/dlq?flow_id=${id}`, { headers: { cookie } });
      return (
        (await res.json()) as {
          entries: { id: string; error: string; attempt_count: number; payload: unknown }[];
        }
      ).entries;
    };
    const until = async <T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> => {
      const end = Date.now() + 8000;
      for (;;) {
        const v = await read();
        if (ok(v) || Date.now() > end) return v;
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    const post = (path: string, body = '{}') =>
      app.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie },
        body,
      });
    try {
      await insertStep(db, id, 0, 'condition', { expression: 'trigger.total' }, 'stop');
      expect((await post(`/api/flows/${id}/run`, '{"total":7}')).status).toBe(202);
      const [first, ...none] = await until(letters, (l) => l.length > 0);
      expect(none).toEqual([]);
      expect(first).toMatchObject({
        attempt_count: 1,
        payload: { trigger_data: { trigger: 'manual', total: 7 } },
      });
      expect(first!.error).toContain('trigger.total');

      // Two retries at once: one runs it. It fails again, on its second attempt.
      const both = await Promise.all([1, 2].map(() => post(`/api/flows/dlq/${first!.id}/retry`)));
      expect(both.map((r) => r.status).sort()).toEqual([202, 404]);
      const again = await until(letters, (l) => l.length > 0);
      expect(again).toHaveLength(1);
      expect(again[0]).toMatchObject({
        attempt_count: 2,
        payload: { trigger_data: { trigger: 'manual', total: 7 } },
      });

      // The step repaired, the retry succeeds and leaves nothing behind.
      await sql`UPDATE zv_flow_steps SET config = ${JSON.stringify({ expression: 'trigger.total > 5.0' })}::jsonb
                 WHERE flow_id = ${id}`.execute(db);
      expect((await post(`/api/flows/dlq/${again[0]!.id}/retry`)).status).toBe(202);
      const runs = async () =>
        (
          await sql<{ status: string }>`
            SELECT status FROM zv_flow_runs WHERE flow_id = ${id} ORDER BY started_at`.execute(db)
        ).rows.map((r) => r.status);
      expect(await until(runs, (r) => r.includes('success'))).toEqual([
        'failed',
        'failed',
        'success',
      ]);
      expect(await letters()).toEqual([]);
    } finally {
      await asDefaultTenant(db, sql`DELETE FROM zv_flows WHERE id = ${id}`).catch(() => {});
    }
  });
});
