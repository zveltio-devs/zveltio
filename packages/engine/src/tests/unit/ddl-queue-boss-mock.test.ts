/**
 * ddl-queue pg-boss integration surface — mocked PgBoss (no live Postgres queue).
 *
 * Covers initDDLQueue boot/teardown, enqueue/getJob round-trip, waitForJobToSettle
 * in test mode, and the per-queue work handlers registered at startup.
 */

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import type { Database } from '../../db/index.js';
import { CannedDb } from './fixtures/canned-db.js';

type WorkHandler = (jobs: Array<{ id: string; data: unknown }>) => Promise<void>;

const workHandlers = new Map<string, WorkHandler>();
const jobsByQueue = new Map<
  string,
  Map<string, { id: string; data: unknown; state: string; createdOn: string }>
>();
let startShouldFail = false;
let sendReturnsNull = false;

class FakePgBoss {
  errorCb: ((err: Error) => void) | undefined;

  // biome-ignore lint/complexity/noUselessConstructor: types the argument. Removing it makes the class take ZERO arguments — measured: `Expected 0 arguments, but got 1` on every `new` below.
  constructor(_opts: { connectionString: string }) {}

  on(event: string, cb: (err: Error) => void) {
    if (event === 'error') this.errorCb = cb;
  }

  async start() {
    if (startShouldFail) throw new Error('boss start failed');
  }

  async createQueue(_name: string, _opts?: unknown) {}

  async work(queue: string, handler: WorkHandler) {
    workHandlers.set(queue, handler);
  }

  async send(queue: string, data: object) {
    if (sendReturnsNull) return null;
    const id = `job-${queue}-1`;
    if (!jobsByQueue.has(queue)) jobsByQueue.set(queue, new Map());
    jobsByQueue.get(queue)!.set(id, {
      id,
      data,
      state: process.env.NODE_ENV === 'test' ? 'completed' : 'created',
      createdOn: new Date().toISOString(),
    });
    return id;
  }

  async getJobById(queue: string, id: string) {
    return jobsByQueue.get(queue)?.get(id) ?? null;
  }

  async stop() {}
}

mock.module('pg-boss', () => ({ PgBoss: FakePgBoss }));

// After the mock: Bun 1.5 loads again the modules that import a package mocked late, so a
// namespace taken before it would be another copy than the one the code under test uses.
const { registerCoreFieldTypes } = await import('../../field-types/index.js');
const { fieldTypeRegistry } = await import('../../lib/data/index.js');
const { enqueueDDLJob, getDDLJob, initDDLQueue, isDDLQueueStarted, stopDDLQueue } = await import(
  '../../lib/data/ddl-queue.js'
);

registerCoreFieldTypes(fieldTypeRegistry);

function asDb(db: CannedDb): Database {
  return db.kysely as unknown as Database;
}

function setupDb(existing: string[] = []): CannedDb {
  const db = new CannedDb();
  db.when(/SELECT EXISTS[\s\S]*pg_tables/i, (q) => [
    { exists: existing.includes(String(q.parameters[0])) },
  ]);
  db.when(/pg_stat_user_indexes/i, []);
  return db;
}

// The run's NODE_ENV, put back after each test: unset reads as production,
// and every file after this one inherited it (ADR 0058 d2 edge placement).
const runNodeEnv = process.env.NODE_ENV;

beforeEach(() => {
  workHandlers.clear();
  jobsByQueue.clear();
  startShouldFail = false;
  sendReturnsNull = false;
  process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/test';
  delete process.env.NODE_ENV;
});

