// All CRUD operations on user-created collections go through this module.
// NEVER use Kysely typed queries for dynamic tables — TypeScript cannot know
// user-defined schemas at compile time.
//
// All identifiers (table names, column names) are sanitized before use to
// prevent SQL injection via Kysely's sql.id() which handles quoting.

import { isExpression, sql } from 'kysely';
import type { RawBuilder } from 'kysely';
import type { Database } from './index.js';
import type { DynamicRecord } from './dynamic-types.js';

// ─── Safe DDL helpers ─────────────────────────────────────────────────────────

/**
 * Execute DDL that requires lock (ALTER TABLE / DROP COLUMN) with a strict timeout.
 * SET LOCAL guarantees that the timeout resets automatically at the end of the transaction
 * — the connection from the pool returns clean after COMMIT/ROLLBACK.
 */
async function withLockTimeout(
  db: Database,
  fn: (trx: Database) => Promise<void>,
  timeout = '2s',
): Promise<void> {
  // Format validation: allows only digits + unit (ms/s/min) — prevents SQL injection
  if (!/^\d+(\.\d+)?(ms|s|min)$/.test(timeout)) {
    throw new Error(
      `Invalid lock_timeout format: "${timeout}". Expected format: "2s", "500ms", "1min".`,
    );
  }
  // Already inside a transaction? Set the timeout on it and carry on.
  //
  // This used to open a transaction unconditionally, and Kysely refuses a nested
  // one — "calling the transaction method for a Transaction is not supported".
  // Three of the five DDL queue handlers hand a transaction handle straight to
  // `DDLManager`, which calls this, so `add_field`, `remove_field` and
  // `drop_collection` threw before emitting a single statement. Reproduced with
  // the engine's own dialect against PostgreSQL 18.
  //
  // Nothing noticed because only `create_collection` is ever enqueued today —
  // the other three paths are wired but unreachable, so the failure waits for
  // whoever first routes a field change through the queue.
  //
  // `SET LOCAL` is transaction-scoped either way, so the caller's transaction
  // gets exactly the timeout it asked for.
  if ((db as unknown as { isTransaction?: boolean }).isTransaction) {
    await sql.raw(`SET LOCAL lock_timeout = '${timeout}'`).execute(db);
    await fn(db);
    return;
  }

  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  await (db as any).transaction().execute(async (trx: Database) => {
    await sql.raw(`SET LOCAL lock_timeout = '${timeout}'`).execute(trx);
    await fn(trx);
  });
}

// ─── Identifier sanitization ──────────────────────────────────────────────────

function sanitizeIdentifier(name: string): string {
  // Throw on invalid chars instead of silently stripping. Silent stripping
  // could map "id'--" → "id--" producing a valid-but-wrong identifier and
  // either a confusing "column not found" error or, worse, aliasing a
  // different column entirely.
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    throw new Error(
      `Invalid SQL identifier "${name}" — only letters, digits, and underscores allowed, must start with a letter or underscore.`,
    );
  }
  if (name.length > 63) throw new Error(`SQL identifier too long (max 63): "${name}"`);
  return name;
}

// ─── jsonb binding ────────────────────────────────────────────────────────────

/**
 * Which columns of a dynamic table are `jsonb`, so a value can be bound as the
 * JSON value it is rather than as a string containing it.
 *
 * The driver has one correct form and three plausible wrong ones, all four
 * measured in `lib/jsonb.ts`: a JSON string parameter becomes a jsonb STRING; a
 * raw JS array becomes a Postgres array literal (`[{a:1}]` stored as
 * `{"[object Object]"}`); adding `::jsonb` to an already-encoded parameter
 * changes nothing. Only `::text::jsonb` is right, and it is right for every
 * type.
 *
 * The knowledge lives HERE rather than in the field-type registry because raw
 * callers -- import, sync, internal jobs -- reach `dynamicInsert` without going
 * through `processInput`, and the comment on `RESERVED` below says why that
 * matters: a rule the caller has to remember is a rule that goes missing. The
 * catalogue is the one source that is true for all of them.
 */
const jsonbColumns = new Map<string, Set<string>>();

async function jsonbColumnsFor(db: Database, table: string): Promise<Set<string>> {
  const cached = jsonbColumns.get(table);
  if (cached) return cached;
  const rows = await sql<{ column_name: string }>`
    SELECT column_name
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = ${table} AND data_type = 'jsonb'
  `.execute(db);
  const set = new Set(rows.rows.map((r) => r.column_name));
  jsonbColumns.set(table, set);
  return set;
}

/** Forget a table's cached columns. Called when its shape changes. */
export function forgetJsonbColumns(table?: string): void {
  if (table) jsonbColumns.delete(table);
  else jsonbColumns.clear();
}

const readable = new Map<
  string,
  { cols: string[] | null; view: string | null; version: string; at: number }
>();
/** As long as `DDLManager` keeps a collection's definition: another replica's seal lands within it. */
const READABLE_TTL_MS = 30_000;

/** A collection table's masking view (L37 layer 3, migration 075): `zvd_x` → `zvv_x`. */
export function maskViewName(table: string): string | null {
  return /^zvd_[a-z][a-z0-9_]*$/.test(table) ? `zvv_${table.slice(4)}` : null;
}

async function readInfo(db: Database, table: string) {
  const hit = readable.get(table);
  if (hit && Date.now() - hit.at < READABLE_TTL_MS) return hit;
  const view = maskViewName(table);
  const r = await sql<{ cols: string[] | null; oid: string | null }>`
    SELECT CASE WHEN to_regrole('zveltio_rls') IS NULL OR c.oid IS NULL
                  OR has_table_privilege('zveltio_rls', c.oid, 'SELECT') THEN NULL
           ELSE ARRAY(SELECT a.attname::text FROM pg_attribute a
                       WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                         AND has_column_privilege('zveltio_rls', c.oid, a.attnum, 'SELECT')
                       ORDER BY a.attnum) END AS cols,
           to_regclass(${view ? `public.${view}` : null}::text)::oid::text AS oid
      FROM (SELECT to_regclass(${`public.${sanitizeIdentifier(table)}`}) AS oid) c
  `.execute(db);
  const oid = r.rows[0]?.oid;
  const entry = {
    cols: r.rows[0]?.cols ?? null,
    view: oid ? view : null,
    version: oid ? `/* ${view} ${oid} */` : '',
    at: Date.now(),
  };
  readable.set(table, entry);
  return entry;
}

/**
 * The columns of `table` the request role may read, or null when it may read
 * them all (L37 layer 2). A collection with a sealed field — a `password`, or a
 * column a rule hides (layer 3) — holds its SELECT column by column
 * (`zveltio_seal_columns`, migration 073), so `SELECT *` and `RETURNING *` on
 * it are refused; the engine names the rest. Asked of `zveltio_rls`, whose
 * shape every narrower role mirrors.
 */
export async function readableColumns(db: Database, table: string): Promise<string[] | null> {
  return (await readInfo(db, table)).cols;
}

