/**
 * Source column type → Zveltio field type (ADR 0054 §2, "Type map").
 * Pure: no database, no files. A column with no counterpart gets `type: null`
 * and a note; nothing is guessed.
 */
export interface Mapped {
  type: string | null;
  /** The value is kept but changes form: apply refuses until the admin accepts (owner decision 2). */
  changes: boolean;
  note: string;
  options?: Record<string, unknown>;
}

export interface PgColumnType {
  /** `pg_type.typname` of the column's type (`_text` for `text[]`). */
  udt: string;
  /** `format_type()` of the column, e.g. `character varying(40)`. */
  formatType: string;
  /** `pg_type.typtype`: b base, e enum, d domain, c composite, r range, m multirange. */
  typtype: string;
  /** Domains: the base type's `typname` and `format_type()`. */
  baseUdt?: string | null;
  baseFormatType?: string | null;
  enumValues?: string[];
}

const SAME_NAMED = new Set([
  'boolean',
  'uuid',
  'date',
  'time',
  'timetz',
  'interval',
  'json',
  'bytea',
  'inet',
  'cidr',
  'macaddr',
  'xml',
  'bit',
  'varbit',
  'tsvector',
  'int4range',
  'int8range',
  'numrange',
  'daterange',
  'tsrange',
  'tstzrange',
]);
const UDT_ALIAS: Record<string, string> = {
  bool: 'boolean',
  timestamp: 'datetime',
  timestamptz: 'datetime',
  jsonb: 'json',
  int2: 'smallint',
  int4: 'integer',
  int8: 'integer',
  numeric: 'decimal',
  float4: 'real',
  float8: 'float',
  text: 'text',
};

export function mapPgType(c: PgColumnType): Mapped {
  if (c.typtype === 'd') {
    const m = mapPgType({
      udt: c.baseUdt ?? '',
      formatType: c.baseFormatType ?? '',
      typtype: 'b',
    });
    return { ...m, note: `${m.note ? `${m.note}; ` : ''}domain ${c.udt}: its CHECK is lost` };
  }
  if (c.typtype === 'e') {
    return { type: 'enum', changes: false, note: '', options: { values: c.enumValues ?? [] } };
  }
  if (c.typtype === 'c' || c.typtype === 'm') {
    return {
      type: null,
      changes: false,
      note: `${c.typtype === 'c' ? 'composite' : 'multirange'} type ${c.udt} has no counterpart`,
    };
  }
  const u = c.udt;
  if (u === '_text') return { type: 'tags', changes: false, note: '' };
  if (u.startsWith('_')) {
    return { type: 'json', changes: true, note: `array ${c.formatType} stored as json` };
  }
  if (u === 'money')
    return { type: 'decimal', changes: true, note: 'money stored as decimal; read as ::numeric' };
  if (u === 'point')
    // A PostgreSQL point has no SRS: x is read as longitude, y as latitude, and the person accepts that.
    return {
      type: 'location',
      changes: true,
      note: 'point has no coordinate system: x read as longitude, y as latitude (a value outside lat [-90,90] / lng [-180,180] is refused at data time)',
    };
  if (u === 'int8')
    return { type: 'integer', changes: false, note: 'values above 2^53 are refused at data time' };
  if (u === 'numeric')
    return { type: 'decimal', changes: false, note: 'precision and scale not carried' };
  if (u === 'timestamp')
    return { type: 'datetime', changes: false, note: 'no zone: declared per source at data time' };
  if (u === 'varchar' || u === 'bpchar') {
    // The engine's `varchar` has no length limit and its `char` is exactly
    // `character(1)`: a limit is reported, and a wider `char(n)` becomes
    // `varchar` (values keep their padding), which changes type.
    const n = Number(/\((\d+)\)/.exec(c.formatType)?.[1] ?? (u === 'bpchar' ? 1 : 0));
    if (u === 'bpchar' && n === 1) return { type: 'char', changes: false, note: '' };
    if (u === 'bpchar')
      return {
        type: 'varchar',
        changes: true,
        note: `char(${n}) becomes varchar; length not enforced`,
      };
    return { type: 'varchar', changes: false, note: n ? `length ${n} not enforced` : '' };
  }
  const t = UDT_ALIAS[u] ?? (SAME_NAMED.has(u) ? u : null);
  if (t) return { type: t, changes: false, note: '' };
  return { type: null, changes: false, note: `type ${u} has no counterpart` };
}

