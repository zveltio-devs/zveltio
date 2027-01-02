import { Database } from 'bun:sqlite';
import { createHash } from 'crypto';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import {
  type Introspection,
  type Plan,
  type SrcColumn,
  type SrcFk,
  type SrcTable,
  type Mssql,
  isMariaDb,
  kindName,
  mssqlNotes,
  KEPT_AS,
  mysqlSession,
  openMssql,
  openMysql,
  readMssql,
  readMysql,
  readPostgres,
  readSqlite,
  sourceKind,
  sourceSchema,
  copiedInto,
  SECRET_COLUMN,
  unacceptedChanges,
  fileFks,
  userFks,
} from './adopt.js';
import { engineFetch, engineUrlOf } from '../lib/engine-session.js';

/**
 * `zveltio adopt data` (ADR 0054 slice 3b1): copy the rows of the adopted
 * tables into their collections through the bulk data API, as the key's issuer.
 * A key map (`byod_key_map`, declared by developer/byod 2.1.0) holds
 * source key -> new record id, so a re-run copies nothing twice and foreign keys
 * resolve. Batches are all or nothing (ADR 0044); the source is read only.
 */

export const KEY_MAP = 'byod_key_map';
/** `adopt sync`: the bucket hashes of the last run, per collection (developer/byod 2.2.0). */
export const BUCKET_HASH = 'byod_bucket_hash';

// ── Pure parts ──────────────────────────────────────────────────────────────

export interface Col {
  /** The source column. */
  name: string;
  /** The record's field, when it is not named as the column. */
  field?: string;
  ftype: string;
  sourceType: string;
  required: boolean;
  /** m2o: the target collection and the source column of the target it points at. */
  ref?: { target: string; refCol: string };
  /** The reference points at the users table: resolved through `adopt users`' key map, base tenant. */
  userRef?: boolean;
  /** The reference points at the files table: a `file` field `{ id, name, size?, type? }` from `adopt files`' key map, in the row's tenant. */
  fileRef?: boolean;
  /** Read only to pick the row's tenant; not part of the record. */
  hidden?: boolean;
  deferred?: boolean;
}

const q = (id: string) => `"${id.replace(/"/g, '""')}"`;

/** The key of a source value in the key map (and of a foreign-key value). */
export function keyText(v: unknown): string {
  return v instanceof Uint8Array ? Buffer.from(v).toString('hex') : String(v);
}

// ── Bucket hashes (ADR 0054 spike 3: incremental sync without `updated_at`) ──

/** Integer keys: `key div 1000` (floored, so negative keys bucket correctly). */
export const bucketInt = (k: bigint) => ((k - (((k % 1000n) + 1000n) % 1000n)) / 1000n).toString();
/** Other keys: the first three hex digits of the key's md5 (4,096 buckets). */
export const bucketText = (key: string) => createHash('md5').update(key).digest('hex').slice(0, 3);
/** The first 64 bits of an md5, signed: what PostgreSQL's `('x'||left(md5(..),16))::bit(64)::bigint` yields. */
export const hash64 = (text: string) =>
  BigInt.asIntN(64, BigInt(`0x${createHash('md5').update(text).digest('hex').slice(0, 16)}`));
/** The bucket hash: XOR of the row hashes (order independent), as PostgreSQL's `bit_xor`. */
export const xorHashes = (hs: Iterable<string>) => {
  let a = 0n;
  for (const h of hs) a ^= BigInt(h);
  return BigInt.asIntN(64, a).toString();
};
/** SQLite has no hash function: the row's values (key first) in a typed, unambiguous text form, hashed here. */
export function sqliteRowHash(vals: unknown[]): string {
  const norm = (v: unknown) =>
    v === null || v === undefined
      ? 'null'
      : typeof v === 'bigint'
        ? `i${v}`
        : typeof v === 'number'
          ? `n${v}`
          : v instanceof Uint8Array
            ? `x${Buffer.from(v).toString('hex')}`
            : `s${v}`;
  return hash64(JSON.stringify(vals.map(norm))).toString();
}
/** PostgreSQL: the bucket of the key column, as text. */
export const pgBucketExpr = (pk: string, intKey: boolean) =>
  intKey
    ? `((${q(pk)}::bigint - ((${q(pk)}::bigint % 1000) + 1000) % 1000) / 1000)::text`
    : `left(md5(${q(pk)}::text), 3)`;
/** PostgreSQL: the row hash over the key and the copied columns (JSON form: nulls explicit, `char(n)` padding kept). */
export const pgHashExpr = (pk: string, cols: Col[]) =>
  `(('x' || left(md5(to_json(ROW(${[pk, ...cols.map((c) => c.name)].map(q).join(', ')}))::text), 16))::bit(64)::bigint)`;
/** The type a column's values are read as: the one under a domain. */
const readAs = (c: SrcColumn) => c.baseType ?? c.sourceType;
const pgIntKey = (sourceType: string) => /^(smallint|integer|bigint)$/.test(sourceType);

/**
 * PostgreSQL: the SELECT expression that yields the value exactly. Everything
 * is read as text (no driver float/time-zone conversion); the cases that need
 * another form are named here.
 */
export function pgSelectExpr(col: string, ftype: string, sourceType: string): string {
  const c = q(col);
  if (ftype === 'bytea') return `replace(encode(${c}::bytea, 'base64'), E'\\n', '')`; // encode wraps at 76 chars
  if (ftype === 'json' || ftype === 'tags') return `to_json(${c})::text`;
  if (sourceType.startsWith('money')) return `${c}::numeric::text`;
  // char(n)::text drops the padding; the JSON form keeps it.
  if (sourceType.startsWith('character(') || sourceType === 'character')
    return `(to_json(${c}) #>> '{}')`;
  return `${c}::text`;
}

/** Significant digits of a JSON number's text: what a lossless copy must keep. */
const sigDigits = (n: string) =>
  n.toLowerCase().split('e')[0]!.replace(/[-+.]/g, '').replace(/^0+/, '').replace(/0+$/, '');

/**
 * JSON text -> value, refusing a number a double cannot hold as written
 * (an integer above 2^53, a decimal past 17 digits, an overflow): JSON.parse
 * would round it silently, and the engine would store the rounded value.
 */
export function parseJsonExact(text: string): unknown {
  return JSON.parse(text, (_k, v, ctx?: { source?: string }) => {
    if (
      typeof v === 'number' &&
      ctx?.source !== undefined &&
      sigDigits(ctx.source) !== sigDigits(String(v))
    ) {
      throw new Error(`JSON number ${ctx.source} cannot be copied exactly`);
    }
    return v;
  });
}

/** A location value; coordinates outside the globe refuse the row (never clamped, never swapped). */
export function latLng(lat: number, lng: number): { lat: number; lng: number } {
  if (!(lat >= -90 && lat <= 90) || !(lng >= -180 && lng <= 180))
    throw new Error(`point outside the globe: latitude ${lat}, longitude ${lng}`);
  return { lat, lng };
}

/** PostgreSQL text -> the value the engine's field type accepts. Throws on a value that does not fit. */
export function convertPg(raw: string | null, ftype: string, sourceType: string): unknown {
  if (raw === null || raw === undefined) return null;
  switch (ftype) {
    case 'smallint':
    case 'real':
    case 'float':
      return Number(raw);
    case 'boolean':
      return raw === 'true';
    case 'json':
    case 'tags':
      return parseJsonExact(raw);
    case 'location': {
      const m = /^\(([^,]+),([^)]+)\)$/.exec(raw);
      if (!m) throw new Error(`not a point: ${raw}`);
      return latLng(Number(m[2]), Number(m[1]));
    }
    case 'datetime':
      // No zone in the source: read as UTC (stated in the report).
      return sourceType.startsWith('timestamp without') && /^\d/.test(raw) ? `${raw}+00` : raw;
    default:
      // integer (int8 stays a string until the engine proves it safe), decimal, bytea, text, ...
      return raw;
  }
}

/** SQLite value (bun:sqlite safeIntegers: integers are bigint) -> field value, checked per row. */
export function convertSqlite(v: unknown, ftype: string): unknown {
  if (v === null || v === undefined) return null;
  const bad = (why: string): never => {
    throw new Error(`${why} for a ${ftype} field: ${typeof v === 'object' ? 'blob' : String(v)}`);
  };
  const isStr = typeof v === 'string';
  switch (ftype) {
    case 'integer':
    case 'smallint': {
      let s: string | null = null;
      if (typeof v === 'bigint') s = v.toString();
      else if (typeof v === 'number' && Number.isInteger(v)) s = String(v);
      else if (isStr && /^-?\d+$/.test(v)) s = v;
      if (s === null) return bad('not an integer');
      return ftype === 'smallint' ? Number(s) : s;
    }
    case 'float':
    case 'real': {
      if (typeof v === 'number') return v;
      if (typeof v === 'bigint') return Number(v);
      if (isStr && v.trim() !== '' && !Number.isNaN(Number(v))) return Number(v);
      return bad('not a number');
    }
    case 'decimal':
      if (typeof v === 'bigint') return v.toString();
      if (typeof v === 'number') return String(v);
      if (isStr && /^-?\d+(\.\d+)?$/.test(v)) return v;
      return bad('not a decimal');
    case 'boolean':
      if (v === 0n || v === 0) return false;
      if (v === 1n || v === 1) return true;
      return bad('not 0 or 1');
    case 'datetime':
    case 'date':
      return isStr ? v : bad('not a text date');
    case 'bytea':
      return v instanceof Uint8Array ? Buffer.from(v).toString('base64') : bad('not a blob');
    case 'json':
    case 'tags':
      if (!isStr) return bad('not JSON text');
      try {
        return parseJsonExact(v);
      } catch (e) {
        return bad(e instanceof SyntaxError ? 'not JSON text' : (e as Error).message);
      }
    default:
      if (v instanceof Uint8Array) return bad('blob');
      return isStr ? v : String(v);
  }
}

/**
 * Tables in foreign-key order (a target before its referrers). A reference to
 * itself, or one that closes a cycle, is deferred: inserted null, patched after.
 * Keys of `deferred` are `table.field`.
 */
export function copyOrder(deps: Map<string, { field: string; target: string }[]>): {
  order: string[];
  deferred: Set<string>;
} {
  const order: string[] = [];
  const deferred = new Set<string>();
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (t: string) => {
    state.set(t, 'visiting');
    for (const d of deps.get(t) ?? []) {
      if (d.target === t || state.get(d.target) === 'visiting') deferred.add(`${t}.${d.field}`);
      else if (!state.has(d.target)) visit(d.target);
    }
    state.set(t, 'done');
    order.push(t);
  };
  for (const t of [...deps.keys()].sort()) if (!state.has(t)) visit(t);
  return { order, deferred };
}

// ── Source readers (read only) ──────────────────────────────────────────────

interface SrcRow {
  key: string;
  /** The key as the keyset comparison wants it. */
  raw: unknown;
  vals: unknown[];
  /** Bucket and row hash (see `bucketInt`, `hash64`): recorded in the key map. */
  bucket?: string;
  hash?: string;
}
interface IndexRow {
  key: string;
  raw: unknown;
  hash: string;
}
interface Src {
  /** `adopt sync`: a bucket's hash from its rows' hashes; must equal what `buckets` computes in the source (default: XOR). */
  combine?: (hashes: Iterable<string>) => string;
  page(table: SrcTable, cols: Col[], after: unknown, limit: number): Promise<SrcRow[]>;
  /** `adopt sync`: bucket -> hash of every non-empty bucket. */
  buckets?(table: SrcTable, cols: Col[]): Promise<Map<string, string>>;
  /** `adopt sync`: key and row hash of the rows in these buckets. */
  index?(table: SrcTable, cols: Col[], buckets: string[]): Promise<Map<string, IndexRow[]>>;
  /** `adopt sync`: the rows with these keys (as `IndexRow.raw`). */
  rows?(table: SrcTable, cols: Col[], raws: unknown[]): Promise<SrcRow[]>;
  /** (column text, primary key text) of every row with the column set. */
  pairs(table: SrcTable, col: string): Promise<Map<string, string>>;
}

