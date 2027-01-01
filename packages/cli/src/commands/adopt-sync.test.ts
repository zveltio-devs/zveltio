import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  buildJobs,
  bucketInt,
  bucketText,
  type Call,
  deleteGone,
  type Col,
  hash64,
  makeCall,
  mssqlSource,
  mssqlValExpr,
  mysqlSource,
  pgBucketExpr,
  pgHashExpr,
  pgSource,
  runAdoptData,
  sqliteRowHash,
  sqliteSource,
  sumHashes,
  xorHashes,
} from './adopt-data.js';
import { withOperations } from './adopt-fake.js';
import {
  buildPlan,
  mysqlSession,
  openMssql,
  openMysql,
  readMssql,
  readMysql,
  readPostgres,
  type SrcTable,
} from './adopt.js';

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
        const m = /^(\w+)\[(eq|is_null|in)\]$/.exec(k);
        if (m)
          recs = recs.filter((r) =>
            m[2] === 'eq'
              ? r[m[1]] === v
              : m[2] === 'in'
                ? v.split(',').includes(`${r[m[1]]}`)
                : r[m[1]] == null,
          );
      }
      return reply(200, { records: recs });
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
        table.has(id)
          ? []
          : [{ pointer: `/ids/${index}`, detail: 'Record not found', code: 'not_found' }],
      );
      if (missing.length) return reply(422, { code: 'bulk_refused', errors: missing });
      for (const id of ids) table.delete(id);
      return reply(200, {});
    }
    return reply(500, {});
  };
  const writes = () => calls.filter((c) => c.method !== 'GET');
  return {
    call: withOperations(call),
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

  it('finishes the deferred references of a run that stopped before them', async () => {
    for (const first of [false, true]) {
      const db = new Database(':memory:', { safeIntegers: true });
      db.run('CREATE TABLE p (id INTEGER PRIMARY KEY, boss INTEGER)');
      db.run('INSERT INTO p VALUES (1, 2), (2, NULL)');
      const e = engine();
      const boss = { ...col('boss', 'm2o', 'INTEGER'), ref: { target: 'p', refCol: 'id' } };
      const go = (sync: boolean, call = e.call) =>
        runAdoptData({
          sync,
          call,
          src: sqliteSource(db),
          jobs: [{ table: intTable('p', 'INTEGER'), cols: [boss] }],
          batch: 10,
          log: () => {},
        });
      const stops: Call = async (m, p, b, t) => {
        if (m === 'PATCH' && p === '/api/data/p/bulk') throw new Error('connection lost');
        return e.call(m, p, b, t);
      };
      await expect(go(first, stops)).rejects.toThrow('connection lost');
      const people = () => [...e.coll('p').values()];
      expect(people().map((r) => r.boss)).toEqual([null, null]);

      // Both ways on: the copy again, and a sync. Neither copies a row twice.
      await go(first);
      expect(people().length).toBe(2);
      expect(people().filter((r) => r.boss !== null).length).toBe(1);
      expect((await go(true))[0]).toMatchObject({ copied: 0, deleted: 0 });
      const i = e.mark();
      expect((await go(true))[0]).toMatchObject({ changedBuckets: 0 });
      expect(e.since(i).every((c) => c.method === 'GET')).toBe(true);
      db.close();
    }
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

  it('reads a column of a domain, nested too, as the type under it', async () => {
    await sql.unsafe(`CREATE DOMAIN ${schema}.price AS money;
      CREATE DOMAIN ${schema}.seen AS timestamp;
      CREATE DOMAIN ${schema}.seen_past AS ${schema}.seen CHECK (VALUE < now());
      CREATE TABLE ${schema}.sale (id bigint PRIMARY KEY, paid ${schema}.price, at ${schema}.seen_past);
      INSERT INTO ${schema}.sale VALUES (1, 1234.5, '2020-01-02 03:04:05')`);
    const intro = await readPostgres(PG as string, schema);
    const sale = intro.tables.find((t) => t.name === 'sale')!;
    expect(sale.columns.map((c) => c.baseType ?? null)).toEqual([
      null,
      'money',
      'timestamp without time zone',
    ]);
    const only = { ...intro, tables: [sale] };
    const { files } = buildPlan(only, schema);
    const file = JSON.parse(Object.values(files)[0]!);
    const { jobs } = buildJobs(only, new Map([['sale', file]]));
    const e = engine();
    await withSrc((src) => runAdoptData({ call: e.call, src, jobs, batch: 2, log: () => {} }));
    expect([...e.coll('sale').values()]).toMatchObject([
      { paid: '1234.50', at: '2020-01-02 03:04:05+00' },
    ]);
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

// ── MySQL / MariaDB: a real server, as TEST_MYSQL_URL (a login that may CREATE DATABASE) ──

const MY = process.env.TEST_MYSQL_URL;
describe.skipIf(!MY)('adopt sync and data: MySQL source', () => {
  const db = `adopt_s_${Date.now().toString(36)}`;
  const dsn = () => {
    const u = new URL(MY as string);
    u.pathname = `/${db}`;
    return u.toString();
  };
  let admin: InstanceType<typeof Bun.SQL>;
  let sql: InstanceType<typeof Bun.SQL>;
  let maria = false;
  beforeAll(async () => {
    admin = openMysql(MY as string);
    maria = /mariadb/i.test(String((await admin.unsafe('SELECT VERSION() AS v'))[0].v));
    await admin.unsafe(`CREATE DATABASE ${db}`);
    sql = openMysql(dsn());
  });
  afterAll(async () => {
    await sql.close();
    await admin.unsafe(`DROP DATABASE ${db}`);
    await admin.close();
  });
  /** One read-only transaction per call (as the command), so the scenario sees the source change. */
  const withSrc = <T>(f: (src: ReturnType<typeof mysqlSource>) => Promise<T>) =>
    sql.begin('read only', async (tx) => {
      await mysqlSession(tx);
      return f(mysqlSource(tx, db, maria));
    });
  const live = (): Parameters<typeof runAdoptData>[0]['src'] => ({
    page: (...a) => withSrc((s) => s.page(...a)),
    buckets: (...a) => withSrc((s) => s.buckets!(...a)),
    index: (...a) => withSrc((s) => s.index!(...a)),
    rows: (...a) => withSrc((s) => s.rows!(...a)),
    pairs: (...a) => withSrc((s) => s.pairs(...a)),
  });

  it('syncs an integer key: only the difference is written, a second run nothing', async () => {
    await sql.unsafe('CREATE TABLE items (id bigint PRIMARY KEY, name varchar(10))');
    for (const [id, n] of ROWS) await sql.unsafe('INSERT INTO items VALUES (?, ?)', [id, n]);
    await scenario(live(), intTable('items', 'bigint'), async () => {
      await sql.unsafe("UPDATE items SET name = 'b2' WHERE id = 2");
      await sql.unsafe('DELETE FROM items WHERE id = 1500');
      await sql.unsafe("INSERT INTO items VALUES (3000, 'x'), (5, 'a5')");
    });
  });

  it('syncs a text key and removes a bucket that emptied', async () => {
    await sql.unsafe('CREATE TABLE kv (id varchar(20) PRIMARY KEY, name varchar(10))');
    for (const [id, n] of ROWS) await sql.unsafe('INSERT INTO kv VALUES (?, ?)', [`k${id}`, n]);
    const e = engine();
    const go = (sync: boolean) =>
      runAdoptData({
        sync,
        call: e.call,
        src: live(),
        jobs: [{ table: intTable('kv', 'varchar(20)'), cols: [col('name')] }],
        batch: 100,
        log: () => {},
      });
    await go(false);
    await go(true);
    const before = e.coll('byod_bucket_hash').size;
    expect(before).toBeGreaterThan(0);
    await sql.unsafe('DELETE FROM kv');
    const [rep] = await go(true);
    expect(rep.deleted).toBe(5);
    expect([
      e.coll('kv').size,
      e.coll('byod_key_map').size,
      e.coll('byod_bucket_hash').size,
    ]).toEqual([0, 0, 0]);
    expect(rep.changedBuckets).toBe(before);
  });

  it('hashes NULL, empty and the text "NULL" apart, and a change of one column moves the hash', async () => {
    await sql.unsafe('CREATE TABLE h (id int PRIMARY KEY, a varchar(10), b varchar(10))');
    const t = intTable('h', 'int');
    const cols = [col('a'), col('b')];
    const hashOf = async (a: string | null, b: string | null) => {
      await sql.unsafe('REPLACE INTO h VALUES (1, ?, ?)', [a, b]);
      return (await live().rows!(t, cols, ['1']))[0].hash;
    };
    const hs = [
      await hashOf(null, 'x'),
      await hashOf('', 'x'),
      await hashOf('NULL', 'x'),
      await hashOf('x', null),
      await hashOf(null, null),
      await hashOf('', ''),
      await hashOf('x', ''),
    ];
    expect(new Set(hs).size).toBe(hs.length);
    expect(await hashOf(null, 'x')).toBe(hs[0]); // and it is stable
  });

  it('pages by keyset over more than one page, past 2^53, and with a binary key', async () => {
    await sql.unsafe('CREATE TABLE big (id bigint unsigned PRIMARY KEY, name varchar(10))');
    const ids = [0, 1, 2, 3, 4].map((i) => (18446744073709551610n + BigInt(i)).toString());
    for (const id of ids)
      await sql.unsafe('INSERT INTO big VALUES (?, ?)', [id, `n${id.slice(-1)}`]);
    await sql.unsafe('CREATE TABLE bin (id binary(4) PRIMARY KEY, name varchar(10))');
    for (const h of ['00000001', '000000ff', '0000ff00', 'ff000000', 'ffffffff'])
      await sql.unsafe('INSERT INTO bin VALUES (UNHEX(?), ?)', [h, `b${h}`]);
    for (const [table, keys] of [
      [intTable('big', 'bigint unsigned'), ids],
      [intTable('bin', 'binary(4)'), ['00000001', '000000ff', '0000ff00', 'ff000000', 'ffffffff']],
    ] as const) {
      const seen: string[] = [];
      let after: unknown = null;
      let pages = 0;
      for (;;) {
        const rows = await live().page(table, [col('name')], after, 2);
        if (!rows.length) break;
        pages++;
        seen.push(...rows.map((r) => r.key));
        after = rows[rows.length - 1].raw;
      }
      expect(pages).toBe(3);
      expect(seen).toEqual([...keys]);
      // the rows read by key are the rows paged
      const some = await live().rows!(table, [col('name')], [keys[3], keys[1]]);
      expect(some.map((r) => r.key).sort()).toEqual([keys[1], keys[3]].sort());
    }
  });

  it('pages a DECIMAL key beyond 15 digits exactly (a bare ? would compare as a double)', async () => {
    await sql.unsafe('CREATE TABLE dk (id decimal(30,0) PRIMARY KEY, name varchar(10))');
    const ids = [0, 1, 2, 3, 4].map((i) =>
      (123456789012345678901234567890n + BigInt(i)).toString(),
    );
    for (const id of ids)
      await sql.unsafe('INSERT INTO dk VALUES (?, ?)', [id, `n${id.slice(-1)}`]);
    const table = intTable('dk', 'decimal(30,0)');
    const seen: string[] = [];
    let after: unknown = null;
    for (let pages = 0; pages < 10; pages++) {
      const rows = await live().page(table, [col('name')], after, 2);
      if (!rows.length) break;
      seen.push(...rows.map((r) => r.key));
      after = rows[rows.length - 1].raw;
    }
    expect(seen).toEqual(ids);
    expect((await live().rows!(table, [col('name')], [ids[4]])).map((r) => r.key)).toEqual([
      ids[4],
    ]);
  });

  it('refuses a key it cannot page exactly: float, double, enum, set, bit', async () => {
    for (const [i, ty] of [
      'float',
      'double',
      "enum('a','b')",
      "set('a','b')",
      'bit(8)',
    ].entries()) {
      await sql.unsafe(`CREATE TABLE badkey${i} (id ${ty} PRIMARY KEY, name varchar(10))`);
    }
    const intro = await readMysql(dsn());
    const files = new Map(
      intro.tables
        .filter((t) => t.name.startsWith('badkey'))
        .map((t) => [t.name, { name: t.name, fields: [{ name: 'name', type: 'varchar' }] }]),
    );
    const { jobs, pre } = buildJobs(intro, files);
    expect(jobs).toEqual([]);
    expect(pre.length).toBe(5);
    for (const r of pre) {
      expect(r.failed).toBe(true);
      expect(r.notes[0]).toMatch(/primary key id is .*keys cannot be paged exactly/);
    }
  });

  const srid = (n: number) => (maria ? `REF_SYSTEM_ID=${n}` : `SRID ${n}`);
  /** A point of SRID 4326 from lng, lat as literal text (the double nearest to it). */
  const p4326 = (lng: string, lat: string) =>
    maria
      ? `ST_PointFromText('POINT(${lng} ${lat})', 4326)`
      : `ST_SRID(Point(${lng}, ${lat}), 4326)`;
  const P = (n: string, t: string) => col(n, 'location', t);

  it('reads a point exactly: SRID 4326 latitude/longitude, SRID 0 as x=lng y=lat', async () => {
    await sql.unsafe(`CREATE TABLE pt (id int PRIMARY KEY, a point ${srid(4326)}, b point)`);
    await sql.unsafe(
      `INSERT INTO pt VALUES (1, ${p4326('2.294481123456789', '48.858370123456789')}, Point(-122.419415999999, 37.774929000000001)), (2, NULL, NULL)`,
    );
    const [r1, r2] = await live().page(
      intTable('pt', 'int'),
      [P('a', 'point srid 4326'), P('b', 'point')],
      null,
      10,
    );
    // 15+ significant digits, no rounding, the axes not swapped
    expect(r1.vals[0]).toEqual({
      lat: Number('48.858370123456789'),
      lng: Number('2.294481123456789'),
    });
    expect(r1.vals[1]).toEqual({
      lat: Number('37.774929000000001'),
      lng: Number('-122.419415999999'),
    });
    expect(r2.vals).toEqual([null, null]);
  });

  it('fails the table on a point off the globe or of another SRID, with the value and the key', async () => {
    await sql.unsafe('CREATE TABLE ptbad (id int PRIMARY KEY, b point)');
    await sql.unsafe('INSERT INTO ptbad VALUES (1, Point(10, 20)), (2, Point(200, 95))');
    const run = async () =>
      (
        await runAdoptData({
          call: engine().call,
          src: live(),
          jobs: [{ table: intTable('ptbad', 'int'), cols: [P('b', 'point')] }],
          batch: 10,
          log: () => {},
        })
      )[0];
    expect(await run()).toMatchObject({
      failed: true,
      notes: [
        expect.stringMatching(
          /ptbad\.b \(key 2\): point outside the globe: latitude 95, longitude 200/,
        ),
      ],
    });
    await sql.unsafe('DELETE FROM ptbad WHERE id = 2');
    await sql.unsafe(`INSERT INTO ptbad VALUES (3, ${p4326('1', '2')})`); // a column with no SRID takes any
    expect(await run()).toMatchObject({
      failed: true,
      notes: [expect.stringMatching(/ptbad\.b \(key 3\).*another SRID/)],
    });
  });

  it('syncs a point: a moved point is an update, the same point nothing', async () => {
    await sql.unsafe(`CREATE TABLE sp (id int PRIMARY KEY, p point ${srid(4326)})`);
    await sql.unsafe(
      `INSERT INTO sp VALUES (1, ${p4326('2.5', '48.5')}), (2, ${p4326('3.5', '49.5')})`,
    );
    const e = engine();
    const go = (sync: boolean) =>
      runAdoptData({
        sync,
        call: e.call,
        src: live(),
        jobs: [{ table: intTable('sp', 'int'), cols: [P('p', 'point srid 4326')] }],
        batch: 10,
        log: () => {},
      });
    expect((await go(false))[0].copied).toBe(2);
    await go(true);
    expect((await go(true))[0].changedBuckets).toBe(0);
    // moved by the last digit of a 15-digit coordinate
    await sql.unsafe(`UPDATE sp SET p = ${p4326('2.5', '48.50000000000001')} WHERE id = 1`);
    const [rep] = await go(true);
    expect([rep.updated, rep.copied, rep.deleted]).toEqual([1, 0, 0]);
    expect(
      [...e.coll('sp').values()].map((r) => r.p).sort((a: any, b: any) => a.lat - b.lat),
    ).toEqual([
      { lat: 48.50000000000001, lng: 2.5 },
      { lat: 49.5, lng: 3.5 },
    ]);
  });

  it('reads FLOAT and DOUBLE exactly, as the stored value', async () => {
    await sql.unsafe('CREATE TABLE fl (id int PRIMARY KEY, d double, f float)');
    const rows: [number, number, number][] = [
      [1, 0.1 + 0.2, 16777217],
      [2, 1e308, 3.4028234e38],
      [3, 5e-324, 0.1],
      [4, 123456789.12345679, 1.5],
    ];
    for (const r of rows) await sql.unsafe('INSERT INTO fl VALUES (?, ?, ?)', r);
    const got = await live().page(
      intTable('fl', 'int'),
      [col('d', 'float', 'double'), col('f', 'real', 'float')],
      null,
      10,
    );
    for (const [i, [, d, f]] of rows.entries()) {
      expect(Number(got[i].vals[0])).toBe(d);
      // the float as stored (single precision), widened without loss: 16777217 is stored as 16777216
      expect(Number(got[i].vals[1])).toBe(Math.fround(f));
    }
    expect(got[0].vals[1]).toBe(16777216);
  });

  it('pins the session to utf8mb4 and UTC whatever the server default', async () => {
    await sql.unsafe('CREATE TABLE em (id int PRIMARY KEY, s varchar(10) CHARACTER SET utf8mb4)');
    await sql.unsafe('INSERT INTO em VALUES (1, ?)', ['a😀é']);
    const probe = (pinned: boolean) =>
      sql.begin('read only', async (tx) => {
        await tx.unsafe('SET NAMES latin1'); // a server whose default is not utf8mb4
        if (pinned) await mysqlSession(tx);
        const [r] = (await tx.unsafe(
          'SELECT CAST(s AS CHAR) AS s, @@character_set_results AS cs, @@time_zone AS tz FROM em',
        )) as Record<string, string>[];
        return r;
      });
    const bad = await probe(false);
    expect(bad.cs).toBe('latin1');
    expect(bad.s).not.toBe('a😀é'); // degraded
    expect(await probe(true)).toEqual({ s: 'a😀é', cs: 'utf8mb4', tz: '+00:00' });
  });

  it('copies each type exactly, resolves a relation, refuses a zero date, and a second run copies nothing', async () => {
    await sql.unsafe('CREATE TABLE parent (pid int PRIMARY KEY, name varchar(30) NOT NULL)');
    await sql.unsafe(`CREATE TABLE typed (
      id bigint unsigned NOT NULL PRIMARY KEY, flag tinyint(1), small smallint unsigned, big bigint,
      dec_ decimal(30,6), f float, d double, bt bit(1), bn bit(5), e enum('a','b''c') NOT NULL, st set('x','y'),
      dt datetime(3), ts timestamp NULL, dte date, tm time, yr year, c1 char(1), vc varchar(40),
      bl blob, js json, pt point, parent_id int, CONSTRAINT fk_p FOREIGN KEY (parent_id) REFERENCES parent (pid))`);
    await sql.unsafe("INSERT INTO parent VALUES (7, 'p7')");
    // the TIMESTAMP is written from a +05:00 session: stored UTC differs from the wall clock typed
    await sql.begin(async (tx) => {
      await tx.unsafe("SET time_zone = '+05:00'");
      await tx.unsafe(
        `INSERT INTO typed (id, flag, small, big, dec_, f, d, bt, bn, e, st, dt, ts, dte, tm, yr, c1, vc, bl, js, pt, parent_id)
         VALUES (18446744073709551615, 1, 65535, 9223372036854775807, 123456789012345678901234.123456, 1.5, 2.25, b'1', b'10101',
                 'b''c', 'x,y', '2020-01-02 03:04:05.123', '2020-01-02 03:04:05', '2020-02-29', '-838:59:59', 1999, 'é',
                 '😀 emoji', 0x00ff10, '{"a":[1,{"b":null}]}', ST_GeomFromText('POINT(1 2)'), 7)`,
      );
      await tx.unsafe("INSERT INTO typed (id, e) VALUES (1, 'a')"); // every nullable column NULL
    });
    const intro = await readMysql(dsn());
    const { files } = buildPlan(intro, db);
    const coll = new Map(Object.values(files).map((f) => [JSON.parse(f).name, JSON.parse(f)]));
    const { jobs: all } = buildJobs(intro, coll);
    const jobs = all.filter((j) => ['parent', 'typed'].includes(j.table.name));
    const e = engine();
    const go = (sync = false) =>
      runAdoptData({ sync, call: e.call, src: live(), jobs, batch: 1, log: () => {} });
    const reps = await go();
    expect(reps.map((r) => [r.table, r.copied, r.refused.length])).toEqual([
      ['parent', 1, 0],
      ['typed', 2, 0],
    ]);
    const [parent] = [...e.coll('parent').values()];
    const rows = [...e.coll('typed').values()];
    const full = rows.find((r) => r.flag === true)!;
    expect(full).toMatchObject({
      flag: true,
      small: '65535',
      big: '9223372036854775807',
      dec_: '123456789012345678901234.123456',
      f: 1.5,
      d: 2.25,
      bt: true,
      bn: '10101',
      e: "b'c",
      st: ['x', 'y'],
      dte: '2020-02-29',
      tm: '-838:59:59',
      yr: 1999,
      pt: { lat: 2, lng: 1 }, // SRID 0: x is the longitude, y the latitude
      c1: 'é',
      vc: '😀 emoji',
      bl: 'AP8Q',
      // MariaDB's JSON is LONGTEXT: it maps to text and the value stays the text it holds
      js: maria ? '{"a":[1,{"b":null}]}' : { a: [1, { b: null }] },
      parent_id: parent.id,
      dt: '2020-01-02 03:04:05.123+00',
      ts: '2020-01-01 22:04:05+00', // the instant, not the wall clock of the writing session
    });
    // the key map holds the unsigned key exactly
    expect(
      [...e.coll('byod_key_map').values()].some((r) => r.source_key === '18446744073709551615'),
    ).toBe(true);
    const empty = rows.find((r) => r.flag === undefined || r.flag === null)!;
    expect(empty).toMatchObject({
      e: 'a',
      flag: null,
      big: null,
      dec_: null,
      bl: null,
      js: null,
      st: null,
      parent_id: null,
    });

    // a second `adopt data` copies nothing; a sync finds nothing changed
    const again = await go();
    expect(again.map((r) => [r.copied, r.skipped])).toEqual([
      [0, 1],
      [0, 2],
    ]);
    await go(true);
    const i = e.mark();
    expect((await go(true)).every((r) => r.changedBuckets === 0)).toBe(true);
    expect(e.since(i).filter((c) => c.method !== 'GET')).toEqual([]);

    // an update is found by hash: the changed bucket is the one PATCHed
    await sql.unsafe("UPDATE typed SET vc = 'changed' WHERE id = 1");
    const [, t] = await go(true);
    expect([t.updated, t.copied, t.deleted]).toEqual([1, 0, 0]);

    // a value MySQL allows and the engine cannot hold is refused with its place, never converted
    await sql.begin(async (tx) => {
      await tx.unsafe("SET sql_mode = ''");
      await tx.unsafe("INSERT INTO typed (id, e, dte, flag) VALUES (2, 'a', '0000-00-00', 1)");
    });
    const refused = async () => (await go()).find((r) => r.table === 'typed')!;
    expect(await refused()).toMatchObject({
      failed: true,
      notes: [expect.stringMatching(/typed\.dte \(key 2\): zero date/)],
    });
    await sql.unsafe('UPDATE typed SET dte = NULL, flag = 2 WHERE id = 2');
    expect(await refused()).toMatchObject({
      failed: true,
      notes: [expect.stringMatching(/typed\.flag \(key 2\): not 0 or 1/)],
    });
  });
});

// ── SQL Server: a real server, as TEST_MSSQL_URL (a login that may CREATE DATABASE) ──

const MS = process.env.TEST_MSSQL_URL;
describe.skipIf(!MS)('adopt sync and data: SQL Server source', () => {
  const db = `adopt_s_${Date.now().toString(36)}`;
  const dsn = () => {
    const u = new URL(MS as string);
    u.pathname = `/${db}`;
    return u.toString();
  };
  let admin: Awaited<ReturnType<typeof openMssql>>;
  let sql: Awaited<ReturnType<typeof openMssql>>;
  beforeAll(async () => {
    admin = await openMssql(MS as string);
    await admin.query(`CREATE DATABASE [${db}]`);
    sql = await openMssql(dsn());
  });
  afterAll(async () => {
    await sql.close();
    await admin.query(`ALTER DATABASE [${db}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE`);
    await admin.query(`DROP DATABASE [${db}]`);
    await admin.close();
  });
  const live = (): Parameters<typeof runAdoptData>[0]['src'] => mssqlSource(sql, 'dbo');
  const server = async (table: string, key: string, type: string) =>
    (
      await sql.query(`SELECT ${mssqlValExpr(key, type)} AS k FROM [${table}] ORDER BY [${key}]`)
    ).map((r) => r.k as string);
  /** Every page of a table by keyset, `size` rows at a time. */
  const paged = async (table: SrcTable, size: number) => {
    const seen: string[] = [];
    let after: unknown = null;
    let pages = 0;
    for (;;) {
      const rows = await live().page(table, [col('name')], after, size);
      if (!rows.length) break;
      pages++;
      seen.push(...rows.map((r) => r.key));
      after = rows[rows.length - 1].raw;
    }
    return { seen, pages };
  };

  it('syncs an integer key: only the difference is written, a second run nothing', async () => {
    await sql.query('CREATE TABLE items (id bigint PRIMARY KEY, name varchar(10))');
    for (const [id, n] of ROWS) await sql.query(`INSERT INTO items VALUES (${id}, '${n}')`);
    await scenario(live(), intTable('items', 'bigint'), async () => {
      await sql.query("UPDATE items SET name = 'b2' WHERE id = 2");
      await sql.query('DELETE FROM items WHERE id = 1500');
      await sql.query("INSERT INTO items VALUES (3000, 'x'), (5, 'a5')");
    });
  });

  it('syncs a text key and removes a bucket that emptied', async () => {
    await sql.query('CREATE TABLE kv (id varchar(20) PRIMARY KEY, name varchar(10))');
    for (const [id, n] of ROWS) await sql.query(`INSERT INTO kv VALUES ('k${id}', '${n}')`);
    const e = engine();
    const go = (sync: boolean) =>
      runAdoptData({
        sync,
        call: e.call,
        src: live(),
        jobs: [{ table: intTable('kv', 'varchar(20)'), cols: [col('name')] }],
        batch: 100,
        log: () => {},
      });
    await go(false);
    await go(true);
    const before = e.coll('byod_bucket_hash').size;
    expect(before).toBeGreaterThan(0);
    await sql.query('DELETE FROM kv');
    const [rep] = await go(true);
    expect(rep.deleted).toBe(5);
    expect([
      e.coll('kv').size,
      e.coll('byod_key_map').size,
      e.coll('byod_bucket_hash').size,
    ]).toEqual([0, 0, 0]);
    expect(rep.changedBuckets).toBe(before);
  });

  it('agrees with itself: the bucket hash is the sum of the row hashes, for integer and text keys', async () => {
    for (const table of [intTable('items', 'bigint'), intTable('kv2', 'nvarchar(20)')]) {
      if (table.name === 'kv2') {
        await sql.query('CREATE TABLE kv2 (id nvarchar(20) PRIMARY KEY, name varchar(10))');
        await sql.query("INSERT INTO kv2 VALUES ('a', 'x'), ('b', 'y'), ('c', NULL), (N'😀', 'z')");
      }
      const cols = [col('name')];
      const buckets = await live().buckets!(table, cols);
      const idx = await live().index!(table, cols, [...buckets.keys()]);
      expect(buckets.size).toBeGreaterThan(0);
      for (const [b, h] of buckets) expect(sumHashes(idx.get(b)!.map((x) => x.hash))).toBe(h);
      const [one] = [...idx.values()][0];
      const [r] = await live().rows!(table, cols, [one.raw]);
      expect([r.hash, r.key]).toEqual([one.hash, one.key]);
      expect(typeof r.bucket).toBe('string');
    }
  });

  it('hashes NULL, empty, the text "NULL" and a moved "|" apart, and a change of one column moves the hash', async () => {
    await sql.query('CREATE TABLE h (id int PRIMARY KEY, a nvarchar(10), b nvarchar(10))');
    await sql.query('INSERT INTO h VALUES (1, NULL, NULL)');
    const t = intTable('h', 'int');
    const cols = [col('a'), col('b')];
    const hashOf = async (a: string | null, b: string | null) => {
      await sql.query('UPDATE h SET a = @p0, b = @p1 WHERE id = 1', [a as string, b as string]);
      return (await live().rows!(t, cols, ['1']))[0].hash;
    };
    // the driver sends null as text only for a string: write NULLs by SQL
    const withNull = async (a: 'NULL' | string, b: 'NULL' | string) => {
      await sql.query(`UPDATE h SET a = ${a}, b = ${b} WHERE id = 1`);
      return (await live().rows!(t, cols, ['1']))[0].hash;
    };
    const hs = [
      await withNull('NULL', "N'x'"),
      await hashOf('', 'x'),
      await hashOf('NULL', 'x'),
      await withNull("N'x'", 'NULL'),
      await withNull('NULL', 'NULL'),
      await hashOf('', ''),
      await hashOf('x', ''),
      await hashOf('a|', 'b'),
      await hashOf('a', '|b'),
      await hashOf('x ', ''), // a trailing space is a character
    ];
    expect(new Set(hs).size).toBe(hs.length);
    expect(await withNull('NULL', "N'x'")).toBe(hs[0]); // and it is stable
  });

  it('pages by keyset over more than 2 pages: bigint past 2^53 and negative, decimal past 15 digits, binary', async () => {
    await sql.query('CREATE TABLE bigk (id bigint PRIMARY KEY, name varchar(10))');
    const ids = [
      '-9223372036854775808',
      '-9007199254740993',
      '0',
      '9007199254740993',
      '9223372036854775806',
      '9223372036854775807',
    ];
    for (const id of ids) await sql.query(`INSERT INTO bigk VALUES (${id}, 'n')`);
    await sql.query('CREATE TABLE deck (id decimal(30,0) PRIMARY KEY, name varchar(10))');
    const dids = [0, 1, 2, 3, 4].map((i) =>
      (123456789012345678901234567890n + BigInt(i)).toString(),
    );
    for (const id of dids) await sql.query(`INSERT INTO deck VALUES (${id}, 'n')`);
    await sql.query('CREATE TABLE bin (id binary(4) PRIMARY KEY, name varchar(10))');
    const bins = ['00000001', '000000ff', '0000ff00', 'ff000000', 'ffffffff'];
    for (const h of bins) await sql.query(`INSERT INTO bin VALUES (0x${h}, 'n')`);
    for (const [table, keys] of [
      [intTable('bigk', 'bigint'), ids],
      [intTable('deck', 'decimal(30,0)'), dids],
      [intTable('bin', 'binary(4)'), bins],
    ] as const) {
      const { seen, pages } = await paged(table, 2);
      expect(pages).toBe(Math.ceil(keys.length / 2));
      expect(seen).toEqual([...keys]);
      const some = await live().rows!(table, [col('name')], [keys[3], keys[1]]);
      expect(some.map((r) => r.key).sort()).toEqual([keys[1], keys[3]].sort());
    }
  });

  it("pages a uniqueidentifier key in SQL Server's own byte order, not the text order", async () => {
    await sql.query('CREATE TABLE guid (id uniqueidentifier PRIMARY KEY, name varchar(10))');
    const guids = [
      'ffffffff-ffff-ffff-ffff-000000000001',
      '00000000-0000-0000-0000-000000000002',
      '11111111-1111-1111-1111-000000000002',
      '00000000-0000-0000-0000-000000000003',
      'aaaaaaaa-0000-0000-0000-000000000003',
      'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11',
      '00000001-0000-0000-0000-000000000000',
    ];
    for (const g of guids) await sql.query(`INSERT INTO guid VALUES ('${g}', 'n')`);
    const table = intTable('guid', 'uniqueidentifier');
    const order = await server('guid', 'id', 'uniqueidentifier');
    // the test means something only if the server's order is not the text order
    expect(order).not.toEqual([...order].sort());
    for (const size of [1, 2, 3]) {
      const { seen, pages } = await paged(table, size);
      expect(seen).toEqual(order);
      expect(pages).toBe(Math.ceil(guids.length / size));
    }
    expect(seen_lower(order)).toBe(true);
    const rows = await live().rows!(table, [col('name')], [order[4], order[0]]);
    expect(rows.map((r) => r.key).sort()).toEqual([order[0], order[4]].sort());
  });

  it('pages a string key in the column collation: mixed case across pages, binary collation, 4-byte characters', async () => {
    await sql.query('CREATE TABLE ci (id varchar(20) PRIMARY KEY, name varchar(10))');
    const ci = [
      'banana',
      'Apple',
      'cherry',
      'Date',
      'apple2',
      'Elder',
      'fig',
      'GRAPE',
      'Zed',
      'zebra',
    ];
    for (const k of ci) await sql.query(`INSERT INTO ci VALUES ('${k}', 'n')`);
    await sql.query(
      'CREATE TABLE bn (id nvarchar(20) COLLATE Latin1_General_BIN2 PRIMARY KEY, name varchar(10))',
    );
    for (const k of ['a', 'B', 'c', 'D', 'e', 'F', '_x'])
      await sql.query(`INSERT INTO bn VALUES ('${k}', 'n')`);
    await sql.query(
      'CREATE TABLE em (id nvarchar(20) COLLATE Latin1_General_100_CI_AS_SC PRIMARY KEY, name varchar(10))',
    );
    // a collation without _SC ignores a 4-byte character when comparing ('😀a' = 'a'): the source itself would refuse the pair
    for (const k of ['😀a', '😀b', 'a', 'b', '😁', 'é', 'z', '日本'])
      await sql.query(`INSERT INTO em VALUES (N'${k}', 'n')`);
    for (const [table, type] of [
      ['ci', 'varchar(20)'],
      ['bn', 'nvarchar(20)'],
      ['em', 'nvarchar(20)'],
    ] as const) {
      const order = await server(table, 'id', type);
      for (const size of [1, 2, 3])
        expect((await paged(intTable(table, type), size)).seen).toEqual(order);
    }
    // the case-insensitive column order is not the byte order: the point of the test
    expect(await server('ci', 'id', 'varchar(20)')).not.toEqual(
      [...(await server('ci', 'id', 'varchar(20)'))].sort(),
    );
    // and the bucket of a key does not depend on its case being compared
    expect(
      (await live().buckets!(intTable('ci', 'varchar(20)'), [col('name')])).size,
    ).toBeGreaterThan(0);
  });

  it('refuses a key it cannot page exactly: float and real', async () => {
    await sql.query('CREATE TABLE badkey0 (id float PRIMARY KEY, name varchar(10))');
    await sql.query('CREATE TABLE badkey1 (id real PRIMARY KEY, name varchar(10))');
    const intro = await readMssql(dsn(), 'dbo');
    const files = new Map(
      intro.tables
        .filter((t) => t.name.startsWith('badkey'))
        .map((t) => [t.name, { name: t.name, fields: [{ name: 'name', type: 'varchar' }] }]),
    );
    const { jobs, pre } = buildJobs(intro, files);
    expect(jobs).toEqual([]);
    expect(pre.length).toBe(2);
    for (const r of pre) {
      expect(r.failed).toBe(true);
      expect(r.notes[0]).toMatch(/primary key id is .*keys cannot be paged exactly/);
    }
  });

  const GEO = (lat: string, lng: string, srid = 4326) =>
    `geography::Point(${lat}, ${lng}, ${srid})`;
  const P = (n: string) => col(n, 'location', 'geography');

  it('reads a geography point exactly: latitude and longitude, axes not swapped', async () => {
    await sql.query('CREATE TABLE pt (id int PRIMARY KEY, g geography)');
    await sql.query(
      `INSERT INTO pt VALUES (1, ${GEO('48.858370123456789', '2.294481123456789')}), (2, ${GEO('-33.8688', '-151.2093')}), (3, NULL)`,
    );
    const [r1, r2, r3] = await live().page(intTable('pt', 'int'), [P('g')], null, 10);
    expect(r1.vals[0]).toEqual({
      lat: Number('48.858370123456789'),
      lng: Number('2.294481123456789'),
    });
    expect(r2.vals[0]).toEqual({ lat: -33.8688, lng: -151.2093 });
    expect(r3.vals[0]).toBeNull();
  });

  it('fails the table on a geography value that is not a plain SRID 4326 point, with the value and the key', async () => {
    await sql.query('CREATE TABLE ptbad (id int PRIMARY KEY, g geography)');
    const run = async () =>
      (
        await runAdoptData({
          call: engine().call,
          src: live(),
          jobs: [{ table: intTable('ptbad', 'int'), cols: [P('g')] }],
          batch: 10,
          log: () => {},
        })
      )[0];
    await sql.query(`INSERT INTO ptbad VALUES (1, ${GEO('10', '20')})`);
    expect((await run()).failed).toBe(false);
    const cases: [string, RegExp][] = [
      [GEO('10', '20', 4269), /ptbad\.g \(key 2\).*not a Point of SRID 4326 \(other:Point:4269/],
      ["geography::STGeomFromText('POLYGON((0 0, 0 1, 1 1, 0 0))', 4326)", /other:Polygon:4326/],
      ["geography::STGeomFromText('LINESTRING(0 0, 1 1)', 4326)", /other:LineString:4326/],
      ["geography::STGeomFromText('POINT EMPTY', 4326)", /other:Point:4326:1/],
      ["geography::STGeomFromText('POINT(1 2 3)', 4326)", /other:Point:4326/],
    ];
    for (const [expr, re] of cases) {
      await sql.query('DELETE FROM ptbad WHERE id = 2');
      await sql.query(`INSERT INTO ptbad VALUES (2, ${expr})`);
      expect(await run()).toMatchObject({ failed: true, notes: [expect.stringMatching(re)] });
    }
  });

  it('syncs a point: a moved point is an update, the same point nothing', async () => {
    await sql.query('CREATE TABLE sp (id int PRIMARY KEY, g geography)');
    await sql.query(`INSERT INTO sp VALUES (1, ${GEO('48.5', '2.5')}), (2, ${GEO('49.5', '3.5')})`);
    const e = engine();
    const go = (sync: boolean) =>
      runAdoptData({
        sync,
        call: e.call,
        src: live(),
        jobs: [{ table: intTable('sp', 'int'), cols: [P('g')] }],
        batch: 10,
        log: () => {},
      });
    expect((await go(false))[0].copied).toBe(2);
    await go(true);
    expect((await go(true))[0].changedBuckets).toBe(0);
    await sql.query(`UPDATE sp SET g = ${GEO('48.50000000000001', '2.5')} WHERE id = 1`);
    const [rep] = await go(true);
    expect([rep.updated, rep.copied, rep.deleted]).toEqual([1, 0, 0]);
    expect(
      [...e.coll('sp').values()].map((r) => r.g).sort((a: any, b: any) => a.lat - b.lat),
    ).toEqual([
      { lat: 48.50000000000001, lng: 2.5 },
      { lat: 49.5, lng: 3.5 },
    ]);
  });

  it('folds a bucket hash to signed 64 bits in the source, as the CLI does (sums past 2^63)', async () => {
    await sql.query('CREATE TABLE fold (id int PRIMARY KEY, name varchar(10))');
    await sql.query(
      `INSERT INTO fold SELECT TOP 60 ROW_NUMBER() OVER (ORDER BY (SELECT 1)) - 1, 'n' FROM sys.all_objects`,
    );
    const table = intTable('fold', 'int'); // ids 0..59: bucket 0 holds all 60
    const cols = [col('name')];
    const buckets = await live().buckets!(table, cols);
    const idx = await live().index!(table, cols, [...buckets.keys()]);
    let past = 0;
    for (const [b, h] of buckets) {
      const raw = idx.get(b)!.reduce((a, x) => a + BigInt(x.hash), 0n);
      if (raw > 2n ** 63n - 1n || raw < -(2n ** 63n)) past++;
      expect(h).toBe(sumHashes(idx.get(b)!.map((x) => x.hash)));
      expect(BigInt(h)).toBeLessThan(2n ** 63n);
      expect(BigInt(h)).toBeGreaterThanOrEqual(-(2n ** 63n));
    }
    expect(past).toBeGreaterThan(0); // the fold was exercised
  });

  it('a dropped connection fails the run with a message and close() returns; no hang', async () => {
    const guard = <T>(p: Promise<T>, ms = 20000) =>
      Promise.race([
        p,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('HUNG')), ms)),
      ]);
    const victim = await openMssql(dsn());
    const [{ spid }] = await victim.query<{ spid: string }>(
      'SELECT CAST(@@SPID AS varchar(10)) AS spid',
    );
    // the handler is attached now: the rejection can land while the KILL is still awaited
    const running = victim.query("WAITFOR DELAY '00:00:30'").then(
      () => null,
      (e: Error & { code?: string }) => e,
    );
    await new Promise((r) => setTimeout(r, 500));
    await admin.query(`KILL ${Number(spid)}`);
    const err = await guard(running);
    expect(err).not.toBeNull();
    expect(String(err?.message)).not.toBe('HUNG');
    expect(err?.code).toBeDefined();
    // the next statement fails at once, and close() does not wait for an 'end' that was already emitted
    await expect(guard(victim.query('SELECT 1'))).rejects.toMatchObject({
      code: expect.any(String),
    });
    await guard(victim.close());
    await guard(victim.close());
  });

  it('a stalled statement fails after the URL requestTimeout', async () => {
    const u = new URL(dsn());
    u.searchParams.set('requestTimeout', '1000');
    const c = await openMssql(u.toString());
    const t0 = Date.now();
    const err = await c
      .query("WAITFOR DELAY '00:00:20'")
      .catch((e: Error & { code?: string }) => e);
    expect((err as Error & { code?: string }).code).toBe('ETIMEOUT');
    expect(Date.now() - t0).toBeLessThan(10000);
    await c.close();
  }, 30000);

  it('resolves an alias type to its system base type and never uses its (hostile) name', async () => {
    await sql.query('CREATE TYPE [evil]]; DROP TABLE aliased;--] FROM int NOT NULL');
    await sql.query(
      'CREATE TABLE aliased (id [evil]]; DROP TABLE aliased;--] PRIMARY KEY, name varchar(10))',
    );
    await sql.query("INSERT INTO aliased VALUES (1, 'a'), (2, 'b'), (3, 'c')");
    const intro = await readMssql(dsn(), 'dbo');
    const t = intro.tables.find((x) => x.name === 'aliased')!;
    expect(t.columns[0].sourceType).toBe('int');
    expect(t.columns[0].mapped.type).toBe('integer');
    expect((await paged(t, 2)).seen).toEqual(['1', '2', '3']);
    expect(
      (
        await sql.query<{ n: number }>(
          "SELECT COUNT(*) AS n FROM sys.tables WHERE name = 'aliased'",
        )
      )[0].n,
    ).toBe(1);
  });

  it('reads a datetime tick exactly, rounded to the microsecond, and pages a datetime key', async () => {
    await sql.query('CREATE TABLE dtk (id datetime PRIMARY KEY, name varchar(10))');
    await sql.query(
      "INSERT INTO dtk VALUES ('2020-01-01T00:00:00.003', 'a'), ('2020-01-01T00:00:00.007', 'b'), ('2020-01-01T00:00:00.010', 'c'), ('2020-01-01T00:00:00.997', 'd'), ('2020-01-01T23:59:59.997', 'e')",
    );
    const table = intTable('dtk', 'datetime');
    const { seen, pages } = await paged(table, 2);
    expect(pages).toBe(3);
    expect(seen).toEqual([
      '2020-01-01T00:00:00.0033333',
      '2020-01-01T00:00:00.0066667',
      '2020-01-01T00:00:00.0100000',
      '2020-01-01T00:00:00.9966667',
      '2020-01-01T23:59:59.9966667',
    ]);
    const got = await live().page(
      intTable('dtk', 'datetime'),
      [col('id2', 'datetime', 'datetime')].map((c) => ({ ...c, name: 'id' })),
      null,
      10,
    );
    expect(got.map((r) => r.vals[0])).toEqual([
      '2020-01-01 00:00:00.003333+00',
      '2020-01-01 00:00:00.006667+00',
      '2020-01-01 00:00:00.010000+00',
      '2020-01-01 00:00:00.996667+00',
      '2020-01-01 23:59:59.996667+00',
    ]);
  });

  it('hashes and copies a table of 200 columns (CONCAT allows 254 arguments)', async () => {
    const n = 200;
    const names = Array.from({ length: n }, (_, i) => `c${i}`);
    await sql.query(
      `CREATE TABLE wide (id int PRIMARY KEY, ${names.map((c) => `${c} nvarchar(10)`).join(', ')})`,
    );
    await sql.query(
      `INSERT INTO wide VALUES (1, ${names.map((_, i) => `N'v${i}'`).join(', ')}), (2, ${names.map(() => 'NULL').join(', ')})`,
    );
    const table = intTable('wide', 'int');
    const cols = names.map((c) => col(c));
    const e = engine();
    const go = (sync: boolean) =>
      runAdoptData({
        sync,
        call: e.call,
        src: live(),
        jobs: [{ table, cols }],
        batch: 10,
        log: () => {},
      });
    expect((await go(false))[0]).toMatchObject({ copied: 2, failed: false });
    await go(true);
    expect((await go(true))[0].changedBuckets).toBe(0);
    await sql.query("UPDATE wide SET c199 = N'changed' WHERE id = 2");
    expect((await go(true))[0].updated).toBe(1);
    const [r] = await live().rows!(table, cols, ['1']);
    expect(r.vals[199]).toBe('v199');
    expect(r.hash).toMatch(/^-?\d+$/);
    // a table with a key and nothing else is a CONCAT of one item
    await sql.query('CREATE TABLE only1 (id int PRIMARY KEY)');
    await sql.query('INSERT INTO only1 VALUES (1), (2)');
    expect((await live().page(intTable('only1', 'int'), [], null, 10)).map((x) => x.key)).toEqual([
      '1',
      '2',
    ]);
  });

  it('reads FLOAT and REAL exactly, as the stored value', async () => {
    await sql.query('CREATE TABLE fl (id int PRIMARY KEY, d float, f real)');
    const rows: [number, string, string][] = [
      [1, '0.30000000000000004', '16777217'],
      [2, '1.7976931348623157e308', '3.4028234e38'],
      [3, '2.3e-308', '0.1'],
      [4, '123456789.12345679', '1.5'],
      [5, '-1.5e-300', '-1.17549435e-38'],
      [6, '2.2250738585072014e-308', '1.17549435e-38'],
    ];
    for (const [id, d, f] of rows) await sql.query(`INSERT INTO fl VALUES (${id}, ${d}, ${f})`);
    const got = await live().page(
      intTable('fl', 'int'),
      [col('d', 'float', 'float'), col('f', 'real', 'real')],
      null,
      10,
    );
    for (const [i, [, d, f]] of rows.entries()) {
      expect(Number(got[i].vals[0])).toBe(Number(d));
      // the real as stored (single precision), widened without loss: 16777217 is stored as 16777216
      expect(Number(got[i].vals[1])).toBe(Math.fround(Number(f)));
    }
    expect(got[0].vals[1]).toBe(16777216);
  });

  it('refuses a fraction it cannot keep in microseconds, with the column and the key', async () => {
    await sql.query(
      'CREATE TABLE fr (id int PRIMARY KEY, tm time(7), dt2 datetime2(7), dto datetimeoffset(7))',
    );
    await sql.query(
      "INSERT INTO fr VALUES (1, '12:00:00.1234560', '2020-01-01T00:00:00.1234560', '2020-01-01T00:00:00.1234560+01:00')",
    );
    const cols = [
      col('tm', 'time', 'time(7)'),
      col('dt2', 'datetime', 'datetime2(7)'),
      col('dto', 'datetime', 'datetimeoffset(7)'),
    ];
    const [ok] = await live().page(intTable('fr', 'int'), cols, null, 10);
    expect(ok.vals).toEqual([
      '12:00:00.123456',
      '2020-01-01 00:00:00.123456+00',
      '2019-12-31 23:00:00.123456+00:00', // the instant, in UTC
    ]);
    for (const [c, v] of [
      ['tm', "'12:00:00.1234567'"],
      ['dt2', "'2020-01-01T00:00:00.1234567'"],
      ['dto', "'2020-01-01T00:00:00.1234567+01:00'"],
    ] as const) {
      await sql.query(
        `UPDATE fr SET tm = '12:00:00', dt2 = '2020-01-01', dto = '2020-01-01' WHERE id = 1`,
      );
      await sql.query(`UPDATE fr SET ${c} = ${v} WHERE id = 1`);
      const [rep] = await runAdoptData({
        call: engine().call,
        src: live(),
        jobs: [{ table: intTable('fr', 'int'), cols }],
        batch: 10,
        log: () => {},
      });
      expect(rep).toMatchObject({
        failed: true,
        notes: [
          expect.stringMatching(new RegExp(`fr\\.${c} \\(key 1\\): a digit past microseconds`)),
        ],
      });
    }
  });

  it('copies each type exactly, resolves a relation, refuses what has no counterpart, and a second run copies nothing', async () => {
    await sql.query('CREATE TABLE parent (pid int PRIMARY KEY, name nvarchar(30) NOT NULL)');
    await sql.query(`CREATE TABLE typed (
      id bigint NOT NULL PRIMARY KEY, b bit, ti tinyint, si smallint, i int, bi bigint,
      dec_ decimal(30,6), num numeric(10,2), mo money, smo smallmoney, f float, r real,
      c1 char(1), c5 char(5), vc varchar(40), vcm varchar(max), nc nchar(3), nvc nvarchar(40), nvm nvarchar(max),
      tx text, ntx ntext, u uniqueidentifier, d date, tm time(6), dt datetime, dt2 datetime2(6), sdt smalldatetime,
      dto datetimeoffset(6), bin binary(4), vb varbinary(max), img image, x xml, g geography,
      sv sql_variant, rv rowversion, comp AS (i * 2),
      parent_id int, CONSTRAINT fk_p FOREIGN KEY (parent_id) REFERENCES parent (pid))`);
    await sql.query("INSERT INTO parent VALUES (7, N'p7')");
    await sql.query(`INSERT INTO typed (id, b, ti, si, i, bi, dec_, num, mo, smo, f, r, c1, c5, vc, vcm, nc, nvc, nvm, tx, ntx,
        u, d, tm, dt, dt2, sdt, dto, bin, vb, img, x, g, sv, parent_id)
      VALUES (9223372036854775807, 1, 255, -32768, 2147483647, -9223372036854775808,
        123456789012345678901234.123456, 12345678.90, 922337203685477.5807, -214748.3648, 0.1, 1.5,
        N'é', 'ab', 'plain', 'long', N'日本', N'😀 ünï', N'nvm', 'text', N'ntext 😀',
        'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11', '2020-02-29', '23:59:59.123456', '2020-01-02T03:04:05.123',
        '2020-01-02T03:04:05.123456', '2020-01-02T03:05:00', '2020-01-02T03:04:05.123456+05:30',
        0x00ff10aa, 0x00ff10, 0x01, N'<a b="1"><c>é</c></a>', ${GEO('2', '1')}, 'variant', 7)`);
    await sql.query('INSERT INTO typed (id) VALUES (1)'); // every nullable column NULL
    const intro = await readMssql(dsn(), 'dbo');
    const { files, plan } = buildPlan(intro, 'dbo');
    const coll = new Map(Object.values(files).map((f) => [JSON.parse(f).name, JSON.parse(f)]));
    const { jobs: all } = buildJobs(intro, coll);
    const jobs = all.filter((j) => ['parent', 'typed'].includes(j.table.name));
    // the sql_variant, rowversion and computed columns are not copied
    expect(jobs[1].cols.map((c) => c.name)).not.toEqual(
      expect.arrayContaining(['sv', 'rv', 'comp']),
    );
    expect(
      plan.columns.find((c) => c.table === 'typed' && c.column === 'sv')!.field_type,
    ).toBeNull();
    const e = engine();
    const go = (sync = false) =>
      runAdoptData({ sync, call: e.call, src: live(), jobs, batch: 1, log: () => {} });
    const reps = await go();
    expect(reps.map((r) => [r.table, r.copied, r.refused.length, r.failed])).toEqual([
      ['parent', 1, 0, false],
      ['typed', 2, 0, false],
    ]);
    const [parent] = [...e.coll('parent').values()];
    const rows = [...e.coll('typed').values()];
    const full = rows.find((r) => r.b === true)!;
    expect(full).toMatchObject({
      b: true,
      ti: 255,
      si: -32768,
      i: '2147483647',
      bi: '-9223372036854775808',
      dec_: '123456789012345678901234.123456',
      num: '12345678.90',
      mo: '922337203685477.5807',
      smo: '-214748.3648',
      f: 0.1,
      r: 1.5,
      c1: 'é',
      c5: 'ab   ', // char(n) keeps its padding
      vc: 'plain',
      vcm: 'long',
      nc: '日本 ',
      nvc: '😀 ünï',
      nvm: 'nvm',
      tx: 'text',
      ntx: 'ntext 😀',
      u: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', // lower-case canonical
      d: '2020-02-29',
      tm: '23:59:59.123456',
      dt: '2020-01-02 03:04:05.123333+00', // a tick of 1/300 s, rounded to the microsecond
      dt2: '2020-01-02 03:04:05.123456+00',
      sdt: '2020-01-02 03:05:00+00',
      dto: '2020-01-01 21:34:05.123456+00:00', // the instant (offset +05:30 not kept)
      bin: 'AP8Qqg==',
      vb: 'AP8Q',
      img: 'AQ==',
      x: '<a b="1"><c>é</c></a>',
      g: { lat: 2, lng: 1 },
      parent_id: parent.id,
    });
    expect(full).not.toHaveProperty('sv');
    expect(full).not.toHaveProperty('rv');
    expect(full).not.toHaveProperty('comp');
    expect(
      [...e.coll('byod_key_map').values()].some((r) => r.source_key === '9223372036854775807'),
    ).toBe(true);
    const empty = rows.find((r) => r.b === null)!;
    expect(empty).toMatchObject({
      b: null,
      bi: null,
      dec_: null,
      mo: null,
      u: null,
      x: null,
      g: null,
      vb: null,
      parent_id: null,
    });

    // a second `adopt data` copies nothing; a sync finds nothing changed
    expect((await go()).map((r) => [r.copied, r.skipped])).toEqual([
      [0, 1],
      [0, 2],
    ]);
    await go(true);
    const i = e.mark();
    expect((await go(true)).every((r) => r.changedBuckets === 0)).toBe(true);
    expect(e.since(i).filter((c) => c.method !== 'GET')).toEqual([]);
    // an update is found by hash
    await sql.query("UPDATE typed SET vc = N'changed' WHERE id = 1");
    const [, t] = await go(true);
    expect([t.updated, t.copied, t.deleted]).toEqual([1, 0, 0]);
    // so is a change in a column of every other type
    for (const set of [
      'mo = 1.5',
      "x = N'<a/>'",
      'u = NEWID()',
      'ti = 3',
      "dto = '2020-01-01T00:00:00+00:00'",
      'bin = 0x01020304',
      "c5 = 'zz'",
    ]) {
      await sql.query(`UPDATE typed SET ${set} WHERE id = 1`);
      const [, u] = await go(true);
      expect([set, u.updated]).toEqual([set, 1]);
    }
  });
});
const seen_lower = (xs: string[]) => xs.every((x) => x === x.toLowerCase());

describe('adopt: the rate limit', () => {
  it('waits out a 429 instead of failing the write', async () => {
    let asked = 0;
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        ++asked === 1 ? new Response('{}', { status: 429 }) : Response.json({ id: 'x' }),
    });
    try {
      const r = await makeCall(
        `http://localhost:${server.port}`,
        'K',
        undefined,
        1,
      )('POST', '/x', {});
      expect([r.status, r.json, asked]).toEqual([200, { id: 'x' } as never, 2]);
    } finally {
      server.stop(true);
    }
  });
});
