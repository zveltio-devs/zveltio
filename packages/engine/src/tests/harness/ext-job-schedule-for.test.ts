/**
 * ADR 0093: a scheduled job's `scheduleFor`.
 *
 * Each occurrence enqueues the job once per person who created rows of the
 * named collection in a tenant and may still act there, with that person as its
 * author. A run reaches only its person's rows of that collection, though the
 * people here are administrators, whom no row rule binds. Whoever is barred or
 * out of the tenant gets no run, also when that happens after the tick.
 *
 * The occurrence is queued by hand, as pg-boss queues it from the cron row.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { sql } from 'kysely';
import { PgBoss } from 'pg-boss';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { jobQueueName, SCHEDULE_QUEUE } from '../../lib/extensions/jobs.js';
import {
  asAuditOwner,
  asEveryTenant,
  asTenant,
  createKeyCreator,
  dropTestCollection,
  forgetInstalled,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';
import { type WorkerFixtures, workerFixtures } from '../../testing/worker-fixture.js';

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = Date.now();
const ACCOUNTS = `sf_acc_${STAMP}`;
const SEEN = `sf_seen_${STAMP}`;
const EXT = `sf-ext-${STAMP}`;
const T1 = crypto.randomUUID();
const T2 = crypto.randomUUID();
const QUEUE = jobQueueName(EXT, 'sync');

d('jobs[].scheduleFor runs the job once per person it serves (ADR 0093)', () => {
  let db: Database;
  let boss: PgBoss | undefined;
  let fx: WorkerFixtures;
  let ann: string;
  let bob: string;
  let barred: string;
  let removed: string;
  let elsewhere: string;

  const account = (tenant: string, by: string | null, label: string) =>
    asTenant(db, tenant, (trx) =>
      sql`INSERT INTO ${sql.table(`zvd_${ACCOUNTS}`)} (tenant_id, created_by, label)
          VALUES (${tenant}::uuid, ${by}, ${label})`.execute(trx),
    );
  const queued = async () =>
    (
      await sql<{ tenant: string; by: string; author: string | null; state: string }>`
        SELECT data->>'tenantId' AS tenant, data->>'enqueuedBy' AS by,
               data->>'author' AS author, state::text AS state
          FROM pgboss.job WHERE name = ${QUEUE}
      `.execute(db)
    ).rows;
  const settled = (jobs: { state: string }[], n: number) =>
    jobs.length >= n && jobs.every((j) => j.state === 'completed' || j.state === 'failed');
  const seen = () =>
    asEveryTenant(
      db,
      async (trx) =>
        (
          await sql<{ tenant_id: string; created_by: string | null; label: string }>`
            SELECT tenant_id::text, created_by, label FROM ${sql.table(`zvd_${SEEN}`)}
          `.execute(trx)
        ).rows,
    );
  const audits = async (author: string) =>
    (
      await asAuditOwner(db, (trx) =>
        sql<{ entry: string }>`
          SELECT to_jsonb(a)::text AS entry FROM zv_audit_log a
           WHERE to_jsonb(a)::text LIKE ${`%${EXT}%`} AND to_jsonb(a)::text LIKE ${`%${author}%`}
        `.execute(trx),
      )
    ).rows.map((r) => r.entry);
  async function until<T>(probe: () => Promise<T>, done: (v: T) => boolean, ms = 30_000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await probe();
      if (done(v)) return v;
      await Bun.sleep(250);
    }
    return probe();
  }

  beforeAll(async () => {
    ({ db } = await getTestApp());
    fx = workerFixtures(db, new Hono());
    const field = (name: string) => ({
      name,
      type: 'text',
      required: false,
      unique: false,
      indexed: false,
    });
    for (const name of [ACCOUNTS, SEEN]) {
      await DDLManager.createCollection(db, { name, fields: [field('label')] } as never, {
        extension: EXT,
        defaultGrants: true,
      });
    }
    for (const id of [T1, T2]) {
      await sql`INSERT INTO zv_tenants (id, slug, name, status)
                VALUES (${id}::uuid, ${`sf-${id.slice(0, 8)}`}, ${id}, 'active')`.execute(db);
    }
    ann = await createKeyCreator(db, [T1]);
    bob = await createKeyCreator(db, [T1]);
    barred = await createKeyCreator(db, [T1]);
    removed = await createKeyCreator(db, [T1]);
    elsewhere = await createKeyCreator(db, [T2]);
    await sql`UPDATE "user" SET banned = true WHERE id = ${barred}`.execute(db);
    await sql`DELETE FROM zv_tenant_users WHERE user_id = ${removed}`.execute(db);

    await account(T1, ann, 'ann 1');
    await account(T1, ann, 'ann 2');
    await account(T1, bob, 'bob');
    await account(T1, null, 'nobody');
    await account(T1, barred, 'barred');
    await account(T1, removed, 'removed');
    await account(T2, elsewhere, 'elsewhere');

    // Each run notes what the list gives it, asking for everyone's by filter too,
    // and tries every row of the tenant by id.
    const all = await asEveryTenant(
      db,
      async (trx) =>
        (
          await sql<{ id: string }>`SELECT id::text FROM ${sql.table(`zvd_${ACCOUNTS}`)}`.execute(
            trx,
          )
        ).rows,
    );
    await fx.load(
      EXT,
      `export default { name: '${EXT}', async register() {} };`,
      {
        permissions: ['data:system'],
        collections: [ACCOUNTS, SEEN],
        jobs: [
          {
            name: 'sync',
            input: { type: 'object', additionalProperties: false },
            reads: [ACCOUNTS],
            writes: [ACCOUNTS, SEEN],
            retry: { limit: 0 },
            schedule: '0 0 29 2 *',
            scheduleFor: ACCOUNTS,
          },
        ],
      },
      {
        files: {
          'engine/jobs.js': `const ids = ${JSON.stringify(all.map((r) => r.id))};
export default {
  sync: async (_input, host) => {
    const c = host.collections;
    const note = (label) => c.insert('${SEEN}', { label });
    const mine = (await c.list('${ACCOUNTS}', { limit: 50 })).records;
    for (const r of mine) await note('list ' + r.label);
    const asked = await c.list('${ACCOUNTS}', { filter: JSON.stringify({ created_by: 'x' }) });
    await note('asked ' + asked.records.length);
    for (const id of ids) {
      const r = await c.read('${ACCOUNTS}', id);
      if (r) await note('read ' + r.label);
      if (r) continue;
      for (const op of ['update', 'delete']) {
        const refused = await c[op]('${ACCOUNTS}', id, { label: 'taken' }).then(() => false, () => true);
        if (!refused) await note(op + ' of a row not its own');
      }
    }
  },
};
`,
        },
      },
    );
    boss = new PgBoss({ connectionString: process.env.DATABASE_URL!, schedule: false });
    boss.on('error', () => {});
    await boss.start();
  }, 60_000);

  afterAll(async () => {
    await fx?.stop();
    await boss?.stop({ graceful: false }).catch(() => {});
    if (!db) return;
    await sql`DELETE FROM pgboss.schedule WHERE name = ${SCHEDULE_QUEUE} AND key LIKE ${`%${EXT}%`}`
      .execute(db)
      .catch(() => {});
    await sql`DELETE FROM pgboss.job WHERE name = ${QUEUE}`.execute(db).catch(() => {});
    await asAuditOwner(db, (trx) =>
      sql`DELETE FROM zv_audit_log WHERE resource_id LIKE ${`${EXT}%`}`.execute(trx),
    );
    await forgetInstalled(db, EXT);
    await dropTestCollection(db, SEEN);
    await dropTestCollection(db, ACCOUNTS);
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id IN (${T1}::uuid, ${T2}::uuid)`.execute(
      db,
    );
    await sql`DELETE FROM zv_tenants WHERE id IN (${T1}::uuid, ${T2}::uuid)`.execute(db);
    await sql`DELETE FROM "user" WHERE id IN (${ann}, ${bob}, ${barred}, ${removed}, ${elsewhere})`.execute(
      db,
    );
  });

  it('enqueues one run per person who may act there, and each sees only its own rows', async () => {
    await boss!.send(SCHEDULE_QUEUE, { extName: EXT, job: 'sync' });
    const jobs = await until(queued, (j) => settled(j, 3));
    const by = `ext:${EXT}:schedule`;
    const run = (tenant: string, author: string) => ({ tenant, by, author, state: 'completed' });
    const order = (a: { author: string | null }, b: { author: string | null }) =>
      String(a.author).localeCompare(String(b.author));
    // Nobody's row, the barred account's and the removed member's enqueue nothing.
    expect(jobs.sort(order)).toEqual([run(T1, ann), run(T1, bob), run(T2, elsewhere)].sort(order));

    const of = (rows: Awaited<ReturnType<typeof seen>>, who: string | null) =>
      rows.filter((r) => r.created_by === who).map((r) => `${r.tenant_id} ${r.label}`);
    const rows = await until(seen, (r) => r.length >= 11);
    expect(of(rows, ann).sort()).toEqual(
      ['asked 2', 'list ann 1', 'list ann 2', 'read ann 1', 'read ann 2'].map((l) => `${T1} ${l}`),
    );
    expect(of(rows, bob).sort()).toEqual(
      ['asked 1', 'list bob', 'read bob'].map((l) => `${T1} ${l}`),
    );
    expect(of(rows, elsewhere).sort()).toEqual(
      ['asked 1', 'list elsewhere', 'read elsewhere'].map((l) => `${T2} ${l}`),
    );
    expect(rows).toHaveLength(11);
    // The run's audit row names the person.
    expect(
      (
        await until(
          () => audits(ann),
          (a) => a.length > 0,
        )
      ).length,
    ).toBeGreaterThan(0);
  }, 60_000);

  it('does not run for a person barred or removed after the tick', async () => {
    const before = (await seen()).length;
    for (const author of [barred, removed]) {
      await boss!.send(QUEUE, {
        tenantId: T1,
        enqueuedBy: `ext:${EXT}:schedule`,
        author,
        servesOwn: ACCOUNTS,
        input: {},
      });
    }
    await until(queued, (j) => settled(j, 5));
    for (const author of [barred, removed]) {
      const entries = await until(
        () => audits(author),
        (a) => a.length > 0,
      );
      expect(entries.join()).toContain('may no longer act in tenant');
    }
    expect(await seen()).toHaveLength(before);
  }, 60_000);
});