/**
 * What the engine reads `table` from: its masking view (L37 layer 3) aliased
 * as the table, so a qualified reference still resolves, or the table itself
 * when it has none. The view serves every column but the unserved ones, a
 * column hidden from the actor as NULL, and `SELECT *` on it is never refused —
 * a column rule changed on another replica does not change this answer.
 *
 * `version` goes at the end of the statement (`modifyEnd`): a field change
 * rebuilds the view under a new oid, and a prepared `SELECT *` over its old
 * columns fails once per pooled connection (0A000) — inside a request's
 * transaction, as a 500. A new oid is a new statement text, prepared afresh.
 */
export async function readSource(
  db: Database,
  table: string,
): Promise<{ from: string; view: string | null; version: RawBuilder<unknown> }> {
  const { view, version } = await readInfo(db, table);
  return {
    from: view ? `${view} as ${table}` : table,
    view,
    version: sql.raw(version),
  };
}

/** Forget a table's readable columns and view — its fields, grants or rules changed. */
export function forgetReadableColumns(table?: string): void {
  if (table) readable.delete(table);
  else readable.clear();
}

const OPEN_ENGINE_READ = sql`set_config('zveltio.engine_read', 'on', true)`;
const engineWindows = new WeakMap<object, number>();

/**
 * Run the engine's own reads of a row through the masking view unmasked: a
 * write's before-row and its RETURNING feed revisions, hooks, webhooks and
 * realtime, which saw every column before the view existed and must still (a
 * revision missing a hidden value is a revert that wipes it). Each payload is
 * still masked where it is served (`serializeRecord`). `zveltio.engine_read` is
 * read by the view alone, not by the column write guard. Windows on one
 * transaction nest and overlap: the first opens, the last closes.
 */
export async function withEngineColumns<T>(
  db: Database,
  fn: (opens: RawBuilder<unknown> | null) => Promise<T>,
  /** `fn` opens the window itself, with the fragment it is handed, in its first statement. */
  opensItself = false,
): Promise<T> {
  if (!(db as unknown as { isTransaction?: boolean }).isTransaction) return fn(null);
  const open = engineWindows.get(db) ?? 0;
  engineWindows.set(db, open + 1);
  try {
    if (open === 0 && opensItself) return await fn(OPEN_ENGINE_READ);
    if (open === 0) await sql`SELECT set_config('zveltio.engine_read', 'on', true)`.execute(db);
    return await fn(null);
  } finally {
    const left = (engineWindows.get(db) ?? 1) - 1;
    if (left > 0) engineWindows.set(db, left);
    else {
      engineWindows.delete(db);
      // An aborted transaction fails this too, and its rollback discards the setting.
      await sql`SELECT set_config('zveltio.engine_read', 'off', true)`
        .execute(db)
        .catch(() => undefined);
    }
  }
}

/**
 * `RETURNING` every column the request role may read: `id` when the table has
 * a masking view, which `written` reads the row back from; else `*` unless the
 * table is sealed.
 */
async function returningReadable(db: Database, table: string): Promise<RawBuilder<unknown>> {
  if ((await readSource(db, table)).view) return sql`id`;
  const cols = await readableColumns(db, table);
  return cols ? sql.join(cols.map((c) => sql.id(c))) : sql`*`;
}

/**
 * What a write to `table` begins with: a `WITH` that names its masking view and
 * reads nothing. Postgres locks the relations of a statement in the order it
 * names them, and a field change takes the view first (`dropMaskView`), as a
 * reader does. A write took the table first and the view at the read behind it:
 * with a field change between the two, each waited for the other, and Postgres
 * refused one of them ("deadlock detected").
 */
async function viewFirst(db: Database, table: string): Promise<RawBuilder<unknown>> {
  const { view } = await readSource(db, table);
  return view ? sql`WITH zv_view AS (SELECT 1 FROM ${sql.table(view)}) ` : sql``;
}

/** The written row, read back whole through the masking view when the table has one. */
async function written(
  db: Database,
  table: string,
  row: Record<string, unknown> | undefined,
): Promise<Record<string, unknown> | undefined> {
  const { view, version } = await readSource(db, table);
  if (!view || !row) return row;
  const r = await withEngineColumns(db, () =>
    sql<
      Record<string, unknown>
    >`SELECT * FROM ${sql.table(view)} WHERE id = ${row.id} ${version}`.execute(db),
  );
  return r.rows[0] ?? { id: row.id };
}

/**
 * Bind one value for `column`. A jsonb column gets the `::text::jsonb` form; a
 * value that is already a `sql` fragment is passed through untouched, so a
 * caller that has done its own binding is not double-encoded.
 */
function bindValue(value: unknown, column: string, jsonb: Set<string>): RawBuilder<unknown> {
  if (value !== null && typeof value === 'object' && 'isRawBuilder' in (value as object)) {
    return value as RawBuilder<unknown>;
  }
  if (!jsonb.has(column)) return sql`${value}`;
  // `undefined` is not JSON; `null` is, and must stay a jsonb null.
  return sql`${JSON.stringify(value ?? null)}::text::jsonb`;
}

// ─── Types ────────────────────────────────────────────────────────────────────

// Re-exported, not redeclared: the SDK is where an extension author reads the
// operator vocabulary, and `ctx.internals.buildCondition` hands them straight
// to this compiler. Two lists would drift.
export type { FilterOp } from '@zveltio/sdk/extension';
import type { FilterOp } from '@zveltio/sdk/extension';

export interface FilterCondition {
  /** `links`: an m2a field's, never a client's name for one (`data/m2a.ts`). */
  op: FilterOp | 'links';
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  value?: any;
}

