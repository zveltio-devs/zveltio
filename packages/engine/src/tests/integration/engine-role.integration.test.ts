/**
 * ZVELTIO_ROLE (DR-22): an `api` process and a `worker` process on one database.
 *
 * The api enqueues and answers; alone, it leaves a schema job queued. The worker
 * consumes the same queues (a schema job, then a flow triggered by a data write)
 * and answers the health probes only.
 *
 * Requires TEST_DATABASE_URL pointed at a superuser role — the CI integration
 * Postgres. Spawns two throwaway engines on ephemeral ports.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { SQL } from 'bun';
import { sql } from 'kysely';
import { createDb, type Database } from '../../db/index.js';
import { spawnEngine, type SpawnedEngine } from '../fixtures/fault-injection.js';

const TEST_DB_URL = process.env.TEST_DATABASE_URL;
const d = TEST_DB_URL ? describe : describe.skip;
// A database of its own: on CI another engine (role `all`) works the shared
// test database's queues, and would complete the job the api leaves queued.
const SCRATCH = `zv_role_${Date.now()}`;
// Two engines beside the one CI shares, on one Postgres of 100 connections: with ten
// each, this file held 48 and the server refused some ("too many clients already").
const POOL = '4';
const withDatabase = (url: string, name: string): string => {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
};
const DB_URL = TEST_DB_URL ? withDatabase(TEST_DB_URL, SCRATCH) : undefined;
const ENGINE_ROOT = join(import.meta.dir, '..', '..', '..');
const API_PORT = 3210;
const WORKER_PORT = 3211;
const COLL = `role_probe_${Date.now()}`;

let db: Database;
let admin: SQL | null = null;
// The non-superuser lane may not create a database; there the test has nothing to run on.
let usable = false;
let api: SpawnedEngine | null = null;
let worker: Bun.Subprocess | null = null;

async function until<T>(what: string, fn: () => Promise<T | null | false>, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await Bun.sleep(500);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const jobState = async (id: string) => {
  const r = await sql<{ state: string }>`
    SELECT state::text AS state FROM pgboss.job WHERE id = ${id}::uuid`.execute(db);
  return r.rows[0]?.state;
};

d('ZVELTIO_ROLE — api + worker on one database', () => {
  beforeAll(async () => {
    admin = new SQL({ url: withDatabase(TEST_DB_URL!, 'postgres'), max: 1 });
    try {
      await admin.unsafe(`CREATE DATABASE "${SCRATCH}"`);
      usable = true;
    } catch {
      return;
    }
    db = createDb(DB_URL!);
    api = await spawnEngine({
      port: API_PORT,
      dbUrl: DB_URL!,
      // Not NODE_ENV=test: there enqueueDDLJob waits for the job to settle.
      extraEnv: {
        ZVELTIO_ROLE: 'api',
        ZVELTIO_REGISTRATION_ENABLED: '1',
        NODE_ENV: 'development',
        DB_POOL_MAX: POOL,
      },
    });
  }, 120_000);

  afterAll(async () => {
    if (!usable) return void (await admin?.end().catch(() => {}));
    api?.stop();
    worker?.kill();
    await (db as { destroy?: () => Promise<void> }).destroy?.();
    await worker?.exited;
    await admin?.unsafe(`DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`).catch(() => {});
    await admin?.end().catch(() => {});
  });

  it('the api reports its role', async () => {
    if (!usable) return;
    const body = (await (await fetch(`${api!.baseUrl}/health`)).json()) as { role: string };
    expect(body.role).toBe('api');
  });

  let jobId = '';
  it('an api alone leaves the schema job queued', async () => {
    if (!usable) return;
    const res = await api!.request('/api/collections', {
      method: 'POST',
      headers: { Cookie: api!.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: COLL,
        display_name: COLL,
        fields: [{ name: 'n', type: 'number' }],
      }),
    });
    expect(res.status).toBe(202);
    jobId = ((await res.json()) as { job_id: string }).job_id;
    await Bun.sleep(5000); // several polling intervals
    expect(await jobState(jobId)).toBe('created');
  }, 30_000);

  it('a worker answers probes only, and completes the job', async () => {
    if (!usable) return;
    worker = Bun.spawn(['bun', 'src/index.ts'], {
      cwd: ENGINE_ROOT,
      env: {
        ...process.env,
        DATABASE_URL: DB_URL!,
        BETTER_AUTH_SECRET: 'ci-test-secret-minimum-32-characters-long',
        BETTER_AUTH_URL: `http://127.0.0.1:${WORKER_PORT}`,
        FIELD_ENCRYPTION_KEY: '0'.repeat(64),
        PORT: String(WORKER_PORT),
        HOST: '127.0.0.1',
        NODE_ENV: 'development',
        ZVELTIO_ROLE: 'worker',
        DB_POOL_MAX: POOL,
      },
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const base = `http://127.0.0.1:${WORKER_PORT}`;
    await until('worker readiness', async () => {
      try {
        return (await fetch(`${base}/api/health/ready`)).ok;
      } catch {
        return false;
      }
    });
    expect(((await (await fetch(`${base}/health`)).json()) as { role: string }).role).toBe(
      'worker',
    );
    // No API surface on a worker.
    expect((await fetch(`${base}/api/collections`)).status).toBe(404);

    await until('create_collection job', async () => (await jobState(jobId)) === 'completed');
    const t = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = ${`zvd_${COLL}`}`.execute(db);
    expect(t.rows[0]!.n).toBe(1);
  }, 150_000);

  it('a flow triggered by a write on the api runs on the worker', async () => {
    if (!usable) return;
    await sql`
      INSERT INTO zv_flows (name, trigger_type, trigger_config, is_active)
      VALUES (${`probe-${COLL}`}, 'on_create', ${JSON.stringify({ collection: COLL })}::jsonb, true)`.execute(
      db,
    );
    const res = await api!.request(`/api/data/${COLL}`, {
      method: 'POST',
      headers: { Cookie: api!.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ n: 1 }),
    });
    expect(res.status).toBe(201);
    await until(
      'flow run',
      async () => {
        const r = await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM zv_flow_runs r JOIN zv_flows f ON f.id = r.flow_id
         WHERE f.name = ${`probe-${COLL}`} AND r.status = 'success'`.execute(db);
        return r.rows[0]!.n > 0;
      },
      30_000,
    );
    await sql`DELETE FROM zv_flow_runs WHERE flow_id IN (SELECT id FROM zv_flows WHERE name = ${`probe-${COLL}`})`.execute(
      db,
    );
    await sql`DELETE FROM zv_flows WHERE name = ${`probe-${COLL}`}`.execute(db);
  }, 60_000);
});
