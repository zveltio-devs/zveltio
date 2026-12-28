import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  buildJobs,
  convertMysql,
  mysqlBucketExpr,
  mysqlHashExpr,
  mysqlValExpr,
} from './adopt-data.js';
import {
  buildPlan,
  mysqlDatabase,
  openMysql,
  readMysql,
  sourceKind,
  unacceptedChanges,
} from './adopt.js';
import { mapMysqlType, mysqlEnumValues } from './adopt-map.js';

const map = (dataType: string, columnType: string) => mapMysqlType({ dataType, columnType });

describe('adopt: MySQL type map', () => {
  it('maps the integer family by width and sign, tinyint(1) to boolean', () => {
    expect(map('tinyint', 'tinyint(1)').type).toBe('boolean');
    expect(map('tinyint', 'tinyint(4)').type).toBe('smallint');
    expect(map('tinyint', 'tinyint unsigned').type).toBe('smallint');
    expect(map('smallint', 'smallint(6)').type).toBe('smallint');
    expect(map('smallint', 'smallint unsigned').type).toBe('integer');
    expect(map('mediumint', 'mediumint').type).toBe('integer');
    expect(map('int', 'int unsigned').type).toBe('integer');
    expect(map('bigint', 'bigint').type).toBe('integer');
    expect(map('bigint', 'bigint unsigned').type).toBe('decimal');
    expect(map('year', 'year').type).toBe('smallint');
  });
  it('maps numbers, bits, enums and sets', () => {
    expect(map('decimal', 'decimal(30,6)').type).toBe('decimal');
    expect(map('float', 'float').type).toBe('real');
    expect(map('double', 'double').type).toBe('float');
    expect(map('bit', 'bit(1)').type).toBe('boolean');
    expect(map('bit', 'bit(5)').type).toBe('varbit');
    expect(map('enum', "enum('a','b''c')").options).toEqual({ values: ['a', "b'c"] });
    expect(mysqlEnumValues("set('x','y z')")).toEqual(['x', 'y z']);
    // COLUMN_TYPE doubles a backslash as well as a quote
    expect(mysqlEnumValues("enum('a\\\\b','it''s')")).toEqual(['a\\b', "it's"]);
    expect(map('set', "set('x','y')").type).toBe('tags');
  });
  it('maps text, binary, dates; a changed form needs accepting', () => {
    expect(map('char', 'char(1)')).toMatchObject({ type: 'char', changes: false });
    expect(map('char', 'char(5)')).toMatchObject({ type: 'varchar', changes: true });
    expect(map('varchar', 'varchar(20)').type).toBe('varchar');
    expect(map('longtext', 'longtext').type).toBe('text');
    expect(map('blob', 'blob').type).toBe('bytea');
    expect(map('varbinary', 'varbinary(16)').type).toBe('bytea');
    expect(map('json', 'json').type).toBe('json');
    expect(map('date', 'date').type).toBe('date');
    expect(map('datetime', 'datetime(3)').type).toBe('datetime');
    expect(map('timestamp', 'timestamp').type).toBe('datetime');
    expect(map('time', 'time')).toMatchObject({ type: 'interval', changes: true });
  });
  it('refuses what has no exact counterpart, with a note', () => {
    for (const t of ['geometry', 'polygon', 'multipoint', 'geometrycollection']) {
      const m = map(t, t);
      expect(m.type).toBeNull();
      expect(m.note).toContain('no counterpart');
    }
    expect(map('mystery', 'mystery').type).toBeNull();
  });
});

describe('adopt: MySQL points', () => {
  it('maps a point by its SRID: 4326 as is, none or 0 only when accepted, any other refused', () => {
    expect(map('point', 'point srid 4326')).toMatchObject({ type: 'location', changes: false });
    expect(map('point', 'point')).toMatchObject({ type: 'location', changes: true });
    expect(map('point', 'point').note).toContain('x read as longitude, y as latitude');
    const other = map('point', 'point srid 3857');
    expect(other.type).toBeNull();
    expect(other.note).toContain('SRID 3857');
    expect(map('geometry', 'geometry srid 4326').type).toBeNull();
  });
  it('reads latitude and longitude as text, per dialect, and refuses off-globe values', () => {
    expect(mysqlValExpr('p', 'point srid 4326')).toBe(
      "CONCAT(CAST(ST_Latitude(`p`) AS CHAR), ',', CAST(ST_Longitude(`p`) AS CHAR))",
    );
    expect(mysqlValExpr('p', 'point srid 4326', true)).toBe(
      "CONCAT(CAST(ST_Y(`p`) AS CHAR), ',', CAST(ST_X(`p`) AS CHAR))",
    );
    expect(mysqlValExpr('p', 'point')).toContain('ST_SRID(`p`) = 0');
    expect(convertMysql('48.858370123456789,2.294481123456789', 'location')).toEqual({
      lat: 48.85837012345679,
      lng: 2.294481123456789,
    });
    expect(convertMysql('-90,-180', 'location')).toEqual({ lat: -90, lng: -180 });
    expect(() => convertMysql('91,10', 'location')).toThrow('latitude 91, longitude 10');
    expect(() => convertMysql('10,-180.5', 'location')).toThrow('longitude -180.5');
    expect(() => convertMysql('srid:3857', 'location')).toThrow('another SRID');
  });
});