export interface QueryOptions {
  sort?: { field: string; direction: 'asc' | 'desc' };
  limit?: number;
  offset?: number;
  /** Full-text search term — applied as search_vector @@ websearch_to_tsquery() */
  fts?: string;
  /**
   * When true, extends FTS with pg_trgm similarity on search_text column.
   * Set from `zvd_collections.has_trgm`, which the DDL manager sets on every
   * collection created since pg_trgm search landed (`001_initial.sql`, section
   * `from 059_pg_trgm.sql`). Older collections have no `search_text` column, so
   * the flag is the test, not the collection's age.
   */
  hasTrgm?: boolean;
  /**
   * Search these columns instead of the stored `search_vector`/`search_text`.
   *
   * The stored columns cover every text field, so for a caller with a hidden text
   * column `?search=` matched on the value it may not read — a search is a
   * filter. Set only for such a caller; empty matches nothing.
   */
  ftsColumns?: string[];
  /**
   * Whether to spend a `count(*)` on the filtered set.
   *
   * `'exact'` is the default and what every caller got before this existed.
   * Measured on a 300 000-row collection with 100 000 rows in the caller's
   * tenant: the count took **10,06 ms** and the page of 25 it accompanied took
   * **1,63 ms** — six sevenths of the request spent counting rows nobody asked
   * for, and it grows with the tenant, not with the page.
   *
   * `'none'` skips it and settles "is there more" the way the cursor path
   * already did: fetch one row past the limit and look. `total` comes back as a
   * sentinel (see `QueryResult`), so a caller that renders a page count keeps
   * working only if it checks for one.
   */
  countMode?: 'exact' | 'none';
  /**
   * Keep each row's sort value as the database writes it, for `exactSort`: a JS
   * Date holds milliseconds and a timestamp column microseconds, and a cursor
   * taken from the truncated value repeats or skips a row.
   */
  exactSort?: boolean;
  /**
   * A tenant id to add as `tenant_id = <id>`, or omitted to add nothing.
   *
   * PERFORMANCE ONLY. The RLS policy is untouched and still decides what may be
   * seen; this equality can narrow the same set, never widen it. It exists
   * because the policy reads `tenant_id = ANY (…)`, and `= ANY` over an array
   * the planner cannot see at plan time will not drive an ordered index scan —
   * so a paginated list walks `created_at` and discards other tenants' rows at a
   * cost proportional to how many tenants exist. Measured on 300 000 rows with
   * 100 000 in the caller's tenant:
   *
   *     policy alone            1,94 ms, 6 408 rows discarded
   *     policy + this equality  0,08 ms, none — `(tenant_id, created_at DESC)`
   *
   * The caller must pass it ONLY when the request's reach is its own tenant
   * alone (`getSingleTenantId()`). With a hierarchy in play this would hide the
   * other units' rows the caller is entitled to.
   */
  tenantScopeId?: string | null;
  /**
   * Optional hook to mutate the Kysely query builder before execution.
   * Used by routes/data.ts to apply extension `queryAlter` filters (S2-03)
   * so global concerns (tenant isolation, soft-delete masks, redaction)
   * affect the list endpoint just like single-record GETs.
   *
   * The callback receives the in-flight Kysely builder and must return it
   * (typically chained `.where()` calls). It's applied to both the rows
   * query and the count query so totals stay consistent with results.
   */

  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  applyAlters?: (qb: any) => any;
}

export interface QueryResult {
  records: DynamicRecord[];
  /**
   * Row count for the filtered set, or a sentinel when it was not asked for:
   * `-1` there are more rows after this page, `-2` there are not. Callers that
   * render a total check `>= 0` first.
   */
  total: number;
  limit: number;
  offset: number;
}

// ─── Query helpers ────────────────────────────────────────────────────────────

/**
 * Escapes LIKE metacharacters in a string so it is treated as a literal
 * value in a PostgreSQL LIKE / ILIKE expression.
 *
 * Escaped characters: \ % _
 */
export function escapeLike(s: string): string {
  return s.replace(/([\\%_])/g, '\\$1');
}

/** Letters whose stroke or missing dot is no accent to Unicode, so NFD keeps them. */
const STROKED = ['łŁøØđĐı', 'lLoOdDi'] as const;

/**
 * A search term without its accents ("Ștefan" is "Stefan"), as
 * `foldAccentsSql` leaves the text it is compared with.
 */
export function foldAccents(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .replace(/[łŁøØđĐı]/g, (c) => STROKED[1][STROKED[0].indexOf(c)] ?? c);
}

/**
 * `expr`, a SQL text expression, without its accents. Not the `unaccent`
 * extension: a managed Postgres may not offer it. Only a UTF-8 database can
 * normalize; in another encoding the text stays as it is. Text of plain ASCII is
 * returned at once, which a scan needs: folding costs 3 µs a row.
 */
export function foldAccentsSql(expr: string): string {
  return (
    `CASE WHEN octet_length(${expr}) <> length(${expr}) AND getdatabaseencoding() = 'UTF8' THEN translate(normalize(regexp_replace(` +
    `normalize(${expr}, NFD), '[\\u0300-\\u036f]', '', 'g'), NFC), '${STROKED[0]}', '${STROKED[1]}') ELSE ${expr} END`
  );
}

/**
 * The `?search=` condition, as the offset list and the cursor walk both apply
 * it: `ftsColumns` for a caller with a hidden text column, else the stored
 * vector (and `search_text` on a trigram collection).
 *
 * The stored text has no accents (`foldAccentsSql`), so neither does the term.
 * An accented term is looked for as typed too: that is how a row last written
 * before the text was folded, or in a database that is not UTF-8, holds it.
 */
export function ftsCondition(
  fts: string,
  hasTrgm: boolean | undefined,
  ftsColumns: string[] | undefined,
): RawBuilder<boolean> {
  const folded = foldAccents(fts);
  const match = matchesText(folded, hasTrgm, ftsColumns);
  return folded === fts
    ? match
    : sql<boolean>`(${match} OR ${matchesText(fts, hasTrgm, ftsColumns)})`;
}

/** How well a row's text answers `fts`: what orders the rows `ftsCondition` finds. */
export function ftsRank(fts: string, ftsColumns: string[] | undefined): RawBuilder<number> {
  const text = ftsColumns
    ? sql`to_tsvector('english', ${columnsText(ftsColumns)})`
    : sql`search_vector`;
  return sql<number>`ts_rank_cd(${text}, websearch_to_tsquery('english', ${foldAccents(fts)}))`;
}

/** The text of the columns a caller may read, without accents. */
function columnsText(ftsColumns: string[]): RawBuilder<string> {
  // ponytail: computed per row, no index — only for a caller with a hidden
  // text column. A per-visibility stored vector is the upgrade if it matters.
  const cols = ftsColumns.map((c) => sql.raw(foldAccentsSql(`"${sanitizeIdentifier(c)}"::text`)));
  return sql<string>`concat_ws(' ', ${sql.join(cols.length > 0 ? cols : [sql`NULL`])})`;
}

function matchesText(
  fts: string,
  hasTrgm: boolean | undefined,
  ftsColumns: string[] | undefined,
): RawBuilder<boolean> {
  if (ftsColumns) {
    const text = columnsText(ftsColumns);
    const likePattern = `%${escapeLike(fts)}%`;
    const match = sql<boolean>`to_tsvector('english', ${text}) @@ websearch_to_tsquery('english', ${fts})`;
    return hasTrgm ? sql<boolean>`(${match} OR ${text} ILIKE ${likePattern})` : match;
  } else if (hasTrgm) {
    // Combined: FTS via tsvector OR trgm similarity on search_text (fuzzy/prefix matching).
    // search_text is maintained by the DDL trigger, and only exists on collections
    // carrying has_trgm — see the field's doc comment above.
    const likePattern = `%${escapeLike(fts)}%`;
    return sql<boolean>`(search_vector @@ websearch_to_tsquery('english', ${fts}) OR search_text ILIKE ${likePattern})`;
  } else {
    // websearch_to_tsquery() tolerates arbitrary user input without syntax errors
    return sql<boolean>`search_vector @@ websearch_to_tsquery('english', ${fts})`;
  }
}

/**
 * A client's text condition, which does not count accents, or null when `op` is
 * no text operator. Not `buildCondition`'s: a row rule goes through that one,
 * and matches the text as it is written.
 */
