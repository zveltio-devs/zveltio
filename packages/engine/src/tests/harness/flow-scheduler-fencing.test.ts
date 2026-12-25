/**
 * One occurrence of a schedule runs once: a due flow is claimed by moving its
 * `next_run_at` before it runs, so a second replica polling the same second, or
 * this one's next tick, finds nothing due.
 *
 * The claim used to be a transaction held open while the flow ran. Postgres ends
 * a transaction left idle for 60 s, and the claim with it.
 *
 * Every other scheduler suite drives a `CannedDb` — no Postgres, therefore
 * nothing that could ever have observed this.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { sql } from 'kysely';
import { createDb, type Database } from '../../db/index.js';
import { _internalForTests, flowScheduler } from '../../lib/flows/flow-scheduler.js';
import { DEFAULT_TENANT_ID } from '../../lib/route-db.js';
import {
  asDefaultTenant,
  createGodSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

d('a scheduled flow and its claim', () => {
  const made: string[] = [];

  async function dueFlow(db: Database, is_active = true): Promise<string> {
    const id = crypto.randomUUID();
    made.push(id);
    await asDefaultTenant(db, (t) =>
      t
        .insertInto('zv_flows' as never)
        .values({
          id,
          name: 'claim probe',
          trigger_type: 'cron',
          trigger_config: { cron: '0 3 * * *' },
          run_as_role: 'admin',
          is_active,
          next_run_at: new Date(Date.now() - 60_000),
        } as never)
        .execute(),
    );
    return id;
  }
  const due = async (db: Database, id: string) =>
    (
      await asDefaultTenant(
        db,
        sql<{ due: boolean }>`SELECT next_run_at <= now() AS due FROM zv_flows WHERE id = ${id}`,
      )
    ).rows[0]!.due;

  afterEach(async () => {
    flowScheduler.stop();
    _internalForTests.setExecuteFlowForTests(null);
    const { db } = await getTestApp();
    for (const id of made.splice(0)) {
      await asDefaultTenant(db, (t) => t.deleteFrom('zv_flows').where('id', '=', id).execute());
    }
  });

  it('a second replica cannot claim a flow that is mid-execution', async () => {
    const { db } = await getTestApp();
    const id = await dueFlow(db);
    const replicaB = new Bun.SQL(process.env.TEST_DATABASE_URL!, { max: 1 });
    const claimable: number[] = [];
    _internalForTests.setExecuteFlowForTests((async (_db: Database, flow: string) => {
      if (flow !== id) return { status: 'success', runId: 'other' };
      // As the flow's firm: with no tenant the replica would see no flow at all
      // (DR-03), and the probe would pass with the defect in place.
      const rows = await replicaB.begin(async (tx) => {
        await tx`SELECT set_config('zveltio.current_tenant', ${DEFAULT_TENANT_ID}, true)`;
        return tx`
          SELECT id FROM zv_flows
          WHERE id = ${id} AND is_active = true AND trigger_type = 'cron'
            AND (next_run_at IS NULL OR next_run_at <= now())
          FOR UPDATE SKIP LOCKED`;
      });
      claimable.push(rows.length);
      return { status: 'success', runId: 'fencing-probe' };
    }) as never);
    try {
      await flowScheduler.start(db);
      flowScheduler.stop(); // drop the timers, keep the db handle
      await flowScheduler._tick();
      expect(claimable).toEqual([0]);
    } finally {
      await replicaB.end();
    }
  }, 30_000);

  it('a run longer than an idle transaction may last is not run again', async () => {
    const { db } = await getTestApp();
    const id = await dueFlow(db);
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.searchParams.set('options', '-c idle_in_transaction_session_timeout=500');
    const own = createDb(url.toString(), 2);
    let ran = 0;
    _internalForTests.setExecuteFlowForTests((async (_db: Database, flow: string) => {
      if (flow === id && ran++ === 0) await Bun.sleep(1500);
      return { status: 'success', runId: 'long-probe' };
    }) as never);
    try {
      await flowScheduler.start(own);
      flowScheduler.stop();
      expect(await due(db, id)).toBe(false);
      await flowScheduler._tick();
      expect(ran).toBe(1);
    } finally {
      await own.destroy().catch(() => undefined);
    }
  }, 30_000);

  it('a flow still running is not started again by its next occurrence', async () => {
    const { db } = await getTestApp();
    const id = await dueFlow(db);
    let ran = 0;
    let finish = () => {};
    _internalForTests.setExecuteFlowForTests((async (_db: Database, flow: string) => {
      if (flow === id && ran++ === 0) await new Promise<void>((r) => (finish = r));
      return { status: 'success', runId: 'overlap-probe' };
    }) as never);
    const first = flowScheduler.start(db);
    while (ran === 0) await Bun.sleep(10);
    const past = () =>
      asDefaultTenant(db, sql`UPDATE zv_flows SET next_run_at = now() WHERE id = ${id}`);
    await past();
    await flowScheduler._tick();
    expect(ran).toBe(1);
    // It waits, and is not lost.
    expect(await due(db, id)).toBe(true);
    finish();
    await first;
    await flowScheduler._tick();
    expect(ran).toBe(2);
  }, 30_000);

  it('a flow switched on again waits for its next occurrence', async () => {
    const { app, db } = await getTestApp();
    const cookie = await createGodSession(app, db);
    const id = await dueFlow(db, false);
    const res = await app.request(`/api/flows/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ is_active: true }),
    });
    expect(res.status).toBe(200);
    expect(await due(db, id)).toBe(false);
  });
});
