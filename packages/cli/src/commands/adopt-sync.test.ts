import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  bucketInt,
  bucketText,
  type Call,
  deleteGone,
  type Col,
  hash64,
  pgBucketExpr,
  pgHashExpr,
  pgSource,
  runAdoptData,
  sqliteRowHash,
  sqliteSource,
  xorHashes,
} from './adopt-data.js';
import type { SrcTable } from './adopt.js';

describe('adopt sync: buckets and hashes', () => {
  it('buckets integer keys by key div 1000 (floored) and others by md5', () => {
    expect(bucketInt(0n)).toBe('0');
    expect(bucketInt(999n)).toBe('0');
    expect(bucketInt(1000n)).toBe('1');
    expect(bucketInt(-1n)).toBe('-1');
    expect(bucketInt(-1000n)).toBe('-1');
    expect(bucketInt(-1001n)).toBe('-2');
    expect(bucketInt(9007199254740993n)).toBe('9007199254740');
    expect(bucketText('a')).toBe('0cc'); // md5('a') = 0cc175b9...
  });
  it('hashes the first 64 bits of the md5, signed, and XORs them in any order', () => {
    expect(hash64('a')).toBe(BigInt.asIntN(64, 0x0cc175b9c0f1b6a8n));
    expect(hash64('b').toString()).not.toBe(hash64('a').toString());
    const [x, y, z] = ['a', 'b', 'c'].map((s) => hash64(s).toString());
    expect(xorHashes([x, y, z])).toBe(xorHashes([z, x, y]));
    expect(xorHashes([x, x])).toBe('0');
    // a null and the text "null" differ, and 1 differs from '1'
    expect(sqliteRowHash([1n, null])).not.toBe(sqliteRowHash([1n, 'null']));
    expect(sqliteRowHash([1n])).not.toBe(sqliteRowHash(['1']));
  });
  it('builds the PostgreSQL expressions', () => {
    expect(pgBucketExpr('id', true)).toContain('% 1000');
    expect(pgBucketExpr('k', false)).toBe('left(md5("k"::text), 3)');
    expect(pgHashExpr('id', [{ name: 'a' } as Col])).toContain('ROW("id", "a")');
  });
});

// ── A stateful fake engine: the data API as far as the sync uses it ─────────

function engine() {
  const data = new Map<string, Map<string, Record<string, unknown>>>();
  const coll = (c: string) => data.get(c) ?? data.set(c, new Map()).get(c)!;
  let n = 0;
  const calls: { method: string; path: string; body?: any }[] = [];
  const reply = (status: number, json: unknown) => ({
    status,
    json: json as never,
    text: JSON.stringify(json),
  });
  type Body = Record<string, unknown> & { records: Record<string, unknown>[]; ids: string[] };
  const call: Call = async (method, path, sent) => {
    const body = sent as Body;
    calls.push({ method, path, body });
    const [p, query = ''] = path.split('?');
    const [, , , c, rest] = p.split('/');
    const table = coll(c);
    if (method === 'GET') {
      const q = new URLSearchParams(query);
      let recs = [...table.values()];
      for (const [k, v] of q) {
        const m = /^(\w+)\[(eq|is_null)\]$/.exec(k);
        if (m) recs = recs.filter((r) => (m[2] === 'eq' ? r[m[1]] === v : r[m[1]] == null));
      }
      // one page; the next is empty
      return reply(200, { records: q.get('page') === '1' || !q.get('page') ? recs : [] });
    }
    if (method === 'POST') {
      const made = (rec: Record<string, unknown>) => {
        const row = { ...rec, id: `r${++n}` };
        table.set(row.id as string, row);
        return row;
      };
      return rest === 'bulk'
        ? reply(201, { records: body.records.map(made) })
        : reply(201, made(body));
    }
    if (method === 'PATCH') {
      for (const r of rest === 'bulk' ? body.records : [{ ...body, id: rest }])
        table.set(r.id as string, { ...table.get(r.id as string), ...r });
      return reply(200, {});
    }
    if (method === 'DELETE') {
      const ids: string[] = rest === 'bulk' ? body.ids : [rest];
      // as the engine: an id it does not find refuses the whole batch (ADR 0044)
      const missing = ids.flatMap((id, index) =>
        table.has(id) ? [] : [{ index, id, errors: ['Record not found'] }],
      );
      if (missing.length) return reply(422, { code: 'bulk_refused', errors: missing });
      for (const id of ids) table.delete(id);
      return reply(200, {});
    }
    return reply(500, {});
  };
  const writes = () => calls.filter((c) => c.method !== 'GET');
  return {
    call,
    calls,
    data,
    coll,
    writes,
    mark: () => calls.length,
    since: (i: number) => calls.slice(i),
  };
}

