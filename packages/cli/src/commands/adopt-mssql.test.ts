import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  buildJobs,
  convertMssql,
  mssqlBucketExpr,
  mssqlHashExpr,
  mssqlKeyCast,
  mssqlSource,
  printReport,
  mssqlValExpr,
  sumHashes,
} from './adopt-data.js';
import {
  buildPlan,
  mssqlColumnType,
  mssqlNotes,
  openMssql,
  parseMssqlUrl,
  readMssql,
  sourceKind,
  sourceSchema,
  unacceptedChanges,
} from './adopt.js';
import { mapMssqlType } from './adopt-map.js';

const map = (dataType: string, columnType = dataType) => mapMssqlType({ dataType, columnType });

describe('adopt: SQL Server type map', () => {
  it('maps integers, bit, numbers; money needs accepting', () => {
    expect(map('bit').type).toBe('boolean');
    expect(map('tinyint').type).toBe('smallint');
    expect(map('smallint').type).toBe('smallint');
    expect(map('int').type).toBe('integer');
    expect(map('bigint').type).toBe('integer');
    expect(map('decimal', 'decimal(30,6)').type).toBe('decimal');
    expect(map('numeric', 'numeric(10,2)').type).toBe('decimal');
    expect(map('float').type).toBe('float');
    expect(map('real').type).toBe('real');
    expect(map('money')).toMatchObject({ type: 'decimal', changes: true });
    expect(map('smallmoney')).toMatchObject({ type: 'decimal', changes: true });
  });
  it('maps text, binary, ids; a wider char becomes varchar and needs accepting', () => {
    expect(map('char', 'char(1)')).toMatchObject({ type: 'char', changes: false });
    expect(map('nchar', 'nchar(1)')).toMatchObject({ type: 'char', changes: false });
    expect(map('char', 'char(5)')).toMatchObject({ type: 'varchar', changes: true });
    expect(map('nchar', 'nchar(3)')).toMatchObject({ type: 'varchar', changes: true });
    expect(map('varchar', 'varchar(20)')).toMatchObject({ type: 'varchar', changes: false });
    expect(map('nvarchar', 'nvarchar(40)').type).toBe('varchar');
    expect(map('varchar', 'varchar(max)').type).toBe('text');
    expect(map('nvarchar', 'nvarchar(max)').type).toBe('text');
    expect(map('text').type).toBe('text');
    expect(map('ntext').type).toBe('text');
    expect(map('uniqueidentifier').type).toBe('uuid');
    for (const t of ['binary', 'varbinary', 'image']) expect(map(t).type).toBe('bytea');
    expect(map('xml')).toMatchObject({ type: 'xml', changes: false });
  });
  it('maps dates: no zone is declared, datetimeoffset and time change form', () => {
    expect(map('date').type).toBe('date');
    for (const t of ['datetime2', 'smalldatetime'])
      expect(map(t)).toMatchObject({ type: 'datetime', changes: false });
    // datetime ticks are 1/300 s: rounded to the microsecond, so the person accepts
    expect(map('datetime')).toMatchObject({ type: 'datetime', changes: true });
    expect(map('datetime').note).toContain('1/300 s; rounded to the microsecond');
    expect(map('datetimeoffset')).toMatchObject({ type: 'datetime', changes: true });
    expect(map('datetimeoffset').note).toContain('offset is lost');
    expect(map('time', 'time(7)')).toMatchObject({ type: 'time', changes: false });
  });
  it('maps geography to location, refuses the rest with a note', () => {
    expect(map('geography')).toMatchObject({ type: 'location', changes: false });
    for (const t of ['geometry', 'sql_variant', 'hierarchyid', 'mystery']) {
      const m = map(t);
      expect(m.type).toBeNull();
      expect(m.note).toContain('no counterpart');
    }
  });
  it('writes a type as the catalog gives it', () => {
    const r = (data_type: string, max_len = 0, prec = 0, scale = 0) =>
      mssqlColumnType({ data_type, max_len, prec, scale });
    expect(r('nvarchar', 80)).toBe('nvarchar(40)');
    expect(r('nvarchar', -1)).toBe('nvarchar(max)');
    expect(r('varchar', 20)).toBe('varchar(20)');
    expect(r('varbinary', -1)).toBe('varbinary(max)');
    expect(r('decimal', 17, 30, 6)).toBe('decimal(30,6)');
    expect(r('datetime2', 8, 27, 7)).toBe('datetime2(7)');
    expect(r('time', 5, 16, 3)).toBe('time(3)');
    expect(r('uniqueidentifier', 16)).toBe('uniqueidentifier');
  });
});

