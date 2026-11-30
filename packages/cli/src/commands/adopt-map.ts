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
    return { type: 'location', changes: false, note: 'point converted to {lat,lng} at data time' };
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