describe('adopt: MySQL values', () => {
  it('reads exactly, as text', () => {
    expect(mysqlValExpr('n', 'bigint unsigned')).toBe('CAST(`n` AS CHAR)');
    expect(mysqlValExpr('b', 'blob')).toBe('LOWER(HEX(`b`))');
    expect(mysqlValExpr('b', 'binary(16)')).toBe('LOWER(HEX(`b`))');
    expect(mysqlValExpr('x', 'bit(1)')).toBe('CAST(`x`+0 AS CHAR)');
    expect(mysqlValExpr('x', 'bit(5)')).toBe("LPAD(BIN(`x`+0), 5, '0')");
    expect(mysqlBucketExpr('id', 'int')).toBe('CAST(FLOOR(`id` / 1000) AS CHAR)');
    expect(mysqlBucketExpr('id', 'varchar(9)')).toBe('LEFT(MD5(CAST(`id` AS CHAR)), 3)');
    // a NULL is a marker of its own: CONCAT_WS would skip it
    expect(mysqlHashExpr('id', 'int', [{ name: 'a', sourceType: 'text' } as never])).toContain(
      'IFNULL(CONCAT(CHAR_LENGTH(',
    );
  });
  it('converts per type and refuses what does not fit', () => {
    expect(convertMysql('18446744073709551615', 'decimal')).toBe('18446744073709551615');
    expect(convertMysql('9223372036854775807', 'integer')).toBe('9223372036854775807');
    expect(convertMysql('1', 'boolean')).toBe(true);
    expect(convertMysql('0', 'boolean')).toBe(false);
    expect(() => convertMysql('2', 'boolean')).toThrow('not 0 or 1');
    expect(convertMysql('00ff10', 'bytea')).toBe('AP8Q');
    expect(convertMysql('a,b', 'tags')).toEqual(['a', 'b']);
    expect(convertMysql('', 'tags')).toEqual([]);
    expect(convertMysql('{"a":[1]}', 'json')).toEqual({ a: [1] });
    expect(convertMysql('2020-01-02 03:04:05.123', 'datetime')).toBe('2020-01-02 03:04:05.123+00');
    expect(convertMysql('2020-01-02', 'date')).toBe('2020-01-02');
    expect(() => convertMysql('0000-00-00', 'date')).toThrow('zero date');
    expect(() => convertMysql('2020-00-10 00:00:00', 'datetime')).toThrow('zero date');
    expect(convertMysql(null, 'integer')).toBeNull();
    expect(convertMysql('-838:59:59', 'interval')).toBe('-838:59:59');
  });
  it('knows its sources', () => {
    expect(sourceKind('mysql://u@h/d')).toBe('mysql');
    expect(sourceKind('MARIADB://u@h/d')).toBe('mysql');
    expect(sourceKind('postgres://u@h/d')).toBe('postgres');
    expect(sourceKind('sqlite:./x.db')).toBe('sqlite');
    expect(mysqlDatabase('mysql://u:p@h:3306/my%20db')).toBe('my db');
    expect(() => mysqlDatabase('mysql://u@h')).toThrow('must name the database');
  });
});

