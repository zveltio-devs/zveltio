/**
 * ADR 0018: a public route enqueues a job; the job writes.
 *
 * An inbound signed webhook has no user, so it cannot run an action.
 * `host.enqueue(job, input)` lets a worker's declared public route queue a job
 * that names the route in `fromPublicRoutes`: on the request's transaction (it
 * rolls back with the request), in the request's tenant, with no author. A
 * caller route, or a job that does not name the route, is refused. A job that
 * fails leaves none of its writes.
 *
 * `ext-declared-routes.test.ts` pins the audit row's route pattern;
 * `ext-jobs.test.ts` the input schema and `data:system` refusals both doors share.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { invalidateActivationCache } from '../../lib/extensions/activation.js';
import { jobQueueName } from '../../lib/extensions/jobs.js';
import { DDLManager } from '../../lib/data/index.js';
import { getAuth } from '../../lib/auth.js';
import { sessionPrefetch } from '../../middleware/session-prefetch.js';
import { tenantMiddleware } from '../../middleware/tenant.js';
import { extensionAuthGate } from '../../middleware/extension-auth-gate.js';
import {
  asAuditOwner,
  asEveryTenant,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';
import { type WorkerFixtures, workerFixtures } from '../../testing/worker-fixture.js';

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = String(Date.now()).slice(-7);
const EXT = `rq-ext-${STAMP}`;
const W = `rq_w_${STAMP}`;
const TENANT = crypto.randomUUID();
const SLUG = `rq-${TENANT.slice(0, 8)}`;

const labelInput = {
  type: 'object',
  properties: { label: { type: 'string', minLength: 1 } },
  required: ['label'],
  additionalProperties: false,
};

const ENTRY = `
const enqueue = (job) => async (request, { host }) => {
  try { return Response.json({ id: await host.enqueue(job, await request.json()) }); }
  catch (e) { return Response.json({ error: String(e.message) }, { status: 418 }); }
};
export default {
  name: '${EXT}',
  routes: {
    ingest: enqueue('ingest'),
    internal: enqueue('internal'),
    throwAfter: async (request, { host }) => {
      await host.enqueue('ingest', await request.json());
      throw new Error('the route failed after enqueueing');
    },
  },
  async register() {},
};
`;
// A label "boom" writes, then fails: the job's transaction takes the write with it.
const JOBS = `
export default {
  ingest: async (input, host) => {
    await host.collections.insert('${W}', input);
    if (input.label.startsWith('boom')) throw new Error('the job failed after writing');
  },
  internal: async (input, host) => { await host.collections.insert('${W}', input); },
};
`;

d('a public route enqueues a job (ADR 0018)', () => {
  let db: Database;
  let app: Hono;
  let member = '';
  let fx: WorkerFixtures;

  const post = (path: string, body: unknown, cookie?: string) =>
    app.request(`/ext/${EXT}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tenant-slug': SLUG,
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    });
  const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;
  const rowsLabelled = (label: string) =>
    asEveryTenant(
      db,
      async (trx) =>
        (
          await sql<{ tenant_id: string; created_by: string | null }>`
          SELECT tenant_id, created_by FROM ${sql.table(`zvd_${W}`)} WHERE label = ${label}
        `.execute(trx)
        ).rows,
    );
  const queued = async (job: string, label: string) =>
    Number(
      (
        await sql<{ n: string }>`
          SELECT count(*) AS n FROM pgboss.job
           WHERE name = ${jobQueueName(EXT, job)} AND data->'input'->>'label' = ${label}`.execute(
          db,
        )
      ).rows[0]?.n,
    );
  const audit = (type: string, jobId: string) =>
    asEveryTenant(
      db,
      async (trx) =>
        (
          await sql<{ tenant_id: string | null; metadata: Record<string, unknown> }>`
          SELECT tenant_id, metadata FROM zv_audit_log
           WHERE event_type = ${type} AND metadata->>'jobId' = ${jobId}`.execute(trx)
        ).rows,
    );
  async function until<T>(probe: () => Promise<T>, done: (v: T) => boolean): Promise<T> {
    for (let i = 0; i < 200; i++) {
      const v = await probe();
      if (done(v)) return v;
      await Bun.sleep(100);
    }
    return probe();
  }

  beforeAll(async () => {
    const { app: engine, db: d0 } = await getTestApp();
    db = d0;
    await DDLManager.createCollection(db, {
      name: W,
      fields: [{ name: 'label', type: 'text', required: false, unique: false, indexed: false }],
    } as never);
    await sql`INSERT INTO zv_tenants (id, slug, name, status)
              VALUES (${TENANT}::uuid, ${SLUG}, ${SLUG}, 'active')`.execute(db);
    const m = await createMemberSession(engine, db, {});
    await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role)
              VALUES (${TENANT}::uuid, ${m.userId}, 'member')`.execute(db);
    member = m.cookie;

    app = new Hono();
    app.use('/ext/*', sessionPrefetch(getAuth(), db));
    app.use('/ext/*', tenantMiddleware);
    app.use('/ext/*', extensionAuthGate(getAuth() as never, db));
    fx = workerFixtures(db, app);
    await fx.load(
      EXT,
      ENTRY,
      {
        permissions: ['data:system'],
        routes: [
          { method: 'POST', path: '/webhooks/in', access: 'public', handler: 'ingest' },
          { method: 'POST', path: '/webhooks/throw', access: 'public', handler: 'throwAfter' },
          { method: 'POST', path: '/webhooks/internal', access: 'public', handler: 'internal' },
          { method: 'POST', path: '/private', access: 'caller', handler: 'ingest' },
        ],
        jobs: [
          {
            name: 'ingest',
            input: labelInput,
            writes: [W],
            fromPublicRoutes: ['/webhooks/in', '/webhooks/throw'],
            retry: { limit: 0 },
          },
          { name: 'internal', input: labelInput, writes: [W], retry: { limit: 0 } },
        ],
      },
      { files: { 'engine/jobs.js': JOBS } },
    );
    invalidateActivationCache();
  }, 60_000);

  afterAll(async () => {
    invalidateActivationCache();
    await fx?.stop();
    if (!db) return;
    await sql`DELETE FROM zv_extension_registry WHERE name = ${EXT}`.execute(db);
    await sql`DELETE FROM pgboss.job WHERE name LIKE ${`ext.${EXT}%`}`.execute(db).catch(() => {});
    await asAuditOwner(db, (trx) =>
      sql`DELETE FROM zv_audit_log WHERE metadata->>'extension' = ${`ext:${EXT}`}
             OR resource_id LIKE ${`${EXT}:%`}`.execute(trx),
    );
    await asEveryTenant(db, (trx) =>
      sql`DELETE FROM zv_revisions WHERE collection = ${W}`.execute(trx),
    );
    await dropTestCollection(db, W);
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ${TENANT}::uuid`.execute(db);
    await sql`DELETE FROM zv_tenants WHERE id = ${TENANT}::uuid`.execute(db);
  });

  it("enqueues from a public route; the job writes in the request's tenant, with no author", async () => {
    const res = await post('/webhooks/in', { label: 'hook-ok' });
    expect(res.status, await res.clone().text()).toBe(200);
    const { id } = (await res.json()) as { id: string };
    const rows = await until(
      () => rowsLabelled('hook-ok'),
      (r) => r.length > 0,
    );
    expect(rows).toEqual([{ tenant_id: TENANT, created_by: null }]);
    const ran = await until(
      () => audit('extension.job.executed', id),
      (r) => r.length > 0,
    );
    expect(ran[0]!.metadata).toMatchObject({
      enqueuedBy: `ext:${EXT}:route`,
      author: null,
      outcome: 'success',
    });
    expect((await audit('extension.job.enqueued', id))[0]).toMatchObject({ tenant_id: TENANT });
  }, 30_000);

  it('rolls the enqueue back with the request', async () => {
    const res = await post('/webhooks/throw', { label: 'hook-throw' });
    expect(res.status).toBe(500);
    expect(await queued('ingest', 'hook-throw')).toBe(0);
    // Its audit row was written on the same transaction, and went with it.
    const rows = await asEveryTenant(
      db,
      async (trx) =>
        (
          await sql`SELECT 1 FROM zv_audit_log WHERE event_type = 'extension.job.enqueued'
                    AND metadata->>'route' = '/webhooks/throw'
                    AND metadata->>'extension' = ${`ext:${EXT}`}`.execute(trx)
        ).rows,
    );
    expect(rows).toEqual([]);
  });

  it('refuses a job that does not name the route, and a caller route', async () => {
    const internal = await post('/webhooks/internal', { label: 'hook-internal' });
    expect(internal.status).toBe(418);
    expect(await errorOf(internal)).toContain('fromPublicRoutes');
    // A caller route is no webhook, whatever the job names.
    const priv = await post('/private', { label: 'hook-private' }, member);
    expect(priv.status).toBe(418);
    expect(await errorOf(priv)).toContain('public routes');
    expect(await queued('internal', 'hook-internal')).toBe(0);
    expect(await queued('ingest', 'hook-private')).toBe(0);
  });

  it('a job that fails after writing leaves none of its writes', async () => {
    const res = await post('/webhooks/in', { label: 'boom-1' });
    expect(res.status).toBe(200);
    const { id } = (await res.json()) as { id: string };
    const ran = await until(
      () => audit('extension.job.executed', id),
      (r) => r.length > 0,
    );
    expect(ran[0]!.metadata).toMatchObject({ outcome: 'failure' });
    expect(String(ran[0]!.metadata.error)).toContain('the job failed after writing');
    expect(await rowsLabelled('boom-1')).toEqual([]);
  }, 30_000);
});
