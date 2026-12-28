/**
 * DR-41: request-log rows reach the database together, one INSERT per flush,
 * not one pool connection per request.
 */

import { describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import { requestLogMiddleware } from '../../middleware/request-log.js';
import { CannedDb } from './fixtures/canned-db.js';

/** Sends `paths`, waits for `flushes` INSERTs and returns the statements sent. */
async function inserted(db: CannedDb, paths: string[], flushes = 1) {
  const app = new Hono();
  app.use('*', requestLogMiddleware(db.kysely as unknown as Database));
  app.get('*', (c) => c.json({ ok: true }));
  await Promise.all(paths.map((p) => app.request(p)));
  const inserts = () => db.executed(/INSERT INTO zv_request_logs/);
  for (let i = 0; i < 40 && inserts().length < flushes; i++) await Bun.sleep(25);
  return inserts().map((q) => ({ sql: q.sql, rows: JSON.parse(q.parameters[0] as string) }));
}

describe('request log batching', () => {
  it('writes fifty requests in one INSERT, and two in the same text', async () => {
    const db = new CannedDb();
    const [fifty] = await inserted(db, Array(50).fill('/api/x'));
    expect(fifty!.rows.length).toBe(50);

    const [, two, ...more] = await inserted(db, ['/api/x', '/api/y'], 2);
    expect(two!.rows.length).toBe(2);
    expect(two!.sql).toBe(fifty!.sql);
    expect(more).toEqual([]);
  });

  it('a NUL in the path cannot reach the INSERT, which it would reject whole', async () => {
    const [insert] = await inserted(new CannedDb(), ['/api/a%00b']);
    expect(insert!.rows[0].path).toBe('/api/a\uFFFDb');
  });
});
