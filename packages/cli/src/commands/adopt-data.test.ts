import { describe, expect, it } from 'bun:test';
import {
  type Col,
  convertPg,
  convertSqlite,
  copyOrder,
  keyText,
  pgSelectExpr,
  runAdoptData,
} from './adopt-data.js';
import type { SrcTable } from './adopt.js';

describe('adopt data: values', () => {
  it('reads PostgreSQL exactly, per type', () => {
    expect(pgSelectExpr('b', 'bytea', 'bytea')).toContain('replace(encode(');
    expect(pgSelectExpr('p', 'decimal', 'money')).toBe('"p"::numeric::text');
    expect(pgSelectExpr('c', 'varchar', 'character(5)')).toContain('to_json');
    expect(pgSelectExpr('n', 'integer', 'bigint')).toBe('"n"::text');
    expect(pgSelectExpr('a', 'json', 'integer[]')).toBe('to_json("a")::text');
    expect(convertPg('9007199254740993', 'integer', 'bigint')).toBe('9007199254740993');
    expect(convertPg('123456789012345678901234.123456', 'decimal', 'numeric(40,6)')).toBe(
      '123456789012345678901234.123456',
    );
    expect(convertPg('(1.5,2.5)', 'location', 'point')).toEqual({ lat: 2.5, lng: 1.5 });
    expect(convertPg('2020-01-02 03:04:05.1', 'datetime', 'timestamp without time zone')).toBe(
      '2020-01-02 03:04:05.1+00',
    );
    expect(convertPg('2020-01-02 03:04:05+05', 'datetime', 'timestamp with time zone')).toBe(
      '2020-01-02 03:04:05+05',
    );
    expect(convertPg('{"a":[1]}', 'json', 'jsonb')).toEqual({ a: [1] });
    expect(convertPg('true', 'boolean', 'boolean')).toBe(true);
    expect(convertPg(null, 'integer', 'bigint')).toBeNull();
    expect(() => convertPg('x', 'location', 'point')).toThrow('not a point');
  });

  it('checks SQLite values per row, without rounding integers', () => {
    expect(convertSqlite(9007199254740993n, 'integer')).toBe('9007199254740993');
    expect(convertSqlite(5n, 'smallint')).toBe(5);
    expect(convertSqlite(1n, 'boolean')).toBe(true);
    expect(convertSqlite(new Uint8Array([0, 255, 16]), 'bytea')).toBe('AP8Q');
    expect(convertSqlite(19.99, 'decimal')).toBe('19.99');
    expect(() => convertSqlite(2n, 'boolean')).toThrow('not 0 or 1');
    expect(() => convertSqlite(1.5, 'integer')).toThrow('not an integer');
    expect(() => convertSqlite(1577934245n, 'datetime')).toThrow('not a text date');
    expect(() => convertSqlite('{x', 'json')).toThrow('not JSON text');
    expect(keyText(new Uint8Array([1, 171]))).toBe('01ab');
    expect(keyText(12n)).toBe('12');
  });
});

describe('adopt data: order', () => {
  it('puts targets first and defers self and cycle references', () => {
    const deps = new Map([
      [
        'person',
        [
          { field: 'org', target: 'org' },
          { field: 'boss', target: 'person' },
        ],
      ],
      ['org', []],
      ['a', [{ field: 'b_id', target: 'b' }]],
      ['b', [{ field: 'a_id', target: 'a' }]],
    ]);
    const { order, deferred } = copyOrder(deps);
    expect(order.indexOf('org')).toBeLessThan(order.indexOf('person'));
    expect(deferred.has('person.boss')).toBe(true);
    expect(deferred.has('person.org')).toBe(false);
    // a visits b first; b's reference back to a is the one deferred
    expect([...deferred].filter((x) => x.startsWith('a.') || x.startsWith('b.'))).toEqual([
      'b.a_id',
    ]);
    expect(order.indexOf('b')).toBeLessThan(order.indexOf('a'));
  });
});

// ── The run, against a fake engine ──────────────────────────────────────────

const table = (name: string, pk = 'id'): SrcTable => ({
  name,
  columns: [],
  pk: [pk],
  uniques: [],
  fks: [],
});
const col = (name: string, over: Partial<Col> = {}): Col => ({
  name,
  ftype: 'text',
  sourceType: 'text',
  required: false,
  ...over,
});

function fake(
  opts: {
    refuse?: (coll: string, records: any[]) => any;
    failKeyMap?: boolean;
    failDelete?: boolean;
  } = {},
) {
  const calls: { method: string; path: string; body?: any }[] = [];
  let n = 0;
  const call = async (method: string, path: string, body?: any) => {
    calls.push({ method, path, body });
    const reply = (status: number, json: unknown) => ({
      status,
      json: json as never,
      text: JSON.stringify(json),
    });
    if (method === 'GET') return reply(200, { records: [] });
    if (path.includes('byod_key_map') && opts.failKeyMap) return reply(500, { error: 'boom' });
    if (method === 'DELETE')
      return opts.failDelete ? reply(500, { error: 'nope' }) : reply(200, {});
    if (method === 'PATCH') return reply(200, {});
    const coll = path.split('/')[3];
    const refused = coll !== 'byod_key_map' && opts.refuse?.(coll, body.records);
    if (refused) return reply(422, { code: 'bulk_refused', errors: refused });
    if (coll === 'byod_key_map') return reply(201, { records: [] });
    return reply(201, { records: body.records.map(() => ({ id: `id${++n}` })) });
  };
  return { call, calls };
}
const srcOf = (
  data: Record<string, [string, unknown[]][]>,
  pairs: Record<string, Map<string, string>> = {},
) => ({
  async page(t: SrcTable, _c: Col[], after: unknown, limit: number) {
    return (data[t.name] ?? [])
      .filter(([k]) => after === null || k > (after as string))
      .slice(0, limit)
      .map(([k, vals]) => ({ key: k, raw: k, vals }));
  },
  async pairs(t: SrcTable, c: string) {
    return pairs[`${t.name}.${c}`] ?? new Map();
  },
});
const run = (f: ReturnType<typeof fake>, jobs: any[], data: any, pairs?: any, batch = 2) =>
  runAdoptData({ call: f.call, src: srcOf(data, pairs), jobs, batch, log: () => {} });