export function pgSource(tx: Bun.SQL, schema: string): Src {
  const from = (t: SrcTable) => `${q(schema)}.${q(t.name)}`;
  const pkType = (t: SrcTable) => readAs(t.columns.find((c) => c.name === t.pk[0])!);
  const bexpr = (t: SrcTable) => pgBucketExpr(t.pk[0], pgIntKey(pkType(t)));
  const select = (t: SrcTable, cols: Col[]) =>
    [
      `${q(t.pk[0])}::text AS k`,
      `${bexpr(t)} AS b`,
      `${pgHashExpr(t.pk[0], cols)}::text AS h`,
      ...cols.map((c, i) => `${pgSelectExpr(c.name, c.ftype, c.sourceType)} AS c${i}`),
    ].join(', ');
  const toRow = (cols: Col[], r: Record<string, string | null>): SrcRow => ({
    key: r.k as string,
    raw: r.k,
    bucket: r.b as string,
    hash: r.h as string,
    vals: cols.map((c, i) => convertPg(r[`c${i}`], c.ftype, c.sourceType)),
  });
  /** A JSON array of texts as a typed array, for `= ANY(...)`. */
  const anyOf = (n: number, type: string) =>
    `ANY(ARRAY(SELECT jsonb_array_elements_text($${n}::text::jsonb))::${type}[])`;
  return {
    async page(t, cols, after, limit) {
      const pk = q(t.pk[0]);
      const where = after === null ? '' : `WHERE ${pk} > $1::${pkType(t)}`;
      const rows = (await tx.unsafe(
        `SELECT ${select(t, cols)} FROM ${from(t)} ${where} ORDER BY ${pk} LIMIT ${limit}`,
        after === null ? [] : [after],
      )) as Record<string, string | null>[];
      return rows.map((r) => toRow(cols, r));
    },
    async buckets(t, cols) {
      const rows = (await tx.unsafe(
        `SELECT b, bit_xor(h)::text AS h FROM (SELECT ${bexpr(t)} AS b, ${pgHashExpr(t.pk[0], cols)} AS h FROM ${from(t)}) s GROUP BY b`,
      )) as { b: string; h: string }[];
      return new Map(rows.map((r) => [r.b, r.h]));
    },
    async index(t, cols, buckets) {
      const rows = (await tx.unsafe(
        `SELECT ${q(t.pk[0])}::text AS k, ${bexpr(t)} AS b, ${pgHashExpr(t.pk[0], cols)}::text AS h FROM ${from(t)} WHERE ${bexpr(t)} = ANY(ARRAY(SELECT jsonb_array_elements_text($1::text::jsonb)))`,
        [JSON.stringify(buckets)],
      )) as { k: string; b: string; h: string }[];
      const m = new Map<string, IndexRow[]>();
      for (const r of rows) {
        const l = m.get(r.b) ?? [];
        m.set(r.b, l);
        l.push({ key: r.k, raw: r.k, hash: r.h });
      }
      return m;
    },
    async rows(t, cols, raws) {
      const rows = (await tx.unsafe(
        `SELECT ${select(t, cols)} FROM ${from(t)} WHERE ${q(t.pk[0])} = ${anyOf(1, pkType(t))}`,
        [JSON.stringify(raws)],
      )) as Record<string, string | null>[];
      return rows.map((r) => toRow(cols, r));
    },
    async pairs(t, col) {
      const rows = (await tx.unsafe(
        `SELECT ${q(col)}::text AS a, ${q(t.pk[0])}::text AS b FROM ${from(t)} WHERE ${q(col)} IS NOT NULL`,
      )) as { a: string; b: string }[];
      return new Map(rows.map((r) => [r.a, r.b]));
    },
  };
}

export function sqliteSource(db: Database): Src {
  const bucketOf = (raw: unknown) =>
    typeof raw === 'bigint' ? bucketInt(raw) : bucketText(keyText(raw));
  const meta = (r: unknown[]) => ({ bucket: bucketOf(r[0]), hash: sqliteRowHash(r) });
  const sel = (t: SrcTable, cols: Col[]) => [q(t.pk[0]), ...cols.map((c) => q(c.name))].join(', ');
  const toRow = (cols: Col[], r: unknown[]): SrcRow => ({
    key: keyText(r[0]),
    raw: r[0],
    ...meta(r),
    vals: cols.map((c, i) => (c.ref ? keyOrNull(r[i + 1]) : convertSqlite(r[i + 1], c.ftype))),
  });
  // One streamed pass per table (SQLite has no hash function); only key, bucket and hash are kept.
  const scans = new Map<string, (IndexRow & { bucket: string })[]>();
  const scan = (t: SrcTable, cols: Col[]) => {
    const out: (IndexRow & { bucket: string })[] = [];
    const aliased = [t.pk[0], ...cols.map((c) => c.name)].map((n, i) => `${q(n)} AS c${i}`);
    for (const o of db.query(`SELECT ${aliased.join(', ')} FROM ${q(t.name)}`).iterate()) {
      const r = Object.values(o as Record<string, unknown>);
      out.push({ key: keyText(r[0]), raw: r[0], ...meta(r) });
    }
    scans.set(t.name, out);
    return out;
  };
  return {
    async page(t, cols, after, limit) {
      const pk = q(t.pk[0]);
      const sql = `SELECT ${sel(t, cols)} FROM ${q(t.name)} ${
        after === null ? '' : `WHERE ${pk} > ?`
      } ORDER BY ${pk} LIMIT ${limit}`;
      const rows = db.query(sql).values(...(after === null ? [] : [after as never])) as unknown[][];
      return rows.map((r) => toRow(cols, r));
    },
    async buckets(t, cols) {
      const by = new Map<string, string[]>();
      for (const r of scan(t, cols)) by.set(r.bucket, [...(by.get(r.bucket) ?? []), r.hash]);
      return new Map([...by].map(([b, hs]) => [b, xorHashes(hs)]));
    },
    async index(_t, _cols, buckets) {
      const want = new Set(buckets);
      const m = new Map<string, IndexRow[]>();
      for (const r of scans.get(_t.name) ?? scan(_t, _cols)) {
        if (!want.has(r.bucket)) continue;
        m.set(r.bucket, [...(m.get(r.bucket) ?? []), r]);
      }
      return m;
    },
    async rows(t, cols, raws) {
      if (!raws.length) return [];
      const sql = `SELECT ${sel(t, cols)} FROM ${q(t.name)} WHERE ${q(t.pk[0])} IN (${raws.map(() => '?').join(',')})`;
      return (db.query(sql).values(...(raws as never[])) as unknown[][]).map((r) => toRow(cols, r));
    },
    async pairs(t, col) {
      const rows = db
        .query(`SELECT ${q(col)}, ${q(t.pk[0])} FROM ${q(t.name)} WHERE ${q(col)} IS NOT NULL`)
        .values() as unknown[][];
      return new Map(rows.map((r) => [keyText(r[0]), keyText(r[1])]));
    },
  };
}
const keyOrNull = (v: unknown) => (v === null || v === undefined ? null : keyText(v));

// ── MySQL / MariaDB ─────────────────────────────────────────────────────────

