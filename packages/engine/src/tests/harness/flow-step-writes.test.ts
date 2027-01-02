/**
 * ADR 0094: a flow step writes a record or runs an action, as the flow's role.
 *
 * The write is the data API's: its grants, row rules, column rules, validation
 * and events, with a role as the caller and nobody as the author. And no flow is
 * started by its own writes, directly or through others.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { _settleAuditWrites } from '../../lib/audit.js';
import { DDLManager } from '../../lib/data/index.js';
import { invalidateActivationCache } from '../../lib/extensions/activation.js';
import { executeFlow } from '../../lib/flows/index.js';
import {
  createRlsPolicy,
  deleteRlsPolicy,
  getEnforcer,
  invalidateAllPermissionCaches,
  putColumnPermission,
} from '../../lib/tenancy/index.js';
import {
  asDefaultTenant,
  asEveryTenant,
  asTenant,
  createGodSession,
  drainFlowJobs,
  dropTestCollection,
  forgetRuleObjects,
  getTestApp,
  harnessAvailable,
  ruleObjects,
} from '../../testing/app-harness.js';
import { type WorkerFixtures, workerFixtures } from '../../testing/worker-fixture.js';

const d = harnessAvailable() ? describe : describe.skip;
const TENANT = '00000000-0000-0000-0000-000000000001';
const STAMP = Date.now();
/** Written by the steps, and the collection whose writes start flows. */
const TASKS = `fw_tasks_${STAMP}`;
const OTHER = `fw_other_${STAMP}`;
const RES = `fw_res_${STAMP}`;
const EXT = `fw-ext-${STAMP}`;
const ROLE = `fw_role_${STAMP}`;
/** Holds nothing beyond `member`. */
const BARE = `fw_bare_${STAMP}`;

const field = (name: string, type = 'text') => ({
  name,
  type,
  required: false,
  unique: false,
  indexed: false,
});

const entry = `
export default {
  name: '${EXT}',
  async register() {},
  actions: {
    addTask: (input, host) => host.collections.insert('${TASKS}', input),
    addThenThrow: async (input, host) => {
      await host.collections.insert('${TASKS}', input);
      throw new Error('failed after writing');
    },
    admin: async () => 'ran',
    queue: async (input, host) => ({ id: await host.enqueue('add', input) }),
  },
};`;
const jobs = `
export default { add: async (input, host) => { await host.collections.insert('${TASKS}', input); } };
`;

