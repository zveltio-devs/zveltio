/**
 * `zveltio adopt data` against the engine itself: its rows and their key map go in
 * one request, and a run that stopped is finished by the next one, nothing copied twice.
 */

import { Database as Sqlite } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { join } from 'node:path';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import {
  createGodSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

// By path, not by import: the command line is another package, outside this one's rootDir.
const CLI = join(import.meta.dir, '../../../../cli/src/commands/adopt-data.ts');
interface Reply {
  status: number;
  text: string;
  json: { records?: Record<string, unknown>[]; pagination?: { total: number } };
}
type Call = (method: string, path: string, body?: unknown) => Promise<Reply>;
interface Adopt {
  runAdoptData(o: Record<string, unknown>): Promise<Record<string, unknown>[]>;
  sqliteSource(db: Sqlite): unknown;
  loadKeyMap(call: Call, collection: string): Promise<{ has(key: string): boolean }>;
}

const d = harnessAvailable() ? describe : describe.skip;
const PEOPLE = `adopt_p_${Date.now()}`;

d('adopt data, on the engine', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';
  let adopt: Adopt;
  const made: string[] = [];
  const src = new Sqlite(':memory:', { safeIntegers: true });

  const call: Call = async (method, path, body) => {
    const res = await app.request(path, {
      method,
      headers: { cookie, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, json: JSON.parse(text), text };
  };
  const people = async () =>
    (await call('GET', `/api/data/${PEOPLE}?limit=500&sort=name&order=asc`)).json.records as {
      id: string;
      name: string;
      boss: string | null;
    }[];
  const go = (by: Call, sync = false) =>
    adopt.runAdoptData({
      sync,
      call: by,
      src: adopt.sqliteSource(src),
      jobs: [
        {
          table: {
            name: PEOPLE,
            columns: [
              {
                name: 'id',
                sourceType: 'INTEGER',
                mapped: {},
                nullable: false,
                generated: false,
              },
            ],
            pk: ['id'],
            uniques: [],
            fks: [],
          },
          cols: [
            { name: 'name', ftype: 'text', sourceType: 'TEXT', required: true },
            {
              name: 'boss',
              ftype: 'm2o',
              sourceType: 'INTEGER',
              required: false,
              ref: { target: PEOPLE, refCol: 'id' },
            },
          ],
        },
      ],
      batch: 200,
      log: () => {},
    });

  beforeAll(async () => {
    adopt = (await import(CLI)) as Adopt;
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    const make = async (name: string, fields: unknown[], indexes?: unknown[]) => {
      if (await DDLManager.getCollection(db, name)) return;
      await DDLManager.createCollection(db, { name, fields, indexes } as never);
      made.push(name);
    };
    const text = (name: string, required = false) => ({ name, type: 'text', required });
    await make(
      'byod_key_map',
      [
        text('collection', true),
        text('source_key', true),
        { name: 'record_id', type: 'uuid', required: true },
        text('bucket'),
        text('row_hash'),
      ],
      [{ fields: ['collection', 'source_key'], unique: true }],
    );
    await make('byod_bucket_hash', [text('collection'), text('bucket'), text('hash')]);
    await make(PEOPLE, [
      text('name', true),
      { name: 'boss', type: 'm2o', options: { related_collection: PEOPLE } },
    ]);
    src.run(`CREATE TABLE ${PEOPLE} (id INTEGER PRIMARY KEY, name TEXT, boss INTEGER)`);
    const add = src.query(`INSERT INTO ${PEOPLE} VALUES (?, ?, ?)`);
    for (let i = 1; i <= 620; i++)
      add.run(i, `n${String(i).padStart(4, '0')}`, i > 1 ? i - 1 : null);
  }, 60_000);

  afterAll(async () => {
    src.close();
    if (!db) return;
    for (const name of made.reverse()) await dropTestCollection(db, name).catch(() => {});
  });

  it('a lost answer, then a stop before the references: the next run finishes both', async () => {
    // The second batch is written, and its answer never arrives.
    let batches = 0;
    const lost: Call = async (m, p, b) => {
      const r = await call(m, p, b);
      if (m === 'POST' && p === '/api/data' && ++batches === 2) throw new Error('connection lost');
      return r;
    };
    expect((await go(lost))[0]!.failed).toBe(true);
    const keys = await adopt.loadKeyMap(call, PEOPLE);
    expect([keys.has('400'), keys.has('401')]).toEqual([true, false]);

    const before: Call = async (m, p, b) => {
      if (m === 'PATCH' && p === `/api/data/${PEOPLE}/bulk`) throw new Error('connection lost');
      return call(m, p, b);
    };
    await expect(go(before)).rejects.toThrow('connection lost');

    const [rep] = await go(call);
    expect(rep).toMatchObject({ copied: 0, skipped: 620, failed: false, refused: [] });
    const rows = [...(await people())];
    expect(rows.length).toBe(500);
    const total = await call('GET', `/api/data/${PEOPLE}?limit=1`);
    expect(total.json.pagination?.total).toBe(620);
    for (const [i, r] of rows.entries()) expect(r.boss).toBe(i === 0 ? null : rows[i - 1]!.id);

    // Two syncs: what the stops left open is closed once, then nothing is written.
    expect((await go(call, true))[0]).toMatchObject({ copied: 0, deleted: 0, failed: false });
    const writes: string[] = [];
    const watched: Call = async (m, p, b) => {
      if (m !== 'GET') writes.push(`${m} ${p}`);
      return call(m, p, b);
    };
    expect((await go(watched, true))[0]).toMatchObject({ changedBuckets: 0 });
    expect(writes).toEqual([]);
  }, 60_000);
});