const mq = (id: string) => `\`${id.replace(/`/g, '``')}\``;
const myBase = (sourceType: string) => sourceType.toLowerCase().split(/[( ]/)[0];
const MY_INT = /^(tinyint|smallint|mediumint|int|integer|bigint)$/;
const MY_BIN = /^(binary|varbinary|tinyblob|blob|mediumblob|longblob)$/;

/**
 * MySQL: the SELECT expression that yields the value exactly, as text (the
 * driver would turn a BIGINT into a number, a DATETIME into a Date and a BLOB
 * into a string). Binary is lower-case hex (a key's `keyText` form).
 */
export function mysqlValExpr(col: string, sourceType: string, maria = false): string {
  const c = mq(col);
  const b = myBase(sourceType);
  if (b === 'point') {
    // `lat,lng` as text (a double prints exactly). SRID 4326: MySQL has ST_Latitude/ST_Longitude (ST_X is
    // the latitude there); MariaDB has none, x is the longitude. SRID 0 (or none declared): x = lng, y = lat,
    // and a row of any other SRID is flagged so it refuses rather than reads as plain x/y.
    const num = (e: string) => `CAST(${e} AS CHAR)`;
    if (/srid 4326/i.test(sourceType))
      return maria
        ? `CONCAT(${num(`ST_Y(${c})`)}, ',', ${num(`ST_X(${c})`)})`
        : `CONCAT(${num(`ST_Latitude(${c})`)}, ',', ${num(`ST_Longitude(${c})`)})`;
    return `IF(ST_SRID(${c}) = 0, CONCAT(${num(`ST_Y(${c})`)}, ',', ${num(`ST_X(${c})`)}), CONCAT('srid:', ST_SRID(${c})))`;
  }
  if (MY_BIN.test(b)) return `LOWER(HEX(${c}))`;
  if (b === 'bit') {
    const n = Number(/\((\d+)\)/.exec(sourceType)?.[1] ?? 1);
    return n === 1 ? `CAST(${c}+0 AS CHAR)` : `LPAD(BIN(${c}+0), ${n}, '0')`;
  }
  // CAST(float AS CHAR) keeps 6 digits (16777216 reads 16777200): widen to double, which is exact.
  if (b === 'float') return `CAST(${c}+0e0 AS CHAR)`;
  return `CAST(${c} AS CHAR)`;
}
/** MySQL: the bucket of the key column, as text (integer keys `key div 1000`, floored). */
export const mysqlBucketExpr = (pk: string, sourceType: string) =>
  MY_INT.test(myBase(sourceType))
    ? `CAST(FLOOR(${mq(pk)} / 1000) AS CHAR)`
    : `LEFT(MD5(${mysqlValExpr(pk, sourceType)}), 3)`;
/**
 * MySQL: the row hash over the key and the copied columns, as an unsigned 64-bit
 * number. Each value is length-prefixed and a NULL is a marker of its own
 * (`CONCAT_WS` alone would skip it), so no two rows hash the same text.
 */
export const mysqlHashExpr = (pk: string, pkType: string, cols: Col[], maria = false) =>
  `CAST(CONV(LEFT(MD5(CONCAT_WS('|', ${[
    mysqlValExpr(pk, pkType, maria),
    ...cols.map((c) => mysqlValExpr(c.name, c.sourceType, maria)),
  ]
    .map(
      (e) =>
        `IFNULL(CONCAT(CHAR_LENGTH(CAST(${e} AS CHAR CHARACTER SET utf8mb4)), ':', CAST(${e} AS CHAR CHARACTER SET utf8mb4)), '-')`,
    )
    .join(', ')})), 16), 16, 10) AS UNSIGNED)`;
const signed64 = (h: string) => BigInt.asIntN(64, BigInt(h)).toString();

const ZERO_DATE = /^\d{4}-(00-\d\d|\d\d-00)/;
/** MySQL text -> the value the engine's field type accepts. Throws on a value that does not fit. */
export function convertMysql(raw: string | null, ftype: string): unknown {
  if (raw === null || raw === undefined) return null;
  switch (ftype) {
    case 'smallint':
    case 'real':
    case 'float': {
      const n = Number(raw);
      if (Number.isNaN(n)) throw new Error(`not a number: ${raw}`);
      return n;
    }
    case 'boolean':
      if (raw === '0') return false;
      if (raw === '1') return true;
      throw new Error(`not 0 or 1 for a boolean field: ${raw}`);
    case 'json':
      return parseJsonExact(raw);
    case 'tags':
      return raw === '' ? [] : raw.split(',');
    case 'bytea':
      return Buffer.from(raw, 'hex').toString('base64');
    case 'location': {
      const [lat, lng] = raw.split(',');
      if (lng === undefined)
        throw new Error(
          `a point of another SRID in a column with none declared (${raw}): no counterpart`,
        );
      return latLng(Number(lat), Number(lng));
    }
    case 'date':
    case 'datetime':
      if (ZERO_DATE.test(raw)) throw new Error(`zero date has no counterpart: ${raw}`);
      // No zone in DATETIME; TIMESTAMP was read with time_zone +00:00: UTC (stated in the report).
      return ftype === 'datetime' ? `${raw}+00` : raw;
    default:
      // integer (bigint stays a string), decimal, text, interval, varbit, m2o keys, ...
      return raw;
  }
}

export function mysqlSource(tx: Bun.SQL, db: string, maria = false): Src {
  const from = (t: SrcTable) => `${mq(db)}.${mq(t.name)}`;
  const pkType = (t: SrcTable) => t.columns.find((c) => c.name === t.pk[0])!.sourceType;
  const keyParam = (t: SrcTable) => {
    const ty = pkType(t);
    const b = myBase(ty);
    // A bare `?` is a string: MySQL would compare it with a number as a double.
    // A DECIMAL in its own precision is exact (CAST ... UNSIGNED saturates at 2^63-1 over the wire).
    if (MY_INT.test(b)) return 'CAST(? AS DECIMAL(20,0))';
    if (b === 'decimal')
      return `CAST(? AS DECIMAL(${/\((\d+(?:,\d+)?)\)/.exec(ty)?.[1] ?? '10,0'}))`;
    return MY_BIN.test(b) ? 'UNHEX(?)' : '?';
  };
  const key = (t: SrcTable) => mysqlValExpr(t.pk[0], pkType(t), maria);
  const bexpr = (t: SrcTable) => mysqlBucketExpr(t.pk[0], pkType(t));
  const hexpr = (t: SrcTable, cols: Col[]) => mysqlHashExpr(t.pk[0], pkType(t), cols, maria);
  const select = (t: SrcTable, cols: Col[]) =>
    [
      `${key(t)} AS k`,
      `${bexpr(t)} AS b`,
      `CAST(${hexpr(t, cols)} AS CHAR) AS h`,
      ...cols.map((c, i) => `${mysqlValExpr(c.name, c.sourceType, maria)} AS c${i}`),
    ].join(', ');
  const toRow = (t: SrcTable, cols: Col[], r: Record<string, string | null>): SrcRow => ({
    key: r.k as string,
    raw: r.k,
    bucket: r.b as string,
    hash: signed64(r.h as string),
    vals: cols.map((c, i) => {
      try {
        return convertMysql(r[`c${i}`], c.ftype);
      } catch (e) {
        throw new Error(`${t.name}.${c.name} (key ${r.k}): ${e instanceof Error ? e.message : e}`);
      }
    }),
  });
  const run = (sql: string, params: unknown[] = []) =>
    tx.unsafe(sql, params) as unknown as Promise<Record<string, string | null>[]>;
  const CHUNK = 1000; // placeholders per statement
  const chunks = <T>(xs: T[]) =>
    Array.from({ length: Math.ceil(xs.length / CHUNK) }, (_, i) =>
      xs.slice(i * CHUNK, (i + 1) * CHUNK),
    );
  return {
    async page(t, cols, after, limit) {
      const pk = mq(t.pk[0]);
      const rows = await run(
        `SELECT ${select(t, cols)} FROM ${from(t)} ${after === null ? '' : `WHERE ${pk} > ${keyParam(t)}`} ORDER BY ${pk} LIMIT ${limit}`,
        after === null ? [] : [after],
      );
      return rows.map((r) => toRow(t, cols, r));
    },
    async buckets(t, cols) {
      const rows = await run(
        `SELECT b, CAST(BIT_XOR(h) AS CHAR) AS x FROM (SELECT ${bexpr(t)} AS b, ${hexpr(t, cols)} AS h FROM ${from(t)}) s GROUP BY b`,
      );
      return new Map(rows.map((r) => [r.b as string, signed64(r.x as string)]));
    },
    async index(t, cols, buckets) {
      const m = new Map<string, IndexRow[]>();
      for (const part of chunks(buckets)) {
        const rows = await run(
          `SELECT ${key(t)} AS k, ${bexpr(t)} AS b, CAST(${hexpr(t, cols)} AS CHAR) AS h FROM ${from(t)} WHERE ${bexpr(t)} IN (${part.map(() => '?').join(',')})`,
          part,
        );
        for (const r of rows) {
          const l = m.get(r.b as string) ?? [];
          m.set(r.b as string, l);
          l.push({ key: r.k as string, raw: r.k, hash: signed64(r.h as string) });
        }
      }
      return m;
    },
    async rows(t, cols, raws) {
      const out: SrcRow[] = [];
      for (const part of chunks(raws)) {
        const rows = await run(
          `SELECT ${select(t, cols)} FROM ${from(t)} WHERE ${mq(t.pk[0])} IN (${part.map(() => keyParam(t)).join(',')})`,
          part,
        );
        out.push(...rows.map((r) => toRow(t, cols, r)));
      }
      return out;
    },
    async pairs(t, col) {
      const sc = t.columns.find((c) => c.name === col)!.sourceType;
      const rows = await run(
        `SELECT ${mysqlValExpr(col, sc, maria)} AS a, ${key(t)} AS b FROM ${from(t)} WHERE ${mq(col)} IS NOT NULL`,
      );
      return new Map(rows.map((r) => [r.a as string, r.b as string]));
    },
  };
}

// ── SQL Server ──────────────────────────────────────────────────────────────

const mi = (id: string) => `[${id.replace(/\]/g, ']]')}]`;
const msBase = (sourceType: string) => sourceType.toLowerCase().split('(')[0];
const MS_INT = /^(tinyint|smallint|int|bigint)$/;
const MS_CHAR = /^(char|varchar|nchar|nvarchar|text|ntext)$/;
const MS_BIN = /^(binary|varbinary|image)$/;

/**
 * SQL Server: the SELECT expression that yields the value exactly, as text (no driver
 * conversion; the style numbers are language and setting independent). Characters are read
 * as nvarchar (a varchar in another code page arrives as the characters it holds), binary as
 * lower-case hex, a float with 17 digits (style 3 round-trips), money with its 4 decimals.
 */
export function mssqlValExpr(col: string, sourceType: string): string {
  const c = mi(col);
  const b = msBase(sourceType);
  if (MS_INT.test(b) || b === 'bit') return `CAST(${c} AS varchar(20))`;
  if (b === 'decimal' || b === 'numeric') return `CAST(${c} AS varchar(64))`;
  if (b === 'money' || b === 'smallmoney') return `CONVERT(varchar(32), ${c}, 2)`;
  if (b === 'float' || b === 'real') return `CONVERT(varchar(32), ${c}, 3)`;
  if (b === 'uniqueidentifier') return `LOWER(CAST(${c} AS varchar(36)))`;
  if (b === 'date') return `CONVERT(varchar(10), ${c}, 23)`;
  if (b === 'time') return `CONVERT(varchar(16), ${c}, 121)`;
  // datetime ticks are 1/300 s and style 126 prints milliseconds: read as datetime2(7), the exact tick.
  if (b === 'datetime') return `CONVERT(varchar(33), CAST(${c} AS datetime2(7)), 126)`;
  if (b === 'datetime2' || b === 'smalldatetime') return `CONVERT(varchar(33), ${c}, 126)`;
  if (b === 'datetimeoffset') return `CONVERT(varchar(40), ${c}, 127)`;
  if (MS_BIN.test(b)) return `LOWER(CONVERT(varchar(max), CAST(${c} AS varbinary(max)), 2))`;
  if (b === 'geography') {
    // `lat,lng` as text (a float prints exactly). Only a Point of SRID 4326 with no Z or M is a location;
    // any other value is flagged so the row refuses instead of reading as something it is not.
    const num = (e: string) => `CONVERT(varchar(32), ${e}, 3)`;
    return `CASE WHEN ${c} IS NULL THEN NULL
      WHEN ${c}.STGeometryType() = 'Point' AND ${c}.STSrid = 4326 AND ${c}.STIsEmpty() = 0 AND ${c}.Z IS NULL AND ${c}.M IS NULL
        THEN CONCAT(${num(`${c}.Lat`)}, ',', ${num(`${c}.Long`)})
      ELSE CONCAT('other:', ${c}.STGeometryType(), ':', ${c}.STSrid, ':', ${c}.STIsEmpty()) END`;
  }
  return `CAST(${c} AS nvarchar(max))`;
}
/** SQL Server: the bucket of the key column, as text (integer keys `key div 1000`, floored; others the first 3 hex digits of the key's md5). */
export const mssqlBucketExpr = (pk: string, sourceType: string) =>
  MS_INT.test(msBase(sourceType))
    ? `CAST(FLOOR(CAST(${mi(pk)} AS decimal(38,0)) / 1000) AS varchar(40))`
    : `LOWER(LEFT(CONVERT(varchar(34), HASHBYTES('MD5', ${mssqlValExpr(pk, sourceType)}), 2), 3))`;
/**
 * SQL Server: the row hash over the key and the copied columns, the first 8 bytes of a SHA-256 as a
 * signed bigint. Each value is length-prefixed and a NULL is a marker of its own (a plain concatenation
 * would skip it), so no two rows hash the same text.
 */
export const mssqlHashExpr = (pk: string, pkType: string, cols: Col[]) => {
  const items = [
    mssqlValExpr(pk, pkType),
    ...cols.map((c) => mssqlValExpr(c.name, c.sourceType)),
  ].map((e) => `CASE WHEN (${e}) IS NULL THEN N'-' ELSE CONCAT(DATALENGTH(${e}), N':', ${e}) END`);
  // CONCAT takes at most 254 arguments: nest it in groups (one group is the same text as a flat CONCAT).
  const groups: string[] = [];
  for (let i = 0; i < items.length; i += 100)
    groups.push(
      items.length - i === 1 ? items[i] : `CONCAT(${items.slice(i, i + 100).join(", N'|', ")})`,
    ); // CONCAT needs 2 arguments or more
  return `CAST(SUBSTRING(HASHBYTES('SHA2_256', ${groups.length === 1 ? groups[0] : `CONCAT(${groups.join(", N'|', ")})`}), 1, 8) AS bigint)`;
};
/**
 * SQL Server has no XOR aggregate: a bucket's hash is the sum of its rows' hashes (order independent),
 * folded to a signed 64-bit number (sum mod 2^64, two's complement) like every other source's.
 */
export const sumHashes = (hs: Iterable<string>) => {
  let a = 0n;
  for (const h of hs) a += BigInt(h);
  return BigInt.asIntN(64, a).toString();
};
/** The same fold in T-SQL over `s`, an exact decimal(38,0) sum. */
const foldSigned64 = (s: string) =>
  `CASE WHEN ((${s} % 18446744073709551616) + 18446744073709551616) % 18446744073709551616 >= 9223372036854775808 THEN ((${s} % 18446744073709551616) + 18446744073709551616) % 18446744073709551616 - 18446744073709551616 ELSE ((${s} % 18446744073709551616) + 18446744073709551616) % 18446744073709551616 END`;

/**
 * The primary key types SQL Server can page by `key > @p` exactly, as the cast to use for the parameter.
 * A type name is never interpolated from the catalog: anything not in this list (a CLR type, an odd name) is refused.
 */
export function mssqlKeyCast(sourceType: string, i: number): string | null {
  const t = sourceType.toLowerCase();
  if (/^(char|varchar|nchar|nvarchar)\((\d+|max)\)$/.test(t))
    return `CAST(@p${i} AS nvarchar(max))`;
  if (/^(binary|varbinary)\((\d+|max)\)$/.test(t)) return `CONVERT(varbinary(max), @p${i}, 2)`;
  if (
    /^(tinyint|smallint|int|bigint|bit|money|smallmoney|uniqueidentifier|date|smalldatetime|(decimal|numeric)\(\d{1,2},\d{1,2}\)|(time|datetime2|datetimeoffset)\(\d\))$/.test(
      t,
    )
  )
    return `CAST(@p${i} AS ${t})`;
  // the text of a datetime has 7 digits (read as datetime2(7)); datetime itself refuses more than 3
  if (t === 'datetime') return `CAST(CAST(@p${i} AS datetime2(7)) AS datetime)`;
  return null;
}

/** A fraction past microseconds: PostgreSQL keeps 6 digits, so a nonzero 7th is refused, not rounded. */
function micros(text: string): string {
  return text.replace(/(\.\d{6})(\d+)/, (_m, six: string, rest: string) => {
    if (/[^0]/.test(rest)) throw new Error(`a digit past microseconds cannot be kept: ${text}`);
    return six;
  });
}

/** A datetime tick (1/300 s) read as datetime2(7), rounded half up to the microsecond. */
function roundMicros(text: string): string {
  const m = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(?:\.(\d+))?$/.exec(text);
  if (!m) throw new Error(`not a datetime: ${text}`);
  const n = Number(`${m[3] ?? ''}0000000`.slice(0, 7));
  let us = Math.floor(n / 10) + (n % 10 >= 5 ? 1 : 0);
  let base = Date.parse(`${m[1]}T${m[2]}Z`);
  if (us === 1_000_000) {
    us = 0;
    base += 1000;
  }
  return `${new Date(base).toISOString().slice(0, 19).replace('T', ' ')}.${String(us).padStart(6, '0')}`;
}

/** SQL Server text -> the value the engine's field type accepts. Throws on a value that does not fit. */
export function convertMssql(raw: string | null, ftype: string, sourceType = ''): unknown {
  if (raw === null || raw === undefined) return null;
  switch (ftype) {
    case 'smallint':
    case 'real':
    case 'float': {
      const n = Number(raw);
      if (Number.isNaN(n)) throw new Error(`not a number: ${raw}`);
      return n;
    }
    case 'boolean':
      if (raw === '0') return false;
      if (raw === '1') return true;
      throw new Error(`not 0 or 1 for a boolean field: ${raw}`);
    case 'bytea':
      return Buffer.from(raw, 'hex').toString('base64');
    case 'location': {
      const [lat, lng] = raw.split(',');
      if (lng === undefined)
        throw new Error(
          `a geography value that is not a Point of SRID 4326 (${raw}): no counterpart`,
        );
      return latLng(Number(lat), Number(lng));
    }
    case 'time':
      return micros(raw);
    case 'datetime': {
      // style 126 / 127: `2020-01-02T03:04:05.1234567` (+ `+01:00` or `Z` for datetimeoffset). No zone: UTC, stated in the report.
      const v =
        msBase(sourceType) === 'datetime' ? roundMicros(raw) : micros(raw.replace('T', ' '));
      if (msBase(sourceType) === 'datetimeoffset') return v.replace(/Z$/, '+00:00');
      return `${v}+00`;
    }
    default:
      // integer (bigint stays a string), decimal, text, uuid, xml, date, m2o keys, ...
      return raw;
  }
}

export function mssqlSource(conn: Mssql, schema: string): Src {
  const from = (t: SrcTable) => `${mi(schema)}.${mi(t.name)}`;
  const pkType = (t: SrcTable) => t.columns.find((c) => c.name === t.pk[0])!.sourceType;
  // The key parameter in the column's own type: uniqueidentifier compares in SQL Server's byte order
  // (so does ORDER BY), characters in the column's collation, never as a string.
  const keyParam = (t: SrcTable, i: number) => {
    const cast = mssqlKeyCast(pkType(t), i);
    if (!cast)
      throw new Error(`primary key of ${t.name} has a type that cannot be paged: not read`);
    return cast;
  };
  const key = (t: SrcTable) => mssqlValExpr(t.pk[0], pkType(t));
  const bexpr = (t: SrcTable) => mssqlBucketExpr(t.pk[0], pkType(t));
  const hexpr = (t: SrcTable, cols: Col[]) => mssqlHashExpr(t.pk[0], pkType(t), cols);
  const select = (t: SrcTable, cols: Col[]) =>
    [
      `${key(t)} AS k`,
      `${bexpr(t)} AS b`,
      `CAST(${hexpr(t, cols)} AS varchar(24)) AS h`,
      ...cols.map((c, i) => `${mssqlValExpr(c.name, c.sourceType)} AS c${i}`),
    ].join(', ');
  const toRow = (t: SrcTable, cols: Col[], r: Record<string, string | null>): SrcRow => ({
    key: r.k as string,
    raw: r.k,
    bucket: r.b as string,
    hash: r.h as string,
    vals: cols.map((c, i) => {
      try {
        return convertMssql(r[`c${i}`], c.ftype, c.sourceType);
      } catch (e) {
        throw new Error(`${t.name}.${c.name} (key ${r.k}): ${e instanceof Error ? e.message : e}`);
      }
    }),
  });
  const run = (sql: string, params: string[] = []) =>
    conn.query<Record<string, string | null>>(sql, params);
  const CHUNK = 1000; // parameters per statement (SQL Server allows 2,100)
  const chunks = <T>(xs: T[]) =>
    Array.from({ length: Math.ceil(xs.length / CHUNK) }, (_, i) =>
      xs.slice(i * CHUNK, (i + 1) * CHUNK),
    );
  return {
    combine: sumHashes,
    async page(t, cols, after, limit) {
      const pk = mi(t.pk[0]);
      const rows = await run(
        `SELECT TOP (${Number(limit)}) ${select(t, cols)} FROM ${from(t)} ${after === null ? '' : `WHERE ${pk} > ${keyParam(t, 0)}`} ORDER BY ${pk}`,
        after === null ? [] : [String(after)],
      );
      return rows.map((r) => toRow(t, cols, r));
    },
    async buckets(t, cols) {
      const rows = await run(
        `SELECT b, CAST(${foldSigned64('s')} AS varchar(40)) AS x FROM (SELECT b, SUM(CAST(h AS decimal(38,0))) AS s FROM (SELECT ${bexpr(t)} AS b, ${hexpr(t, cols)} AS h FROM ${from(t)}) r GROUP BY b) g`,
      );
      return new Map(rows.map((r) => [r.b as string, r.x as string]));
    },
    async index(t, cols, buckets) {
      const m = new Map<string, IndexRow[]>();
      for (const part of chunks(buckets)) {
        const rows = await run(
          `SELECT ${key(t)} AS k, ${bexpr(t)} AS b, CAST(${hexpr(t, cols)} AS varchar(24)) AS h FROM ${from(t)} WHERE ${bexpr(t)} IN (${part.map((_, i) => `@p${i}`).join(',')})`,
          part,
        );
        for (const r of rows) {
          const l = m.get(r.b as string) ?? [];
          m.set(r.b as string, l);
          l.push({ key: r.k as string, raw: r.k, hash: r.h as string });
        }
      }
      return m;
    },
    async rows(t, cols, raws) {
      const out: SrcRow[] = [];
      for (const part of chunks(raws.map(String))) {
        const rows = await run(
          `SELECT ${select(t, cols)} FROM ${from(t)} WHERE ${mi(t.pk[0])} IN (${part.map((_, i) => keyParam(t, i)).join(',')})`,
          part,
        );
        out.push(...rows.map((r) => toRow(t, cols, r)));
      }
      return out;
    },
    async pairs(t, col) {
      const sc = t.columns.find((c) => c.name === col)!.sourceType;
      const rows = await run(
        `SELECT ${mssqlValExpr(col, sc)} AS a, ${key(t)} AS b FROM ${from(t)} WHERE ${mi(col)} IS NOT NULL`,
      );
      return new Map(rows.map((r) => [r.a as string, r.b as string]));
    },
  };
}

// ── HTTP ────────────────────────────────────────────────────────────────────

/** The parts of the engine's JSON answers this command reads. */
export interface Answer {
  detail?: string;
  error?: string;
  code?: string;
  next_cursor?: string | null;
  records?: {
    id: string;
    source_key: string;
    record_id: string;
    bucket?: string | null;
    row_hash?: string | null;
    created_at?: string;
    hash?: string;
  }[];
  /** `POST /api/data`: one entry per operation. */
  results?: { status: number; records?: { id: string }[] }[];
  /** `/api/storage/upload` and `/api/storage/:id`: the stored file. */
  file?: StoredFile;
  /** `GET /api/storage`: the files of a folder, the newest first. */
  files?: StoredFile[];
  /** `/api/storage/folders`. */
  folders?: Folder[];
  folder?: Folder;
  errors?: { pointer: string; detail: string; code?: string }[];
}
export interface StoredFile {
  id: string;
  original_name?: string;
  size?: string | number;
  mimetype?: string;
  created_by?: string | null;
  created_at?: string;
}
export interface Folder {
  id: string;
  name: string;
  parent_id: string | null;
}
export interface Reply {
  status: number;
  json: Answer | null;
  text: string;
  /** Seconds to wait, as a 429 says. */
  retryAfter?: number;
}
/** `tenant` (a slug) overrides the call's default tenant for this request. */
export type Call = (
  method: string,
  path: string,
  body?: unknown,
  tenant?: string,
) => Promise<Reply>;

const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));