/** SQLite: the declared type is advice; map by affinity (https://sqlite.org/datatype3.html §3.1). */
export function mapSqliteType(declared: string): Mapped {
  const d = declared.toUpperCase();
  const check = 'values checked per row at data time';
  if (d.includes('INT')) return { type: 'integer', changes: false, note: check };
  if (/CHAR|CLOB|TEXT/.test(d)) return { type: 'text', changes: false, note: check };
  if (d === '')
    return {
      type: null,
      changes: false,
      note: `no declared type: holds anything, no counterpart; ${check}`,
    };
  if (d.includes('BLOB')) return { type: 'bytea', changes: false, note: check };
  if (/REAL|FLOA|DOUB/.test(d)) return { type: 'float', changes: false, note: check };
  // NUMERIC affinity, but the declared name says what the column means; a value
  // that does not fit (a BOOLEAN holding 2, a DATETIME holding junk) refuses its batch.
  if (d.includes('BOOL')) return { type: 'boolean', changes: false, note: check };
  if (/DATETIME|TIMESTAMP/.test(d)) return { type: 'datetime', changes: false, note: check };
  if (d === 'DATE') return { type: 'date', changes: false, note: check };
  return { type: 'decimal', changes: false, note: `NUMERIC affinity; ${check}` };
}

export interface MysqlColumnType {
  /** `information_schema.COLUMNS.DATA_TYPE`, lower case: `int`, `varchar`, `enum`. */
  dataType: string;
  /** `COLUMN_TYPE`: `tinyint(1)`, `bigint unsigned`, `enum('a','b')`, `decimal(10,2)`. */
  columnType: string;
}

/** The values of an `enum('a','b''c')` / `set(...)` COLUMN_TYPE (a quote is doubled inside a value). */
export function mysqlEnumValues(columnType: string): string[] {
  // COLUMN_TYPE doubles a quote and a backslash inside a label.
  return [...columnType.matchAll(/'((?:[^']|'')*)'/g)].map((m) =>
    m[1].replace(/''/g, "'").replace(/\\\\/g, '\\'),
  );
}

/**
 * MySQL / MariaDB (ADR 0054 §2): by `DATA_TYPE` and `COLUMN_TYPE`. Faithful or
 * refused: a type with no exact counterpart gets `type: null` (not written);
 * a counterpart of another form needs `accepted` (`changes`).
 */
export function mapMysqlType(c: MysqlColumnType): Mapped {
  const t = c.dataType.toLowerCase();
  const ct = c.columnType.toLowerCase();
  const unsigned = ct.includes('unsigned');
  const no = (note: string): Mapped => ({ type: null, changes: false, note });
  const ok = (type: string, note = '', changes = false): Mapped => ({ type, changes, note });
  switch (t) {
    case 'tinyint':
      if (/^tinyint\(1\)/.test(ct))
        return ok(
          'boolean',
          'tinyint(1) is a boolean; a value other than 0 or 1 is refused at data time',
        );
      return ok('smallint');
    case 'smallint':
      return ok(unsigned ? 'integer' : 'smallint');
    case 'year':
      return ok('smallint');
    case 'mediumint':
    case 'int':
    case 'integer':
      return ok('integer');
    case 'bigint':
      // The engine's integer is exact; the key stays text on the wire (no float rounding).
      return unsigned
        ? ok('decimal', 'bigint unsigned (up to 2^64-1) does not fit a bigint: decimal')
        : ok('integer');
    case 'decimal':
    case 'numeric':
    case 'dec':
    case 'fixed':
      return ok('decimal', 'precision and scale not carried');
    case 'float':
      return ok('real');
    case 'double':
    case 'real':
    case 'double precision':
      return ok('float');
    case 'bit':
      return Number(/\((\d+)\)/.exec(ct)?.[1] ?? 1) === 1 ? ok('boolean') : ok('varbit');
    case 'enum':
      return {
        type: 'enum',
        changes: false,
        note: '',
        options: { values: mysqlEnumValues(c.columnType) },
      };
    case 'set':
      return ok('tags', 'the allowed values of the set are not enforced');
    case 'date':
      return ok('date', 'zero dates (0000-00-00) are refused at data time');
    case 'datetime':
    case 'timestamp':
      return ok(
        'datetime',
        t === 'timestamp'
          ? 'stored UTC, read with time_zone +00:00; zero dates refused at data time'
          : 'no zone: declared per source at data time (read as UTC); zero dates refused',
      );
    case 'time':
      return ok('interval', 'time spans up to 838:59:59: becomes interval', true);
    case 'char': {
      const n = Number(/\((\d+)\)/.exec(ct)?.[1] ?? 1);
      return n === 1
        ? ok('char')
        : ok(
            'varchar',
            `char(${n}) becomes varchar; length not enforced; MySQL drops trailing spaces on read`,
            true,
          );
    }
    case 'varchar': {
      const n = Number(/\((\d+)\)/.exec(ct)?.[1] ?? 0);
      return ok('varchar', n ? `length ${n} not enforced` : '');
    }
    case 'tinytext':
    case 'text':
    case 'mediumtext':
    case 'longtext':
      return ok('text');
    case 'binary':
    case 'varbinary':
    case 'tinyblob':
    case 'blob':
    case 'mediumblob':
    case 'longblob':
      return ok('bytea', 'read as hex, stored as base64');
    case 'json':
      return ok('json');
    case 'point': {
      // `srid` is in the column type the reader builds (`point srid 4326`); none or 0 has no coordinate system.
      const srid = Number(/srid (\d+)/.exec(ct)?.[1] ?? 0);
      if (srid === 4326) return ok('location', 'SRID 4326: latitude and longitude read exactly');
      if (srid === 0)
        return ok(
          'location',
          'no coordinate system (SRID 0): x read as longitude, y as latitude; a value outside lat [-90,90] / lng [-180,180], or a row with another SRID, is refused at data time',
          true,
        );
      return no(`point in SRID ${srid} has no counterpart (only SRID 4326, or SRID 0 accepted)`);
    }
    case 'geometry':
    case 'linestring':
    case 'polygon':
    case 'multipoint':
    case 'multilinestring':
    case 'multipolygon':
    case 'geometrycollection':
      return no(`spatial type ${t} has no counterpart (no PostGIS in the engine)`);
    default:
      return no(`type ${t} has no counterpart`);
  }
}