export function textCondition(
  key: string,
  { op, value }: FilterCondition,
): RawBuilder<boolean> | null {
  const text = sql.raw(foldAccentsSql(`"${sanitizeIdentifier(key)}"::text`));
  const term = String(value);
  // As typed too: a database that is not UTF-8 keeps the accents (`ftsCondition`).
  const like = (before: string, after: string) => {
    const [folded, typed] = [foldAccents(term), term].map((t) => before + escapeLike(t) + after);
    return folded === typed
      ? sql<boolean>`${text} ILIKE ${folded}`
      : sql<boolean>`(${text} ILIKE ${folded} OR ${text} ILIKE ${typed})`;
  };
  switch (op) {
    case 'ilike':
      return like('%', '%');
    case 'not_contains':
      return sql<boolean>`(${sql.id(key)} IS NULL OR NOT ${like('%', '%')})`;
    case 'starts_with':
      return like('', '%');
    case 'ends_with':
      return like('%', '');
    default:
      return null;
  }
}

const list = (value: unknown) => (Array.isArray(value) || isExpression(value) ? value : [value]);

/**
 * One filter condition → SQL. Exported because the cursor-pagination branch in
 * the list handler used to re-implement a SUBSET of this switch — it covered
 * the six comparison operators and silently dropped everything else, including
 * `in` and `not_in`. Those are valid RLS operators, and RLS conditions are
 * merged into the same filter map, so a row policy written with `in` simply
 * stopped applying the moment a caller passed `?cursor=`. A second
 * implementation of an authorization rule is a second place for one to go
 * missing; there is one now.
 */
export function buildCondition(key: string, condition: FilterCondition): RawBuilder<boolean> {
  const col = sql.id(sanitizeIdentifier(key));
  const { op, value } = condition;

  switch (op) {
    case 'eq':
      return sql`${col} = ${value}`;
    case 'neq':
      return sql`${col} != ${value}`;
    case 'lt':
      return sql`${col} < ${value}`;
    case 'lte':
      return sql`${col} <= ${value}`;
    case 'gt':
      return sql`${col} > ${value}`;
    case 'gte':
      return sql`${col} >= ${value}`;
    // `like`, `ilike` and `contains` are a substring match: the value is a
    // literal, never a pattern. Passed through, `%` and `_` were wildcards, so
    // `sku[like]=A_1` also matched `AB1`. The column is matched as text: a
    // number, boolean or date has no LIKE operator, and `qty[contains]=5` was a
    // 500 (42883) instead of the rows whose quantity reads with a 5 in it.
    case 'like':
      return sql`${col}::text LIKE ${'%' + escapeLike(String(value)) + '%'}`;
    case 'ilike':
      return sql`${col}::text ILIKE ${'%' + escapeLike(String(value)) + '%'}`;
    // The business set beside `contains`: literal and case-insensitive like it.
    // An empty value does not contain the text, so NULL is kept.
    case 'not_contains':
      return sql`(${col} IS NULL OR ${col}::text NOT ILIKE ${'%' + escapeLike(String(value)) + '%'})`;
    case 'starts_with':
      return sql`${col}::text ILIKE ${escapeLike(String(value)) + '%'}`;
    case 'ends_with':
      return sql`${col}::text ILIKE ${'%' + escapeLike(String(value))}`;
    // A lone value is a one-element list; bound as-is, PostgreSQL parses it as
    // an array literal and refuses it ("malformed array literal"). An array
    // already written as SQL stands as it is.
    case 'in':
      return sql`${col} = ANY(${list(value)})`;
    case 'not_in':
      return sql`NOT (${col} = ANY(${list(value)}))`;
    case 'null':
      return sql`${col} IS NULL`;
    case 'not_null':
      return sql`${col} IS NOT NULL`;
    // `location` is a native `point` (x = longitude, y = latitude), ADR 0019.
    // The box uses the GiST index; the haversine keeps only the circle.
    case 'near': {
      const n = toNear(value);
      if (!n) throw new Error(`Malformed "near" on "${key}"`);
      const b = nearBox(n);
      const lat = sql`radians(${col}[1])`;
      const dLat = sql`radians(${col}[1] - ${n.lat}::float8)`;
      const dLng = sql`radians(${col}[0] - ${n.lng}::float8)`;
      return sql`(${col} <@ ${box(b)} AND 2 * ${EARTH_RADIUS_M}::float8 * asin(LEAST(1, sqrt(
        power(sin(${dLat} / 2), 2) + cos(radians(${n.lat}::float8)) * cos(${lat}) * power(sin(${dLng} / 2), 2)
      ))) <= ${n.radius}::float8)`;
    }
    case 'within': {
      const b = toBox(value);
      if (!b) throw new Error(`Malformed "within" on "${key}"`);
      return sql`${col} <@ ${box(b)}`;
    }
    // An m2a field's list of links (ADR 0090), served by its GIN index.
    case 'links':
      return sql`${col} @> ${JSON.stringify(value)}::text::jsonb`;
    default:
      // Fail CLOSED. Falling through to `=` meant an operator this function
      // does not know silently became equality — which turns a restrictive
      // condition into a permissive one, and does so most easily on the
      // untyped path (a policy row read from the database) where it matters
      // most. `FilterOp` covers every case above, so reaching here means the
      // value did not come from the type.
      throw new Error(
        `Unsupported filter operator "${String(op)}" on "${key}". Refusing to ` +
          `build a condition rather than guess one.`,
      );
  }
}

// ─── Geo (ADR 0019 tier 1) ────────────────────────────────────────────────────

/** Mean Earth radius (IUGG), metres. A sphere: up to ~0.5 % off the ellipsoid. */
const EARTH_RADIUS_M = 6371008.8;

export interface GeoNear {
  lat: number;
  lng: number;
  radius: number;
}
export interface GeoBox {
  minLat: number;
  minLng: number;
  maxLat: number;
  maxLng: number;
}

const isLat = (v: unknown): v is number => typeof v === 'number' && v >= -90 && v <= 90;
const isLng = (v: unknown): v is number => typeof v === 'number' && v >= -180 && v <= 180;

/** A `near` value (`{lat, lng, radius}`, radius in metres) or null. Also the
 * check `buildCondition` runs: an extension reaches it through
 * `ctx.internals.buildCondition`, past the parser. */
export function toNear(v: unknown): GeoNear | null {
  if (typeof v !== 'object' || v === null) return null;
  const { lat, lng, radius } = v as Record<string, unknown>;
  if (!isLat(lat) || !isLng(lng)) return null;
  if (typeof radius !== 'number' || !Number.isFinite(radius) || radius <= 0) return null;
  return { lat, lng, radius };
}

/** A `within` box or null. A box crossing the antimeridian (minLng > maxLng)
 * is null: tier 1 does not split it. */
