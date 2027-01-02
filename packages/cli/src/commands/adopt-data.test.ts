import { describe, expect, it } from 'bun:test';
import {
  buildJobs,
  type Col,
  convertPg,
  convertMysql,
  convertSqlite,
  copyOrder,
  keyText,
  openRun,
  pgSelectExpr,
  runAdoptData,
} from './adopt-data.js';
import type { SrcTable } from './adopt.js';
import { withOperations } from './adopt-fake.js';

describe('adopt data: values', () => {
  it('refuses a JSON number a double would round, from every source', () => {
    const big = '{"id":12345678901234567890,"ok":[1.5,0.1,1e2,-0,9007199254740991]}';
    for (const read of [
      () => convertPg(big, 'json', 'jsonb'),
      () => convertMysql(big, 'json'),
      () => convertSqlite(big, 'json'),
    ]) {
      expect(read).toThrow('JSON number 12345678901234567890 cannot be copied exactly');
    }
    const fine = '{"ok":[1.5,0.1,1e2,1.50,9007199254740991,1.7976931348623157e308]}';
    expect(convertPg(fine, 'json', 'jsonb')).toEqual({
      ok: [1.5, 0.1, 100, 1.5, 9007199254740991, 1.7976931348623157e308],
    });
    expect(() => convertPg('[0.12345678901234567890]', 'json', 'jsonb')).toThrow(
      'cannot be copied exactly',
    );
    expect(() => convertPg('[1e400]', 'json', 'jsonb')).toThrow('cannot be copied exactly');
    expect(() => convertSqlite('{not json', 'json')).toThrow('not JSON text');
  });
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
    expect(() => convertPg('(200,10)', 'location', 'point')).toThrow('latitude 10, longitude 200');
    expect(() => convertPg('(10,95)', 'location', 'point')).toThrow('latitude 95, longitude 10');
    expect(convertPg('(-180,-90)', 'location', 'point')).toEqual({ lat: -90, lng: -180 });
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

function fake(opts: { refuse?: (coll: string, records: any[]) => any; failKeyMap?: boolean } = {}) {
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
    if (path.includes('byod_key_map') && opts.failKeyMap) return reply(500, { detail: 'boom' });
    if (method === 'DELETE') return reply(200, {});
    if (method === 'PATCH') return reply(200, {});
    const coll = path.split('/')[3];
    const refused = coll !== 'byod_key_map' && opts.refuse?.(coll, body.records);
    if (refused) return reply(422, { code: 'bulk_refused', errors: refused });
    if (coll === 'byod_key_map') return reply(201, { records: [] });
    return reply(201, { records: body.records.map(() => ({ id: `id${++n}` })) });
  };
  return { call: withOperations(call), calls };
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

describe('adopt data: into a collection there is already', () => {
  const column = (name: string, type: string | null = 'text', sourceType = 'text') => ({
    name,
    sourceType,
    nullable: true,
    generated: false,
    mapped: { type, changes: false, note: type ? '' : `type ${sourceType} has no counterpart` },
  });
  const car = {
    ...table('car'),
    columns: [
      column('id', 'integer', 'integer'),
      column('plate'),
      column('km', 'integer', 'integer'),
      column('owner_id', 'integer', 'integer'),
      column('shape', null, 'polygon'),
      column('password'),
      column('colour'),
    ],
    fks: [{ cols: ['owner_id'], refTable: 'owner', refCols: ['id'], onDelete: '', onUpdate: '' }],
  } as SrcTable;
  const owner = {
    ...table('owner'),
    columns: [column('id', 'integer', 'integer'), column('name')],
  };
  const intro = {
    kind: 'postgres' as const,
    tables: [car, owner as SrcTable],
    manual: { policies: [], triggers: [], functions: [], views: [] },
  };
  const vehicles = {
    name: 'fleet_vehicles',
    fields: [
      { name: 'plate', type: 'text', required: true },
      { name: 'odometer', type: 'decimal' },
      { name: 'customer', type: 'm2o', options: { related_collection: 'contacts' } },
      { name: 'shape', type: 'json' },
      { name: 'password', type: 'text' },
      { name: 'state', type: 'text', required: true, defaultValue: 'active' },
      { name: 'number', type: 'text', writtenBy: 'actions' },
    ],
  };
  const contacts = { name: 'contacts', fields: [{ name: 'name', type: 'text', required: true }] };
  const goes = (file: any, fields: [string, string][] = [], accepted: string[] = []) => ({
    file,
    fields: new Map(fields),
    accepted: new Set(accepted),
  });
  const renamed: [string, string][] = [
    ['km', 'odometer'],
    ['owner_id', 'customer'],
  ];

  it('fills the fields its columns match or name, and says what is left out', async () => {
    const into = new Map([
      ['car', goes(vehicles, renamed)],
      ['owner', goes(contacts)],
    ]);
    const { jobs, pre } = buildJobs(intro, new Map(), new Map(), into);
    expect(pre.map((r) => r.notes)).toEqual([
      [
        'rows go into fleet_vehicles',
        'not copied, fleet_vehicles has no field to fill from: shape (type polygon has no counterpart), colour',
        'not copied, looks like a password hash and is not accepted: password',
      ],
      ['rows go into contacts'],
    ]);
    const f = fake();
    await run(f, jobs, { car: [['7', ['B 1', '120', '3']]], owner: [['3', ['Ana']]] });
    const sent = (name: string) => f.calls.find((c) => c.path === `/api/data/${name}/bulk`)?.body;
    expect(sent('contacts').records).toEqual([{ name: 'Ana' }]);
    // The value as the source holds it, the link by the key map.
    expect(sent('fleet_vehicles').records).toEqual([
      { plate: 'B 1', odometer: '120', customer: 'id1' },
    ]);
    // The key map goes by the table, so the other tables' keys and `adopt sync` find it.
    const maps = f.calls.filter((c) => c.path === '/api/data/byod_key_map/bulk');
    expect(maps.map((c) => c.body.records[0].collection)).toEqual(['owner', 'car']);
    expect(f.calls.some((c) => c.path.startsWith('/api/data/car'))).toBe(false);
  });

  const refusal = (file: any, fields?: [string, string][]) => {
    const { jobs, pre } = buildJobs(
      intro,
      new Map(),
      new Map(),
      new Map([['car', goes(file, fields)]]),
    );
    expect(jobs).toEqual([]);
    expect(pre[0]!.failed).toBe(true);
    return pre[0]!.notes.join('\n');
  };
  it('refuses the table before any write when its rows cannot fit', () => {
    const needs = {
      ...vehicles,
      fields: [...vehicles.fields, { name: 'vin', type: 'text', required: true }],
    };
    expect(refusal(needs)).toContain('fleet_vehicles requires vin, which no column fills');
    expect(refusal({ ...vehicles, writtenBy: 'actions' })).toContain(
      "only its extension's actions",
    );
    expect(refusal(vehicles, [['km', 'mileage']])).toContain('km to mileage');
    const linked = {
      ...vehicles,
      fields: vehicles.fields.map((f) => (f.name === 'customer' ? { ...f, required: true } : f)),
    };
    expect(refusal(linked, renamed)).toContain('a required field would be empty');
  });

  it('a link follows only a table that goes into the collection the field links to', () => {
    const own = new Map([['owner', { name: 'owner', fields: [{ name: 'name', type: 'text' }] }]]);
    const { jobs, pre } = buildJobs(
      intro,
      own,
      new Map(),
      new Map([['car', goes(vehicles, renamed)]]),
    );
    expect(pre.find((r) => r.table === 'car')!.notes).toContain(
      'customer links to contacts, and owner goes into owner: not copied',
    );
    expect(jobs.find((j) => j.table.name === 'car')!.cols.map((c) => c.name)).toEqual([
      'plate',
      'km',
    ]);
  });

  it('says that a file has no table in the source', () => {
    const { pre } = buildJobs(intro, new Map([['fleet_vehicles', vehicles]]));
    expect(pre[0]!.notes[0]).toContain('the source has no table fleet_vehicles: nothing copied');
  });
});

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

  it('keeps when the source made a row, beside the moment the engine writes', async () => {
    const t = table('note');
    const plain = { nullable: true, generated: false, sourceType: 'timestamp with time zone' };
    const mapped = { type: 'datetime', changes: false, note: '' };
    t.columns = [
      { name: 'id', ...plain, mapped },
      { name: 'created_at', ...plain, mapped },
    ];
    const file = { name: 'note', fields: [{ name: 'source_created_at', type: 'datetime' }] };
    const intro = {
      kind: 'postgres' as const,
      tables: [t],
      manual: { policies: [], triggers: [], functions: [], views: [] },
    };
    const { jobs } = buildJobs(intro, new Map([['note', file]]));
    expect(jobs[0]!.cols).toMatchObject([{ name: 'created_at', field: 'source_created_at' }]);
    const f = fake();
    await run(f, jobs, { note: [['1', ['2019-05-04 03:02:01+00']]] });
    const sent = f.calls.find((c) => c.path.endsWith('/note/bulk'))!;
    expect(sent.body.records).toEqual([{ source_created_at: '2019-05-04 03:02:01+00' }]);
  });

  it('sends the rows and their keys in one request, and stops when it is refused', async () => {
    const f = fake({ failKeyMap: true });
    const sent: string[] = [];
    const rep = await runAdoptData({
      call: (m, p, b, t) => {
        if (m !== 'GET') sent.push(`${m} ${p}`);
        return f.call(m, p, b, t);
      },
      src: srcOf({ t: [['1', ['x']]] }),
      jobs: [{ table: table('t'), cols: [col('a')] }],
      batch: 10,
      log: () => {},
    });
    expect(sent).toEqual(['POST /api/data']);
    expect(rep[0]).toMatchObject({ failed: true, copied: 0 });
    expect(rep[0]!.notes.join()).toContain('batch refused: 500 boom');
  });

  it('names a refused row by its source key, stops the table, lets an independent one continue', async () => {
    const f = fake({
      refuse: (c, r) =>
        c === 'bad' ? [{ pointer: '/records/1/label', detail: 'label is required' }] : null,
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
    expect(by('bad').refused).toEqual(['k2: label: label is required']);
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

// ── User references and tenants (ADR 0054 slice 3b2) ────────────────────────

/** A stateful fake: key maps per (tenant, collection), rows written per tenant. */
function fakeStore(preset: Record<string, [string, string][]> = {}) {
  const maps = new Map<string, { source_key: string; record_id: string }[]>();
  const kk = (t: string | undefined, c: string) => `${t ?? ''}|${c}`;
  for (const [k, v] of Object.entries(preset))
    maps.set(
      kk(undefined, k),
      v.map(([source_key, record_id]) => ({ source_key, record_id })),
    );
  const writes: { tenant?: string; coll: string; records: any[] }[] = [];
  let n = 0;
  const call = async (method: string, path: string, body?: any, tenant?: string) => {
    const reply = (status: number, json: unknown) => ({
      status,
      json: json as never,
      text: JSON.stringify(json),
    });
    if (method === 'GET') {
      const p = new URL(`http://x${path}`).searchParams;
      return reply(200, {
        records: maps.get(kk(tenant, p.get('collection[eq]')!)) ?? [],
      });
    }
    const coll = path.split('/')[3];
    if (coll === 'byod_key_map') {
      for (const r of body.records) {
        const k = kk(tenant, r.collection);
        maps.set(k, [...(maps.get(k) ?? []), { source_key: r.source_key, record_id: r.record_id }]);
      }
      return reply(201, { records: [] });
    }
    writes.push({ tenant, coll, records: body.records });
    return reply(201, { records: body.records.map(() => ({ id: `id${++n}` })) });
  };
  return { call: withOperations(call), writes, maps };
}
const tenants = [
  { id: 't-a-id', slug: 'a' },
  { id: 't-b-id', slug: 'b' },
];
const runT = (f: ReturnType<typeof fakeStore>, jobs: any[], data: any, extra: any = {}) =>
  runAdoptData({
    call: f.call,
    src: srcOf(data),
    jobs,
    batch: 10,
    log: () => {},
    tenants,
    ...extra,
  });
const byTenantCol = (name: string, cols: Col[] = [], tenant: any = { column: 'org' }) => ({
  table: table(name),
  cols: [...cols, col('org', { hidden: true })],
  tenant,
  tenantIdx: cols.length,
});

describe('adopt data: user references', () => {
  const userRef = col('owner', {
    ftype: 'text',
    ref: { target: 'auth.users', refCol: 'id' },
    userRef: true,
  });

  it('resolves a reference to the users table through the users key map', async () => {
    const f = fakeStore({ 'auth.users': [['u1', 'E1']] });
    const rep = await run2(f, [{ table: table('post'), cols: [userRef] }], {
      post: [['p1', ['u1']]],
    });
    expect(f.writes[0].records).toEqual([{ owner: 'E1' }]);
    expect(rep[0].copied).toBe(1);
  });

  it('refuses a batch with an unmapped user, naming the key and saying to run adopt users', async () => {
    const f = fakeStore({ 'auth.users': [['u1', 'E1']] });
    const rep = await run2(f, [{ table: table('post'), cols: [userRef] }], {
      post: [
        ['p1', ['u1']],
        ['p2', ['u9']],
      ],
    });
    expect(f.writes).toEqual([]);
    expect(rep[0].refused[0]).toContain('p2: owner = u9 has no mapping in auth.users');
    expect(rep[0].refused[0]).toContain('adopt users');
  });
  const run2 = (f: ReturnType<typeof fakeStore>, jobs: any[], data: any) => runT(f, jobs, data);
});

describe('adopt data: tenant per row', () => {
  it('refuses a row already copied into another tenant, naming both, and writes nothing', async () => {
    const f = fakeStore();
    const mk = (tenant: any) => [
      {
        table: table('t'),
        cols: [col('a')],
        ...(tenant ? { tenant } : {}),
      },
    ];
    await runT(f, mk(undefined), { t: [['1', ['x']]] }); // first run: base tenant
    const writes = f.writes.length;
    const rep = await runT(f, mk({ constant: 'a' }), { t: [['1', ['x']]] }); // plan gained a tenant
    expect(f.writes.length).toBe(writes);
    expect(rep[0].refused[0]).toBe(
      '1: already copied in tenant the default tenant, now mapped to a',
    );
  });

  it('refuses a user reference to someone who is not a member of the row tenant', async () => {
    const f = fakeStore({
      'auth.users': [
        ['u1', 'E1'],
        ['u2', 'E2'],
      ],
    });
    const userRef = col('owner', { ref: { target: 'auth.users', refCol: 'id' }, userRef: true });
    const job = () => [
      {
        table: table('post'),
        cols: [userRef, col('org', { hidden: true })],
        tenant: { column: 'org' },
        tenantIdx: 1,
      },
    ];
    const rep = await runT(
      f,
      job(),
      {
        post: [
          ['p1', ['u1', 'a']],
          ['p2', ['u2', 'a']],
        ],
      },
      { members: async () => new Set(['E1']) },
    );
    expect(f.writes).toEqual([]);
    expect(rep[0].refused).toEqual([
      '2'.replace('2', 'p2') +
        ': owner = u2 is not a member of tenant a: run `zveltio adopt users --tenant a` first',
    ]);
  });

  it('sends each row to the tenant its column names (id or slug), key map rows in that tenant', async () => {
    const f = fakeStore();
    const rep = await runT(f, [byTenantCol('t', [col('a')])], {
      t: [
        ['1', ['x', 'a']],
        ['2', ['y', 't-b-id']],
        ['3', ['z', 'b']],
      ],
    });
    expect(f.writes.map((w) => [w.tenant, w.records.length])).toEqual([
      ['a', 1],
      ['b', 2],
    ]);
    expect(f.writes[0].records).toEqual([{ a: 'x' }]); // the tenant column is not a field
    expect(f.maps.get('a|t')!.map((r) => r.source_key)).toEqual(['1']);
    expect(f.maps.get('b|t')!.map((r) => r.source_key)).toEqual(['2', '3']);
    expect(rep[0].copied).toBe(3);
  });

  it('re-runs skip rows mapped in their own tenant', async () => {
    const f = fakeStore();
    const jobs = () => [byTenantCol('t', [col('a')])];
    const data = {
      t: [
        ['1', ['x', 'a']],
        ['2', ['y', 'b']],
      ],
    };
    await runT(f, jobs(), data);
    const again = await runT(f, jobs(), data);
    expect(again[0].skipped).toBe(2);
    expect(f.writes.length).toBe(2);
  });

  it('refuses the whole batch before any write when a value is not a tenant', async () => {
    const f = fakeStore();
    const rep = await runT(f, [byTenantCol('t', [col('a')])], {
      t: [
        ['1', ['x', 'a']],
        ['2', ['y', 'nope']],
        ['3', ['z', null]],
      ],
    });
    expect(f.writes).toEqual([]);
    expect(f.maps.size).toBe(0);
    expect(rep[0].refused).toEqual([
      '2: tenant value nope is not a tenant (id or slug)',
      '3: tenant value null is not a tenant (id or slug)',
    ]);
    expect(rep[0].failed).toBe(true);
  });

  it('a constant tenant sends every row there; an unknown constant refuses the table', async () => {
    let f = fakeStore();
    await runT(f, [{ table: table('t'), cols: [col('a')], tenant: { constant: 'b' } }], {
      t: [['1', ['x']]],
    });
    expect(f.writes[0].tenant).toBe('b');
    f = fakeStore();
    const rep = await runT(
      f,
      [{ table: table('t'), cols: [col('a')], tenant: { constant: 'zz' } }],
      {
        t: [['1', ['x']]],
      },
    );
    expect(f.writes).toEqual([]);
    expect(rep[0].notes.join()).toContain('zz is not a tenant');
  });

  it('refuses a row whose m2o target landed in another tenant, writes the others', async () => {
    const f = fakeStore();
    const m2o = col('parent', { ftype: 'm2o', ref: { target: 'org_t', refCol: 'id' } });
    const jobs = [byTenantCol('org_t', []), byTenantCol('child', [m2o])];
    const rep = await runT(f, jobs, {
      org_t: [
        ['o1', ['a']],
        ['o2', ['b']],
      ],
      child: [
        ['c1', ['o1', 'a']], // same tenant: fine
        ['c2', ['o2', 'a']], // o2 is in b
      ],
    });
    const child = rep.find((r) => r.table === 'child')!;
    expect(child.refused[0]).toContain('c2: parent = o2 is in org_t in another tenant');
    expect(f.writes.some((w) => w.coll === 'child')).toBe(false); // the page is refused whole
  });
});

describe('adopt data: jobs', () => {
  it('a column with a foreign key to the users table is a user reference; a tenant column is read hidden', () => {
    const mapped = { type: 'uuid', changes: false, note: '' };
    const c = (name: string) => ({
      name,
      sourceType: 'uuid',
      nullable: true,
      generated: false,
      mapped,
    });
    const intro = {
      kind: 'postgres' as const,
      manual: { policies: [], triggers: [], functions: [], views: [] },
      users: {
        kind: 'supabase' as const,
        schema: 'auth',
        table: 'users',
        key: 'auth.users',
        idCol: 'id',
        emailCol: 'email',
        hashCol: 'encrypted_password',
        nameExpr: null,
        verifiedExpr: null,
        blockedExpr: null,
        untilExpr: null,
        local: false,
        count: 1,
      },
      tables: [
        {
          name: 'post',
          columns: [c('id'), c('owner'), c('org')],
          pk: ['id'],
          uniques: [],
          fks: [
            {
              cols: ['owner'],
              refTable: 'users',
              refSchema: 'auth',
              refCols: ['id'],
              onDelete: 'NO ACTION',
              onUpdate: 'NO ACTION',
            },
          ],
        },
      ],
    };
    const files = new Map([['post', { name: 'post', fields: [{ name: 'owner', type: 'text' }] }]]);
    const { jobs } = buildJobs(intro, files, new Map([['post', { column: 'org' }]]));
    const [owner, org] = jobs[0].cols;
    expect(owner).toMatchObject({ userRef: true, ref: { target: 'auth.users', refCol: 'id' } });
    expect(org).toMatchObject({ name: 'org', hidden: true });
    expect(jobs[0].tenantIdx).toBe(1);
  });
});

// ── File references (ADR 0054 slice 3b3) ────────────────────────────────────

describe('adopt data: file references', () => {
  const fileRef = col('cover', {
    ftype: 'file',
    sourceType: 'uuid',
    ref: { target: 'directus_files', refCol: 'id' },
    fileRef: true,
  });
  const stored: Record<string, any> = {
    E1: { id: 'E1', original_name: 'cover.png', size: '1234', mimetype: 'image/png' },
  };
  /** The store, with `GET /api/storage/:id` answered from `stored`. */
  const withStorage = (f: ReturnType<typeof fakeStore>) => ({
    ...f,
    call: async (method: string, path: string, body?: any, tenant?: string) =>
      path.startsWith('/api/storage/')
        ? stored[path.split('/')[3]]
          ? { status: 200, json: { file: stored[path.split('/')[3]] }, text: '' }
          : { status: 404, json: { detail: 'File not found' }, text: '' }
        : f.call(method, path, body, tenant),
  });
  const runF = (f: ReturnType<typeof fakeStore>, data: any, extra: any = {}) =>
    runT(withStorage(f) as never, [{ table: table('post'), cols: [fileRef] }], data, extra);

  it('writes the file as { id, name, size, type } from the key map and the stored file', async () => {
    const f = fakeStore({ directus_files: [['d1', 'E1']] });
    const rep = await runF(f, {
      post: [
        ['p1', ['d1']],
        ['p2', [null]],
      ],
    });
    expect(f.writes[0].records).toEqual([
      { cover: { id: 'E1', name: 'cover.png', size: 1234, type: 'image/png' } },
      { cover: null },
    ]);
    expect(rep[0].copied).toBe(2);
  });

  it('refuses a row whose file has no mapping, saying to run adopt files', async () => {
    const f = fakeStore({ directus_files: [['d1', 'E1']] });
    const rep = await runF(f, { post: [['p1', ['d9']]] });
    expect(f.writes).toEqual([]);
    expect(rep[0].refused[0]).toContain('p1: cover = d9 has no mapping in directus_files');
    expect(rep[0].refused[0]).toContain('adopt files');
  });

  it('refuses a row whose file went to another tenant', async () => {
    const f = fakeStore();
    f.maps.set('b|directus_files', [{ source_key: 'd1', record_id: 'E1' }]);
    const rep = await runT(
      withStorage(f) as never,
      [
        {
          table: table('post'),
          cols: [fileRef, col('org', { hidden: true })],
          tenant: { constant: 'a' },
        },
      ],
      { post: [['p1', ['d1', 'a']]] },
    );
    expect(f.writes).toEqual([]);
    expect(rep[0].refused[0]).toContain('in another tenant than the row (a)');
  });

  it('a column with a foreign key to the files table is a file reference', () => {
    const mapped = { type: 'uuid', changes: false, note: '' };
    const c = (name: string) => ({
      name,
      sourceType: 'uuid',
      nullable: true,
      generated: false,
      mapped,
    });
    const intro = {
      kind: 'postgres' as const,
      manual: { policies: [], triggers: [], functions: [], views: [] },
      files: {
        kind: 'directus' as const,
        schema: 'public',
        table: 'directus_files',
        key: 'directus_files',
        idCol: 'id',
        pathExpr: '"filename_disk"',
        nameExpr: '"filename_disk"',
        ownerExpr: null,
        publicExpr: null,
        folders: null,
        local: true,
        count: 1,
      },
      tables: [
        {
          name: 'post',
          columns: [c('id'), c('cover')],
          pk: ['id'],
          uniques: [],
          fks: [
            {
              cols: ['cover'],
              refTable: 'directus_files',
              refSchema: 'public',
              refCols: ['id'],
              onDelete: 'NO ACTION',
              onUpdate: 'NO ACTION',
            },
          ],
        },
      ],
    };
    const coll = new Map([['post', { name: 'post', fields: [{ name: 'cover', type: 'file' }] }]]);
    expect(buildJobs(intro, coll).jobs[0].cols[0]).toMatchObject({
      fileRef: true,
      ref: { target: 'directus_files', refCol: 'id' },
    });
  });
});

describe('adopt runs: byod_runs', () => {
  const fake = (postStatus = 201, probeStatus = 200) => {
    const sent: { method: string; path: string; body?: any }[] = [];
    const call = async (method: string, path: string, body?: unknown) => {
      sent.push({ method, path, body });
      return { status: method === 'GET' ? probeStatus : postStatus, json: null, text: '' };
    };
    return { sent, call };
  };
  const fail = (m: string): never => {
    throw new Error(m);
  };

  it('refuses before any write when byod_runs is missing', async () => {
    const { call } = fake(201, 404);
    await expect(openRun(call, 'data', 'postgres:public', fail)).rejects.toThrow(
      'developer/byod 2.3.0',
    );
  });

  it('records status, capped refusals and the count, never more than the report', async () => {
    const { sent, call } = fake();
    const finish = await openRun(call, 'sync', 'mysql:shop', fail);
    const refused = Array.from({ length: 60 }, (_, i) => `row ${i}`);
    await finish([
      { table: 'a', refused: [], failed: false },
      { table: 'b', refused, failed: false },
    ] as never);
    const row = sent.at(-1)!;
    expect(row.method).toBe('POST');
    expect(row.path).toBe('/api/data/byod_runs');
    expect(row.body.status).toBe('refused');
    expect(row.body.step).toBe('sync');
    expect(row.body.source).toBe('mysql:shop');
    expect(row.body.report[1].refused).toHaveLength(50);
    expect(row.body.report[1].refused_count).toBe(60);
    expect(row.body.error).toBeNull();

    await finish([{ refused: [], failed: false }]);
    expect(sent.at(-1)!.body.status).toBe('completed');
    await finish([{ refused: [], failed: true }]);
    expect(sent.at(-1)!.body.status).toBe('failed');
    await finish(null, 'ECONNREFUSED');
    expect(sent.at(-1)!.body).toMatchObject({
      status: 'failed',
      report: null,
      error: 'ECONNREFUSED',
    });
  });

  it('a run it cannot record ends the command with exit code 1', async () => {
    const { call } = fake(403);
    const finish = await openRun(call, 'users', 'postgres:public', fail);
    const before = process.exitCode;
    await finish([{ refused: [], failed: false }]);
    expect(process.exitCode).toBe(1);
    process.exitCode = before ?? 0;
  });
});