const col = (name: string, ftype = 'text', sourceType = 'text'): Col => ({
  name,
  ftype,
  sourceType,
  required: false,
});
const isData = (c: { path: string }) => !/byod_(key_map|bucket_hash)/.test(c.path);
const names = (e: ReturnType<typeof engine>, c: string) =>
  [...e.coll(c).values()].map((r) => `${r.name}`).sort();

// The same scenario against both sources: data, sync, sync, mutate, sync, sync.
// Initial rows 1..2501 named a b c d e; the mutation updates `b`, deletes `c`, adds two.
async function scenario(
  src: Parameters<typeof runAdoptData>[0]['src'],
  table: SrcTable,
  mutate: () => Promise<void>,
) {
  const e = engine();
  const name = table.name;
  const jobs = [{ table, cols: [col('name')] }];
  const go = async (sync: boolean) =>
    (await runAdoptData({ sync, call: e.call, src, jobs, batch: 2, log: () => {} })).find(
      (x) => x.table === name,
    )!;
  const nonGet = (i: number) => e.since(i).filter((c) => c.method !== 'GET');

  expect((await go(false)).copied).toBe(5);
  const km = [...e.coll('byod_key_map').values()];
  expect(km.length).toBe(5);
  expect(km.every((r) => typeof r.bucket === 'string' && /^-?\d+$/.test(`${r.row_hash}`))).toBe(
    true,
  );

  // The first sync after `adopt data` writes no row and no key map row, only the bucket hashes.
  let i = e.mark();
  let rep = await go(true);
  expect(nonGet(i).filter((c) => !c.path.includes('byod_bucket_hash'))).toEqual([]);
  expect([rep.copied, rep.updated, rep.deleted]).toEqual([0, 0, 0]);
  expect(e.coll('byod_bucket_hash').size).toBe(rep.buckets);

  // Nothing changed: the next run writes nothing at all.
  i = e.mark();
  rep = await go(true);
  expect(nonGet(i)).toEqual([]);
  expect(rep.changedBuckets).toBe(0);

  await mutate();
  i = e.mark();
  rep = await go(true);
  expect([rep.copied, rep.updated, rep.deleted]).toEqual([2, 1, 1]);
  expect(names(e, name)).toEqual(['a', 'a5', 'b2', 'd', 'e', 'x']);
  expect(e.coll('byod_key_map').size).toBe(6);
  // the update PATCHed that one row, not the others
  const patched = nonGet(i).filter((c) => c.method === 'PATCH' && c.path.endsWith(`/${name}/bulk`));
  expect(patched.flatMap((c) => c.body.records).length).toBe(1);
  expect(rep.changedBuckets).toBe(3); // buckets 0 (b, new 5), 1 (c), 3 (x)

  i = e.mark();
  rep = await go(true);
  expect(nonGet(i)).toEqual([]);
  expect(rep.changedBuckets).toBe(0);
}

const intTable = (name: string, pkType: string): SrcTable => ({
  name,
  columns: [
    { name: 'id', sourceType: pkType, mapped: {} as never, nullable: false, generated: false },
  ],
  pk: ['id'],
  uniques: [],
  fks: [],
});
const ROWS: [number, string][] = [
  [1, 'a'],
  [2, 'b'],
  [1500, 'c'],
  [2500, 'd'],
  [2501, 'e'],
];

