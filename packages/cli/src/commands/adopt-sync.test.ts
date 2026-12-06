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
  mysqlSource,
  pgBucketExpr,
  pgHashExpr,
  pgSource,
  runAdoptData,
  sqliteRowHash,
  sqliteSource,
  xorHashes,
} from './adopt-data.js';
import { buildPlan, mysqlSession, openMysql, readMysql, type SrcTable } from './adopt.js';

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
