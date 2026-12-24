/**
 * What saving a flow's steps keeps: the ids a condition's branches name, and
 * the fields an edit of one step did not send.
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

interface Step {
  id: string;
  name: string;
  type: string;
  config: Record<string, unknown>;
  on_error: string;
}

d('saving a flow’s steps', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;
  const flows: string[] = [];

  const send = (method: string, path: string, body?: unknown) =>
    app.request(`/api/flows${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const create = async (steps: unknown[]) => {
    const res = await send('POST', '', { name: 'Step saves', trigger: { type: 'manual' }, steps });
    expect(res.status).toBe(201);
    const { flow } = (await res.json()) as { flow: { id: string; steps: Step[] } };
    flows.push(flow.id);
    return flow;
  };
  const stepsOf = async (id: string) =>
    ((await (await send('GET', `/${id}`)).json()) as { flow: { steps: Step[] } }).flow.steps;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
  });

  afterAll(async () => {
    for (const id of flows) {
      await asDefaultTenant(db, sql`DELETE FROM zv_flows WHERE id = ${id}`).catch(() => {});
    }
  });

  it('a step keeps its id, so a condition still names its branches after a save', async () => {
    const [yes, no] = [crypto.randomUUID(), crypto.randomUUID()];
    const script = (id: string, out: string) => ({
      id,
      type: 'run_script',
      config: { script: `return { took: '${out}' };` },
    });
    const flow = await create([
      {
        type: 'condition',
        config: { expression: '1 < 2', true_branch: [yes], false_branch: [no] },
      },
      script(yes, 'yes'),
      script(no, 'no'),
    ]);
    expect(flow.steps.slice(1).map((s) => s.id)).toEqual([yes, no]);

    const saved = await send('PATCH', `/${flow.id}`, { steps: flow.steps });
    expect(saved.status).toBe(200);
    const after = await stepsOf(flow.id);
    expect(after.map((s) => s.id)).toEqual(flow.steps.map((s) => s.id));

    expect((await send('POST', `/${flow.id}/run`, {})).status).toBe(202);
    let run: { status: string; output: { took?: string }; error: string | null } | undefined;
    for (const end = Date.now() + 8000; Date.now() < end; await Bun.sleep(50)) {
      run = (
        await sql<NonNullable<typeof run>>`
          SELECT status, output, error FROM zv_flow_runs WHERE flow_id = ${flow.id}`.execute(db)
      ).rows[0];
      if (run && run.status !== 'running') break;
    }
    expect(run).toMatchObject({ status: 'success', error: null, output: { took: 'yes' } });
  });

  it('refuses the id of another flow’s step, and leaves both flows as they were', async () => {
    const step = { type: 'condition', config: { expression: 'true' } };
    const mine = await create([step]);
    const other = await create([step]);
    const res = await send('PATCH', `/${mine.id}`, {
      steps: [{ ...step, id: other.steps[0]!.id }],
    });
    expect(res.status).toBe(409);
    expect((await stepsOf(mine.id)).map((s) => s.id)).toEqual([mine.steps[0]!.id]);
    expect((await stepsOf(other.id)).map((s) => s.id)).toEqual([other.steps[0]!.id]);
  });

  it('an edit of one step changes only what it names', async () => {
    const config = { user_id: 'u1', title: 'Ping', message: 'm', type: 'info' };
    const flow = await create([{ type: 'send_notification', config, on_error: 'continue' }]);
    const at = `/${flow.id}/steps/${flow.steps[0]!.id}`;

    expect((await send('PUT', at, { name: 'renamed' })).status).toBe(200);
    expect((await stepsOf(flow.id))[0]).toMatchObject({
      name: 'renamed',
      config,
      on_error: 'continue',
    });

    const same = await send('PUT', at, {});
    expect(same.status).toBe(200);
    expect(((await same.json()) as { step: Step }).step.name).toBe('renamed');
  });
});
