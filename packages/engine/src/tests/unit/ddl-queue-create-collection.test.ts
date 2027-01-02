/**
 * ddl-queue create_collection / drop_collection handlers (ddl-queue.ts).
 */

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import type { Database } from '../../db/index.js';
import { CannedDb } from './fixtures/canned-db.js';

type WorkHandler = (jobs: Array<{ id: string; data: unknown }>) => Promise<void>;

const workHandlers = new Map<string, WorkHandler>();

class FakePgBoss {
  // biome-ignore lint/complexity/noUselessConstructor: types the argument. Removing it makes the class take ZERO arguments — measured: `Expected 0 arguments, but got 1` on every `new` below.
  constructor(_opts: { connectionString: string }) {}
  on() {}
  async start() {}
  async createQueue() {}
  async work(queue: string, handler: WorkHandler) {
    workHandlers.set(queue, handler);
  }
  async send() {
    return 'job-1';
  }
  async getJobById() {
    return { state: 'completed' };
  }
  async stop() {}
}

mock.module('pg-boss', () => ({ PgBoss: FakePgBoss }));

// After the mock: Bun 1.5 loads again the modules that import a package mocked late, so a
// namespace taken before it would be another copy than the one the code under test uses.
const dataModule = await import('../../lib/data/index.js');
const { initDDLQueue, stopDDLQueue } = await import('../../lib/data/ddl-queue.js');

function asDb(db: CannedDb): Database {
  return db.kysely as unknown as Database;
}

beforeEach(() => {
  workHandlers.clear();
  process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/test';
});

afterEach(async () => {
  await stopDDLQueue();
  delete process.env.DATABASE_URL;
});

describe('ddl-queue collection handlers', () => {
  it('create_collection handler delegates to DDLManager.createCollection', async () => {
    // Tenant RLS is inside `createCollection` now (harness:
    // collection-create-rls-fail-closed.test.ts), so the job only delegates.
    const createSpy = spyOn(dataModule.DDLManager, 'createCollection').mockResolvedValue(undefined);
    try {
      const db = new CannedDb();
      await initDDLQueue(asDb(db));
      const handler = workHandlers.get('ddl.create_collection');
      await handler!([
        {
          id: 'j-create',
          data: {
            name: 'catalog',
            fields: [
              { name: 'title', type: 'text', required: true, unique: false, indexed: false },
            ],
          },
        },
      ]);
      expect(createSpy).toHaveBeenCalled();
    } finally {
      createSpy.mockRestore();
    }
  });

  it('drop_collection handler delegates to DDLManager.dropInTransaction', async () => {
    const dropSpy = spyOn(dataModule.DDLManager, 'dropInTransaction').mockResolvedValue([]);
    try {
      const db = new CannedDb();
      await initDDLQueue(asDb(db));
      const handler = workHandlers.get('ddl.drop_collection');
      await handler!([{ id: 'j-drop', data: { name: 'catalog', force: true } }]);
      expect(dropSpy).toHaveBeenCalledWith(expect.anything(), 'catalog', { force: true });
    } finally {
      dropSpy.mockRestore();
    }
  });
});