d('a flow step that writes', () => {
  let app: Hono;
  let db: Database;
  let fx: WorkerFixtures;
  let cookie = '';
  const flows: string[] = [];

  const makeFlow = async (
    steps: { type: string; config: unknown }[],
    { role = ROLE, trigger = 'manual', on = '' } = {},
  ): Promise<string> => {
    const row = await asTenant(db, TENANT, (trx) =>
      sql<{ id: string }>`
        INSERT INTO zv_flows (tenant_id, name, trigger_type, trigger_config, is_active, run_as_role)
        VALUES (${TENANT}, ${`fw-${STAMP}-${flows.length}`}, ${trigger},
                ${JSON.stringify(on ? { collection: on } : {})}::jsonb, true, ${role})
        RETURNING id::text AS id`.execute(trx),
    );
    const id = row.rows[0]!.id;
    flows.push(id);
    for (const [i, s] of steps.entries()) {
      await sql`
        INSERT INTO zv_flow_steps (flow_id, step_order, name, type, config, on_error)
        VALUES (${id}, ${i}, ${`s${i}`}, ${s.type}, ${JSON.stringify(s.config)}::jsonb, 'stop')
      `.execute(db);
    }
    return id;
  };
  const stopFlow = (id: string) =>
    asTenant(db, TENANT, (trx) =>
      sql`UPDATE zv_flows SET is_active = false WHERE id = ${id}`.execute(trx),
    );
  const create = (title: string, extra: Record<string, unknown> = {}, collection = TASKS) => ({
    type: 'create_record',
    config: { collection, data: { title, ...extra } },
  });

  type Row = Record<string, unknown> & { id: string };
  const rows = async (title: string, collection = TASKS): Promise<Row[]> =>
    (
      await asDefaultTenant(
        db,
        sql<Row>`SELECT * FROM ${sql.table(`zvd_${collection}`)} WHERE title = ${title}`,
      )
    ).rows;
  const runs = async (flowId: string) =>
    (
      await sql<{ status: string; error: string | null }>`
        SELECT status, error FROM zv_flow_runs WHERE flow_id = ${flowId}`.execute(db)
    ).rows;

  beforeAll(async () => {
    let engine: Hono;
    ({ app: engine, db } = await getTestApp());
    app = engine;
    cookie = await createGodSession(app, db);
    await ruleObjects(db, RES);
    for (const name of [TASKS, OTHER]) {
      await DDLManager.createCollection(db, {
        name,
        adoptRules: true,
        fields: [
          field('title'),
          field('total', 'number'),
          field('mail', 'email'),
          field('secret'),
          field('owner'),
        ],
      } as never);
    }
    const e = await getEnforcer();
    for (const c of [TASKS, OTHER]) {
      for (const a of ['read', 'create', 'update', 'delete']) await e.addPolicy(ROLE, '*', c, a);
    }
    await e.addPolicy(ROLE, '*', RES, 'execute');
    await e.addPolicy(ROLE, '*', 'admin', 'execute');
    await invalidateAllPermissionCaches();
    await putColumnPermission(db, {
      collection_name: TASKS,
      column_name: 'secret',
      role: 'member',
      can_read: false,
      can_write: false,
    });

    fx = workerFixtures(db, new Hono());
    const input = { type: 'object', properties: { title: { type: 'string' } } };
    const manifest = {
      permissions: ['data:write', 'data:system'],
      collections: [RES, 'admin'],
      jobs: [{ name: 'add', input, writes: [TASKS], retry: { limit: 0 } }],
      actions: [
        { name: 'queue', permission: { resource: RES }, input, enqueues: ['add'] },
        { name: 'addTask', permission: { resource: RES }, input, writes: [TASKS] },
        { name: 'addThenThrow', permission: { resource: RES }, input, writes: [TASKS] },
        { name: 'admin', permission: { resource: 'admin' }, input: { type: 'object' } },
      ],
    };
    await fx.load(EXT, entry, manifest, { files: { 'engine/jobs.js': jobs } });
    invalidateActivationCache();
  }, 60_000);

  afterAll(async () => {
    await fx?.stop();
    if (!db) return;
    await forgetRuleObjects(db, RES);
    for (const id of flows) {
      await sql`DELETE FROM zv_flow_dlq WHERE flow_id = ${id}`.execute(db).catch(() => {});
      await sql`DELETE FROM zv_flow_runs WHERE flow_id = ${id}`.execute(db).catch(() => {});
      await sql`DELETE FROM zv_flow_steps WHERE flow_id = ${id}`.execute(db).catch(() => {});
      await asEveryTenant(db, (trx) => sql`DELETE FROM zv_flows WHERE id = ${id}`.execute(trx));
    }
    const e = await getEnforcer();
    await e.removeFilteredPolicy(0, ROLE).catch(() => {});
    await sql`DELETE FROM zv_extension_registry WHERE name = ${EXT}`.execute(db);
    await sql`DELETE FROM zvd_column_permissions WHERE collection_name = ${TASKS}`.execute(db);
    invalidateActivationCache();
    for (const c of [TASKS, OTHER]) await dropTestCollection(db, c).catch(() => {});
  });

  it('creates, updates and deletes; a typed token keeps its type; the row has no author', async () => {
    const id = await makeFlow([
      create('made {{trigger.name}}', { total: '{{trigger.total}}' }),
      {
        type: 'update_record',
        config: { collection: TASKS, id: '{{output.id}}', data: { owner: 'by-flow' } },
      },
    ]);
    const res = await executeFlow(db, id, { name: 'one', total: 12.5 });
    expect(res.error).toBeUndefined();
    const [row] = await rows('made one');
    expect(row).toMatchObject({ owner: 'by-flow', created_by: null, updated_by: null });
    expect(Number(row!.total)).toBe(12.5);
    // The answer is the role's view of the record.
    expect(res.output.id).toBe(row!.id);
    expect(res.output).not.toHaveProperty('secret');

    const del = await makeFlow([
      { type: 'delete_record', config: { collection: TASKS, id: '{{trigger.id}}' } },
    ]);
    expect((await executeFlow(db, del, { id: row!.id })).status).toBe('success');
    expect(await rows('made one')).toEqual([]);
  });

  it('a role without the grant is refused, by name', async () => {
    const res = await executeFlow(db, await makeFlow([create('refused')], { role: BARE }));
    expect(res.status).toBe('failed');
    expect(res.error).toContain(`may not create in "${TASKS}"`);
    expect(await rows('refused')).toEqual([]);
  });

  it("the column rules of the role's account bind the write", async () => {
    const res = await executeFlow(db, await makeFlow([create('sealed', { secret: 'x' })]));
    expect(res.status).toBe('failed');
    expect(res.error).toContain('secret');
    expect(await rows('sealed')).toEqual([]);
  });

  it('a row rule on the user matches no row for a role: it is nobody', async () => {
    await executeFlow(db, await makeFlow([create('ruled')]));
    const [row] = await rows('ruled');
    const rule = await createRlsPolicy({
      collection: TASKS,
      role: 'member',
      filter_field: 'owner',
      filter_op: 'eq',
      filter_value_source: 'user_id',
    });
    try {
      const update = (id: string) =>
        makeFlow([
          { type: 'update_record', config: { collection: TASKS, id, data: { total: 1 } } },
        ]);
      const res = await executeFlow(db, await update(row!.id));
      expect(res.status).toBe('failed');
      expect(res.error).toContain('not found');
      expect((await rows('ruled'))[0]!.total).toBeNull();
    } finally {
      await deleteRlsPolicy(rule.id);
    }
  });

  it("a value the API refuses fails the step with the API's message", async () => {
    const res = await executeFlow(db, await makeFlow([create('badmail', { mail: 'nope' })]));
    expect(res.status).toBe('failed');
    expect(res.error).toMatch(/mail/i);
    expect(await rows('badmail')).toEqual([]);
  });

  it("another firm's record is not found", async () => {
    const other = crypto.randomUUID();
    await sql`INSERT INTO zv_tenants (id, name, slug, status)
              VALUES (${other}, ${`fw ${STAMP}`}, ${`fw-${STAMP}`}, 'active')`.execute(db);
    try {
      const { rows: theirs } = await asTenant(db, other, (trx) =>
        sql<{ id: string }>`INSERT INTO ${sql.table(`zvd_${TASKS}`)} (tenant_id, title)
                            VALUES (${other}::uuid, 'theirs') RETURNING id`.execute(trx),
      );
      const res = await executeFlow(
        db,
        await makeFlow([
          { type: 'delete_record', config: { collection: TASKS, id: theirs[0]!.id } },
        ]),
      );
      expect(res.status).toBe('failed');
      const left = await asTenant(db, other, (trx) =>
        sql`SELECT id FROM ${sql.table(`zvd_${TASKS}`)} WHERE title = 'theirs'`.execute(trx),
      );
      expect(left.rows).toHaveLength(1);
    } finally {
      await asTenant(db, other, (trx) =>
        sql`DELETE FROM ${sql.table(`zvd_${TASKS}`)} WHERE tenant_id = ${other}::uuid`.execute(trx),
      );
      await sql`DELETE FROM zv_tenants WHERE id = ${other}`.execute(db);
    }
  });

  it('a flow is not started by its own write, and two that feed each other run once each', async () => {
    const self = await makeFlow([create('self')], { trigger: 'on_create', on: TASKS });
    const start = (title: string, collection = TASKS) =>
      app.request(`/api/data/${collection}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ title }),
      });
    expect((await start('by hand')).status).toBe(201);
    await drainFlowJobs(db);
    expect((await runs(self)).map((r) => r.status)).toEqual(['success']);
    expect(await rows('self')).toHaveLength(1);
    await stopFlow(self);

    const there = await makeFlow([create('there', {}, OTHER)], { trigger: 'on_create', on: TASKS });
    const back = await makeFlow([create('back')], { trigger: 'on_create', on: OTHER });
    expect((await start('again')).status).toBe(201);
    await drainFlowJobs(db);
    expect(await runs(there)).toHaveLength(1);
    expect(await runs(back)).toHaveLength(1);
    await stopFlow(there);
    await stopFlow(back);
  });

  it('five flows may start one another; the sixth is a failed run that says so', async () => {
    const chain: string[] = [];
    for (let i = 0; i < 6; i++) {
      const id = await makeFlow([
        {
          type: 'update_record',
          config: { collection: OTHER, id: '{{trigger.record.id}}', data: { total: i } },
        },
      ]);
      chain.push(id);
    }
    // Each starts the rest: a flow triggered by any update of the collection.
    await asTenant(db, TENANT, (trx) =>
      sql`UPDATE zv_flows SET trigger_type = 'on_update',
                 trigger_config = ${JSON.stringify({ collection: OTHER })}::jsonb
           WHERE id = ${chain[5]!}`.execute(trx),
    );
    await executeFlow(db, await makeFlow([create('chained', {}, OTHER)]));
    const [row] = await rows('chained', OTHER);
    // As its job would run it, four and then five flows behind it.
    const run = (ancestors: string[]) =>
      executeFlow(db, chain[0]!, { record: { id: row!.id } }, undefined, 1, ancestors);
    expect((await run(chain.slice(1, 5))).status).toBe('success');
    await drainFlowJobs(db);
    const [last] = await runs(chain[5]!);
    expect(last).toMatchObject({ status: 'failed', error: expect.stringContaining('at most 5') });
    await stopFlow(chain[5]!);
  });

  it('runs an action as the role, audited, with no author', async () => {
    const step = (action: string, title: string) => ({
      type: 'run_action',
      config: { extension: EXT, action, input: { title: `{{trigger.prefix}} ${title}` } },
    });
    const res = await executeFlow(db, await makeFlow([step('addTask', 'action')]), {
      prefix: 'by',
    });
    expect(res.error).toBeUndefined();
    const made = await rows('by action');
    expect(made.map((r) => [r.id, r.created_by])).toEqual([[res.output.id, null]]);
    await _settleAuditWrites();
    const audit = await asEveryTenant(
      db,
      sql<{ user_id: string | null; metadata: Record<string, unknown> }>`
        SELECT user_id, metadata FROM zv_audit_log WHERE resource_id = ${`${EXT}:addTask`}`,
    );
    expect([...audit.rows]).toMatchObject([
      { user_id: null, metadata: { run_as_role: ROLE, outcome: 'success' } },
    ]);

    // One transaction: what it wrote before it failed is gone.
    const failed = await executeFlow(db, await makeFlow([step('addThenThrow', 'half')]), {
      prefix: 'by',
    });
    expect(failed.status).toBe('failed');
    expect(await rows('by half')).toEqual([]);
  });

  it('refuses an action the role may not run, an admin one, an unknown one and a wrong input', async () => {
    const run = async (action: string, role: string, input: unknown = { title: 'x' }) =>
      executeFlow(
        db,
        await makeFlow([{ type: 'run_action', config: { extension: EXT, action, input } }], {
          role,
        }),
      );
    expect((await run('addTask', BARE)).error).toContain('needs "execute"');
    expect((await run('admin', ROLE, {})).error).toContain('needs "execute" on "admin"');
    expect((await run('nope', ROLE)).error).toContain('No action');
    expect((await run('addTask', ROLE, { title: 5 })).error).toContain('Invalid input');
  });

  it('a job an action queued does not start the flow that ran the action', async () => {
    const config = { extension: EXT, action: 'queue', input: { title: 'by job' } };
    const loop = await makeFlow([{ type: 'run_action', config }], {
      trigger: 'on_create',
      on: TASKS,
    });
    await executeFlow(db, await makeFlow([create('job kick')]));
    await drainFlowJobs(db);
    for (let i = 0; i < 100 && (await rows('by job')).length === 0; i++) await Bun.sleep(100);
    await drainFlowJobs(db);
    expect((await runs(loop)).map((run) => run.status)).toEqual(['success']);
    expect((await rows('by job')).map((row) => row.created_by)).toEqual([null]);
    await stopFlow(loop);
  });

  it('an action of an extension the firm turned off is not found, and its write starts no loop', async () => {
    const step = {
      type: 'run_action',
      config: { extension: EXT, action: 'addTask', input: { title: 'looped' } },
    };
    const loop = await makeFlow([step], { trigger: 'on_create', on: TASKS });
    await executeFlow(db, await makeFlow([create('kick')]));
    await drainFlowJobs(db);
    expect(await runs(loop)).toHaveLength(1);
    expect(await rows('looped')).toHaveLength(1);
    await stopFlow(loop);

    await sql`UPDATE zv_extension_registry SET is_enabled = false WHERE name = ${EXT}`.execute(db);
    invalidateActivationCache();
    try {
      expect((await executeFlow(db, await makeFlow([step]))).error).toContain('No action');
    } finally {
      await sql`UPDATE zv_extension_registry SET is_enabled = true WHERE name = ${EXT}`.execute(db);
      invalidateActivationCache();
    }
  });
});