describe('adopt: SQL Server URL', () => {
  it('knows its sources and schema', () => {
    expect(sourceKind('mssql://u@h/d')).toBe('mssql');
    expect(sourceKind('SQLSERVER://u@h/d')).toBe('mssql');
    expect(sourceKind('mysql://u@h/d')).toBe('mysql');
    expect(sourceKind('sqlite:./x.db')).toBe('sqlite');
    expect(sourceSchema('mssql', 'mssql://u@h/d')).toBe('dbo');
    expect(sourceSchema('mssql', 'mssql://u@h/d', 'sales')).toBe('sales');
    expect(sourceSchema('postgres', 'postgres://u@h/d')).toBe('public');
  });
  it('parses the target and TLS settings; encryption is on unless said off', () => {
    expect(parseMssqlUrl('mssql://sa:p%40ss@db.example:11433/my%20db')).toEqual({
      host: 'db.example',
      port: 11433,
      database: 'my db',
      user: 'sa',
      password: 'p@ss',
      encrypt: true,
      trustServerCertificate: false,
      requestTimeout: 600000,
    });
    expect(
      parseMssqlUrl('sqlserver://u@h/d?encrypt=false&trustServerCertificate=true'),
    ).toMatchObject({ port: 1433, encrypt: false, trustServerCertificate: true });
  });
  it('takes a request timeout from the URL, and refuses one that is not a number of milliseconds', () => {
    expect(parseMssqlUrl('mssql://u@h/d').requestTimeout).toBe(600_000);
    expect(parseMssqlUrl('mssql://u@h/d?requestTimeout=2500').requestTimeout).toBe(2500);
    for (const bad of ['0', '-1', 'soon', '1.5'])
      expect(() => parseMssqlUrl(`mssql://u@h/d?requestTimeout=${bad}`)).toThrow('requestTimeout');
  });
  it('warns about a clear-text connection and says the copy is not point-in-time', () => {
    expect(mssqlNotes('mssql://u@h/d', false)).toEqual([]);
    expect(mssqlNotes('mssql://u@h/d?encrypt=false', false)).toEqual([
      expect.stringContaining(
        'encrypt=false: the password and the rows cross the network in clear',
      ),
    ]);
    const run = mssqlNotes('mssql://u@h/d?encrypt=false', true);
    expect(run.length).toBe(2);
    expect(run[1]).toContain('not point-in-time');
    expect(run[1]).toContain('next `adopt sync` reconciles');
    const lines: string[] = [];
    printReport([], false, (l) => lines.push(l), true, run);
    expect(lines).toEqual(run);
  });
  it('refuses a URL with no database or a flag that is not a boolean, without printing the DSN', () => {
    expect(() => parseMssqlUrl('mssql://u:secretpw@h')).toThrow('must name the database');
    expect(() => parseMssqlUrl('mssql://u:secretpw@h/d?encrypt=yes')).toThrow(
      'encrypt must be true or false',
    );
    for (const bad of ['mssql://u:secretpw@h', 'mssql://u:secretpw@h/d?encrypt=yes', 'nope']) {
      try {
        parseMssqlUrl(bad);
      } catch (e) {
        expect((e as Error).message).not.toContain('secretpw');
      }
    }
  });
});

