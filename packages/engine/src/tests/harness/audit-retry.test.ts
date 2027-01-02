/**
 * An audit row that could not be written when its act settled is written by a
 * job, once, and says when the act was (`lib/audit-retry.ts`).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { auditLog, auditLogApart } from '../../lib/audit.js';
import { AUDIT_RETRY_QUEUE, startAuditRetryWorker } from '../../lib/audit-retry.js';
import { _setBossForTests } from '../../lib/data/ddl-queue.js';
import { jobQueue } from '../../lib/data/index.js';
import { asTenant, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const TENANT = crypto.randomUUID();

d('an audit row whose write failed (in-process)', () => {
  let db: Database;
  /** What the pool gives while the database does not answer. */
  const broken = new Proxy({} as Database, {
    get(_, key) {
      if (key === 'isTransaction') return false;
      throw new Error('connection refused');
    },
  });
  const event = (resourceId: string) =>
    ({
      type: 'extension.route.read',
      resourceType: 'collection',
      resourceId,
      metadata: { extension: 'x', ids: ['1'] },
      tenantId: TENANT,
    }) as const;
  const rowsOf = async (resourceId: string) =>
    (
      await asTenant(db, TENANT, (trx) =>
        sql<{ id: string; metadata: { ids: string[]; occurred_at: string } }>`
          SELECT id::text AS id, metadata FROM zv_audit_log
           WHERE tenant_id = ${TENANT}::uuid AND resource_id = ${resourceId}`.execute(trx),
      )
    ).rows;
  const state = async (id: string) =>
    (
      await sql<{ state: string }>`SELECT state::text AS state FROM pgboss.job
         WHERE name = ${AUDIT_RETRY_QUEUE} AND id = ${id}::uuid`.execute(db)
    ).rows[0]?.state;
  async function until<T>(probe: () => Promise<T>, done: (v: T) => boolean) {
    for (let i = 0; i < 60; i++) {
      const v = await probe();
      if (done(v)) return v;
      await Bun.sleep(250);
    }
    return probe();
  }

  beforeAll(async () => {
    ({ db } = await getTestApp());
    await sql`INSERT INTO zv_tenants (id, slug, name) VALUES
      (${TENANT}::uuid, ${`ar-${TENANT.slice(0, 8)}`}, 'audit retry')`.execute(db);
    startAuditRetryWorker();
  });

  afterAll(async () => {
    if (!db) return;
    await sql`DELETE FROM zv_tenants WHERE id = ${TENANT}::uuid`.execute(db);
  });

  it('is written by a job, dated by its act, and once however often the job runs', async () => {
    const before = Date.now();
    await auditLog(broken, event('late'));
    const rows = await until(
      () => rowsOf('late'),
      (r) => r.length > 0,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata.ids).toEqual(['1']);
    const at = Date.parse(rows[0]!.metadata.occurred_at);
    expect(at).toBeGreaterThanOrEqual(before);

    // As if the engine stopped between the write and the job's completion.
    const { id } = rows[0]!;
    await until(
      () => state(id),
      (s) => s === 'completed',
    );
    await sql`UPDATE pgboss.job SET state = 'retry', start_after = now(), completed_on = NULL
               WHERE name = ${AUDIT_RETRY_QUEUE} AND id = ${id}::uuid`.execute(db);
    expect(
      await until(
        () => state(id),
        (s) => s === 'completed',
      ),
    ).toBe('completed');
    expect(await rowsOf('late')).toHaveLength(1);
  }, 40_000);

  it("is written by a job when it is the whole instance's", async () => {
    const resourceId = `instance-${TENANT}`;
    await auditLog(broken, { type: 'settings.changed', resourceId, tenantId: null });
    await auditLog(broken, { type: 'settings.changed', resourceId });
    const rows = await until(
      async () =>
        (
          await sql<{ tenant_id: string | null }>`
            SELECT tenant_id FROM zv_audit_log WHERE resource_id = ${resourceId}`.execute(db)
        ).rows,
      (r) => r.length > 1,
    );
    expect(rows).toEqual([{ tenant_id: null }, { tenant_id: null }]);
  }, 40_000);

  it("is not queued when it fails inside the act's own transaction, which goes with it", async () => {
    const real = console.error;
    const said: string[] = [];
    console.error = (...a: unknown[]) => void said.push(a.join(' '));
    try {
      await db
        .transaction()
        .execute(async (trx) => {
          await sql`SELECT 1/0`.execute(trx).catch(() => {});
          await auditLog(trx as unknown as Database, event('rolled-back'));
          throw new Error('rolled back');
        })
        .catch(() => {});
    } finally {
      console.error = real;
    }
    expect(said).toHaveLength(1);
    expect(said[0]).not.toContain('queue');
  });

  it('goes to the log whole when the queue does not take it either', async () => {
    const boss = jobQueue();
    const said: string[] = [];
    const real = console.error;
    console.error = (...a: unknown[]) => void said.push(a.join(' '));
    _setBossForTests(null);
    try {
      await auditLog(broken, event('lost'));
    } finally {
      _setBossForTests(boss);
      console.error = real;
    }
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('"resourceId":"lost"');
  });
});
