/**
 * `host.collections.catalog()`: an action whose manifest lists `"*"` in
 * `reads` (ADR 0047) gets `GET /api/data`'s body as its caller — the
 * collections they may read, each with the fields they may see — from that
 * route's own handler, in a worker over the runner protocol. Without `"*"`,
 * without the `collections:any:read` consent, on a route's host or a job's, it
 * throws. A job is also run for real, in the job runner, to show the same
 * refusal reaches a job's own code (a job cannot list `"*"`, ADR 0047).
 *
 * The extensions are loaded by the engine's own `finalizeExtensionLoad`
 * behind the engine's own `/ext/*` chain, on the `process` transport.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { invalidateActivationCache } from '../../lib/extensions/activation.js';
import { hostCollections } from '../../lib/extensions/actions.js';
import { hostCall, jobQueueName } from '../../lib/extensions/jobs.js';
import { HOST_CALLS } from '../../lib/extensions/job-runner.js';
import { DDLManager, jobQueue } from '../../lib/data/index.js';
import { DEFAULT_TENANT_ID } from '../../lib/tenancy/index.js';
import { getAuth } from '../../lib/auth.js';
import { invalidateColumnPermCache } from '../../lib/tenancy/column-permissions.js';
import { sessionPrefetch } from '../../middleware/session-prefetch.js';
import { tenantMiddleware } from '../../middleware/tenant.js';
import { extensionAuthGate } from '../../middleware/extension-auth-gate.js';
import {
  asAuditOwner,
  asEveryTenant,
  createMemberSession,
  dropTestCollection,
  forgetRuleObjects,
  getTestApp,
  harnessAvailable,
  ruleObjects,
} from '../../testing/app-harness.js';
import { type WorkerFixtures, workerFixtures } from '../../testing/worker-fixture.js';

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = String(Date.now()).slice(-7);
/** The caller reads it, but not its `salary`. */
const SEEN = `catv_${STAMP}`;
/** The caller holds nothing on it. */
const HIDDEN = `cath_${STAMP}`;
const RES = `cat_res_${STAMP}`;
const WORKER = `catw${STAMP}`;
/** WORKER's actions, with consent recorded for `data:write` only. */
const UNAPPROVED = `catu${STAMP}`;
/** Its one job calls `host.collections.catalog()` and records what happened in SEEN. */
const JOBBER = `catj${STAMP}`;
const JOBS_JS = `
export default {
  catalog: async (input, host) => {
    let out;
    try {
      const got = await host.collections.catalog();
      out = 'ok:' + JSON.stringify(got).length;
    } catch (err) {
      out = 'error:' + err.message;
    }
    await host.collections.insert(${JSON.stringify(SEEN)}, { title: 'job|' + input.tag + '|' + out });
  },
};
`;

type Outcome = {
  ok?: { collections: { name: string; fields: { name: string }[] }[] };
  error?: string;
};
const outcome = async (fn: () => Promise<unknown>): Promise<Outcome> => {
  try {
    return { ok: (await fn()) as Outcome['ok'] };
  } catch (err) {
    return { error: (err as Error).message };
  }
};

const declare = (name: string, reads: string[]) => ({
  name,
  permission: { resource: RES },
  input: { type: 'object' },
  reads,
});
const manifest = {
  permissions: ['data:write'],
  collections: [RES],
  actions: [declare('catalog', ['*']), declare('catalogListed', [SEEN])],
  routes: [{ method: 'GET', path: '/route/catalog', access: 'caller', handler: 'catalogRoute' }],
};

const workerEntry = (name: string) => `
const outcome = async (fn) => {
  try { return { ok: await fn() }; } catch (err) { return { error: err.message }; }
};
export default {
  name: '${name}',
  actions: {
    catalog: async (_input, host) => outcome(() => host.collections.catalog()),
    catalogListed: async (_input, host) => outcome(() => host.collections.catalog()),
  },
  // A route of an extension whose action lists "*": its host is not widened.
  routes: {
    catalogRoute: async (_request, { host }) =>
      Response.json(await outcome(() => host.collections.catalog())),
  },
  async register() {},
};
`;