describe('adopt: SQL Server values', () => {
  it('reads exactly, as text', () => {
    expect(mssqlValExpr('n', 'bigint')).toBe('CAST([n] AS varchar(20))');
    expect(mssqlValExpr('n', 'decimal(30,6)')).toBe('CAST([n] AS varchar(64))');
    expect(mssqlValExpr('m', 'money')).toBe('CONVERT(varchar(32), [m], 2)');
    expect(mssqlValExpr('f', 'float')).toBe('CONVERT(varchar(32), [f], 3)');
    expect(mssqlValExpr('f', 'real')).toBe('CONVERT(varchar(32), [f], 3)');
    expect(mssqlValExpr('u', 'uniqueidentifier')).toBe('LOWER(CAST([u] AS varchar(36)))');
    expect(mssqlValExpr('s', 'varchar(9)')).toBe('CAST([s] AS nvarchar(max))');
    expect(mssqlValExpr('b', 'varbinary(max)')).toBe(
      'LOWER(CONVERT(varchar(max), CAST([b] AS varbinary(max)), 2))',
    );
    expect(mssqlValExpr('o', 'datetimeoffset(7)')).toBe('CONVERT(varchar(40), [o], 127)');
    expect(mssqlValExpr('we]ird', 'int')).toBe('CAST([we]]ird] AS varchar(20))');
    expect(mssqlValExpr('g', 'geography')).toContain('[g].Lat');
    expect(mssqlValExpr('g', 'geography')).toContain('STSrid = 4326');
    expect(mssqlBucketExpr('id', 'int')).toContain('FLOOR(CAST([id] AS decimal(38,0)) / 1000)');
    expect(mssqlBucketExpr('id', 'nvarchar(9)')).toContain("HASHBYTES('MD5'");
    // a NULL is a marker of its own: a plain concatenation would skip it
    expect(
      mssqlHashExpr('id', 'int', [{ name: 'a', sourceType: 'nvarchar(9)' } as never]),
    ).toContain("IS NULL THEN N'-'");
  });
  it('converts per type and refuses what does not fit', () => {
    expect(convertMssql('9223372036854775807', 'integer')).toBe('9223372036854775807');
    expect(convertMssql('255', 'smallint')).toBe(255);
    expect(convertMssql('1', 'boolean')).toBe(true);
    expect(convertMssql('0', 'boolean')).toBe(false);
    expect(() => convertMssql('2', 'boolean')).toThrow('not 0 or 1');
    expect(convertMssql('00ff10', 'bytea')).toBe('AP8Q');
    expect(convertMssql('1.0000000000000001e-001', 'float')).toBe(0.1);
    expect(convertMssql('-0.0000000000000000e+000', 'float')).toBe(-0);
    expect(convertMssql('2020-02-29', 'date')).toBe('2020-02-29');
    // a datetime tick, read as datetime2(7), rounded half up to the microsecond (a carry moves the second)
    expect(convertMssql('2020-01-02T03:04:05.1233333', 'datetime', 'datetime')).toBe(
      '2020-01-02 03:04:05.123333+00',
    );
    expect(convertMssql('2020-01-02T03:04:05.0033333', 'datetime', 'datetime')).toBe(
      '2020-01-02 03:04:05.003333+00',
    );
    expect(convertMssql('2020-01-02T03:04:59.9999995', 'datetime', 'datetime')).toBe(
      '2020-01-02 03:05:00.000000+00',
    );
    expect(convertMssql('2020-01-02T03:04:05', 'datetime', 'datetime')).toBe(
      '2020-01-02 03:04:05.000000+00',
    );
    expect(convertMssql('2020-01-02T03:04:05.1234560', 'datetime', 'datetime2(7)')).toBe(
      '2020-01-02 03:04:05.123456+00',
    );
    // the instant and its offset, as text the engine parses
    expect(convertMssql('2020-01-02T03:04:05.1234560+05:30', 'datetime', 'datetimeoffset(7)')).toBe(
      '2020-01-02 03:04:05.123456+05:30',
    );
    expect(convertMssql('2020-01-02T03:04:05Z', 'datetime', 'datetimeoffset(0)')).toBe(
      '2020-01-02 03:04:05+00:00',
    );
    expect(convertMssql('23:59:59.1234560', 'time')).toBe('23:59:59.123456');
    expect(() => convertMssql('23:59:59.1234567', 'time')).toThrow('past microseconds');
    expect(() => convertMssql('2020-01-02T03:04:05.1234567', 'datetime', 'datetime2(7)')).toThrow(
      'past microseconds',
    );
    expect(convertMssql('48.5,2.5', 'location')).toEqual({ lat: 48.5, lng: 2.5 });
    expect(() => convertMssql('other:Polygon:4326:0', 'location')).toThrow(
      'not a Point of SRID 4326',
    );
    expect(convertMssql(null, 'integer')).toBeNull();
    expect(convertMssql('a9a0bd48-1b4b-4b2c-9c0d-0123456789ab', 'uuid')).toBe(
      'a9a0bd48-1b4b-4b2c-9c0d-0123456789ab',
    );
  });
  it('sums hashes in any order, folded to a signed 64-bit number (mod 2^64)', () => {
    const hs = ['9223372036854775807', '9223372036854775807', '-5'];
    expect(sumHashes(hs)).toBe('-7'); // 2^64 - 7 wraps to -7
    expect(sumHashes([...hs].reverse())).toBe(sumHashes(hs));
    // two hashes whose sum is past 2^63 and past -2^63
    expect(sumHashes(['4611686018427387904', '4611686018427387905'])).toBe('-9223372036854775807');
    expect(sumHashes(['-4611686018427387905', '-4611686018427387905'])).toBe('9223372036854775806');
    expect(sumHashes([])).toBe('0');
  });
  it('nests CONCAT: a wide table stays under its 254 arguments, a narrow one is a flat CONCAT', () => {
    const cols = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ name: `c${i}`, sourceType: 'int' }) as never);
    expect(mssqlHashExpr('id', 'int', cols(5))).not.toContain('CONCAT(CONCAT(');
    const wide = mssqlHashExpr('id', 'int', cols(300));
    expect(wide).toContain("HASHBYTES('SHA2_256', CONCAT(CONCAT(");
    // no CONCAT( ... ) call holds more than 254 arguments: groups are 100 items + 99 separators
    expect(wide.split("N'|'").length).toBeGreaterThan(300);
  });
  it('never puts a type name from the catalog into SQL: only listed key types are cast', async () => {
    const hostile = [
      'int); DROP TABLE x;--',
      'evil]; DROP TABLE x;--',
      "x' OR 1=1",
      'geography',
      'float',
      'real',
      'xml',
      'sql_variant',
    ];
    for (const ty of hostile) expect(mssqlKeyCast(ty, 0)).toBeNull();
    expect(mssqlKeyCast('decimal(30,0)', 0)).toBe('CAST(@p0 AS decimal(30,0))');
    expect(mssqlKeyCast('varchar(20)', 1)).toBe('CAST(@p1 AS nvarchar(max))');
    expect(mssqlKeyCast('binary(4)', 2)).toBe('CONVERT(varbinary(max), @p2, 2)');
    expect(mssqlKeyCast('uniqueidentifier', 0)).toBe('CAST(@p0 AS uniqueidentifier)');
    // a source that reaches the reader with such a type throws before any statement
    const sent: string[] = [];
    const src = mssqlSource(
      {
        query: async (q: string) => {
          sent.push(q);
          return [];
        },
        close: async () => {},
      } as never,
      'dbo',
    );
    const table = (ty: string) => ({
      name: 't',
      columns: [
        { name: 'id', sourceType: ty, mapped: {} as never, nullable: false, generated: false },
      ],
      pk: ['id'],
      uniques: [],
      fks: [],
    });
    const col = [{ name: 'a', ftype: 'text', sourceType: 'text', required: false }];
    await expect(src.page(table('int); DROP TABLE x;--'), col, '1', 10)).rejects.toThrow(
      'cannot be paged',
    );
    await expect(src.rows!(table("x' OR 1=1"), col, ['1'])).rejects.toThrow('cannot be paged');
    expect(sent.join('')).not.toContain('DROP');
    // and the plan refuses the table up front
    const intro = {
      kind: 'mssql' as const,
      tables: [table('evil]; DROP TABLE x;--')],
      manual: { policies: [], triggers: [], functions: [], views: [] },
    };
    const { jobs, pre } = buildJobs(
      intro as never,
      new Map([['t', { name: 't', fields: [{ name: 'a', type: 'text' }] }]]),
    );
    expect(jobs).toEqual([]);
    expect(pre[0]).toMatchObject({ failed: true });
  });
});