// A throwaway database with each type, read for real. Skips without TEST_MYSQL_URL
// (mysql://root:pw@127.0.0.1:13306/<any>, a login that may CREATE DATABASE).
const MY = process.env.TEST_MYSQL_URL;
export const dsnFor = (db: string) => {
  const u = new URL(MY as string);
  u.pathname = `/${db}`;
  return u.toString();
};
describe.skipIf(!MY)('adopt plan (MySQL)', () => {
  const db = `adopt_t_${Date.now().toString(36)}`;
  let sql: InstanceType<typeof Bun.SQL>;
  let maria = false;
  beforeAll(async () => {
    sql = openMysql(MY as string);
    maria = /mariadb/i.test(String((await sql.unsafe('SELECT VERSION() AS v'))[0].v));
    await sql.unsafe(`CREATE DATABASE ${db}`);
    await sql.unsafe(`USE ${db}`).catch(() => {});
    const q = (s: string) => sql.unsafe(s);
    await q(`CREATE TABLE ${db}.parent (pid int PRIMARY KEY, name varchar(30) NOT NULL UNIQUE)`);
    await q(`CREATE TABLE ${db}.t (
      id bigint unsigned NOT NULL PRIMARY KEY, flag tinyint(1), small smallint unsigned, big bigint,
      dec_ decimal(30,6), f float, d double, bt bit(1), bn bit(5), e enum('a','b''c') NOT NULL, st set('x','y'),
      dt datetime(3), ts timestamp NULL, dte date, tm time, yr year, c1 char(1), c5 char(5), vc varchar(20),
      tx text, bl blob, js json, pt point, gen int GENERATED ALWAYS AS (small * 2) VIRTUAL,
      parent_id int, UNIQUE KEY (vc), KEY (parent_id), CONSTRAINT fk_p FOREIGN KEY (parent_id) REFERENCES ${db}.parent (pid) ON DELETE CASCADE)`);
    await q(
      `CREATE TABLE ${db}.d (id int AUTO_INCREMENT PRIMARY KEY, st varchar(9) NOT NULL DEFAULT 'nou', n int DEFAULT 3,
        flag tinyint(1) DEFAULT 1, price decimal(10,2) DEFAULT 1.5, at datetime DEFAULT CURRENT_TIMESTAMP,
        code varchar(9) DEFAULT (upper('x')), nothing varchar(9) DEFAULT NULL, CONSTRAINT pos CHECK (n > 0))`,
    );
    await q(`CREATE TABLE ${db}.lab (id int PRIMARY KEY, x enum('a\\\\b','it''s'))`);
    const srid = (n: number) => (maria ? `REF_SYSTEM_ID=${n}` : `SRID ${n}`);
    await q(
      `CREATE TABLE ${db}.geo (id int PRIMARY KEY, p4326 point ${srid(4326)}, p0 point, p3857 point ${srid(3857)}, poly polygon)`,
    );
    await q(`CREATE VIEW ${db}.v AS SELECT id FROM ${db}.t`);
    await q(`CREATE TRIGGER trg BEFORE INSERT ON ${db}.t FOR EACH ROW SET NEW.vc = NEW.vc`);
  });
  afterAll(async () => {
    await sql.unsafe(`DROP DATABASE ${db}`);
    await sql.close();
  });

  it('carries the defaults it can and names the rest, and each CHECK', async () => {
    const { files, plan } = buildPlan(await readMysql(dsnFor(db)), db);
    const f = JSON.parse(files['collections/d.json']!).fields as Record<string, unknown>[];
    expect(Object.fromEntries(f.map((x) => [x.name, x.defaultValue]))).toEqual({
      st: 'nou',
      n: 3,
      flag: true,
      price: '1.50',
      at: 'now()',
      code: undefined,
      nothing: undefined,
    });
    const note = (c: string) => plan.columns.find((x) => x.table === 'd' && x.column === c)!.note;
    expect(note('code')).toContain('not carried');
    expect(note('nothing')).not.toContain('not carried');
    expect(plan.manual.checks).toHaveLength(1);
    expect(plan.manual.checks![0]).toStartWith('d.pos: ');
  });

  it('reads the catalog: types, keys, relations, manual work', async () => {
    const intro = await readMysql(dsnFor(db));
    expect(intro.kind).toBe('mysql');
    const t = intro.tables.find((x) => x.name === 't')!;
    const ft = (c: string) => t.columns.find((x) => x.name === c)!.mapped.type;
    expect(Object.fromEntries(t.columns.map((c) => [c.name, c.mapped.type]))).toEqual({
      id: 'decimal',
      flag: 'boolean',
      small: 'integer',
      big: 'integer',
      dec_: 'decimal',
      f: 'real',
      d: 'float',
      bt: 'boolean',
      bn: 'varbit',
      e: 'enum',
      st: 'tags',
      dt: 'datetime',
      ts: 'datetime',
      dte: 'date',
      tm: 'interval',
      yr: 'smallint',
      c1: 'char',
      c5: 'varchar',
      vc: 'varchar',
      tx: 'text',
      bl: 'bytea',
      js: maria ? 'text' : 'json', // MariaDB's JSON is LONGTEXT
      pt: 'location',
      gen: 'integer',
      parent_id: 'integer',
    });
    expect(ft('e')).toBe('enum');
    expect(t.columns.find((c) => c.name === 'e')!.mapped.options).toEqual({ values: ['a', "b'c"] });
    expect(t.columns.find((c) => c.name === 'gen')!.generated).toBe(true);
    expect(t.columns.find((c) => c.name === 'e')!.nullable).toBe(false);
    expect(t.pk).toEqual(['id']);
    expect(t.uniques).toEqual([['vc']]);
    expect(t.fks).toMatchObject([
      {
        cols: ['parent_id'],
        refTable: 'parent',
        refCols: ['pid'],
        onDelete: 'CASCADE',
        refSchema: db,
      },
    ]);
    expect(intro.tables.map((x) => x.name)).toEqual(['d', 'geo', 'lab', 'parent', 't']);
    expect(intro.tables.find((x) => x.name === 'lab')!.columns[1].mapped.options).toEqual({
      values: ['a\\b', "it's"],
    }); // the view is manual work
    expect(intro.manual.views).toEqual(['v']);
    expect(intro.manual.triggers).toEqual(['t.trg']);
  });

  it('plans points by SRID: 4326 plain, SRID 0 needs accepting, another SRID and a polygon refused', async () => {
    const { plan } = buildPlan(await readMysql(dsnFor(db)), db);
    const c = (n: string) => plan.columns.find((x) => x.table === 'geo' && x.column === n)!;
    expect(c('p4326')).toMatchObject({
      field_type: 'location',
      changes_type: false,
      source_type: 'point srid 4326',
    });
    expect(c('p0')).toMatchObject({ field_type: 'location', changes_type: true, accepted: false });
    expect(c('p0').note).toContain('x read as longitude, y as latitude');
    expect(c('p3857').field_type).toBeNull();
    expect(c('p3857').note).toContain('SRID 3857');
    expect(c('poly').field_type).toBeNull();
    // `adopt data` and `adopt schema` stop at the unaccepted one
    expect(unacceptedChanges(plan).filter((x) => x.startsWith('geo.'))).toEqual([
      'geo.p0 (point -> location)',
    ]);
  });

  it('plans: asks to accept changed forms, and is stable', async () => {
    const intro = await readMysql(dsnFor(db));
    const { files, plan } = buildPlan(intro, db);
    expect(plan.source).toEqual({ kind: 'mysql', schema: db });
    const col = (c: string) => plan.columns.find((x) => x.table === 't' && x.column === c)!;
    expect(col('pt')).toMatchObject({ field_type: 'location', changes_type: true });
    expect(col('gen').note).toContain('generated');
    expect(col('c5').changes_type).toBe(true);
    expect(col('tm').changes_type).toBe(true);
    expect(col('flag').field_type).toBe('boolean');
    const fields = JSON.parse(files['collections/t.json']).fields as { name: string }[];
    expect(fields.map((f) => f.name)).not.toContain('gen');
    // a second plan over the same database is the same plan
    const again = buildPlan(await readMysql(dsnFor(db)), db);
    expect(again.files).toEqual(files);
    expect(again.plan).toEqual(plan);
    void buildJobs;
  });

  it('honours ?allowPublicKeyRetrieval=true, which Bun ignores in a URL (a login with no cached auth)', async () => {
    const user = `zveltio_adopt_${Date.now().toString(36)}`;
    await sql.unsafe(`CREATE USER '${user}'@'%' IDENTIFIED BY 'pw1'`);
    await sql.unsafe(`GRANT SELECT ON ${db}.* TO '${user}'@'%'`);
    try {
      const u = new URL(dsnFor(db));
      u.username = user;
      u.password = 'pw1';
      const c = openMysql(u.toString());
      try {
        expect((await c.unsafe('SELECT 1 AS a'))[0].a).toBe(1);
      } finally {
        await c.close();
      }
    } finally {
      await sql.unsafe(`DROP USER '${user}'@'%'`);
    }
  });

  it('refuses a URL with no database and a database that is not there', async () => {
    await expect(readMysql('mysql://root:pw@127.0.0.1:13306')).rejects.toThrow(
      'must name the database',
    );
    await expect(readMysql(dsnFor('adopt_does_not_exist'))).rejects.toMatchObject({
      code: expect.any(String),
    });
  });
});