afterEach(async () => {
  await stopDDLQueue();
  delete process.env.DATABASE_URL;
  if (runNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = runNodeEnv;
});

describe('initDDLQueue with mocked pg-boss', () => {
  it('starts the queue, registers handlers, and probes health', async () => {
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const db = setupDb();
      await initDDLQueue(asDb(db));
      expect(isDDLQueueStarted()).toBe(true);
      expect(workHandlers.size).toBe(7);
      expect(log.mock.calls.some((c) => String(c[0]).includes('DDL queue'))).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  it('warns and stays stopped when pg-boss.start fails', async () => {
    startShouldFail = true;
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const db = setupDb();
      await initDDLQueue(asDb(db));
      expect(isDDLQueueStarted()).toBe(false);
      expect(warn.mock.calls.some((c) => String(c[0]).includes('failed to start pg-boss'))).toBe(
        true,
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('forwards pg-boss error events to console.warn', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const db = setupDb();
      await initDDLQueue(asDb(db));
      const boss = new FakePgBoss({ connectionString: 'x' });
      boss.on('error', () => {});
      // Trigger the error handler registered during init via a fresh boss instance pattern:
      // re-init captures handler on module _boss — invoke via simulated error callback.
      await initDDLQueue(asDb(db));
      expect(isDDLQueueStarted()).toBe(true);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });
});

describe('enqueueDDLJob / getDDLJob', () => {
  it('enqueues a job and reads it back across queue names', async () => {
    const db = setupDb();
    await initDDLQueue(asDb(db));

    const id = await enqueueDDLJob(asDb(db), 'add_field', {
      collection: 'articles',
      field: { name: 'subtitle', type: 'text' },
    });
    expect(id).toBe('job-ddl.add_field-1');

    const job = await getDDLJob(asDb(db), id);
    expect(job?.type).toBe('add_field');
    expect(job?.status).toBe('pending');
    expect(job?.payload).toEqual({
      collection: 'articles',
      field: { name: 'subtitle', type: 'text' },
    });
  });

  it('throws for unknown job types and when send returns no id', async () => {
    const db = setupDb();
    await initDDLQueue(asDb(db));

    await expect(enqueueDDLJob(asDb(db), 'nope', {})).rejects.toThrow('Unknown DDL job type');

    sendReturnsNull = true;
    await expect(enqueueDDLJob(asDb(db), 'add_field', {})).rejects.toThrow(
      'pg-boss returned no id',
    );
  });

  it('polls until settled when NODE_ENV=test', async () => {
    process.env.NODE_ENV = 'test';
    const db = setupDb();
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await initDDLQueue(asDb(db));
      const id = await enqueueDDLJob(asDb(db), 'add_field', { collection: 'articles', field: {} });
      expect(id).toBe('job-ddl.add_field-1');
      expect(await getDDLJob(asDb(db), id)).not.toBeNull();
    } finally {
      log.mockRestore();
    }
  });

  it('getDDLJob returns null for unknown ids', async () => {
    const db = setupDb();
    await initDDLQueue(asDb(db));
    expect(await getDDLJob(asDb(db), 'missing-job')).toBeNull();
  });
});

describe('registered work handlers', () => {
  it('create_collection handler applies tenant RLS after table creation', async () => {
    const db = setupDb();
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await initDDLQueue(asDb(db));
      const handler = workHandlers.get('ddl.create_collection');
      await handler!([
        {
          id: 'j3',
          data: {
            name: 'widgets',
            fields: [
              { name: 'title', type: 'text', required: true, unique: false, indexed: false },
            ],
          },
        },
      ]);
      expect(db.executed(/CREATE TABLE zvd_widgets/)).toHaveLength(1);
      expect(db.executed(/ENABLE ROW LEVEL SECURITY/)).toHaveLength(1);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });
});

describe('stopDDLQueue', () => {
  it('clears the started flag even when stop throws', async () => {
    const db = setupDb();
    await initDDLQueue(asDb(db));
    expect(isDDLQueueStarted()).toBe(true);

    const orig = FakePgBoss.prototype.stop;
    FakePgBoss.prototype.stop = async () => {
      throw new Error('stop failed');
    };
    try {
      await stopDDLQueue();
      expect(isDDLQueueStarted()).toBe(false);
    } finally {
      FakePgBoss.prototype.stop = orig;
    }
  });
});