export function toBox(v: unknown): GeoBox | null {
  if (typeof v !== 'object' || v === null) return null;
  const { minLat, minLng, maxLat, maxLng } = v as Record<string, unknown>;
  if (!isLat(minLat) || !isLat(maxLat) || !isLng(minLng) || !isLng(maxLng)) return null;
  if (minLat > maxLat || minLng > maxLng) return null;
  return { minLat, minLng, maxLat, maxLng };
}

/** The bounding box of a `near` circle, for the index. Near a pole, or where
 * the circle crosses the antimeridian, it widens to every longitude: still a
 * superset, only less selective. */
function nearBox({ lat, lng, radius }: GeoNear): GeoBox {
  const dLat = (radius / EARTH_RADIUS_M) * (180 / Math.PI);
  const minLat = Math.max(-90, lat - dLat);
  const maxLat = Math.min(90, lat + dLat);
  const cos = Math.cos((Math.max(Math.abs(minLat), Math.abs(maxLat)) * Math.PI) / 180);
  const dLng = cos > 1e-9 ? dLat / cos : 360;
  if (dLng >= 180 || lng - dLng < -180 || lng + dLng > 180) {
    return { minLat, maxLat, minLng: -180, maxLng: 180 };
  }
  return { minLat, maxLat, minLng: lng - dLng, maxLng: lng + dLng };
}

function box(b: GeoBox): RawBuilder<unknown> {
  return sql`box(point(${b.minLng}::float8, ${b.minLat}::float8), point(${b.maxLng}::float8, ${b.maxLat}::float8))`;
}

// ─── SELECT ───────────────────────────────────────────────────────────────────

/** The exact sort value of a row `dynamicSelect` read with `exactSort`. */
const EXACT_SORT = 'zv_exact_sort';
const exactSortOf = new WeakMap<object, string>();
function keepExactSort(rows: DynamicRecord[]): DynamicRecord[] {
  for (const row of rows) {
    if (!(EXACT_SORT in row)) return rows;
    const value: unknown = row[EXACT_SORT];
    delete row[EXACT_SORT];
    if (typeof value === 'string') exactSortOf.set(row, value);
  }
  return rows;
}
export const exactSort = (row: object): string | undefined => exactSortOf.get(row);

export async function dynamicSelect(
  db: Database,
  tableName: string,
  options: QueryOptions = {},
): Promise<QueryResult> {
  // sanitizeIdentifier validates the name; Kysely will quote it on emission.
  const tableNameSanitized = sanitizeIdentifier(tableName);
  const {
    limit = 100,
    offset = 0,
    sort,
    fts,
    hasTrgm,
    ftsColumns,
    applyAlters,
    countMode = 'exact',
    tenantScopeId,
  } = options;
  const skipCount = countMode === 'none';

  // Build both queries with the Kysely builder so extension query alters
  // (S2-03) — supplied via `applyAlters` — can attach .where() clauses
  // uniformly. Raw SQL is used only for the parts Kysely can't express
  // typesafely against a runtime-resolved table: FTS expressions.
  // Through the masking view (L37 layer 3) when there is one: a hidden column
  // reads as NULL to the filters and sort as well as in the rows.
  const { from, view, version } = await readSource(db, tableNameSanitized);
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  let qb: any = (db as any).selectFrom(from).modifyEnd(version);
  const cols = view ? null : await readableColumns(db, tableNameSanitized);
  qb = cols ? qb.select(cols) : qb.selectAll();
  if (options.exactSort) {
    const by = sql.ref(sanitizeIdentifier(sort?.field ?? 'created_at'));
    qb = qb.select(sql<string>`to_jsonb(${by}) #>> '{}'`.as(EXACT_SORT));
  }
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  let countQb: any = (db as any).selectFrom(from).select(sql<number>`count(*)::int`.as('total'));

  // The explicit tenant equality, on BOTH queries — a count that saw a different
  // row set than the page would report a total for rows the page never had.
  if (tenantScopeId) {
    qb = qb.where('tenant_id', '=', tenantScopeId);
    countQb = countQb.where('tenant_id', '=', tenantScopeId);
  }

  if (fts) {
    const ftsExpr = ftsCondition(fts, hasTrgm, ftsColumns);
    qb = qb.where(ftsExpr);
    countQb = countQb.where(ftsExpr);
  }

  // The client's filter, row rules and extension query alters — must run on BOTH queries so the count reflects
  // the same row set that's returned. Without this, an extension that
  // filters out half the rows would report a misleading total.
  if (applyAlters) {
    qb = applyAlters(qb);
    countQb = applyAlters(countQb);
  }

  // Sort + pagination apply only to the rows query.
  const sortField = sanitizeIdentifier(sort?.field ?? 'created_at');
  const direction = sort?.direction === 'asc' ? 'asc' : 'desc';
  // `id` breaks ties as the list's keyset cursor does, or a cursor taken from
  // this page skipped or repeated the rows tied with its last one.
  qb = qb.orderBy(sortField, direction);
  if (sortField !== 'id') qb = qb.orderBy('id', direction);
  // One extra row when the count is skipped — that row IS the "has more" answer.
  qb = qb.limit(skipCount ? limit + 1 : limit).offset(offset);

  if (skipCount) {
    // One row past the page: its presence is the whole "is there more" answer,
    // and it costs one index entry instead of a scan over the tenant's rows.
    const probed = keepExactSort((await qb.execute()) as DynamicRecord[]);
    const hasMore = probed.length > limit;
    return {
      records: hasMore ? probed.slice(0, limit) : probed,
      total: hasMore ? -1 : -2,
      limit,
      offset,
    };
  }

  const [rows, countRow] = await Promise.all([
    qb.execute() as Promise<DynamicRecord[]>,
    countQb.executeTakeFirst() as Promise<{ total: number } | undefined>,
  ]);

  return {
    records: keepExactSort(rows),
    total: Number(countRow?.total ?? 0),
    limit,
    offset,
  };
}

// ─── INSERT ───────────────────────────────────────────────────────────────────

// System columns never accepted from user input:
//   id / created_at / updated_at — managed by the table defaults and triggers.
//   created_by / updated_by       — set from the authenticated session.
//   search_vector                 — computed by per-table FTS trigger.
// Filtering these here is defence-in-depth; processInput() normally strips
// them first but raw callers (internal jobs) may not.
const RESERVED = new Set([
  'id',
  'created_at',
  'updated_at',
  'created_by',
  'updated_by',
  'search_vector',
  // The payload never chooses the tenant. The column DEFAULT reads
  // `current_setting('zveltio.current_tenant')`, so omitting it here means the
  // row is stamped from the transaction rather than from whatever the caller
  // sent. RLS refuses a forged value on the enforcing role — but only there,
  // and a superuser connection writes it happily, so the filter is what makes
  // the guarantee independent of how the database is configured.
  'tenant_id',
]);

