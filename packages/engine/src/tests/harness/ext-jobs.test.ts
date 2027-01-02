/**
 * Extension jobs (RFC v3 "Jobs"): an action enqueues, the engine runs it later.
 * Both run in the extension's worker (ADR 0062).
 *
 * The enqueue is pg-boss's own INSERT on the request transaction, so a job
 * exists only if its action's request commits. The job runs out of any request,
 * in the tenant it was enqueued in, as the extension with exactly its declared
 * collections, authored by the enqueuing user, and audited. The extension is
 * loaded by the engine's own loader behind the engine's own `/ext/*` chain.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { SQL } from 'bun';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { ManifestSchema } from '../../lib/extensions/manifest-schema.js';
import { invalidateActivationCache } from '../../lib/extensions/activation.js';
import { jobQueueName } from '../../lib/extensions/jobs.js';
import { DDLManager, jobQueue } from '../../lib/data/index.js';
import { withTenantIsolation } from '../../lib/tenancy/index.js';
import { getAuth } from '../../lib/auth.js';
import { sessionPrefetch } from '../../middleware/session-prefetch.js';
import { tenantMiddleware } from '../../middleware/tenant.js';
import { extensionAuthGate } from '../../middleware/extension-auth-gate.js';
import {
  asAuditOwner,
  asDefaultTenant,
  asEveryTenant,
  asTenant,
  createMemberSession,
  dropTestCollection,
  forgetRuleObjects,
  getTestApp,
  harnessAvailable,
  ruleObjects,
} from '../../testing/app-harness.js';
import { type WorkerFixtures, workerFixtures } from '../../testing/worker-fixture.js';

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = Date.now();
const C = `job_${STAMP}`;
const RES = `job_res_${STAMP}`;
const EXT = `job-ext-${STAMP}`;
const NOSYS = `job-nosys-${STAMP}`;
const REFUSED = `job-refused-${STAMP}`;
const OTHER = crypto.randomUUID();
const SLUG = `jobs-${OTHER.slice(0, 8)}`;

const labelInput = {
  type: 'object',
  properties: { label: { type: 'string', minLength: 1 } },
  required: ['label'],
  additionalProperties: false,
};

const EXT_CODE = `
export default {
  name: '${EXT}',
  actions: {
    queue: async (input, host) => ({ id: await host.enqueue('record', input) }),
    queueThenThrow: async (input, host) => {
      await host.enqueue('record', input);
      throw new Error('the action failed after enqueueing');
    },
    queueUndeclared: (input, host) => host.enqueue('record', input),
    queueSneak: (input, host) => host.enqueue('sneak', input),
    queueGuarded: (input, host) => host.enqueue('guarded', input),
    queueGoesOn: (input, host) => host.enqueue('goesOn', input),
    queueRelay: (input, host) => host.enqueue('relay', input),
  },
  async register() {},
};
`;
// A job holds its refused precondition's row lock until it commits: it sleeps
// after the refusal, a second connection in the test probes the row meanwhile.
const EXT_JOBS = `
export default {
  record: async (input, host) => { await host.collections.insert('${C}', input); },
  sneak: async (input, host) => { await host.collections.insert('${C}', input); },
  relay: async (input, host) => {
    await host.enqueue('record', { label: input.label + '-next' });
    if (input.fail) throw new Error('the job failed after enqueueing');
    const said = [];
    for (const [job, i] of [['sneak', { label: 'x' }], ['record', { label: 7 }]]) {
      said.push(await host.enqueue(job, i).then(() => 'queued', (e) => e.message));
    }
    await host.collections.insert('${C}', { label: input.label + '-said ' + said.join(' | ') });
  },
  relayMail: async (input, host) => {
    await host.enqueue('record', { label: input.label + '-next' });
    throw new Error('the job failed after enqueueing');
  },
  goesOn: async (input, host) => {
    await host.collections.insert('${C}', { label: 'on-first' });
    const said = await host.collections
      .insert('${C}', { label: 'on-refused', due: '2026-02-31' })
      .then(() => 'stored', (e) => e.status);
    await host.collections.insert('${C}', { label: 'on-after-' + said });
  },
  guarded: async (input, host) => {
    const stale = await host.collections
      .update('${C}', input.id, { label: 'guard-x' }, { expect: { label: ['guard-old'] } })
      .then(() => 200, (e) => e.status);
    await new Promise((r) => setTimeout(r, 2500));
    await host.collections.update('${C}', input.id, { label: 'guard-done-' + stale }, { expect: { label: ['guard-a'] } });
  },
};
`;
const NOSYS_CODE = `
export default {
  name: '${NOSYS}',
  actions: { queue: (input, host) => host.enqueue('record', input) },
  async register() {},
};
`;
const NOSYS_JOBS = `
export default { record: async (input, host) => { await host.collections.insert('${C}', input); } };
`;

d('extension jobs run after the request commits, in its tenant, as the extension', () => {
  let engine: Hono;
  let db: Database;
  let app: Hono;
  let member: { cookie: string; userId: string };
  let fx: WorkerFixtures;

  /** An action request in the second tenant. */
  const act = (ext: string, name: string, body: unknown) =>
    app.request(`/ext/${ext}/actions/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: member.cookie, 'X-Tenant-Slug': SLUG },
      body: JSON.stringify(body),
    });
  const rowsLabelled = (label: string) =>
    asEveryTenant(
      db,
      async (trx) =>
        (
          await sql<{ tenant_id: string; created_by: string | null }>`
          SELECT tenant_id, created_by FROM ${sql.table(`zvd_${C}`)} WHERE label = ${label}
        `.execute(trx)
        ).rows,
    );
  /** Jobs pg-boss holds for `ext`/`job` with this label, in any state. */
  const queued = async (ext: string, job: string, label: string) =>
    Number(
      (
        await sql<{ n: string }>`
          SELECT count(*) AS n FROM pgboss.job
          WHERE name = ${jobQueueName(ext, job)} AND data->'input'->>'label' = ${label}
        `.execute(db)
      ).rows[0]?.n,
    );
  const audits = (job: string) =>
    asEveryTenant(
      db,
      async (trx) =>
        (
          await sql<{
            user_id: string | null;
            tenant_id: string | null;
            metadata: Record<string, unknown>;
          }>`
          SELECT user_id, tenant_id, metadata FROM zv_audit_log
          WHERE event_type = 'extension.job.executed' AND resource_id = ${`${EXT}:${job}`}
          ORDER BY created_at
        `.execute(trx)
        ).rows,
    );
  /** A job as `enqueue` would have written it, sent straight to pg-boss. */
  const sendRaw = async (ext: string, job: string, data: object, retryLimit = 0) =>
    (await jobQueue()!.send(jobQueueName(ext, job), data, { retryLimit, retryDelay: 1 })) as string;
  const auditOf = (jobId: string) =>
    asEveryTenant(
      db,
      async (trx) =>
        (
          await sql<{
            user_id: string | null;
            tenant_id: string | null;
            metadata: Record<string, unknown>;
          }>`
          SELECT user_id, tenant_id, metadata FROM zv_audit_log
          WHERE event_type = 'extension.job.executed' AND metadata->>'jobId' = ${jobId}
        `.execute(trx)
        ).rows,
    );
  async function until<T>(probe: () => Promise<T>, done: (v: T) => boolean): Promise<T> {
    for (let i = 0; i < 150; i++) {
      const v = await probe();
      if (done(v)) return v;
      await Bun.sleep(100);
    }
    return probe();
  }

  beforeAll(async () => {
    ({ app: engine, db } = await getTestApp());
    await ruleObjects(db, RES);
    await DDLManager.createCollection(db, {
      name: C,
      fields: [
        { name: 'label', type: 'text', required: false, unique: false, indexed: false },
        { name: 'due', type: 'date', required: false, unique: false, indexed: false },
      ],
    } as never);
    for (let i = 0; i < 100; i++) {
      const seen = await asDefaultTenant(
        db,
        sql<{ t: string | null }>`SELECT to_regclass(${`zvd_${C}`}) AS t`,
      );
      if (seen.rows[0]?.t) break;
      await Bun.sleep(100);
    }
    // Nothing on the collection: whatever the job writes, the extension's authority wrote.
    member = await createMemberSession(engine, db, {
      grants: [{ collection: RES, actions: ['execute'] }],
    });
    await sql`INSERT INTO zv_tenants (id, slug, name, status)
              VALUES (${OTHER}::uuid, ${SLUG}, ${SLUG}, 'active')`.execute(db);
    await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role)
              VALUES (${OTHER}::uuid, ${member.userId}, 'member')`.execute(db);

    app = new Hono();
    app.use('/ext/*', sessionPrefetch(getAuth(), db));
    app.use('/ext/*', tenantMiddleware);
    app.use('/ext/*', extensionAuthGate(getAuth() as never, db));

    const action = (name: string, enqueues: string[]) => ({
      name,
      permission: { resource: RES },
      input: { type: 'object' },
      enqueues,
    });
    fx = workerFixtures(db, app);
    // Loaded from inside a tenant's work, as an extension enabled by a request
    // is: the worker pg-boss starts here must not run its jobs in that context.
    await withTenantIsolation('00000000-0000-0000-0000-000000000001', () =>
      fx.load(
        EXT,
        EXT_CODE,
        {
          permissions: ['data:system', 'mail:send'],
          collections: [RES],
          actions: [
            action('queue', ['record']),
            action('queueThenThrow', ['record']),
            action('queueUndeclared', []),
            action('queueSneak', ['sneak']),
            action('queueGuarded', ['guarded']),
            action('queueGoesOn', ['goesOn']),
            action('queueRelay', ['relay']),
          ],
          jobs: [
            { name: 'record', input: labelInput, writes: [C], retry: { limit: 0 } },
            { name: 'sneak', input: labelInput, retry: { limit: 0 } },
            {
              name: 'relay',
              input: { type: 'object' },
              writes: [C],
              enqueues: ['record'],
              retry: { limit: 0 },
            },
            {
              name: 'relayMail',
              input: { type: 'object' },
              enqueues: ['record'],
              mail: true,
              retry: { limit: 0 },
            },
            { name: 'goesOn', input: { type: 'object' }, writes: [C], retry: { limit: 0 } },
            {
              name: 'guarded',
              input: { type: 'object', properties: { id: { type: 'string' } } },
              reads: [C],
              writes: [C],
              retry: { limit: 0 },
            },
          ],
        },
        { files: { 'engine/jobs.js': EXT_JOBS } },
      ),
    );
    await fx.load(
      NOSYS,
      NOSYS_CODE,
      {
        collections: [RES],
        actions: [action('queue', ['record'])],
        jobs: [{ name: 'record', input: labelInput, writes: [C] }],
      },
      { files: { 'engine/jobs.js': NOSYS_JOBS } },
    );
    invalidateActivationCache();
  }, 60_000);

  afterAll(async () => {
    await forgetRuleObjects(db, RES);
    invalidateActivationCache();
    await fx?.stop();
    if (!db) return;
    await sql`DELETE FROM zv_extension_registry WHERE name IN (${EXT}, ${NOSYS}, ${REFUSED})`.execute(
      db,
    );
    await asAuditOwner(db, (trx) =>
      sql`DELETE FROM zv_audit_log WHERE event_type = 'extension.job.executed'`.execute(trx),
    );
    await asEveryTenant(db, (trx) =>
      sql`DELETE FROM zv_revisions WHERE collection = ${C}`.execute(trx),
    );
    await dropTestCollection(db, C);
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ${OTHER}::uuid`.execute(db);
    await sql`DELETE FROM zv_tenants WHERE id = ${OTHER}::uuid`.execute(db);
  });

  it('a job enqueued by an action whose request fails is never queued', async () => {
    expect((await act(EXT, 'queueThenThrow', { label: 'rolled-back' })).status).toBe(500);
    expect(await queued(EXT, 'record', 'rolled-back')).toBe(0);
  });

  it('runs the job after the commit, in the enqueuing tenant, authored by the enqueuer', async () => {
    const res = await act(EXT, 'queue', { label: 'by-job' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { result: { id: string } }).result.id).toBeString();
    const rows = await until(
      () => rowsLabelled('by-job'),
      (r) => r.length > 0,
    );
    expect(rows).toEqual([{ tenant_id: OTHER, created_by: member.userId }]);
    // Run once, recorded with its originator, in its tenant.
    const runs = await until(
      () => audits('record'),
      (r) => r.length > 0,
    );
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      user_id: member.userId,
      tenant_id: OTHER,
      metadata: { extension: EXT, job: 'record', outcome: 'success', enqueuedBy: member.userId },
    });
    // Queued once, through the request transaction's driver: the zero counts are not vacuous.
    expect(await queued(EXT, 'record', 'by-job')).toBe(1);
    // And the job queued by the failed request above never ran.
    expect(await rowsLabelled('rolled-back')).toEqual([]);
  });

  it('a job queues another of its enqueues, for the same person (ADR 0107)', async () => {
    expect((await act(EXT, 'queueRelay', { label: 'relay' })).status).toBe(200);
    const rows = await until(
      () => rowsLabelled('relay-next'),
      (r) => r.length > 0,
    );
    expect(rows).toEqual([{ tenant_id: OTHER, created_by: member.userId }]);
    const first = (await audits('relay'))[0]!.metadata;
    const next = (
      await until(
        () => audits('record'),
        (r) => r.some((x) => x.metadata.parentJob),
      )
    ).find((r) => r.metadata.parentJob)!;
    expect(next.user_id).toBe(member.userId);
    expect(next.metadata).toMatchObject({ parentJob: first.jobId, enqueuedBy: member.userId });
    // Refused as an action's: a job its manifest does not list, an input the schema refuses.
    const [said] = await asEveryTenant(
      db,
      async (trx) =>
        (
          await sql<{ label: string }>`
            SELECT label FROM ${sql.table(`zvd_${C}`)} WHERE label LIKE 'relay-said%'
          `.execute(trx)
        ).rows,
    );
    expect(said?.label).toMatch(/sneak": its manifest does not list it.* \| .*record".*schema/);
  });

  it('what a job queues is lost with its transaction, and kept where it has none', async () => {
    const as = { tenantId: OTHER, enqueuedBy: member.userId, author: member.userId };
    const id = await sendRaw(EXT, 'relay', { ...as, input: { label: 'undone', fail: true } });
    const kept = await sendRaw(EXT, 'relayMail', { ...as, input: { label: 'kept' } });
    for (const run of [id, kept]) {
      const [audit] = await until(
        () => auditOf(run),
        (r) => r.length > 0,
      );
      expect(audit?.metadata).toMatchObject({ outcome: 'failure' });
    }
    expect(await queued(EXT, 'record', 'undone-next')).toBe(0);
    expect(await queued(EXT, 'record', 'kept-next')).toBe(1);
  });

  it('the job a job queues is bound as the first one, and gets none of its files', async () => {
    const as = {
      tenantId: OTHER,
      enqueuedBy: `ext:${EXT}:route`,
      author: member.userId,
      servesOwn: C,
    };
    const id = await sendRaw(EXT, 'relay', {
      ...as,
      files: { read: [] },
      input: { label: 'bound' },
    });
    const payload = await until(
      async () =>
        (
          await sql<{ data: Record<string, unknown> }>`
            SELECT data FROM pgboss.job WHERE name = ${jobQueueName(EXT, 'record')}
             AND data->'input'->>'label' = 'bound-next'
          `.execute(db)
        ).rows[0]?.data,
      (d) => d !== undefined,
    );
    // A stranger set the first one off: the next is told, and what it may link (ADR 0102).
    expect(payload).toEqual({
      ...as,
      parentJob: id,
      flowChain: ['public'],
      linkable: [],
      input: { label: 'bound-next' },
    });
  });

  it('goes on past a write PostgreSQL refuses, and keeps the others', async () => {
    expect((await act(EXT, 'queueGoesOn', {})).status).toBe(200);
    const after = await until(
      () => rowsLabelled('on-after-422'),
      (r) => r.length > 0,
    );
    expect(after).toHaveLength(1);
    expect(await rowsLabelled('on-first')).toHaveLength(1);
    expect(await rowsLabelled('on-refused')).toEqual([]);
  });

  it('tests a precondition on the row locked in the job’s transaction', async () => {
    const id = crypto.randomUUID();
    // A write: `asTenant`, which is what a non-superuser owner needs under FORCE RLS.
    await asTenant(db, OTHER, (trx) =>
      sql`INSERT INTO ${sql.table(`zvd_${C}`)} (id, label, tenant_id)
          VALUES (${id}, 'guard-a', ${OTHER}::uuid)`.execute(trx),
    );
    expect((await act(EXT, 'queueGuarded', { id })).status).toBe(200);
    // The stale expectation is refused with 409; the row stays locked after it
    // (55P03 for another connection) until the job commits.
    const probe = async () => {
      const other = new SQL(process.env.DATABASE_URL!);
      return other
        .begin(async (tx) => {
          await tx`SELECT set_config('zveltio.current_tenant', ${OTHER}, true)`;
          await tx`SELECT 1 FROM ${tx(`zvd_${C}`)} WHERE id = ${id} FOR UPDATE NOWAIT`;
          return 'free';
        })
        .catch((e: { errno?: string }) => e.errno)
        .finally(() => other.close());
    };
    const locked = await until(probe, (r) => r === '55P03');
    expect(locked).toBe('55P03');
    // The matching update then went through.
    const done = await until(
      () => rowsLabelled('guard-done-409'),
      (r) => r.length > 0,
    );
    expect(done).toHaveLength(1);
  });

  it('refuses a job the action does not declare in enqueues', async () => {
    expect((await act(EXT, 'queueUndeclared', { label: 'undeclared' })).status).toBe(500);
    expect(await queued(EXT, 'record', 'undeclared')).toBe(0);
  });

  it('refuses an input the job schema does not accept, at enqueue', async () => {
    // The request's fault, so 400: a public route answers its sender with it (proof of 2026-12-28, A4).
    for (const body of [{}, { label: '' }, { label: 7 }, { label: 'x', extra: true }]) {
      const res = await act(EXT, 'queue', body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe('invalid_input');
    }
    expect(await queued(EXT, 'record', 'x')).toBe(0);
  });

  it('refuses to enqueue for an extension without data:system', async () => {
    expect((await act(NOSYS, 'queue', { label: 'nosys' })).status).toBe(500);
    expect(await queued(NOSYS, 'record', 'nosys')).toBe(0);
  });

  it('fails, and audits the failure of, a job reaching a collection it does not declare', async () => {
    expect((await act(EXT, 'queueSneak', { label: 'sneaked' })).status).toBe(200);
    const runs = await until(
      () => audits('sneak'),
      (r) => r.length > 0,
    );
    expect(runs[0]?.metadata).toMatchObject({ outcome: 'failure', job: 'sneak' });
    expect(String(runs[0]?.metadata.error)).toContain('does not list in writes');
    expect(await rowsLabelled('sneaked')).toEqual([]);
  });

  it('does not run, nor retry, a job whose tenant was purged since the enqueue', async () => {
    const gone = crypto.randomUUID();
    const id = await sendRaw(
      EXT,
      'record',
      {
        tenantId: gone,
        enqueuedBy: member.userId,
        author: member.userId,
        input: { label: 'purged' },
      },
      3,
    );
    const runs = await until(
      () => auditOf(id),
      (r) => r.length > 0,
    );
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      tenant_id: null,
      metadata: { outcome: 'failure', tenantId: gone },
    });
    expect(String(runs[0]?.metadata.error)).toContain('is gone');
    const state = await until(
      async () =>
        (
          await sql<{ state: string; retry_count: number }>`
            SELECT state, retry_count FROM pgboss.job WHERE id = ${id}::uuid
          `.execute(db)
        ).rows[0],
      (r) => r?.state === 'completed',
    );
    expect(state).toEqual({ state: 'completed', retry_count: 0 });
    expect(await rowsLabelled('purged')).toEqual([]);
  });

  it('does not run a job of an extension that lost data:system after the enqueue', async () => {
    // Queued while it held the capability; NOSYS is loaded without it.
    const id = await sendRaw(NOSYS, 'record', {
      tenantId: OTHER,
      enqueuedBy: member.userId,
      author: member.userId,
      input: { label: 'revoked' },
    });
    const runs = await until(
      () => auditOf(id),
      (r) => r.length > 0,
    );
    expect(runs[0]?.metadata).toMatchObject({ outcome: 'failure' });
    expect(String(runs[0]?.metadata.error)).toContain('no longer holds data:system');
    expect(await rowsLabelled('revoked')).toEqual([]);
  });

  it('writes the audit row when the enqueuer is gone or is a key with no issuer', async () => {
    const key = `apikey:${crypto.randomUUID()}`;
    const ghost = await sendRaw(EXT, 'sneak', {
      tenantId: OTHER,
      enqueuedBy: 'ghost-user',
      author: 'ghost-user',
      input: { label: 'ghost' },
    });
    const keyed = await sendRaw(EXT, 'sneak', {
      tenantId: OTHER,
      enqueuedBy: key,
      author: null,
      input: { label: 'keyed' },
    });
    const ghostRuns = await until(
      () => auditOf(ghost),
      (r) => r.length > 0,
    );
    expect(ghostRuns[0]).toMatchObject({
      user_id: null,
      tenant_id: OTHER,
      metadata: { author: 'ghost-user', enqueuedBy: 'ghost-user' },
    });
    const keyedRuns = await until(
      () => auditOf(keyed),
      (r) => r.length > 0,
    );
    expect(keyedRuns[0]).toMatchObject({
      user_id: null,
      tenant_id: OTHER,
      metadata: { api_key: key, enqueuedBy: key, author: null },
    });
  });

  it('refuses a manifest with an unusable job schema or an undeclared enqueue', () => {
    const job = { name: 'go', input: { type: 'object' } };
    expect(
      ManifestSchema.safeParse({ name: REFUSED, jobs: [{ ...job, input: { type: 'bogus' } }] })
        .success,
    ).toBe(false);
    expect(
      ManifestSchema.safeParse({
        name: REFUSED,
        collections: [RES],
        actions: [{ name: 'a', permission: { resource: RES }, input: {}, enqueues: ['nope'] }],
      }).success,
    ).toBe(false);
  });
});