// A throwaway database with each type, read for real. Skips without TEST_MSSQL_URL
// (mssql://sa:pw@127.0.0.1:11433/master?trustServerCertificate=true, a login that may CREATE DATABASE).
export const MS = process.env.TEST_MSSQL_URL;
export const msDsn = (db: string) => {
  const u = new URL(MS as string);
  u.pathname = `/${db}`;
  return u.toString();
};
export const dropDb = async (admin: Awaited<ReturnType<typeof openMssql>>, db: string) => {
  await admin.query(`ALTER DATABASE [${db}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE`);
  await admin.query(`DROP DATABASE [${db}]`);
};

describe.skipIf(!MS)('adopt plan (SQL Server)', () => {
  const db = `adopt_t_${Date.now().toString(36)}`;
  let admin: Awaited<ReturnType<typeof openMssql>>;
  beforeAll(async () => {
    admin = await openMssql(MS as string);
    await admin.query(`CREATE DATABASE [${db}]`);
    const sql = await openMssql(msDsn(db));
    const q = (s: string) => sql.query(s);
    await q('CREATE TABLE dbo.parent (pid int PRIMARY KEY, name nvarchar(30) NOT NULL UNIQUE)');
    await q(`CREATE TABLE dbo.t (
      id bigint NOT NULL PRIMARY KEY, b bit, ti tinyint, si smallint, i int, bi bigint,
      dec_ decimal(30,6), num numeric(10,2), mo money, smo smallmoney, f float, r real,
      c1 char(1), c5 char(5), vc varchar(20), vcm varchar(max), nc nchar(3), nvc nvarchar(40), nvm nvarchar(max),
      tx text, ntx ntext, u uniqueidentifier, d date, tm time(7), dt datetime, dt2 datetime2(7), sdt smalldatetime,
      dto datetimeoffset(7), bin binary(4), vb varbinary(max), img image, x xml, g geography, gm geometry,
      sv sql_variant, h hierarchyid, rv rowversion, comp AS (i * 2),
      parent_id int, UNIQUE (vc),
      CONSTRAINT fk_p FOREIGN KEY (parent_id) REFERENCES dbo.parent (pid) ON DELETE CASCADE)`);
    await q(`CREATE TABLE dbo.d (id int IDENTITY PRIMARY KEY, st nvarchar(9) NOT NULL DEFAULT N'nou', n int DEFAULT 3,
      flag bit DEFAULT 1, price decimal(10,2) DEFAULT 1.5, at datetime2 DEFAULT sysdatetime(), u uniqueidentifier DEFAULT newid(),
      code nvarchar(9) DEFAULT upper('x'), nothing nvarchar(9) DEFAULT NULL, CONSTRAINT pos CHECK (n > 0))`);
    await q('CREATE TABLE dbo.multi (a int, b int, PRIMARY KEY (a, b))');
    await q('CREATE VIEW dbo.v AS SELECT id FROM dbo.t');
    await q('CREATE TRIGGER dbo.trg ON dbo.t AFTER INSERT AS SELECT 1');
    await q('CREATE SCHEMA other');
    await q('CREATE TABLE other.o (id int PRIMARY KEY)');
    await sql.close();
  });
  afterAll(async () => {
    await dropDb(admin, db);
    await admin.close();
  });

  it('carries the defaults it can and names the rest, and each CHECK', async () => {
    const { files, plan } = buildPlan(await readMssql(msDsn(db), 'dbo'), 'dbo');
    const f = JSON.parse(files['collections/d.json']!).fields as Record<string, unknown>[];
    expect(Object.fromEntries(f.map((x) => [x.name, x.defaultValue]))).toEqual({
      st: 'nou',
      n: 3,
      flag: true,
      price: '1.5',
      at: 'now()',
      u: 'gen_random_uuid()',
      code: undefined,
      nothing: undefined,
    });
    expect(plan.columns.find((x) => x.table === 'd' && x.column === 'code')!.note).toContain(
      'not carried',
    );
    expect(plan.manual.checks).toEqual(['d.pos: ([n]>(0))']);
  });

  it('reads the catalog: types, keys, relations, manual work', async () => {
    const intro = await readMssql(msDsn(db), 'dbo');
    expect(intro.kind).toBe('mssql');
    const t = intro.tables.find((x) => x.name === 't')!;
    expect(Object.fromEntries(t.columns.map((c) => [c.name, c.mapped.type]))).toEqual({
      id: 'integer',
      b: 'boolean',
      ti: 'smallint',
      si: 'smallint',
      i: 'integer',
      bi: 'integer',
      dec_: 'decimal',
      num: 'decimal',
      mo: 'decimal',
      smo: 'decimal',
      f: 'float',
      r: 'real',
      c1: 'char',
      c5: 'varchar',
      vc: 'varchar',
      vcm: 'text',
      nc: 'varchar',
      nvc: 'varchar',
      nvm: 'text',
      tx: 'text',
      ntx: 'text',
      u: 'uuid',
      d: 'date',
      tm: 'time',
      dt: 'datetime',
      dt2: 'datetime',
      sdt: 'datetime',
      dto: 'datetime',
      bin: 'bytea',
      vb: 'bytea',
      img: 'bytea',
      x: 'xml',
      g: 'location',
      gm: null,
      sv: null,
      h: null,
      rv: null,
      comp: 'integer',
      parent_id: 'integer',
    });
    const col = (n: string) => t.columns.find((c) => c.name === n)!;
    expect(col('c5').sourceType).toBe('char(5)');
    expect(col('nvc').sourceType).toBe('nvarchar(40)');
    expect(col('dec_').sourceType).toBe('decimal(30,6)');
    expect(col('dt2').sourceType).toBe('datetime2(7)');
    expect(col('comp').generated).toBe(true);
    expect(col('rv').generated).toBe(true);
    expect(col('i').generated).toBe(false);
    expect(col('b').nullable).toBe(true);
    expect(col('id').nullable).toBe(false);
    expect(t.pk).toEqual(['id']);
    expect(t.uniques).toEqual([['vc']]);
    expect(t.fks).toMatchObject([
      {
        cols: ['parent_id'],
        refTable: 'parent',
        refCols: ['pid'],
        onDelete: 'CASCADE',
        refSchema: 'dbo',
      },
    ]);
    expect(intro.tables.map((x) => x.name)).toEqual(['d', 'multi', 'parent', 't']);
    expect(intro.tables.find((x) => x.name === 'multi')!.pk).toEqual(['a', 'b']);
    expect(intro.manual.views).toEqual(['v']);
    expect(intro.manual.triggers).toEqual(['t.trg']);
    // another schema is read on request, and only that one
    expect((await readMssql(msDsn(db), 'other')).tables.map((x) => x.name)).toEqual(['o']);
  });

  it('plans: asks to accept changed forms, skips generated columns, and is stable', async () => {
    const intro = await readMssql(msDsn(db), 'dbo');
    const { files, plan } = buildPlan(intro, 'dbo');
    expect(plan.source).toEqual({ kind: 'mssql', schema: 'dbo' });
    const col = (c: string) => plan.columns.find((x) => x.table === 't' && x.column === c)!;
    for (const c of ['mo', 'smo', 'c5', 'nc', 'dto'])
      expect(col(c)).toMatchObject({ changes_type: true, accepted: false });
    expect(col('tm')).toMatchObject({ field_type: 'time', changes_type: false });
    for (const c of ['b', 'bi', 'u', 'x', 'g', 'dt2', 'f']) expect(col(c).changes_type).toBe(false);
    expect(col('gm').field_type).toBeNull();
    expect(col('sv').field_type).toBeNull();
    expect(col('h').field_type).toBeNull();
    expect(col('comp').note).toContain('generated');
    const fields = JSON.parse(files['collections/t.json']).fields as { name: string }[];
    expect(fields.map((f) => f.name)).not.toContain('comp');
    expect(fields.map((f) => f.name)).not.toContain('rv');
    expect(unacceptedChanges(plan).filter((x) => x.startsWith('t.'))).toEqual([
      't.mo (money -> decimal)',
      't.smo (smallmoney -> decimal)',
      't.c5 (char(5) -> varchar)',
      't.nc (nchar(3) -> varchar)',
      't.dt (datetime -> datetime)',
      't.dto (datetimeoffset(7) -> datetime)',
      't.parent_id (int -> m2o)',
    ]);
    const again = buildPlan(await readMssql(msDsn(db), 'dbo'), 'dbo');
    expect(again.files).toEqual(files);
    expect(again.plan).toEqual(plan);
    void buildJobs;
  });

  it('connects with encrypt=false and with encrypt=true + trustServerCertificate', async () => {
    for (const q of ['encrypt=false', 'encrypt=true&trustServerCertificate=true']) {
      const u = new URL(msDsn(db));
      u.search = q;
      const c = await openMssql(u.toString());
      try {
        expect((await c.query<{ a: number }>('SELECT 1 AS a'))[0].a).toBe(1);
      } finally {
        await c.close();
      }
    }
  });

  it('a certificate it does not trust is refused (encryption is on by default), with no password in the error', async () => {
    const u = new URL(msDsn(db));
    u.search = '';
    const err = await openMssql(u.toString()).then(
      () => null,
      (e: Error & { code?: string }) => e,
    );
    expect(err).not.toBeNull();
    expect(String(err?.message)).not.toContain(decodeURIComponent(new URL(MS as string).password));
    expect(err?.code).toBeDefined();
  });

  it('refuses a wrong password, a URL with no database and a database that is not there', async () => {
    const u = new URL(msDsn(db));
    u.password = 'wrong-password-xyz';
    const err = await openMssql(u.toString()).catch((e: Error & { code?: string }) => e);
    expect((err as Error & { code?: string }).code).toBe('ELOGIN');
    expect((err as Error).message).not.toContain('wrong-password-xyz');
    await expect(readMssql('mssql://sa:pw@127.0.0.1:11433', 'dbo')).rejects.toThrow(
      'must name the database',
    );
    await expect(readMssql(msDsn('adopt_does_not_exist'), 'dbo')).rejects.toMatchObject({
      code: 'ELOGIN',
    });
  });
});