/**
 * Trusted values the ENGINE supplies, applied after the filter above.
 *
 * `RESERVED` and authorship were in conflict: the engine set
 * `created_by`/`updated_by` from the session and then handed them to a function
 * whose job was to strip exactly those keys. It stripped them. Every row
 * written through this path had NULL authorship — measured, not inferred — and
 * every RLS policy scoping "own records" by `created_by` matched nothing as a
 * result. The filter was doing what it was told; the two rules were just never
 * read together.
 *
 * Two parameters rather than one merged object, so the distinction is in the
 * signature: `data` is whatever the caller received, `system` is what the
 * engine decided. A `before` hook cannot forge authorship either, because it
 * only ever sees `data`.
 */
export type SystemColumns = Record<string, unknown>;

export async function dynamicInsert(
  db: Database,
  tableName: string,
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  data: Record<string, any>,
  /** Engine-supplied columns — see `SystemColumns`. Applied after the filter. */
  system: SystemColumns = {},
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
): Promise<Record<string, any>> {
  const table = sql.id(sanitizeIdentifier(tableName));
  const clean: Record<string, unknown> = {
    ...Object.fromEntries(Object.entries(data).filter(([k]) => !RESERVED.has(k))),
    ...system,
  };
  const jsonb = await jsonbColumnsFor(db, sanitizeIdentifier(tableName));
  const cols = Object.keys(clean).map((k) => sql.id(sanitizeIdentifier(k)));
  const vals = Object.entries(clean).map(([k, v]) => bindValue(v, k, jsonb));

  const name = sanitizeIdentifier(tableName);
  const returning = await returningReadable(db, name);
  const first = await viewFirst(db, name);
  const insert = async (opens: RawBuilder<unknown> | null) => {
    const { rows } = await sql<Record<string, unknown>>`
      ${first}INSERT INTO ${table} (${sql.join(cols, sql`, `)})
      VALUES (${sql.join(vals, sql`, `)})
      RETURNING ${returning}${opens ? sql`, ${opens} AS zv_window` : sql``}
    `.execute(db);
    return (await written(db, name, rows[0])) as Record<string, unknown>;
  };
  // With a masking view the row is read back through it, unmasked: the INSERT,
  // which returns the id alone, opens that window for the read behind it.
  return (await readSource(db, name)).view ? withEngineColumns(db, insert, true) : insert(null);
}

// ─── UPDATE ───────────────────────────────────────────────────────────────────

/** True when `data` names no column a caller may write: the update would change nothing. */
export function changesNoColumn(data: Record<string, unknown>): boolean {
  return Object.keys(data).every((k) => RESERVED.has(k));
}

export async function dynamicUpdate(
  db: Database,
  tableName: string,
  id: string,
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  data: Record<string, any>,
  /**
   * Engine-supplied columns — see `SystemColumns`. Applied after the filter.
   *
   * `dynamicInsert` got this and `dynamicUpdate` did not, which left the fix
   * half-made in a way worse than the original bug. Before, `updated_by` was
   * NULL: visibly unpopulated, and nobody was misled. After, every row carried
   * the author from its INSERT and never moved, so the column asserted that the
   * creator had last modified a record they may not have touched since. A wrong
   * value that looks right is harder to notice than a missing one.
   */
  system: SystemColumns = {},
  /**
   * The caller changed the row through something that is not a column — its
   * m2m links (ADR 0079 d3): the row is updated (stamped) with no column of its
   * own in `data`.
   */
  touch = false,
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
): Promise<Record<string, any> | null> {
  const table = sql.id(sanitizeIdentifier(tableName));
  const fromCaller = Object.fromEntries(Object.entries(data).filter(([k]) => !RESERVED.has(k)));

  // Emptiness is decided on the CALLER's fields, before `system` is merged.
  // Checking afterwards would make every no-op patch write a row, stamping
  // `updated_by` for a modification nobody made — which is the same class of
  // false record this parameter exists to remove.
  if (Object.keys(fromCaller).length === 0 && !touch) return null;

  const clean = { ...fromCaller, ...system };

  const jsonb = await jsonbColumnsFor(db, sanitizeIdentifier(tableName));
  const setClauses = Object.entries(clean).map(
    ([k, v]) => sql`${sql.id(sanitizeIdentifier(k))} = ${bindValue(v, k, jsonb)}`,
  );

  const result = await sql<Record<string, unknown>>`
    ${await viewFirst(db, sanitizeIdentifier(tableName))}UPDATE ${table}
    SET ${sql.join([...setClauses, sql`updated_at = NOW()`], sql`, `)}
    WHERE id = ${id}
    RETURNING ${await returningReadable(db, sanitizeIdentifier(tableName))}
  `.execute(db);

  return (await written(db, sanitizeIdentifier(tableName), result.rows[0])) ?? null;
}

// ─── DELETE ───────────────────────────────────────────────────────────────────

export async function dynamicDelete(db: Database, tableName: string, id: string): Promise<boolean> {
  const table = sql.id(sanitizeIdentifier(tableName));
  // A caller who cannot read the collection deletes inside the engine's read
  // window (`engineRead`), where the WHERE and the RETURNING read the row.
  const result = await sql`
    DELETE FROM ${table} WHERE id = ${id} RETURNING id
  `.execute(db);

  return result.rows.length > 0;
}

// ─── DDL ─────────────────────────────────────────────────────────────────────
/** `dropMaskView` without its import: `lib/data` imports this module. */
async function dropMaskViewSql(db: Database, table: string): Promise<void> {
  const view = maskViewName(table);
  if (view) await sql`DROP VIEW IF EXISTS ${sql.table(`public.${view}`)}`.execute(db);
}

// Table creation lives in DDLManager.createCollection(). Keeping a parallel
// path here (earlier: dynamicCreateTable) led to divergent schemas — e.g.
// status DEFAULT 'published' vs 'active', missing search_vector and
// created_by/updated_by. DDLManager is the single source of truth.

export async function dynamicAddColumn(
  db: Database,
  tableName: string,
  columnDDL: string, // e.g. "col_name TEXT" — generated by FieldTypeRegistry
): Promise<void> {
  // The column set changed; the cached jsonb list for this table is stale.
  forgetJsonbColumns(sanitizeIdentifier(tableName));
  forgetReadableColumns(sanitizeIdentifier(tableName));
  const table = sql.id(sanitizeIdentifier(tableName));
  // ALTER TABLE ia AccessExclusiveLock → lock_timeout previne blocarea query-urilor active
  await withLockTimeout(db, async (trx) => {
    await sql`
      ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${sql.raw(columnDDL)}
    `.execute(trx);
  });
}

export async function dynamicDropColumn(
  db: Database,
  tableName: string,
  columnName: string,
): Promise<void> {
  // The column set changed; the cached jsonb list for this table is stale.
  forgetJsonbColumns(sanitizeIdentifier(tableName));
  forgetReadableColumns(sanitizeIdentifier(tableName));
  const table = sql.id(sanitizeIdentifier(tableName));
  const col = sql.id(sanitizeIdentifier(columnName));
  // ALTER TABLE DROP COLUMN ia AccessExclusiveLock → lock_timeout strict
  await withLockTimeout(db, async (trx) => {
    // Postgres refuses this on a column the masking view reads (L37 layer 3);
    // the caller's transaction builds the view again (`sealColumns`).
    await dropMaskViewSql(trx, sanitizeIdentifier(tableName));
    await sql`ALTER TABLE ${table} DROP COLUMN IF EXISTS ${col}`.execute(trx);
  });
}