describe('adopt sync: SQLite source', () => {
  it('copies only the difference, and a second run writes nothing', async () => {
    const db = new Database(':memory:', { safeIntegers: true });
    db.run('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
    for (const r of ROWS) db.run('INSERT INTO items VALUES (?, ?)', r);
    await scenario(sqliteSource(db), intTable('items', 'INTEGER'), async () => {
      db.run("UPDATE items SET name = 'b2' WHERE id = 2");
      db.run('DELETE FROM items WHERE id = 1500');
      db.run("INSERT INTO items VALUES (3000, 'x'), (5, 'a5')");
    });
  });

  it('syncs a text key and removes a bucket that emptied', async () => {
    const db = new Database(':memory:', { safeIntegers: true });
    db.run('CREATE TABLE kv (id TEXT PRIMARY KEY, name TEXT)');
    for (const [id, n] of ROWS) db.run('INSERT INTO kv VALUES (?, ?)', [`k${id}`, n]);
    const e = engine();
    const table = intTable('kv', 'TEXT');
    const go = (sync: boolean) =>
      runAdoptData({
        sync,
        call: e.call,
        src: sqliteSource(db),
        jobs: [{ table, cols: [col('name')] }],
        batch: 100,
        log: () => {},
      });
    await go(false);
    await go(true);
    expect(e.coll('byod_bucket_hash').size).toBeGreaterThan(0);
    const before = e.coll('byod_bucket_hash').size;
    db.run('DELETE FROM kv'); // every bucket empties
    const [rep] = await go(true);
    expect(rep.deleted).toBe(5);
    expect(e.coll('kv').size).toBe(0);
    expect(e.coll('byod_key_map').size).toBe(0);
    expect(e.coll('byod_bucket_hash').size).toBe(0);
    expect(rep.changedBuckets).toBe(before);
  });

  it('places key map rows written before sync existed (no bucket) and deletes the gone ones', async () => {
    const db = new Database(':memory:', { safeIntegers: true });
    db.run('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
    for (const r of ROWS) db.run('INSERT INTO items VALUES (?, ?)', r);
    const e = engine();
    const table = intTable('items', 'INTEGER');
    const go = () =>
      runAdoptData({
        sync: true,
        call: e.call,
        src: sqliteSource(db),
        jobs: [{ table, cols: [col('name')] }],
        batch: 100,
        log: () => {},
      });
    // what an older `adopt data` left: rows and key map rows with no bucket and no hash
    for (const [id, n] of [...ROWS, [77, 'gone'] as [number, string]]) {
      const rid = `old${id}`;
      e.coll('items').set(rid, { id: rid, name: n });
      e.coll('byod_key_map').set(`km${id}`, {
        id: `km${id}`,
        collection: 'items',
        source_key: String(id),
        record_id: rid,
      });
    }
    const [rep] = await go();
    expect(rep.copied).toBe(0); // no duplicates
    expect(rep.updated).toBe(5); // hash unknown: rewritten once, now carrying bucket and hash
    expect(rep.deleted).toBe(1);
    expect(e.coll('items').size).toBe(5);
    expect([...e.coll('byod_key_map').values()].every((r) => typeof r.row_hash === 'string')).toBe(
      true,
    );
    const i = e.mark();
    await go();
    expect(e.since(i).filter((c) => c.method !== 'GET')).toEqual([]);
  });
});

const PG = process.env.TEST_DATABASE_URL;
describe.skipIf(!PG)('adopt sync: PostgreSQL source', () => {
  const schema = `adopt_s_${Date.now().toString(36)}`;
  let sql: InstanceType<typeof Bun.SQL>;
  beforeAll(async () => {
    sql = new Bun.SQL(PG as string);
    await sql.unsafe(`CREATE SCHEMA ${schema};
      CREATE TABLE ${schema}.items (id bigint PRIMARY KEY, name char(4));
      CREATE TABLE ${schema}.kv (id text PRIMARY KEY, name char(4));`);
  });
  afterAll(async () => {
    await sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
    await sql.close();
  });
  const withSrc = async <T>(f: (src: ReturnType<typeof pgSource>) => Promise<T>) =>
    sql.begin('read only', (tx) => f(pgSource(tx, schema)));
  const nameCol = col('name', 'char', 'character(4)'); // char(n): padding is part of the hash

  it('copies only the difference through the real source, and a second run writes nothing', async () => {
    for (const [id, n] of ROWS)
      await sql.unsafe(`INSERT INTO ${schema}.items VALUES ($1, $2)`, [id, n]);
    const e = engine();
    const table = intTable('items', 'bigint');
    const go = (sync: boolean) =>
      withSrc((src) =>
        runAdoptData({
          sync,
          call: e.call,
          src,
          jobs: [{ table, cols: [nameCol] }],
          batch: 2,
          log: () => {},
        }),
      );
    expect((await go(false))[0].copied).toBe(5);
    let i = e.mark();
    await go(true);
    expect(e.since(i).filter((c) => c.method !== 'GET' && !c.path.includes('bucket_hash'))).toEqual(
      [],
    );
    i = e.mark();
    expect((await go(true))[0].changedBuckets).toBe(0);
    expect(e.since(i).filter((c) => c.method !== 'GET')).toEqual([]);

    await sql.unsafe(`UPDATE ${schema}.items SET name = 'b2' WHERE id = 2;
      DELETE FROM ${schema}.items WHERE id = 1500;
      INSERT INTO ${schema}.items VALUES (3000, 'x'), (5, 'a5')`);
    i = e.mark();
    const [rep] = await go(true);
    expect([rep.copied, rep.updated, rep.deleted, rep.changedBuckets]).toEqual([2, 1, 1, 3]);
    expect([...e.coll('items').values()].map((r) => r.name).sort()).toEqual(
      ['a   ', 'a5  ', 'b2  ', 'd   ', 'e   ', 'x   '].sort(),
    );
    expect(
      e
        .since(i)
        .filter((c) => c.method === 'PATCH' && c.path.endsWith('/items/bulk'))
        .flatMap((c) => c.body.records).length,
    ).toBe(1);
    i = e.mark();
    expect((await go(true))[0].changedBuckets).toBe(0);
    expect(e.since(i).filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('agrees with itself: the bucket hash is the XOR of the row hashes, for integer and text keys', async () => {
    await sql.unsafe(`INSERT INTO ${schema}.kv VALUES ('a', 'x'), ('b', 'y'), ('c', NULL)`);
    for (const [table, key] of [
      [intTable('items', 'bigint'), 'int'],
      [intTable('kv', 'text'), 'text'],
    ] as const) {
      await withSrc(async (src) => {
        const cols = [nameCol];
        const buckets = await src.buckets!(table, cols);
        const idx = await src.index!(table, cols, [...buckets.keys()]);
        expect(buckets.size).toBeGreaterThan(0);
        for (const [b, h] of buckets) expect(xorHashes(idx.get(b)!.map((x) => x.hash))).toBe(h);
        // a row read by key carries the hash the index gave it, and its bucket
        const [one] = [...idx.values()][0];
        const [r] = await src.rows!(table, cols, [one.raw]);
        expect([r.hash, r.key]).toEqual([one.hash, one.key]);
        expect(typeof r.bucket).toBe('string');
        void key;
      });
    }
  });
});

describe('adopt sync: deleteGone', () => {
  it('drops ids the engine no longer finds and deletes the rest', async () => {
    const e = engine();
    e.coll('t').set('a', { id: 'a' });
    e.coll('t').set('b', { id: 'b' });
    const r = await deleteGone(e.call, 't', ['a', 'gone', 'b']);
    expect(r.status).toBe(200);
    expect(e.coll('t').size).toBe(0);
    expect((await deleteGone(e.call, 't', ['gone'])).status).toBe(200);
  });
});