export interface MssqlColumnType {
  /** `sys.types.name` of the column's type (an alias type resolved to its base), lower case: `int`, `nvarchar`. */
  dataType: string;
  /** The type as written: `nvarchar(max)`, `decimal(10,2)`, `datetime2(7)`, `char(5)`. */
  columnType: string;
}

/**
 * SQL Server (ADR 0054 §2): by `sys.types` name and the type as written. Faithful or
 * refused: a type with no exact counterpart gets `type: null`; a counterpart of another
 * form needs `accepted` (`changes`). A column that is generated (computed, rowversion)
 * is skipped by the reader, not mapped here.
 */
export function mapMssqlType(c: MssqlColumnType): Mapped {
  const t = c.dataType.toLowerCase();
  const ct = c.columnType.toLowerCase();
  const no = (note: string): Mapped => ({ type: null, changes: false, note });
  const ok = (type: string, note = '', changes = false): Mapped => ({ type, changes, note });
  const len = ct.includes('(max)') ? 'max' : Number(/\((\d+)\)/.exec(ct)?.[1] ?? 1);
  const frac = 'a digit past the 6th (100 ns) is refused at data time';
  switch (t) {
    case 'bit':
      return ok('boolean');
    case 'tinyint':
    case 'smallint':
      return ok('smallint');
    case 'int':
      return ok('integer');
    case 'bigint':
      // The key stays text on the wire (no float rounding).
      return ok('integer');
    case 'decimal':
    case 'numeric':
      return ok('decimal', 'precision and scale not carried');
    case 'money':
    case 'smallmoney':
      return ok('decimal', `${t} stored as decimal (4 decimals, exact)`, true);
    case 'float':
      return ok('float');
    case 'real':
      return ok('real');
    case 'char':
    case 'nchar':
      return len === 1
        ? ok('char')
        : ok('varchar', `${t}(${len}) becomes varchar; length not enforced; padding kept`, true);
    case 'varchar':
    case 'nvarchar':
      return len === 'max'
        ? ok('text')
        : ok('varchar', `length ${len} not enforced${t === 'varchar' ? '' : ' (UTF-16 units)'}`);
    case 'text':
    case 'ntext':
      return ok('text');
    case 'uniqueidentifier':
      return ok('uuid', 'read as lower-case text');
    case 'date':
      return ok('date');
    case 'time':
      return ok('time', frac);
    case 'datetime':
      return ok(
        'datetime',
        'no zone: declared per source at data time (read as UTC); datetime ticks are 1/300 s; rounded to the microsecond',
        true,
      );
    case 'smalldatetime':
      return ok('datetime', 'no zone: declared per source at data time (read as UTC)');
    case 'datetime2':
      return ok('datetime', `no zone: declared per source at data time (read as UTC); ${frac}`);
    case 'datetimeoffset':
      return ok('datetime', `the instant is kept, the original offset is lost; ${frac}`, true);
    case 'binary':
    case 'varbinary':
    case 'image':
      return ok('bytea', 'read as hex, stored as base64');
    case 'xml':
      return ok(
        'xml',
        'stored as SQL Server serialises it (no declaration, insignificant whitespace as the source keeps it)',
      );
    case 'geography':
      return ok(
        'location',
        'only a Point of SRID 4326 (no Z or M) converts, exactly; any other value fails the table at data time',
      );
    case 'geometry':
      return no('geometry has no counterpart (no coordinate system a map can use)');
    default:
      return no(`type ${t} has no counterpart`);
  }
}