export async function dynamicRenameColumn(
  db: Database,
  tableName: string,
  fromColumn: string,
  toColumn: string,
): Promise<void> {
  // The column set changed; the cached jsonb list for this table is stale.
  forgetJsonbColumns(sanitizeIdentifier(tableName));
  forgetReadableColumns(sanitizeIdentifier(tableName));
  const table = sql.id(sanitizeIdentifier(tableName));
  const from = sql.id(sanitizeIdentifier(fromColumn));
  const to = sql.id(sanitizeIdentifier(toColumn));
  // RENAME COLUMN takes AccessExclusiveLock briefly — same lock_timeout
  // guard as add/drop so an in-flight query doesn't starve the rename.
  await withLockTimeout(db, async (trx) => {
    await sql`ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}`.execute(trx);
  });
}

/**
 * ALTER COLUMN ... TYPE with a USING expression that the caller supplies.
 *
 * The USING clause is REQUIRED for any conversion Postgres can't do via
 * implicit cast (e.g. text → integer). The caller picks the expression
 * based on the source/destination types — see field-type-conversions.ts.
 *
 * sqlType MUST be a vetted DDL fragment, NOT user input — we don't escape
 * the type name because Postgres types have their own syntax (e.g.
 * `numeric(10,2)`, `varchar(255)`). The route layer is responsible for
 * resolving the type via fieldTypeRegistry which only emits safe DDL.
 */
export async function dynamicChangeColumnType(
  db: Database,
  tableName: string,
  columnName: string,
  sqlType: string,
  usingExpression?: string,
): Promise<void> {
  // The column set changed; the cached jsonb list for this table is stale.
  forgetJsonbColumns(sanitizeIdentifier(tableName));
  forgetReadableColumns(sanitizeIdentifier(tableName));
  const table = sql.id(sanitizeIdentifier(tableName));
  const col = sql.id(sanitizeIdentifier(columnName));
  const usingClause = usingExpression ? sql.raw(`USING ${usingExpression}`) : sql.raw('');
  await withLockTimeout(db, async (trx) => {
    // Postgres refuses this on a column the masking view reads (L37 layer 3);
    // the caller's transaction builds the view again (`sealColumns`).
    await dropMaskViewSql(trx, sanitizeIdentifier(tableName));
    await sql`
      ALTER TABLE ${table}
      ALTER COLUMN ${col} TYPE ${sql.raw(sqlType)} ${usingClause}
    `.execute(trx);
  });
}

/** Toggle NOT NULL on a column. Used for the `required` flag. */
export async function dynamicSetColumnRequired(
  db: Database,
  tableName: string,
  columnName: string,
  required: boolean,
): Promise<void> {
  const table = sql.id(sanitizeIdentifier(tableName));
  const col = sql.id(sanitizeIdentifier(columnName));
  await withLockTimeout(db, async (trx) => {
    if (required) {
      await sql`ALTER TABLE ${table} ALTER COLUMN ${col} SET NOT NULL`.execute(trx);
    } else {
      await sql`ALTER TABLE ${table} ALTER COLUMN ${col} DROP NOT NULL`.execute(trx);
    }
  });
}

/** Whether each of `keys` (`table.column`) is NOT NULL; a column that does not exist is absent. */
export async function columnsNotNull(db: Database, keys: string[]): Promise<Map<string, boolean>> {
  if (keys.length === 0) return new Map();
  const { rows } = await sql<{ k: string; n: boolean }>`
    SELECT c.relname || '.' || a.attname AS k, a.attnotnull AS n
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace ns ON ns.oid = c.relnamespace
     WHERE ns.nspname = 'public' AND a.attnum > 0 AND NOT a.attisdropped
       AND c.relname || '.' || a.attname IN (${sql.join(keys)})`.execute(db);
  return new Map(rows.map((r) => [r.k, r.n]));
}

const FK_ACTIONS: Record<string, string> = {
  a: 'NO ACTION',
  r: 'RESTRICT',
  c: 'CASCADE',
  n: 'SET NULL',
  d: 'SET DEFAULT',
};

/**
 * The foreign key on each of `keys` (`table.column`) as the database enforces
 * it — not as `zvd_relations` describes it; a column without one is absent.
 * `ref` is the table it references; `validated` is false for a key added NOT
 * VALID whose rows were never checked.
 */
export async function foreignKeysOf(
  db: Database,
  keys: string[],
): Promise<
  Map<string, { name: string; ref: string; onDelete: string; onUpdate: string; validated: boolean }>
> {
  if (keys.length === 0) return new Map();
  const { rows } = await sql<{
    k: string;
    name: string;
    ref: string;
    d: string;
    u: string;
    v: boolean;
  }>`
    SELECT c.relname || '.' || a.attname AS k, con.conname AS name,
           con.confrelid::regclass::text AS ref,
           con.confdeltype::text AS d, con.confupdtype::text AS u, con.convalidated AS v
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace ns ON ns.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
     WHERE ns.nspname = 'public' AND con.contype = 'f' AND cardinality(con.conkey) = 1
       AND c.relname || '.' || a.attname IN (${sql.join(keys)})`.execute(db);
  return new Map(
    rows.map((r) => [
      r.k,
      {
        name: r.name,
        ref: r.ref,
        onDelete: FK_ACTIONS[r.d],
        onUpdate: FK_ACTIONS[r.u],
        validated: r.v,
      },
    ]),
  );
}

/** A foreign key `dynamicSetForeignKeyActions` re-created NOT VALID, and the one it replaced. */
export interface ForeignKeyChange {
  table: string;
  column: string;
  ref: string;
  name: string;
  /** Absent when the column had no key (drift). */
  previous?: { onDelete: string; onUpdate: string; validated: boolean };
}

const fkClause = (column: string, ref: string, onDelete: string, onUpdate: string) =>
  sql`FOREIGN KEY (${sql.id(column)}) REFERENCES ${sql.id(ref)}(id) ON DELETE ${sql.raw(onDelete)} ON UPDATE ${sql.raw(onUpdate)} NOT VALID`;

/**
 * Gives the foreign key on `table.column` these actions, in the caller's
 * transaction, so the key and the relation row written beside it change
 * together. PostgreSQL has no ALTER CONSTRAINT for referential actions: the key
 * is dropped and added back under its own name in one statement — there is no
 * moment without a key — `NOT VALID`, which is catalog only.
 *
 * The rows are the caller's to check, after commit: `validateForeignKeyChange`.
 * Checked inside this ALTER, every row was read under ACCESS EXCLUSIVE on the
 * table and its parent, no reads and no writes on either (DR-38). Returns
 * undefined when the key already is what is asked.
 */