/**
 * Waits out a 429 instead of failing: for as long as the engine says
 * (`retryAfter`, seconds), up to 8 minutes for a caller refused again and again.
 * `ms`: that wait, for a test.
 */
export async function retry429<T extends { status: number; retryAfter?: number }>(
  f: () => Promise<T>,
  ms?: number,
  tries = 14,
): Promise<T> {
  let r = await f();
  for (let i = 0; i < tries && r.status === 429; i++) {
    await sleep(ms ?? (r.retryAfter || 5) * 1000);
    r = await f();
  }
  return r;
}

export function makeCall(url: string, key: string, defaultTenant?: string, ms?: number): Call {
  // Each refusal makes the next wait longer (1, 2, 4 minutes), so only the first is
  // waited out: it says the limit, and the writes after it stay under that a minute.
  let limit = Number.POSITIVE_INFINITY;
  let sent: number[] = [];
  const once: Call = async (method, path, body, tenant) => {
    const write = method !== 'GET';
    if (write) {
      const since = Date.now() - 61_000;
      sent = sent.filter((t) => t > since);
      const last = sent[sent.length - limit];
      if (last) await sleep(ms ?? last - since);
      sent.push(Date.now());
    }
    const res = await fetch(`${url}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(tenant || defaultTenant
          ? { 'x-tenant-slug': (tenant || defaultTenant) as string }
          : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (write && res.status === 429)
      limit = Math.min(limit, Number(res.headers.get('x-ratelimit-limit')) || limit);
    const text = await res.text();
    let json: Answer | null = null;
    try {
      json = JSON.parse(text);
    } catch {}
    const retryAfter = Number(res.headers.get('retry-after')) || undefined;
    return { status: res.status, json, text, ...(retryAfter ? { retryAfter } : {}) };
  };
  return (...a) => retry429(() => once(...a), ms);
}
export const why = (r: Reply) =>
  `${r.status} ${r.json?.detail ?? r.json?.error ?? r.text.slice(0, 200)}`.trim();

/** The adopt runs, one row each: the Studio side of ADR 0054 (developer/byod 2.3.0). */
export const RUNS = 'byod_runs';

interface RunReport {
  refused: string[];
  failed: boolean;
}
/** A report as stored: at most 50 refusals, and how many there were. */
const stored = <R extends RunReport>(r: R) => ({
  ...r,
  refused: r.refused.slice(0, 50),
  refused_count: r.refused.length,
});

/**
 * Before any write: `byod_runs` must exist. Returns `finish`, which records the
 * run as one row (step, source without credentials, times, status, report or
 * error). A run that ran but could not be recorded sets exit code 1.
 */
export async function openRun(
  call: Call,
  step: 'data' | 'sync' | 'users' | 'files',
  source: string,
  fail: (m: string) => never,
) {
  const probe = await call('GET', `/api/data/${RUNS}?limit=1&count=none`);
  if (probe.status === 404)
    fail(`The ${RUNS} collection does not exist: install developer/byod 2.3.0 or later.`);
  if (probe.status !== 200) fail(`Cannot read ${RUNS}: ${why(probe)}`);
  const started_at = new Date().toISOString();
  return async (reports: RunReport[] | null, error?: string) => {
    const status =
      error || !reports || reports.some((r) => r.failed)
        ? 'failed'
        : reports.some((r) => r.refused.length)
          ? 'refused'
          : 'completed';
    const r = await call('POST', `/api/data/${RUNS}`, {
      step,
      source,
      status,
      started_at,
      finished_at: new Date().toISOString(),
      report: reports?.map(stored) ?? null,
      error: error ?? null,
    });
    if (r.status !== 201) {
      console.error(`The run could not be recorded in ${RUNS}: ${why(r)}`);
      process.exitCode = 1;
    }
  };
}

/**
 * Bulk delete `ids` from `collection`, treating ids the engine no longer finds
 * as deleted: a batch refused only for "Record not found" is resent without them.
 */
export async function deleteGone(call: Call, collection: string, ids: string[]): Promise<Reply> {
  const ok: Reply = { status: 200, json: null, text: '' };
  if (ids.length === 0) return ok;
  const r = await call('DELETE', `/api/data/${collection}/bulk`, { ids });
  // One `{ pointer: "/ids/<i>", code }` per refused id (ADR 0072).
  const errs = (r.json as { errors?: { pointer?: string; code?: string }[] } | null)?.errors;
  if (
    r.status !== 422 ||
    !Array.isArray(errs) ||
    !errs.every((e) => e.code === 'not_found' && /^\/ids\/\d+$/.test(e.pointer ?? ''))
  )
    return r;
  const gone = new Set(
    errs.map((e) => String(ids[Number(e.pointer!.slice('/ids/'.length))]).toLowerCase()),
  );
  const rest = ids.filter((id) => !gone.has(id.toLowerCase()));
  return rest.length === ids.length ? r : deleteGone(call, collection, rest);
}

/** Every row of `collection` (a BYOD bookkeeping collection) matching `filters`, paged. */
async function readAll(...args: Parameters<typeof pages>): Promise<NonNullable<Answer['records']>> {
  const out: NonNullable<Answer['records']> = [];
  for await (const recs of pages(...args)) out.push(...recs);
  return out;
}

/** The same, a page at a time and by cursor: the last page costs what the first does. */
async function* pages(
  call: Call,
  collection: string,
  filters: Record<string, string>,
  sort: string,
  tenant?: string,
) {
  for (let cursor: string | undefined; ; ) {
    const p = new URLSearchParams({
      ...filters,
      limit: '500',
      sort,
      order: 'asc',
      count: 'none',
      ...(cursor ? { cursor } : {}),
    });
    const r = await call('GET', `/api/data/${collection}?${p}`, undefined, tenant);
    if (r.status !== 200) throw new Error(`cannot read ${collection}: ${why(r)}`);
    yield r.json?.records ?? [];
    cursor = r.json?.next_cursor ?? undefined;
    if (!cursor) return;
  }
}

/**
 * The slug of the tenant `--tenant` names, by slug or id; null when there is
 * none. The per-tenant checks compare slugs: a mistyped name, or an id, found no
 * tenant there and skipped them.
 */
export const tenantSlug = (tenants: { id: string; slug: string }[], given: string): string | null =>
  tenants.find((t) => t.slug === given || t.id === given)?.slug ?? null;

/** Source key -> record id. */
export interface KeyMap {
  get(key: string): string | undefined;
  has(key: string): boolean;
  set(key: string, id: string): unknown;
  delete(key: string): unknown;
}

/**
 * A key map in a SQLite file of its own: a source of millions of rows does not
 * have to fit in memory. The empty name is SQLite's temporary file, which it
 * spills to past its cache and deletes when the process ends.
 */
class DiskKeyMap implements KeyMap {
  readonly #db = new Database('');
  readonly #get;
  readonly #set;
  readonly #delete;
  constructor() {
    this.#db.run('CREATE TABLE m (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID');
    this.#get = this.#db.query<{ v: string }, [string]>('SELECT v FROM m WHERE k = ?');
    this.#set = this.#db.query('INSERT OR REPLACE INTO m VALUES (?, ?)');
    this.#delete = this.#db.query('DELETE FROM m WHERE k = ?');
  }
  get(key: string) {
    return this.#get.get(key)?.v;
  }
  has(key: string) {
    return this.#get.get(key) !== null;
  }
  set(key: string, id: string) {
    this.#set.run(key, id);
  }
  delete(key: string) {
    this.#delete.run(key);
  }
  add(rows: { source_key: string; record_id: string }[]) {
    this.#db.transaction(() => {
      for (const r of rows) this.set(r.source_key, r.record_id);
    })();
  }
}

/**
 * The `row_hash` of a file whose bytes were not all stored when the row was
 * written (`adopt files`): its `record_id` is the upload's, and the file's once
 * the next run has finished it.
 */
export const UNFINISHED = 'unfinished';
export interface Unfinished {
  /** The key map row. */
  row: string;
  upload: string;
  /** When the row was written: before any byte of the file. */
  since?: string;
}

/**
 * The key map rows of `collection` in `tenant` (source key -> record id). A file
 * not finished is not in it: it goes to `unfinished`, when given.
 */
export async function loadKeyMap(
  call: Call,
  collection: string,
  tenant?: string,
  unfinished?: Map<string, Unfinished>,
): Promise<KeyMap> {
  const map = new DiskKeyMap();
  const filters = { 'collection[eq]': collection };
  for await (const recs of pages(call, KEY_MAP, filters, 'source_key', tenant)) {
    map.add(recs.filter((r) => r.row_hash !== UNFINISHED));
    for (const r of recs)
      if (r.row_hash === UNFINISHED)
        unfinished?.set(r.source_key, { row: r.id, upload: r.record_id, since: r.created_at });
  }
  return map;
}

// ── The run ─────────────────────────────────────────────────────────────────

interface TenantSpec {
  column?: string;
  constant?: string;
}
interface Job {
  table: SrcTable;
  /** The collection the rows go into; absent: the one named as the table. */
  into?: string;
  cols: Col[];
  /** Per-table tenant mapping from plan.json; the tenant column is `cols[tenantIdx]`. */
  tenant?: TenantSpec;
  tenantIdx?: number;
}
interface TableReport {
  table: string;
  copied: number;
  skipped: number;
  refused: string[];
  patched: number;
  /** `adopt sync`: rows PATCHed from a changed source row, rows deleted, buckets changed of all. */
  updated: number;
  deleted: number;
  changedBuckets: number;
  buckets: number;
  notes: string[];
  failed: boolean;
}
interface Pending {
  collection: string;
  id: string;
  field: string;
  target: string;
  targetKey: string;
  srcKey: string;
  tenant?: string;
  /** The row's key map entry, sealed once its references are written. */
  seal?: Seal;
}
/**
 * A key map row whose record still waits for a deferred reference: it is written
 * without its `row_hash`, and gets it after the reference. A run that stops
 * between the two leaves the hash null, so `adopt sync` writes the row again.
 */
interface Seal {
  id: string;
  hash?: string;
  tenant?: string;
  /** A reference was refused: the hash stays null. */
  open?: boolean;
}
interface Opts {
  /** `adopt sync`: copy the differences by bucket hash instead of the rows not yet mapped. */
  sync?: boolean;
  call: Call;
  src: Src;
  jobs: Job[];
  batch: number;
  log: (s: string) => void;
  /** The engine's tenants, needed when a job maps rows to tenants. */
  tenants?: { id: string; slug: string }[];
  /** `--tenant`: where tables without a mapping, and the users key map, live. */
  baseTenant?: string;
  /** User ids that are members of a tenant (by tenant id); a user reference to anyone else is refused. */
  members?: (tenantId: string) => Promise<Set<string>>;
}

interface CollFile {
  name: string;
  /** `actions`: only its extension's actions write it (ADR 0013). */
  writtenBy?: string;
  fields: {
    name: string;
    type: string;
    required?: boolean;
    defaultValue?: unknown;
    writtenBy?: string;
    options?: { related_collection?: string };
  }[];
}

/** A table whose rows go into a collection there is already, an extension's for example (`plan.json`). */
export interface Into {
  /** That collection, as the engine has it. */
  file: CollFile;
  /** Source column -> field, where the names differ. */
  fields: ReadonlyMap<string, string>;
  /** Password-looking columns the person accepted. */
  accepted: ReadonlySet<string>;
}

export function buildJobs(
  intro: Introspection,
  files: Map<string, CollFile>,
  mapping: Map<string, TenantSpec> = new Map(),
  into: ReadonlyMap<string, Into> = new Map(),
): { jobs: Job[]; pre: TableReport[] } {
  const byName = new Map(intro.tables.map((t) => [t.name, t]));
  const pre: TableReport[] = [];
  const jobs: Job[] = [];
  /** The collection a table's rows go into, when they go anywhere. */
  const goesTo = (name: string) =>
    into.get(name)?.file.name ?? (files.has(name) ? name : undefined);
  const all = new Map(files);
  for (const [name, x] of into) all.set(name, x.file);
  for (const [name, file] of all) {
    const rep = report(name);
    const table = byName.get(name);
    if (!table) {
      rep.notes.push(
        `the source has no table ${name}: nothing copied. To copy a table into a collection of another name, set that name as its "collection" in plan.json`,
      );
      pre.push(rep);
      continue;
    }
    const dest = into.get(name);
    if (dest) {
      const no = refusedInto(name, table, dest, intro);
      if (no) {
        rep.notes.push(no);
        rep.failed = true;
        pre.push(rep);
        continue;
      }
      rep.notes.push(...intoNotes(table, dest));
    }
    if (table.pk.length !== 1) {
      rep.notes.push(
        `no single-column primary key (${table.pk.join(', ') || 'none'}): rows not copied`,
      );
      rep.failed = true;
      pre.push(rep);
      continue;
    }
    // A key MySQL compares as a double, or by index order, cannot be paged by `key > ?`: refused, not guessed.
    // SQL Server: only the types `mssqlKeyCast` lists (float and real are approximate, a CLR type is unknown).
    const pkColumn = table.columns.find((c) => c.name === table.pk[0]);
    const pkType = pkColumn ? readAs(pkColumn) : '';
    if (
      (intro.kind === 'mysql' && /^(float|double|real|enum|set|bit)\b/i.test(pkType)) ||
      (intro.kind === 'mssql' && mssqlKeyCast(pkType, 0) === null)
    ) {
      rep.notes.push(
        `primary key ${table.pk[0]} is ${pkType}: ${pkType.split(/[( ]/)[0]} keys cannot be paged exactly, rows not copied`,
      );
      rep.failed = true;
      pre.push(rep);
      continue;
    }
    const cols: Col[] = [];
    const userFk = userFks(table, intro.users);
    const fileFk = fileFks(table, intro.files);
    for (const f of file.fields) {
      const own = (n: string) => table.columns.find((c) => c.name === n);
      // `source_created_at` holds the source's `created_at` (`adopt plan`).
      const from = own(f.name) ? f.name : Object.keys(KEPT_AS).find((k) => KEPT_AS[k] === f.name);
      const sc: SrcColumn | undefined = dest ? columnFor(table, dest, f.name) : own(from ?? f.name);
      if (!sc || sc.generated) continue;
      if (dest && f.type !== 'm2o' && !sc.mapped.type) continue; // named by `intoNotes`
      const col: Col = {
        name: sc.name,
        ...(sc.name === f.name ? {} : { field: f.name }),
        // Into a collection that was not made from the table, a value is read as what the
        // source says it is, and the engine judges it for the field. SQLite's types are
        // advice, so there the field's is what its values are checked against.
        ftype: dest && intro.kind !== 'sqlite' ? (sc.mapped.type ?? f.type) : f.type,
        sourceType: readAs(sc),
        required: Boolean(f.required),
      };
      if (userFk.has(sc.name) && intro.users) {
        col.ref = { target: intro.users.key, refCol: intro.users.idCol };
        col.userRef = true;
      } else if (fileFk.has(sc.name) && intro.files) {
        col.ref = { target: intro.files.key, refCol: intro.files.idCol };
        col.fileRef = true;
      } else if (f.type === 'm2o') {
        const fk: SrcFk | undefined = table.fks.find(
          (k) => k.cols.length === 1 && k.cols[0] === sc.name,
        );
        const target = byName.get(fk?.refTable ?? '');
        const there = target && goesTo(target.name);
        const wants = dest && f.options?.related_collection;
        if (!fk || !there || (wants && there !== wants)) {
          rep.notes.push(
            wants && there
              ? `${f.name} links to ${wants}, and ${target.name} goes into ${there}: not copied`
              : `${f.name}: no foreign key to an adopted table in the source: not copied`,
          );
          if (dest && f.required) rep.failed = true;
          continue;
        }
        col.ref = { target: target.name, refCol: fk.refCols[0] || target.pk[0] };
      }
      cols.push(col);
    }
    if (rep.failed) {
      rep.notes.push('a required field would be empty: table not copied');
      pre.push(rep);
      continue;
    }
    const spec = mapping.get(name);
    let tenantIdx: number | undefined;
    if (spec?.column) {
      const sc = table.columns.find((c) => c.name === spec.column);
      if (!sc) {
        rep.notes.push(`tenant column ${spec.column} is not a column of ${name}: table not copied`);
        rep.failed = true;
        pre.push(rep);
        continue;
      }
      tenantIdx = cols.findIndex((c) => c.name === spec.column);
      if (tenantIdx < 0) {
        cols.push({
          name: sc.name,
          ftype: 'text',
          sourceType: readAs(sc),
          required: false,
          hidden: true,
        });
        tenantIdx = cols.length - 1;
      }
    }
    jobs.push({ table, ...(dest ? { into: file.name } : {}), cols, tenant: spec, tenantIdx });
    pre.push(rep);
  }
  return { jobs, pre };
}

/** The fields a row may be sent with: not those only the extension's actions write. */
const fillable = (file: CollFile) =>
  new Set(file.fields.filter((f) => f.writtenBy !== 'actions').map((f) => f.name));

/** The column of `table` that fills `field` of the collection it goes into. */
function columnFor(table: SrcTable, dest: Into, field: string): SrcColumn | undefined {
  if (!fillable(dest.file).has(field)) return undefined;
  return table.columns.find((c) => {
    const to = dest.fields.get(c.name) ?? c.name;
    return to === field && (!SECRET_COLUMN.test(c.name) || dest.accepted.has(c.name));
  });
}

/** Why no row of `table` can go into `dest`; null when they can. */
function refusedInto(
  name: string,
  table: SrcTable,
  dest: Into,
  intro: Introspection,
): string | null {
  const { file } = dest;
  if (intro.users?.local && intro.users.table === name)
    return 'the users table is moved by `zveltio adopt users`, never copied as rows';
  if (file.writtenBy === 'actions')
    return `only its extension's actions write ${file.name}: rows not copied`;
  const names = new Set(file.fields.map((f) => f.name));
  const wrong = [...dest.fields].filter(
    ([c, f]) => !names.has(f) || !table.columns.some((x) => x.name === c),
  );
  if (wrong.length)
    return `plan.json sends ${wrong.map(([c, f]) => `${c} to ${f}`).join(', ')}, which ${table.name} or ${file.name} does not have: rows not copied`;
  const empty = file.fields.filter(
    (f) => f.required && f.defaultValue === undefined && !columnFor(table, dest, f.name),
  );
  if (empty.length)
    return `${file.name} requires ${empty.map((f) => f.name).join(', ')}, which no column fills: rows not copied. Name the column's "field" in plan.json`;
  return null;
}

/** What of `table` does not reach `dest`, for the report. */
function intoNotes(table: SrcTable, { file, fields, accepted }: Into): string[] {
  const names = fillable(file);
  const secret: string[] = [];
  const left: string[] = [];
  for (const c of table.columns) {
    if (table.pk[0] === c.name && !fields.has(c.name)) continue; // in the key map
    if (SECRET_COLUMN.test(c.name) && !accepted.has(c.name)) secret.push(c.name);
    else if (!names.has(fields.get(c.name) ?? c.name)) left.push(c.name);
    else if (!c.mapped.type) left.push(`${c.name} (${c.mapped.note})`);
  }
  return [
    `rows go into ${file.name}`,
    ...(left.length
      ? [`not copied, ${file.name} has no field to fill from: ${left.join(', ')}`]
      : []),
    ...(secret.length
      ? [`not copied, looks like a password hash and is not accepted: ${secret.join(', ')}`]
      : []),
  ];
}

const report = (table: string): TableReport => ({
  table,
  copied: 0,
  skipped: 0,
  refused: [],
  patched: 0,
  updated: 0,
  deleted: 0,
  changedBuckets: 0,
  buckets: 0,
  notes: [],
  failed: false,
});

export async function runAdoptData(o: Opts, pre: TableReport[] = []): Promise<TableReport[]> {
  const reports = new Map(pre.map((r) => [r.table, r]));
  const keymaps = new Map<string, KeyMap>();
  const pendings: Pending[] = [];
  const seals: Seal[] = [];
  /** References of rows an earlier run copied: written if that run stopped before them. */
  const resumed: Pending[] = [];
  /** Bucket hashes that wait for the deferred references of their rows. */
  const waiting: { seals: Seal[]; store: () => Promise<void> }[] = [];

  // Tenants: a value (id or slug) -> slug; the base tenant is `undefined`.
  const slugOf = new Map<string, string>();
  for (const t of o.tenants ?? []) {
    slugOf.set(t.id, t.slug);
    slugOf.set(t.slug, t.slug);
  }
  const norm = (t?: string) => (t === o.baseTenant ? undefined : t);
  const kmKey = (collection: string, tenant?: string) => `${tenant ?? ''}\u0000${collection}`;
  const loadKeymap = async (collection: string, tenant?: string) => {
    const k = kmKey(collection, tenant);
    let m = keymaps.get(k);
    if (!m) {
      m = await loadKeyMap(o.call, collection, tenant);
      keymaps.set(k, m);
    }
    return m;
  };
  const tenantName = (t?: string) => t ?? o.baseTenant ?? 'the default tenant';
  /** A tenant (other than `except`) where `collection` holds `key`; null when in none. */
  const anywhereElse = async (
    collection: string,
    key: string,
    except?: string,
  ): Promise<{ tenant?: string } | null> => {
    for (const t of [undefined, ...[...new Set(slugOf.values())].map(norm)]) {
      if (t === except) continue;
      if ((await loadKeymap(collection, t)).has(key)) return { tenant: t };
    }
    return null;
  };
  const foundElsewhere = async (collection: string, key: string, except?: string) =>
    jobBy.get(collection)?.tenant ? anywhereElse(collection, key, except) : null;
  const fileCache = new Map<string, Record<string, unknown> | null>();
  /** `{ id, name, size?, type? }` of a stored file, as the engine holds it. */
  const fileValue = async (id: string, tenant?: string) => {
    const k = kmKey(id, tenant);
    if (!fileCache.has(k)) {
      const r = await o.call('GET', `/api/storage/${id}`, undefined, tenant);
      const f = r.status === 200 ? r.json?.file : undefined;
      fileCache.set(
        k,
        f
          ? {
              id,
              name: f.original_name ?? id,
              ...(f.size !== undefined ? { size: Number(f.size) } : {}),
              ...(f.mimetype ? { type: f.mimetype } : {}),
            }
          : null,
      );
    }
    return fileCache.get(k)!;
  };
  const memberCache = new Map<string, Set<string>>();
  /** Whether `userId` belongs to `tenant` (a slug); true when nothing says otherwise. */
  const isMember = async (userId: string, tenant?: string) => {
    const slug = tenant ?? o.baseTenant;
    const id = slug === undefined ? undefined : o.tenants?.find((t) => t.slug === slug)?.id;
    if (!o.members || id === undefined) return true;
    let set = memberCache.get(id);
    if (!set) {
      set = await o.members(id);
      memberCache.set(id, set);
    }
    return set.has(userId);
  };
  /** Why a reference has no target in `tenant`. */
  const noTarget = async (
    what: string,
    target: string,
    userRef: boolean,
    key: string,
    tenant?: string,
    fileRef = false,
  ) => {
    if (userRef)
      return `${what} has no mapping in ${target}: run \`zveltio adopt users\` first (with the same --tenant)`;
    if (fileRef) {
      const other = await anywhereElse(target, key, tenant);
      return other
        ? `${what} is in ${target} in another tenant than the row (${tenantName(tenant)}): no cross-tenant references`
        : `${what} has no mapping in ${target}: run \`zveltio adopt files\` first (with the same --tenant)`;
    }
    const other = await foundElsewhere(target, key, tenant);
    return other
      ? `${what} is in ${target} in another tenant than the row (${tenantName(tenant)}): no cross-tenant references`
      : `${what} has no mapping in ${target}`;
  };

  // Order and deferral.
  const jobBy = new Map(o.jobs.map((j) => [j.table.name, j]));
  /** The collection a table's records are in; reports and key maps go by the table. */
  const goesTo = (table: string) => jobBy.get(table)?.into ?? table;
  const deps = new Map<string, { field: string; target: string }[]>();
  for (const j of o.jobs)
    deps.set(
      j.table.name,
      j.cols
        .filter((c) => c.ref && jobBy.has(c.ref.target))
        .map((c) => ({ field: c.name, target: c.ref!.target })),
    );
  const { order, deferred } = copyOrder(deps);

  for (const name of order) {
    const job = jobBy.get(name)!;
    const rep = reports.get(name) ?? report(name);
    reports.set(name, rep);
    for (const c of job.cols) c.deferred = deferred.has(`${name}.${c.name}`);
    const stuck = job.cols.find((c) => c.deferred && c.required);
    if (stuck) {
      rep.notes.push(
        `${stuck.name} is required and refers to itself or a cycle: it cannot be deferred, table not copied`,
      );
      rep.failed = true;
      continue;
    }
    const dead = job.cols.find((c) => c.ref && !c.deferred && reports.get(c.ref.target)?.failed);
    if (dead) {
      rep.notes.push(
        `depends on ${dead.ref!.target}, which was not fully copied: table not copied`,
      );
      rep.failed = true;
      continue;
    }
    try {
      await copyTable(job, rep);
    } catch (e) {
      rep.notes.push(e instanceof Error ? e.message : String(e));
      rep.failed = true;
    }
  }

  await dropWritten(resumed);
  // Deferred references, now that every target is loaded.
  const byColl = new Map<
    string,
    {
      collection: string;
      tenant?: string;
      recs: Map<string, Record<string, unknown>>;
      seals: Map<string, Seal>;
    }
  >();
  for (const p of pendings) {
    const rid = (await loadKeymap(p.target, p.tenant)).get(p.targetKey);
    const rep = reports.get(p.collection)!;
    if (!rid) {
      const why = await noTarget(
        `${p.field} = ${p.targetKey}`,
        p.target,
        false,
        p.targetKey,
        p.tenant,
      );
      rep.refused.push(`${p.srcKey}: ${why}; left null`);
      if (p.seal) p.seal.open = true;
      continue;
    }
    const k = kmKey(p.collection, p.tenant);
    const g = byColl.get(k) ?? {
      collection: p.collection,
      tenant: p.tenant,
      recs: new Map(),
      seals: new Map(),
    };
    byColl.set(k, g);
    if (p.seal) g.seals.set(p.id, p.seal);
    g.recs.set(p.id, { ...(g.recs.get(p.id) ?? { id: p.id }), [p.field]: rid });
  }
  for (const { collection, tenant, recs, seals: sealOf } of byColl.values()) {
    const rep = reports.get(collection)!;
    const all = [...recs.values()];
    for (let i = 0; i < all.length; i += o.batch) {
      const chunk = all.slice(i, i + o.batch);
      const r = await o.call(
        'PATCH',
        `/api/data/${goesTo(collection)}/bulk`,
        { records: chunk },
        tenant,
      );
      if (r.status === 200 || r.status === 201) rep.patched += chunk.length;
      else {
        rep.notes.push(`deferred patch refused for ${chunk.length} row(s): ${why(r)}`);
        rep.failed = true;
        for (const x of chunk) {
          const s = sealOf.get(x.id as string);
          if (s) s.open = true;
        }
      }
    }
  }
  const done = seals.filter((s) => !s.open);
  for (const tenant of new Set(done.map((s) => s.tenant))) {
    const own = done.filter((s) => s.tenant === tenant);
    for (let i = 0; i < own.length; i += o.batch) {
      const chunk = own.slice(i, i + o.batch);
      const r = await o.call(
        'PATCH',
        `/api/data/${KEY_MAP}/bulk`,
        { records: chunk.map((s) => ({ id: s.id, row_hash: s.hash })) },
        tenant,
      );
      // Not an error: the rows are whole, and `adopt sync` writes them once more.
      if (r.status !== 200 && r.status !== 201) for (const s of chunk) s.open = true;
    }
  }
  for (const w of waiting) if (!w.seals.some((s) => s.open)) await w.store();
  return [...reports.values()];

  /** Of the rows copied before, those whose reference is still null join the deferred ones. */
  async function dropWritten(list: Pending[]) {
    const groups = Map.groupBy(list, (p) => kmKey(`${p.collection}\u0000${p.field}`, p.tenant));
    for (const g of groups.values()) {
      const { collection, field, tenant } = g[0]!;
      for (let i = 0; i < g.length; i += 100) {
        const chunk = g.slice(i, i + 100);
        const q = new URLSearchParams({
          'id[in]': chunk.map((p) => p.id).join(','),
          [`${field}[is_null]`]: 'true',
          limit: '100',
          count: 'none',
        });
        const r = await o.call('GET', `/api/data/${goesTo(collection)}?${q}`, undefined, tenant);
        if (r.status !== 200) throw new Error(`cannot read ${goesTo(collection)}: ${why(r)}`);
        const empty = new Set((r.json?.records ?? []).map((x) => x.id));
        pendings.push(...chunk.filter((p) => empty.has(p.id)));
      }
    }
  }

  async function copyTable(job: Job, rep: TableReport) {
    const { table, cols } = job;
    const coll = table.name;
    const into = goesTo(coll);
    if (o.sync && job.tenant) {
      rep.notes.push('tenant-mapped table: `adopt sync` does not cover it yet, table not synced');
      rep.failed = true;
      return;
    }
    // A constant tenant is resolved before any write.
    let constTenant: string | undefined;
    if (job.tenant?.constant !== undefined) {
      const slug = slugOf.get(job.tenant.constant);
      if (!slug)
        throw new Error(
          `tenant ${job.tenant.constant} is not a tenant (id or slug); table not copied`,
        );
      constTenant = norm(slug);
    }
    // A reference to a non-primary column: the source's (value -> key) of the target.
    const viaCol = new Map<string, Map<string, string>>();
    for (const c of cols) {
      if (!c.ref || c.deferred) continue;
      if (c.userRef) {
        await loadKeymap(c.ref.target, undefined); // users live in the base tenant
        continue;
      }
      if (c.fileRef) continue; // files are in the row's tenant, loaded per batch
      const t = jobBy.get(c.ref.target)!.table;
      if (c.ref.refCol !== t.pk[0]) viaCol.set(c.name, await o.src.pairs(t, c.ref.refCol));
    }
    const targetKey = (c: Col, v: string) => (viaCol.has(c.name) ? viaCol.get(c.name)!.get(v) : v);

    if (o.sync) {
      await syncBuckets();
      if (rep.refused.length || rep.failed) rep.failed = true;
      return;
    }

    let after: unknown = null;
    for (;;) {
      const rows = await o.src.page(table, cols, after, o.batch);
      if (!rows.length) break;
      after = rows[rows.length - 1].raw;
      // The tenant of each row; an unmapped value refuses the page before any write.
      const tenantOf = new Map<SrcRow, string | undefined>();
      const bad: string[] = [];
      for (const r of rows) {
        if (!job.tenant) tenantOf.set(r, undefined);
        else if (constTenant !== undefined || job.tenant.constant !== undefined)
          tenantOf.set(r, constTenant);
        else {
          const v = r.vals[job.tenantIdx!];
          const slug = v === null || v === undefined ? undefined : slugOf.get(String(v));
          if (!slug)
            bad.push(
              `${r.key}: tenant value ${v === null || v === undefined ? 'null' : v} is not a tenant (id or slug)`,
            );
          else tenantOf.set(r, norm(slug));
        }
      }
      if (bad.length) {
        rep.refused.push(...bad);
        break;
      }
      const moved: string[] = [];
      const groups = new Map<string, { tenant?: string; rows: SrcRow[] }>();
      for (const r of rows) {
        const t = tenantOf.get(r);
        const copied = (await loadKeymap(coll, t)).get(r.key);
        if (copied !== undefined) {
          rep.skipped++;
          for (const [i, c] of cols.entries()) {
            if (!c.deferred || c.hidden || r.vals[i] === null) continue;
            resumed.push({
              collection: coll,
              id: copied,
              field: c.field ?? c.name,
              target: c.ref!.target,
              targetKey: targetKey(c, r.vals[i] as string) ?? String(r.vals[i]),
              srcKey: r.key,
              tenant: t,
            });
          }
          continue;
        }
        // Copied before into another tenant: never a second copy here.
        const was = o.tenants ? await anywhereElse(coll, r.key, t) : null;
        if (was) {
          moved.push(
            `${r.key}: already copied in tenant ${tenantName(was.tenant)}, now mapped to ${tenantName(t)}`,
          );
          continue;
        }
        const g = groups.get(t ?? '') ?? { tenant: t, rows: [] };
        groups.set(t ?? '', g);
        g.rows.push(r);
      }
      if (moved.length) {
        rep.refused.push(...moved);
        break;
      }
      let ok = true;
      for (const g of groups.values())
        if (!(await writeBatch(g.rows, g.tenant))) {
          ok = false;
          break;
        }
      if (!ok || rows.length < o.batch) break;
    }
    if (rep.refused.length || rep.failed) rep.failed = true;

    /** One source scan of bucket hashes; the key map and the rows only for the buckets that changed. */
    async function syncBuckets() {
      const src = o.src;
      if (!src.buckets || !src.index || !src.rows) throw new Error('this source cannot sync');
      const now = await src.buckets(table, cols);
      const stored = new Map<string, { id: string; hash: string }>();
      for (const x of await readAll(o.call, BUCKET_HASH, { 'collection[eq]': coll }, 'bucket'))
        stored.set(x.bucket as string, { id: x.id, hash: x.hash as string });
      const changed = [...new Set([...now.keys(), ...stored.keys()])]
        .filter((b) => now.get(b) !== stored.get(b)?.hash)
        .sort();
      rep.buckets = new Set([...now.keys(), ...stored.keys()]).size;
      rep.changedBuckets = changed.length;
      if (!changed.length) return;
      const index = await src.index(table, cols, changed);
      // Key map rows. Rows written before sync existed have no bucket: read the whole
      // map once and place them by the source (one absent from the source is gone).
      const probe = await o.call(
        'GET',
        `/api/data/${KEY_MAP}?${new URLSearchParams({ 'collection[eq]': coll, 'bucket[is_null]': 'true', limit: '1', count: 'none' })}`,
      );
      if (probe.status !== 200) throw new Error(`cannot read the key map: ${why(probe)}`);
      const legacy = probe.json?.records?.length ?? 0;
      type Km = NonNullable<Answer['records']>[number];
      const byBucket = new Map<string, Map<string, Km>>();
      const orphans: Km[] = [];
      const place = (x: Km, b: string) => {
        const m = byBucket.get(b) ?? new Map<string, Km>();
        byBucket.set(b, m);
        m.set(x.source_key, x);
      };
      if (legacy) {
        const where = new Map<string, string>();
        for (const [b, l] of index) for (const x of l) where.set(x.key, b);
        for (const x of await readAll(o.call, KEY_MAP, { 'collection[eq]': coll }, 'source_key')) {
          const b = x.bucket ?? where.get(x.source_key);
          if (b === undefined || b === null) orphans.push(x);
          else place(x, b);
        }
      }
      const del = async (ids: string[], km: Km[]) => {
        for (let i = 0; i < ids.length; i += o.batch) {
          // A row already gone (deleted by hand, or by a run that stopped between
          // the two deletes) refuses the whole batch as not found; it is the
          // outcome wanted, so it is dropped and the rest deleted.
          const r = await deleteGone(o.call, into, ids.slice(i, i + o.batch));
          if (r.status !== 200) throw new Error(`delete refused: ${why(r)}`);
          const k = await deleteGone(
            o.call,
            KEY_MAP,
            km.slice(i, i + o.batch).map((x) => x.id),
          );
          if (k.status !== 200) throw new Error(`key map delete refused: ${why(k)}`);
          rep.deleted += Math.min(o.batch, ids.length - i);
          for (const x of km.slice(i, i + o.batch))
            keymaps.get(kmKey(coll, undefined))?.delete(x.source_key);
        }
      };
      try {
        if (orphans.length)
          await del(
            orphans.map((x) => x.record_id),
            orphans,
          );
        for (const b of changed) {
          const from = seals.length;
          let km = byBucket.get(b);
          if (!km && !legacy) {
            km = new Map();
            for (const x of await readAll(
              o.call,
              KEY_MAP,
              { 'collection[eq]': coll, 'bucket[eq]': b },
              'source_key',
            ))
              km.set(x.source_key, x);
          }
          km ??= new Map();
          const idx = index.get(b) ?? [];
          const hashes = new Map(idx.map((x) => [x.key, x.hash]));
          const wanted = idx.filter((x) => km.get(x.key)?.row_hash !== x.hash);
          const fresh: SrcRow[] = [];
          const edits: SrcRow[] = [];
          for (let i = 0; i < wanted.length; i += o.batch) {
            const got = new Map(
              (
                await src.rows(
                  table,
                  cols,
                  wanted.slice(i, i + o.batch).map((x) => x.raw),
                )
              ).map((r) => [r.key, r]),
            );
            for (const x of wanted.slice(i, i + o.batch)) {
              const r = got.get(x.key);
              if (!r)
                hashes.delete(x.key); // deleted since the index was read
              else {
                hashes.set(r.key, r.hash as string);
                (km.has(r.key) ? edits : fresh).push(r);
              }
            }
          }
          const gone = [...km.values()].filter((x) => !hashes.has(x.source_key));
          if (gone.length)
            await del(
              gone.map((x) => x.record_id),
              gone,
            );
          for (let i = 0; i < fresh.length; i += o.batch)
            if (!(await writeBatch(fresh.slice(i, i + o.batch)))) return;
          for (let i = 0; i < edits.length; i += o.batch)
            if (!(await patchBatch(edits.slice(i, i + o.batch), km))) return;
          // The bucket is done: remember the hash of what was written.
          const old = stored.get(b);
          const done = hashes.size ? (o.src.combine ?? xorHashes)(hashes.values()) : null;
          const store = () =>
            done === null
              ? old && o.call('DELETE', `/api/data/${BUCKET_HASH}/${old.id}`)
              : old
                ? o.call('PATCH', `/api/data/${BUCKET_HASH}/${old.id}`, { hash: done })
                : o.call('POST', `/api/data/${BUCKET_HASH}`, {
                    collection: coll,
                    bucket: b,
                    hash: done,
                  });
          // Rows that wait for a deferred reference: the bucket stays changed until it is written.
          const own = seals.slice(from);
          if (own.length) {
            waiting.push({
              seals: own,
              store: async () => {
                const w = await store();
                if (w && w.status >= 300)
                  rep.notes.push(
                    `bucket ${b} hash not stored (${why(w)}); the next run re-checks it`,
                  );
              },
            });
            continue;
          }
          const w = await store();
          if (w && w.status >= 300) {
            rep.notes.push(
              `bucket ${b} written but its hash not stored (${why(w)}); the next run re-checks it`,
            );
            rep.failed = true;
            return;
          }
        }
      } catch (e) {
        rep.notes.push(e instanceof Error ? e.message : String(e));
        rep.failed = true;
      }
    }

    /** PATCH the rows whose source row changed, then record their new hash in the key map. */
    async function patchBatch(rows: SrcRow[], km: Map<string, { id: string; record_id: string }>) {
      const built = await buildRecords(rows);
      if (!built) return false;
      const made = await o.call('PATCH', `/api/data/${into}/bulk`, {
        records: built.records.map((rec, i) => ({ ...rec, id: km.get(rows[i].key)!.record_id })),
      });
      if (made.status !== 200 && made.status !== 201) {
        rep.notes.push(`update refused: ${why(made)}`);
        rep.failed = true;
        return false;
      }
      const k = await o.call('PATCH', `/api/data/${KEY_MAP}/bulk`, {
        records: rows.map((r, i) => ({
          id: km.get(r.key)!.id,
          bucket: r.bucket,
          row_hash: built.later[i].length ? null : r.hash,
        })),
      });
      if (k.status !== 200 && k.status !== 201) {
        rep.notes.push(
          `rows updated but their hashes not recorded (${why(k)}); the next run updates them again`,
        );
        rep.failed = true;
        return false;
      }
      rows.forEach((r, i) => defer(built.later[i], km.get(r.key)!.record_id, km.get(r.key)!.id, r));
      rep.updated += rows.length;
      return true;
    }

    /** A written row's deferred references, and its key map row's hash, for the end of the run. */
    function defer(later: Omit<Pending, 'id'>[], id: string, mapId: string, r: SrcRow) {
      if (!later.length) return;
      const seal: Seal = { id: mapId, hash: r.hash, tenant: later[0]!.tenant };
      if (r.hash !== undefined) seals.push(seal);
      for (const d of later) pendings.push({ ...d, id, seal });
    }

    /** The records for these source rows, references resolved; null (and the refusals reported) when any cannot be. */
    async function buildRecords(rows: SrcRow[], tenant?: string) {
      const records: Record<string, unknown>[] = [];
      const later: Omit<Pending, 'id'>[][] = [];
      const errors: string[] = [];
      for (const r of rows) {
        const rec: Record<string, unknown> = {};
        const defer: Omit<Pending, 'id'>[] = [];
        for (const [i, c] of cols.entries()) {
          if (c.hidden) continue;
          const v = r.vals[i];
          const field = c.field ?? c.name;
          if (!c.ref || v === null) {
            rec[field] = v;
            continue;
          }
          const tk = targetKey(c, v as string);
          if (c.deferred) {
            rec[field] = null;
            defer.push({
              collection: coll,
              field,
              target: c.ref.target,
              targetKey: tk ?? String(v),
              srcKey: r.key,
              tenant,
            });
            continue;
          }
          // Users are instance-wide, their key map lives in the base tenant.
          const rid =
            tk === undefined
              ? undefined
              : (await loadKeymap(c.ref.target, c.userRef ? undefined : tenant)).get(tk);
          if (rid === undefined)
            errors.push(
              `${r.key}: ${await noTarget(`${c.name} = ${v}`, c.ref.target, !!c.userRef, tk ?? String(v), tenant, !!c.fileRef)}`,
            );
          else if (c.fileRef) {
            const f = await fileValue(rid, tenant);
            if (f) rec[field] = f;
            else errors.push(`${r.key}: ${c.name} = ${v}: engine file ${rid} cannot be read`);
          } else if (c.userRef && !(await isMember(rid, tenant)))
            errors.push(
              `${r.key}: ${c.name} = ${v} is not a member of tenant ${tenantName(tenant)}: run \`zveltio adopt users --tenant ${tenantName(tenant)}\` first`,
            );
          else rec[field] = rid;
        }
        records.push(rec);
        later.push(defer);
      }
      if (errors.length) {
        rep.refused.push(...errors);
        return null;
      }
      return { records, later };
    }

    async function writeBatch(rows: SrcRow[], tenant?: string): Promise<boolean> {
      const built = await buildRecords(rows, tenant);
      if (!built) return false;
      const { records, later } = built;
      // The rows and their key map entries in one transaction (ADR 0086): a run that
      // stops, or an answer that is lost, leaves both or neither, never a row that the
      // next run would copy again.
      const made = await o.call(
        'POST',
        '/api/data',
        {
          operations: [
            { op: 'create', collection: into, records, as: 'rows' },
            {
              op: 'create',
              collection: KEY_MAP,
              records: rows.map((r, index) => ({
                collection: coll,
                source_key: r.key,
                record_id: { $ref: 'rows', index },
                bucket: r.bucket,
                row_hash: later[index].length ? null : r.hash,
              })),
            },
          ],
        },
        tenant,
      );
      if (made.status === 422 && made.json?.code === 'bulk_refused') {
        // `/operations/0/records/<i>/<field>`: the row by its index, then what it names.
        for (const e of made.json.errors ?? []) {
          const [, , , , i, ...field] = e.pointer.split('/');
          const at = field.length ? ` ${field.join('/')}:` : '';
          rep.refused.push(`${rows[Number(i)]?.key ?? `#${i}`}:${at} ${e.detail}`);
        }
        return false;
      }
      const [wrote, mapped] = made.json?.results ?? [];
      if (made.status !== 200 || mapped?.records?.length !== rows.length || !wrote?.records) {
        rep.notes.push(`batch refused: ${why(made)}`);
        rep.failed = true;
        return false;
      }
      rows.forEach((r, i) => {
        const id = wrote.records![i]!.id;
        keymaps.get(kmKey(coll, tenant))?.set(r.key, id);
        defer(later[i], id, mapped.records![i]!.id, r);
      });
      rep.copied += rows.length;
      return true;
    }
  }
}

export function printReport(
  reports: TableReport[],
  usedUtc: boolean,
  log: (s: string) => void,
  sync = false,
  /** Lines the source adds (a clear-text connection, a copy that is not point-in-time). */
  notes: string[] = [],
) {
  for (const r of reports) {
    log(
      sync
        ? `${r.table}: added ${r.copied}, updated ${r.updated}, deleted ${r.deleted}, refused ${r.refused.length}, deferred patches ${r.patched} (${r.changedBuckets} of ${r.buckets} buckets changed)`
        : `${r.table}: copied ${r.copied}, skipped (already mapped) ${r.skipped}, refused ${r.refused.length}, deferred patches ${r.patched}`,
    );
    for (const n of r.notes) log(`  ${n}`);
    for (const x of r.refused.slice(0, 50)) log(`  refused ${x}`);
    if (r.refused.length > 50) log(`  ... ${r.refused.length - 50} more`);
  }
  if (usedUtc)
    log(
      'Values without a time zone (PostgreSQL timestamp without time zone, MySQL DATETIME, SQL Server datetime/datetime2/smalldatetime) were read as UTC.',
    );
  for (const n of notes) log(n);
}

interface CommandOpts {
  source?: string;
  schema?: string;
  out?: string;
  url?: string;
  tenant?: string;
  batch?: string | number;
}
export const adoptDataCommand = (opts: CommandOpts) => runCommand(opts, false);
/** `zveltio adopt sync`: the differences since the last run, by bucket hash. */
export const adoptSyncCommand = (opts: CommandOpts) => runCommand(opts, true);

async function runCommand(opts: CommandOpts, sync: boolean) {
  const what = sync ? 'adopt sync' : 'adopt data';
  const fail = (m: string): never => {
    console.error(m);
    process.exit(1);
  };
  const out = opts.out || './adopt';
  const source = opts.source || process.env.ZVELTIO_ADOPT_SOURCE || '';
  if (!source)
    fail(
      `${what} needs --source <postgres://… | mysql://… | mariadb://… | mssql://… | sqlite:<path>>, or ZVELTIO_ADOPT_SOURCE`,
    );
  const batch = Number(opts.batch ?? 100);
  if (!Number.isInteger(batch) || batch < 1 || batch > 500) fail('--batch must be 1..500');
  const planPath = join(out, 'plan.json');
  if (!existsSync(planPath))
    fail(`No ${planPath}: run \`zveltio adopt plan\` and \`adopt schema\` first.`);
  const plan = JSON.parse(readFileSync(planPath, 'utf8')) as Plan;
  const refused = unacceptedChanges(plan);
  const mapping = new Map<string, TenantSpec>();
  for (const t of plan.tables) {
    if (!t.tenant) continue;
    const { column, constant } = t.tenant;
    if (Number(column !== undefined) + Number(constant !== undefined) !== 1)
      fail(`${t.name}: "tenant" in ${planPath} needs exactly one of "column" or "constant".`);
    mapping.set(t.name, t.tenant);
  }
  if (refused.length) {
    console.error('These columns change type and are not accepted; nothing was copied:');
    for (const r of refused) console.error(`  ${r}`);
    fail(`Set "accepted": true on each in ${planPath} to allow them.`);
  }
  const dir = join(out, 'schema', 'collections');
  if (!existsSync(dir)) fail(`No ${dir}: run \`zveltio adopt plan\` first.`);
  const files = new Map<string, CollFile>();
  for (const f of readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()) {
    const j = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    files.set(j.name, j);
  }

  // Into a collection there is already: its fields as `adopt schema` found them.
  const into = new Map<string, Into>();
  for (const [table, collection] of copiedInto(plan)) {
    const path = join(out, 'into', `${collection}.json`);
    if (!existsSync(path))
      fail(`${planPath} sends ${table} into "${collection}": run \`zveltio adopt schema\` first.`);
    const columns = plan.columns.filter((c) => c.table === table);
    into.set(table, {
      file: JSON.parse(readFileSync(path, 'utf8')) as CollFile,
      fields: new Map(columns.flatMap((c) => (c.field ? [[c.column, c.field] as const] : []))),
      accepted: new Set(columns.filter((c) => c.accepted).map((c) => c.column)),
    });
    files.delete(table);
  }

  const url = engineUrlOf(opts.url);
  const call = makeCall(url, process.env.ZVELTIO_API_KEY || '', opts.tenant);
  // Before any write: the key map (with its bucket field) and, for sync, the bucket hashes must exist.
  let tenants: { id: string; slug: string }[] | undefined;
  let baseTenant: string | undefined = opts.tenant;
  const probe = await call('GET', `/api/data/${KEY_MAP}?limit=1&bucket[is_null]=true`);
  if (probe.status === 404)
    fail(`The ${KEY_MAP} collection does not exist: install developer/byod 2.2.0 or later.`);
  if (probe.status !== 200)
    fail(
      `Cannot read ${KEY_MAP} (${why(probe)}): ${what} needs developer/byod 2.2.0 or later (the bucket and row_hash fields).`,
    );
  if (sync) {
    const bh = await call('GET', `/api/data/${BUCKET_HASH}?limit=1`);
    if (bh.status !== 200)
      fail(
        `Cannot read ${BUCKET_HASH} (${why(bh)}): adopt sync needs developer/byod 2.2.0 or later.`,
      );
  }

  const kind = sourceKind(source);
  const wire = kind !== 'sqlite';
  const schema = sourceSchema(kind, source, opts.schema);
  const finish = await openRun(call, sync ? 'sync' : 'data', `${kind}:${schema}`, fail);
  let reports: TableReport[] = [];
  let usedUtc = false;
  try {
    const intro =
      kind === 'postgres'
        ? await readPostgres(source, schema)
        : kind === 'mysql'
          ? await readMysql(source)
          : kind === 'mssql'
            ? await readMssql(source, schema)
            : readSqlite(source.replace(/^sqlite:(\/\/)?/i, ''));
    const { jobs, pre } = buildJobs(intro, files, mapping, into);
    // The engine's tenants: for a mapping, and to check user references against a tenant's members.
    // Instance administrator, by session (`zveltio login`).
    if (mapping.size || (opts.tenant && jobs.some((j) => j.cols.some((c) => c.userRef)))) {
      try {
        const res = await engineFetch({ url }, '/api/tenants');
        if (!res.ok)
          fail(
            `Cannot list the tenants (${res.status}): this needs an instance administrator session (zveltio login).`,
          );
        tenants = ((await res.json()) as { tenants: { id: string; slug: string }[] }).tenants;
      } catch (e) {
        return fail(`Cannot list the tenants: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (opts.tenant) {
        const slug = tenantSlug(tenants, opts.tenant);
        if (!slug) return fail(`${opts.tenant} is not a tenant (id or slug)`);
        baseTenant = slug;
      }
    }
    const members = async (tenantId: string) => {
      const res = await engineFetch(
        { url },
        `/api/tenants/${encodeURIComponent(tenantId)}/members`,
      );
      if (!res.ok) throw new Error(`cannot list the members of tenant ${tenantId} (${res.status})`);
      const j = (await res.json()) as { members: { user_id: string }[] };
      return new Set(j.members.map((m) => m.user_id));
    };
    usedUtc = jobs.some((j) =>
      j.cols.some(
        (c) =>
          c.ftype === 'datetime' &&
          /^(timestamp without|datetime2?\b|smalldatetime\b|timestamp\b(?!\s+with))/i.test(
            c.sourceType,
          ),
      ),
    );
    const run = (src: Src) =>
      runAdoptData(
        {
          sync,
          call,
          src,
          jobs,
          batch,
          log: console.log,
          tenants,
          baseTenant,
          members,
        },
        pre,
      );
    if (kind === 'postgres') {
      const root = new Bun.SQL(source);
      try {
        reports = await root.begin('read only', (tx) => run(pgSource(tx, schema)));
      } finally {
        await root.close();
      }
    } else if (kind === 'mysql') {
      const root = openMysql(source);
      try {
        reports = await root.begin('read only', async (tx) => {
          await mysqlSession(tx);
          return run(mysqlSource(tx, schema, await isMariaDb(tx)));
        });
      } finally {
        await root.close();
      }
    } else if (kind === 'mssql') {
      const conn: Mssql = await openMssql(source);
      try {
        reports = await run(mssqlSource(conn, schema));
      } finally {
        await conn.close();
      }
    } else {
      const db = new Database(source.replace(/^sqlite:(\/\/)?/i, ''), {
        readonly: true,
        safeIntegers: true,
      });
      try {
        reports = await run(sqliteSource(db));
      } finally {
        db.close();
      }
    }
  } catch (e) {
    // A driver error can carry the host or the DSN: print its code only.
    const m = wire
      ? String((e as { code?: string })?.code ?? (e as Error)?.name ?? 'error')
      : e instanceof Error
        ? e.message
        : String(e);
    await finish(null, m);
    fail(`${what} failed${wire ? ` (${kindName(kind)})` : ''}: ${m}`);
  }
  await finish(reports);
  printReport(
    reports,
    usedUtc,
    console.log,
    sync,
    kind === 'mssql' ? mssqlNotes(source, true) : [],
  );
  if (reports.some((r) => r.failed || r.refused.length)) process.exit(1);
}