describe('adopt data: run', () => {
  it('copies in batches, writes the key map, resolves a reference through a non-key column', async () => {
    const f = fake();
    const jobs = [
      { table: table('org'), cols: [col('code')] },
      {
        table: table('person'),
        cols: [col('org_code', { ftype: 'm2o', ref: { target: 'org', refCol: 'code' } })],
      },
    ];
    const rep = await run(
      f,
      jobs,
      {
        org: [
          ['1', ['ACME']],
          ['2', ['GLOBEX']],
          ['3', ['X']],
        ],
        person: [['10', ['GLOBEX']]],
      },
      { 'org.code': new Map([['GLOBEX', '2']]) },
    );
    expect(rep.find((r) => r.table === 'org')!.copied).toBe(3);
    const posts = f.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/person/bulk'));
    expect(posts[0].body.records[0].org_code).toBe('id2'); // 2nd org row = id2
    expect(f.calls.filter((c) => c.path.endsWith('/org/bulk')).length).toBe(2); // 3 rows, batch 2
  });

  it('removes the batch again when the key map write fails, and says so when it cannot', async () => {
    const jobs = [{ table: table('t'), cols: [col('a')] }];
    let f = fake({ failKeyMap: true });
    let rep = await run(f, jobs, { t: [['1', ['x']]] });
    expect(f.calls.some((c) => c.method === 'DELETE' && c.body.ids[0] === 'id1')).toBe(true);
    expect(rep[0].failed).toBe(true);
    f = fake({ failKeyMap: true, failDelete: true });
    rep = await run(f, jobs, { t: [['1', ['x']]] });
    expect(rep[0].notes.join()).toContain('could NOT be removed');
    expect(rep[0].notes.join()).toContain('id1');
  });

  it('names a refused row by its source key, stops the table, lets an independent one continue', async () => {
    const f = fake({
      refuse: (c, r) => (c === 'bad' ? [{ index: 1, errors: ['label is required'] }] : null),
    });
    const jobs = [
      { table: table('bad'), cols: [col('label')] },
      { table: table('good'), cols: [col('a')] },
      {
        table: table('child'),
        cols: [col('p', { ftype: 'm2o', ref: { target: 'bad', refCol: 'id' } })],
      },
    ];
    const rep = await run(f, jobs, {
      bad: [
        ['k1', ['a']],
        ['k2', [null]],
      ],
      good: [['g1', ['a']]],
      child: [['c1', ['k1']]],
    });
    const by = (t: string) => rep.find((r) => r.table === t)!;
    expect(by('bad').refused).toEqual(['k2: label is required']);
    expect(by('good').copied).toBe(1);
    expect(by('child').notes.join()).toContain('depends on bad');
    expect(f.calls.some((c) => c.path.endsWith('/child/bulk'))).toBe(false);
  });

  it('refuses a batch whose reference has no mapping (never a silent null)', async () => {
    const f = fake();
    const jobs = [
      { table: table('org'), cols: [] },
      {
        table: table('p'),
        cols: [col('o', { ftype: 'm2o', ref: { target: 'org', refCol: 'id' } })],
      },
    ];
    const rep = await run(f, jobs, { org: [['1', []]], p: [['5', ['99']]] });
    expect(rep.find((r) => r.table === 'p')!.refused[0]).toContain(
      '5: o = 99 has no mapping in org',
    );
    expect(f.calls.some((c) => c.path.endsWith('/p/bulk'))).toBe(false);
  });

  it('inserts a self-reference null, then patches it; a required one cannot be deferred', async () => {
    const f = fake();
    const jobs = [
      {
        table: table('p'),
        cols: [col('boss', { ftype: 'm2o', ref: { target: 'p', refCol: 'id' } })],
      },
    ];
    const rep = await run(f, jobs, {
      p: [
        ['1', [null]],
        ['2', ['1']],
        ['3', ['2']],
      ],
    });
    const posted = f.calls
      .filter((c) => c.method === 'POST' && c.path.endsWith('/p/bulk'))
      .flatMap((c) => c.body.records);
    expect(posted.every((r: any) => r.boss === null)).toBe(true);
    const patch = f.calls.filter((c) => c.method === 'PATCH').flatMap((c) => c.body.records);
    expect(patch).toEqual([
      { id: 'id2', boss: 'id1' },
      { id: 'id3', boss: 'id2' },
    ]);
    expect(rep[0].patched).toBe(2);

    const f2 = fake();
    const rep2 = await run(
      f2,
      [
        {
          table: table('p'),
          cols: [col('boss', { ftype: 'm2o', required: true, ref: { target: 'p', refCol: 'id' } })],
        },
      ],
      { p: [['1', [null]]] },
    );
    expect(rep2[0].notes.join()).toContain('cannot be deferred');
    expect(f2.calls.some((c) => c.method === 'POST')).toBe(false);
  });
});