export async function dynamicSetForeignKeyActions(
  db: Database,
  tableName: string,
  columnName: string,
  refTable: string,
  onDelete: string,
  onUpdate: string,
): Promise<ForeignKeyChange | undefined> {
  const od = onDelete.toUpperCase();
  const ou = onUpdate.toUpperCase();
  const allowed = ['CASCADE', 'SET NULL', 'RESTRICT', 'NO ACTION'];
  if (!allowed.includes(od) || !allowed.includes(ou)) {
    throw new Error(`Invalid on_delete/on_update value: ${od}/${ou}`);
  }
  const table = sanitizeIdentifier(tableName);
  const column = sanitizeIdentifier(columnName);
  const ref = sanitizeIdentifier(refTable);
  const k = `${tableName}.${columnName}`;
  const fk = (await foreignKeysOf(db, [k])).get(k);
  if (fk?.onDelete === od && fk.onUpdate === ou && fk.validated) return undefined;
  let name = fk?.name;
  await withLockTimeout(db, async (trx) => {
    const key = fkClause(column, ref, od, ou);
    if (fk) {
      await sql`ALTER TABLE ${sql.id(table)} DROP CONSTRAINT ${sql.id(fk.name)}, ADD CONSTRAINT ${sql.id(fk.name)} ${key}`.execute(
        trx,
      );
    } else {
      // A key the relation should have and does not (drift) is added.
      await sql`ALTER TABLE ${sql.id(table)} ADD ${key}`.execute(trx);
      name = (await foreignKeysOf(trx, [k])).get(k)?.name;
    }
  });
  if (!name) throw new Error(`no foreign key on ${k} after adding one`);
  return {
    table,
    column,
    ref,
    name,
    previous: fk && { onDelete: fk.onDelete, onUpdate: fk.onUpdate, validated: fk.validated },
  };
}

/**
 * Checks the rows against the key `dynamicSetForeignKeyActions` re-created, once
 * its transaction has committed. `VALIDATE CONSTRAINT` takes SHARE UPDATE
 * EXCLUSIVE on the table and ROW SHARE on its parent: readers and writers go on.
 * Its lock wait is not bounded, as a CONCURRENTLY build's is not — it queues
 * only DDL and vacuum — and it cannot wait on a holder the ALTER did not.
 *
 * Refused — a row the previous key never checked (it was NOT VALID, or there
 * was none), or the check cancelled — the change is undone: the previous key
 * back as it was (none, NOT VALID, or validated again) and `undo` run in the
 * same transaction for what was written beside it. Then the error is thrown.
 * A key is never left NOT VALID in silence: a failed undo throws saying so.
 *
 * The check runs with every firm's rows in reach. PostgreSQL reads the rows for
 * it as the calling role, and FORCE ROW LEVEL SECURITY binds the owner too: with
 * no tenant set, the check saw no row and marked valid a key that rows break
 * (DR-03; before it, it saw the default firm's rows only).
 */
export async function validateForeignKeyChange(
  db: Database,
  change: ForeignKeyChange,
  undo: (trx: Database) => Promise<unknown>,
): Promise<void> {
  const table = sql.id(change.table);
  const name = sql.id(change.name);
  const validate = () =>
    inEveryTenant(db, (h) => sql`ALTER TABLE ${table} VALIDATE CONSTRAINT ${name}`.execute(h));
  try {
    await validate();
    return;
  } catch (err) {
    const prev = change.previous;
    try {
      await withLockTimeout(db, async (trx) => {
        await sql`ALTER TABLE ${table} DROP CONSTRAINT ${name}`.execute(trx);
        if (prev) {
          const key = fkClause(change.column, change.ref, prev.onDelete, prev.onUpdate);
          await sql`ALTER TABLE ${table} ADD CONSTRAINT ${name} ${key}`.execute(trx);
        }
        await undo(trx);
      });
      // Valid before, so no row breaks it: only a cancel or a crash stops this.
      if (prev?.validated) await validate();
    } catch (undoErr) {
      throw new Error(
        `The foreign key "${change.name}" on ${change.table}.${change.column} was not validated ` +
          `(${(err as Error).message}) and restoring the previous one failed ` +
          `(${(undoErr as Error).message}): it is left NOT VALID. Repeat the change to validate it.`,
        { cause: err },
      );
    }
    throw err;
  }
}

/**
 * Run `fn` reading every firm's rows (`publishEveryTenant`), as the role it is,
 * in the caller's transaction — whose own reach is put back after — or a new one.
 */
async function inEveryTenant<T>(db: Database, fn: (h: Database) => Promise<T>): Promise<T> {
  if (!(db as unknown as { isTransaction?: boolean }).isTransaction) {
    return db.transaction().execute((trx) => inEveryTenant(trx, fn));
  }
  const { publishEveryTenant } = await import('../lib/tenancy/index.js');
  const was = await sql<{ v: string | null; t: string | null; s: string | null }>`
    SELECT current_setting('zveltio.visible_tenants', true) AS v,
           current_setting('zveltio.tree_tenants', true) AS t,
           current_setting('zveltio.share_tenants', true) AS s`.execute(db);
  await publishEveryTenant(db);
  const out = await fn(db);
  await sql`SELECT set_config('zveltio.visible_tenants', ${was.rows[0]?.v ?? ''}, true),
                   set_config('zveltio.tree_tenants', ${was.rows[0]?.t ?? ''}, true),
                   set_config('zveltio.share_tenants', ${was.rows[0]?.s ?? ''}, true)`.execute(db);
  return out;
}

/**
 * Run `fn` with its lock waits bounded, in the caller's transaction or a new one.
 *
 * The column guard and row-rule rebuilds lock a collection's table (SHARE ROW
 * EXCLUSIVE, ACCESS EXCLUSIVE) and the seal locks its view (ACCESS EXCLUSIVE). Unbounded, one long writer or reader of it held the
 * rebuild at the head of the lock queue, and every write or read of the
 * collection queued behind it. Only an unbounded wait is bounded: a caller's
 * own `lock_timeout` stands, and is the one it has after — `set_config(…, true)`
 * and the prior value back, not `SET LOCAL`, which would outlive the call and
 * change the caller's remaining statements. A failure aborts the transaction
 * (or rolls back the caller's savepoint), which takes the setting with it.
 */
export async function withLockWaitBound<T>(
  db: Database,
  fn: (h: Database) => Promise<T>,
): Promise<T> {
  if (!(db as unknown as { isTransaction?: boolean }).isTransaction) {
    return db.transaction().execute((trx) => withLockWaitBound(trx, fn));
  }
  const r = await sql<{ v: string }>`SELECT current_setting('lock_timeout') AS v`.execute(db);
  if (r.rows[0]?.v !== '0') return fn(db);
  await sql`SELECT set_config('lock_timeout', '2s', true)`.execute(db);
  const out = await fn(db);
  await sql`SELECT set_config('lock_timeout', '0', true)`.execute(db);
  return out;
}
