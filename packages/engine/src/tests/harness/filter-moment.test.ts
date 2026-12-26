/**
 * Postgres keeps microseconds and the API answers milliseconds. The date and
 * time a client read finds its record in every comparison, on a system column
 * and on a declared one, and no record is on both sides of one.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import {
  asDefaultTenant,
  createGodSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const C = `moment_${String(Date.now()).slice(-7)}`;

d('a filter on a date and time', () => {
  let app: Hono;
  let db: Database;
  let god = '';

  const list = async (filter: unknown, status = 200) => {
    const res = await app.request(
      `/api/data/${C}?sort=n&order=asc&filter=${encodeURIComponent(JSON.stringify(filter))}`,
      { headers: { cookie: god } },
    );
    expect(res.status, JSON.stringify(filter)).toBe(status);
    const body = (await res.json()) as { records?: { n: number; at: string }[] };
    return body.records ?? [];
  };
  const found = async (filter: unknown) => (await list(filter)).map((r) => r.n);

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: C,
      fields: [
        { name: 'n', type: 'integer' },
        { name: 'at', type: 'datetime' },
      ],
    });
    await asDefaultTenant(
      db,
      sql`INSERT INTO ${sql.table(`zvd_${C}`)} (n, at, created_at) VALUES
        (1, '2026-03-01T10:00:00.122999Z', '2026-03-01T10:00:00.122999Z'),
        (2, '2026-03-01T10:00:00.123456Z', '2026-03-01T10:00:00.123456Z'),
        (3, '2026-03-01T10:00:00.124Z', '2026-03-01T10:00:00.124Z'),
        (4, NULL, '2027-01-01T00:00:00Z')`,
    );
  });

  afterAll(async () => {
    if (db) await dropTestCollection(db, C);
  });

  it.each(['at', 'created_at'])('compares %s as the API answers it', async (field) => {
    const v = '2026-03-01T10:00:00.123Z';
    const later = field === 'at' ? [3] : [3, 4];
    expect(await found({ [field]: v })).toEqual([2]);
    expect(await found({ [field]: { in: [v, '2026-03-01T10:00:00.124Z'] } })).toEqual([2, 3]);
    expect(await found({ [field]: { neq: v } })).toEqual([1, ...later]);
    expect(await found({ [field]: { not_in: [v] } })).toEqual([1, ...later]);
    expect(await found({ [field]: { lte: v } })).toEqual([1, 2]);
    expect(await found({ [field]: { gt: v } })).toEqual(later);
    expect(await found({ [field]: { lt: v } })).toEqual([1]);
    expect(await found({ [field]: { gte: v } })).toEqual([2, ...later]);
  });

  it('finds a record by what it was answered', async () => {
    const [record] = await list({ n: 2 });
    expect(await found({ at: record!.at })).toEqual([2]);
  });

  it('takes a value with more digits as the exact moment', async () => {
    expect(await found({ at: '2026-03-01T10:00:00.123456Z' })).toEqual([2]);
    expect(await found({ at: '2026-03-01T10:00:00.123400Z' })).toEqual([]);
    expect(await found({ at: { lte: '2026-03-01T10:00:00.123400Z' } })).toEqual([1]);
  });

  it('still refuses what is no date, and takes an empty list', async () => {
    await list({ at: 'soon' }, 400);
    await list({ at: { gt: 'soon' } }, 400);
    expect(await found({ at: { in: [] } })).toEqual([]);
  });
});