d('host.collections.catalog: GET /api/data as the caller, for an action listing "*"', () => {
  let engine: Hono;
  let db: Database;
  let app: Hono;
  let fx: WorkerFixtures;
  let reader = { cookie: '', userId: '' };

  const run = async (ext: string, action: string) => {
    const res = await app.request(`/ext/${ext}/actions/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: reader.cookie },
      body: '{}',
    });
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as { result: Outcome }).result;
  };

  beforeAll(async () => {
    ({ app: engine, db } = await getTestApp());
    await ruleObjects(db, RES);
    for (const name of [SEEN, HIDDEN]) {
      await DDLManager.createCollection(db, {
        name,
        fields: ['title', 'salary'].map((f) => ({
          name: f,
          type: 'text',
          required: false,
          unique: false,
          indexed: false,
        })),
      } as never);
    }
    reader = await createMemberSession(engine, db, {
      grants: [
        { collection: SEEN, actions: ['read'] },
        { collection: RES, actions: ['execute'] },
      ],
    });
    await db
      .insertInto('zvd_column_permissions')
      .values({
        collection_name: SEEN,
        column_name: 'salary',
        role: 'member',
        can_read: false,
        can_write: false,
      })
      .execute();
    await invalidateColumnPermCache(SEEN);

    app = new Hono();
    app.use('/ext/*', sessionPrefetch(getAuth(), db));
    app.use('/ext/*', tenantMiddleware);
    app.use('/ext/*', extensionAuthGate(getAuth() as never, db));
    fx = workerFixtures(db, app);
    await fx.load(WORKER, workerEntry(WORKER), manifest);
    await fx.load(UNAPPROVED, workerEntry(UNAPPROVED), manifest, { granted: ['data:write'] });
    await fx.load(
      JOBBER,
      `export default { name: '${JOBBER}', async register() {} };`,
      {
        // A job acts as the extension, so it needs `data:system` to run at all.
        permissions: ['data:system'],
        jobs: [
          {
            name: 'catalog',
            input: { type: 'object' },
            reads: [SEEN],
            writes: [SEEN],
            timeoutSeconds: 60,
          },
        ],
      },
      { files: { 'engine/jobs.js': JOBS_JS } },
    );
    invalidateActivationCache();
  }, 60_000);

  afterAll(async () => {
    invalidateActivationCache();
    await fx?.stop();
    if (!db) return;
    await sql`DELETE FROM zv_extension_registry WHERE name IN (${UNAPPROVED}, ${WORKER}, ${JOBBER})`.execute(
      db,
    );
    await asAuditOwner(db, sql`DELETE FROM zv_audit_log WHERE resource_id LIKE ${`cat%${STAMP}%`}`);
    await db.deleteFrom('zvd_column_permissions').where('collection_name', '=', SEEN).execute();
    await invalidateColumnPermCache(SEEN);
    await dropTestCollection(db, SEEN).catch(() => {});
    await dropTestCollection(db, HIDDEN).catch(() => {});
    await forgetRuleObjects(db, RES);
  });

  it('answers GET /api/data as the caller: no hidden collection, no hidden field', async () => {
    const r = await run(WORKER, 'catalog');
    expect(r.error).toBeUndefined();
    const names = r.ok!.collections.map((c) => c.name);
    expect(names).toContain(SEEN);
    expect(names).not.toContain(HIDDEN);
    const seen = r.ok!.collections.find((c) => c.name === SEEN)!;
    expect(seen.fields.map((f) => f.name)).toContain('title');
    expect(seen.fields.map((f) => f.name)).not.toContain('salary');
    // The route's own answer for the same person: the handler, not a copy of it.
    const direct = await engine.request('/api/data', { headers: { cookie: reader.cookie } });
    expect(direct.status).toBe(200);
    expect(r.ok).toEqual(await direct.json());
  });

  it('throws in an action that does not list "*" in reads', async () => {
    const r = await run(WORKER, 'catalogListed');
    expect(r.ok).toBeUndefined();
    expect(r.error).toContain('only an action whose manifest lists "*" in reads');
  });

  it('throws until an administrator consented to collections:any:read', async () => {
    const r = await run(UNAPPROVED, 'catalog');
    expect(r.ok).toBeUndefined();
    expect(r.error).toContain('collections:any:read');
  });

  it('throws on a route\'s host, even of an extension whose action lists "*"', async () => {
    const res = await app.request(`/ext/${WORKER}/route/catalog`, {
      headers: { cookie: reader.cookie },
    });
    expect(res.status).toBe(200);
    const r = (await res.json()) as Outcome;
    expect(r.ok).toBeUndefined();
    expect(r.error).toContain('only an action whose manifest lists "*" in reads');
  });

  it("throws in a job's own code, run by the job runner for a user who could read the catalog", async () => {
    const queue = jobQueueName(JOBBER, 'catalog');
    // Every tenant's rows: the owner the harness runs as may not bypass RLS (non-superuser CI job).
    const title = async () =>
      asEveryTenant(db, (trx) =>
        sql<{ title: string }>`SELECT title FROM ${sql.table(`zvd_${SEEN}`)}
          WHERE title LIKE ${'job|run|%'}`.execute(trx),
      ).then((r) => r.rows[0]?.title);
    for (let i = 0; i < 300; i++) {
      const n = await sql<{
        n: string;
      }>`SELECT count(*) AS n FROM pgboss.queue WHERE name = ${queue}`.execute(db);
      if (Number(n.rows[0]?.n) > 0) break;
      await Bun.sleep(100);
    }
    await jobQueue()!.send(
      queue,
      { tenantId: DEFAULT_TENANT_ID, enqueuedBy: reader.userId, input: { tag: 'run' } },
      { retryLimit: 0, expireInSeconds: 120 },
    );
    let got: string | undefined;
    for (let i = 0; i < 600 && !got; i++) {
      got = await title();
      if (!got) await Bun.sleep(100);
    }
    expect(got).toStartWith('job|run|error:');
    expect(got).toContain('only an action whose manifest lists "*"');
  }, 90_000);
});

describe("host.collections.catalog on a job's host", () => {
  // As `jobs.ts` builds a job's host: no `anyCollection`, whatever the io holds.
  const io = {
    catalog: async () => ({ status: 200, body: { collections: [] } }),
  } as unknown as Parameters<typeof hostCollections>[2];
  const job = hostCollections(
    'job "j"',
    { reads: new Set(['*']), writes: new Set() },
    io,
    async () => {},
  );

  it('throws, inline and as the job runner calls it', async () => {
    expect(HOST_CALLS).toContain('collections.catalog');
    await expect(job.catalog!()).rejects.toThrow('only an action whose manifest lists "*"');
    await expect(hostCall(job, 'collections.catalog', [])).rejects.toThrow(
      'only an action whose manifest lists "*"',
    );
  });
});
