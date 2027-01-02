import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join, resolve, sep } from 'path';
import { checkedValues, fieldDefault, readDefault, type SrcDefault } from './adopt-defaults.js';
import { type Mapped, mapMssqlType, mapMysqlType, mapPgType, mapSqliteType } from './adopt-map.js';
import { engineFetch, engineUrlOf, errorOf } from '../lib/engine-session.js';
import { schemaApplyCommand, schemaPullCommand } from './schema.js';

/**
 * `zveltio adopt plan | schema` (ADR 0054 slice 3a): read a foreign catalog,
 * write schema-as-code files a person can correct, then apply them through the
 * existing `schema apply` flow. `plan` reads the catalog only.
 */

export const SECRET_COLUMN =
  /^(password|password_hash|passwd|encrypted_password|hashed_password|.*_password_hash)$/i;
const NAME = /^[a-z][a-z0-9_]*$/; // the engine's collection/field name rule

export interface SrcColumn {
  name: string;
  sourceType: string;
  /** PostgreSQL: the type under a domain. What a value is read as; `sourceType` is what a person reads. */
  baseType?: string;
  mapped: Mapped;
  nullable: boolean;
  generated: boolean;
  /** What the column holds when an insert leaves it out. */
  default?: SrcDefault | null;
}
export interface SrcFk {
  cols: string[];
  refTable: string;
  /** PostgreSQL, MySQL: the schema (database) of the referenced table (absent for SQLite). */
  refSchema?: string;
  refCols: string[];
  onDelete: string;
  onUpdate: string;
}
export interface SrcTable {
  name: string;
  columns: SrcColumn[];
  pk: string[];
  uniques: string[][];
  fks: SrcFk[];
  /** The table's CHECK rules, `name: definition`. */
  checks?: string[];
}
interface Manual {
  /** CHECK rules the plan does not carry, `table.name: definition`. */
  checks?: string[];
  policies: string[];
  triggers: string[];
  functions: string[];
  views: string[];
}
/** A users table of a known shape (PostgreSQL only): what `adopt users` reads (ADR 0054 slice 3b2). */
export interface UsersTable {
  kind: 'supabase' | 'directus';
  schema: string;
  table: string;
  /** The key map's `collection` for these users: `auth.users`, `directus_users`. */
  key: string;
  idCol: string;
  emailCol: string;
  hashCol: string;
  /** SQL expressions over the table's columns, null when the source has none. */
  nameExpr: string | null;
  verifiedExpr: string | null;
  /** True for a user the source bars from signing in (soft-deleted, banned, suspended): imported banned. */
  blockedExpr: string | null;
  /** When a blocked user's ban ends: the source's end of a ban that ends, else NULL (never). ADR 0066. */
  untilExpr: string | null;
  /** The table lives in the schema the plan reads, so it would otherwise be adopted as a collection. */
  local: boolean;
  /** Null when the table cannot be read with this login. */
  count: number | null;
}

/** A files table of a known shape (PostgreSQL only): what `adopt files` reads (ADR 0054 slice 3b3). */
export interface FilesTable {
  kind: 'supabase' | 'directus';
  schema: string;
  table: string;
  /** The key map's `collection` for these files: `storage.objects`, `directus_files`. */
  key: string;
  idCol: string;
  /** SQL expressions over the table's columns: the file's path under the bytes' root, its name, its owner (a users key). */
  pathExpr: string;
  nameExpr: string;
  ownerExpr: string | null;
  /** SQL for "anyone with the address may read it"; null when the source records no such thing. */
  publicExpr: string | null;
  /**
   * Where a file's folder is written: `path`, in `pathExpr` (Supabase: the bucket, then the name's
   * own parts), or a folders table its `folder` column points at (Directus).
   */
  folders: 'path' | 'directus_folders' | null;
  /** The table lives in the schema the plan reads, so it would otherwise be adopted as a collection. */
  local: boolean;
  /** Null when the table cannot be read with this login. */
  count: number | null;
}

export interface Introspection {
  kind: 'postgres' | 'mysql' | 'mssql' | 'sqlite';
  tables: SrcTable[];
  manual: Manual;
  users?: UsersTable | null;
  files?: FilesTable | null;
}

export interface PlanColumn {
  table: string;
  column: string;
  source_type: string;
  field_type: string | null;
  changes_type: boolean;
  accepted: boolean;
  note: string;
  /** Hand-written, for a table copied into an existing collection: the field the column fills. Absent: the one of its name. */
  field?: string;
}
export interface Plan {
  source: { kind: string; schema?: string };
  users?: { kind: string; table: string; count: number | null } | null;
  files?: { kind: string; table: string; count: number | null } | null;
  tables: {
    name: string;
    /**
     * The table's name, or null when none is written. Changed by hand to the name of
     * an existing collection, an extension's for example: the rows go there
     * (`copiedInto`).
     */
    collection: string | null;
    notes: string[];
    /** Hand-written: each row goes to the tenant its column holds, or to one tenant (id or slug). */
    tenant?: { column?: string; constant?: string };
  }[];
  columns: PlanColumn[];
  manual: Manual;
}

// ── Catalog readers ─────────────────────────────────────────────────────────

interface PgColRow {
  tbl: string;
  col: string;
  nullable: boolean;
  gen: boolean;
  dflt: string | null;
  udt: string;
  typtype: string;
  typ_oid: number;
  ft: string;
  base_udt: string | null;
  base_ft: string | null;
}
interface PgConRow {
  tbl: string;
  contype: string;
  cols: string[];
  ref_tbl: string;
  ref_schema: string | null;
  ref_cols: string[];
  del: string;
  upd: string;
}
interface CheckRow {
  tbl: string;
  name: string;
  def: string;
}
const addChecks = (tables: Map<string, SrcTable>, rows: CheckRow[]) => {
  for (const r of rows) {
    const t = tables.get(r.tbl);
    if (t) t.checks = [...(t.checks ?? []), `${r.name}: ${r.def}`];
  }
};
interface LiteRow {
  name: string;
  type: string;
  dflt_value: string | null;
  notnull: number;
  pk: number;
  hidden: number;
  unique: number;
  origin: string;
  seqno: number;
  id: number;
  table: string;
  from: string;
  to: string;
  on_delete: string;
  on_update: string;
}

/** The engine's relation actions (lib/data/relations.ts); SET DEFAULT has none. */
const ENGINE_ACTIONS = new Set(['CASCADE', 'SET NULL', 'RESTRICT', 'NO ACTION']);
/** Mirror of RESERVED_FIELD_NAMES in packages/engine/src/lib/data/ddl-manager.ts (the CLI cannot import the engine). */
const RESERVED_FIELD_NAMES = new Set([
  'id',
  'created_at',
  'updated_at',
  'created_by',
  'updated_by',
  'tenant_id',
  'search_vector',
  'search_text',
  'tableoid',
  'ctid',
  'xmin',
  'xmax',
  'cmin',
  'cmax',
]);

/** The two moments the engine writes by itself, and the field that keeps the source's. */
export const KEPT_AS: Record<string, string | undefined> = {
  created_at: 'source_created_at',
  updated_at: 'source_updated_at',
};
/** The words a column's note uses for what the collection does not have. */
const NOT_CARRIED = ' not carried';

const FK_ACTION: Record<string, string> = {
  a: 'NO ACTION',
  r: 'RESTRICT',
  c: 'CASCADE',
  n: 'SET NULL',
  d: 'SET DEFAULT',
};

/** Reads in one READ ONLY transaction: the source cannot be written even by mistake. */
export async function readPostgres(dsn: string, schema: string): Promise<Introspection> {
  const root = new Bun.SQL(dsn);
  try {
    return await root.begin('read only', (tx) => readPgCatalog(tx, schema));
  } finally {
    await root.close();
  }
}

async function readPgCatalog(sql: Bun.SQL, schema: string): Promise<Introspection> {
  {
    const cols = await sql`
      SELECT c.relname::text AS tbl, a.attname::text AS col, NOT a.attnotnull AS nullable,
             a.attgenerated <> '' AS gen,
             CASE WHEN a.attidentity <> '' THEN 'generated as identity'
                  ELSE pg_get_expr(d.adbin, d.adrelid) END AS dflt, t.typname::text AS udt, t.typtype::text AS typtype,
             t.oid::int AS typ_oid, format_type(a.atttypid, a.atttypmod) AS ft,
             bt.typname::text AS base_udt, format_type(dom.oid, dom.mod) AS base_ft
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        JOIN pg_type t ON t.oid = a.atttypid
        LEFT JOIN LATERAL (
          WITH RECURSIVE d(oid, mod, depth) AS (
            SELECT t.typbasetype, t.typtypmod, 1 WHERE t.typtype = 'd'
            UNION ALL
            SELECT x.typbasetype, CASE WHEN d.mod = -1 THEN x.typtypmod ELSE d.mod END, d.depth + 1
              FROM d JOIN pg_type x ON x.oid = d.oid WHERE x.typtype = 'd')
          SELECT d.oid, d.mod FROM d ORDER BY d.depth DESC LIMIT 1) dom ON true
        LEFT JOIN pg_type bt ON bt.oid = dom.oid
        LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE n.nspname = ${schema} AND c.relkind IN ('r', 'p')
       ORDER BY c.relname, a.attnum`;
    const checks = await sql`
      SELECT c.relname::text AS tbl, con.conname::text AS name, pg_get_constraintdef(con.oid) AS def
        FROM pg_constraint con
        JOIN pg_class c ON c.oid = con.conrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = ${schema} AND con.contype = 'c'
       ORDER BY 1, 2`;
    const enums = await sql`
      SELECT enumtypid::int AS oid, enumlabel::text AS label FROM pg_enum ORDER BY enumtypid, enumsortorder`;
    const enumValues = new Map<number, string[]>();
    for (const e of enums as unknown as { oid: number; label: string }[])
      enumValues.set(e.oid, [...(enumValues.get(e.oid) ?? []), e.label]);

    const cons = await sql`
      SELECT c.relname::text AS tbl, con.contype::text AS contype,
             (SELECT array_agg(a.attname::text ORDER BY k.ord)
                FROM unnest(con.conkey) WITH ORDINALITY k(num, ord)
                JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.num) AS cols,
             rc.relname::text AS ref_tbl, rn.nspname::text AS ref_schema,
             (SELECT array_agg(a.attname::text ORDER BY k.ord)
                FROM unnest(con.confkey) WITH ORDINALITY k(num, ord)
                JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.num) AS ref_cols,
             con.confdeltype::text AS del, con.confupdtype::text AS upd
        FROM pg_constraint con
        JOIN pg_class c ON c.oid = con.conrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_class rc ON rc.oid = con.confrelid
        LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace
       WHERE n.nspname = ${schema} AND con.contype IN ('p', 'u', 'f')`;

    const tables = new Map<string, SrcTable>();
    for (const r of cols as unknown as PgColRow[]) {
      const t: SrcTable = tables.get(r.tbl) ?? {
        name: r.tbl,
        columns: [],
        pk: [],
        uniques: [],
        fks: [],
      };
      tables.set(r.tbl, t);
      t.columns.push({
        name: r.col,
        sourceType: r.ft,
        ...(r.base_ft ? { baseType: r.base_ft } : {}),
        nullable: r.nullable,
        generated: r.gen,
        default: readDefault(r.dflt),
        mapped: mapPgType({
          udt: r.udt,
          formatType: r.ft,
          typtype: r.typtype,
          baseUdt: r.base_udt,
          baseFormatType: r.base_ft,
          enumValues: enumValues.get(r.typ_oid),
        }),
      });
    }
    addChecks(tables, checks as unknown as CheckRow[]);
    for (const k of cons as unknown as PgConRow[]) {
      const t = tables.get(k.tbl);
      if (!t) continue;
      if (k.contype === 'p') t.pk = k.cols as string[];
      else if (k.contype === 'u') t.uniques.push(k.cols);
      else {
        t.fks.push({
          cols: k.cols,
          refTable: k.ref_tbl,
          refSchema: k.ref_schema ?? undefined,
          refCols: k.ref_cols,
          onDelete: FK_ACTION[k.del] ?? 'NO ACTION',
          onUpdate: FK_ACTION[k.upd] ?? 'NO ACTION',
        });
      }
    }

    const names = async (q: Promise<{ n: string }[]>) => (await q).map((r) => r.n);
    const manual: Manual = {
      policies: await names(
        sql`SELECT tablename || '.' || policyname AS n FROM pg_policies WHERE schemaname = ${schema} ORDER BY 1`,
      ),
      triggers: await names(sql`
        SELECT c.relname || '.' || tg.tgname AS n FROM pg_trigger tg
          JOIN pg_class c ON c.oid = tg.tgrelid JOIN pg_namespace ns ON ns.oid = c.relnamespace
         WHERE NOT tg.tgisinternal AND ns.nspname = ${schema} ORDER BY 1`),
      functions: await names(sql`
        SELECT p.proname::text AS n FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
         WHERE ns.nspname = ${schema} AND p.prokind IN ('f', 'p')
           AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
         ORDER BY 1`),
      views: await names(sql`
        SELECT c.relname::text AS n FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
         WHERE ns.nspname = ${schema} AND c.relkind IN ('v', 'm') ORDER BY 1`),
    };
    return {
      kind: 'postgres',
      tables: [...tables.values()],
      manual,
      users: await detectUsers(sql, schema),
      files: await detectFiles(sql, schema),
    };
  }
}

/**
 * The two shapes of a users table with password hashes that `adopt users`
 * knows: Supabase `auth.users` and Directus `directus_users` (in the schema
 * being read). `optional` columns only widen the expressions.
 */
const USER_SHAPES = [
  {
    kind: 'supabase' as const,
    schema: 'auth',
    table: 'users',
    key: 'auth.users',
    need: ['id', 'email', 'encrypted_password'],
    emailCol: 'email',
    hashCol: 'encrypted_password',
    name: (has: Set<string>) =>
      has.has('raw_user_meta_data')
        ? `coalesce(raw_user_meta_data->>'full_name', raw_user_meta_data->>'name')`
        : null,
    verified: (has: Set<string>) =>
      has.has('email_confirmed_at') ? 'email_confirmed_at IS NOT NULL' : null,
    blocked: (has: Set<string>) =>
      [
        has.has('deleted_at') && 'deleted_at IS NOT NULL',
        has.has('banned_until') && 'banned_until > now()',
      ]
        .filter(Boolean)
        .join(' OR ') || null,
    // A deleted user stays barred for good, whatever `banned_until` says.
    until: (has: Set<string>) =>
      has.has('banned_until')
        ? `CASE WHEN banned_until > now()${has.has('deleted_at') ? ' AND deleted_at IS NULL' : ''} THEN banned_until END`
        : null,
  },
  {
    kind: 'directus' as const,
    schema: null,
    table: 'directus_users',
    key: 'directus_users',
    need: ['id', 'email', 'password'],
    emailCol: 'email',
    hashCol: 'password',
    name: (has: Set<string>) =>
      has.has('first_name') && has.has('last_name')
        ? `nullif(trim(concat_ws(' ', first_name, last_name)), '')`
        : null,
    verified: () => null,
    // Directus signs in `active` users only (suspended, archived, invited and draft cannot).
    blocked: (has: Set<string>) => (has.has('status') ? `status IS DISTINCT FROM 'active'` : null),
    // A Directus suspension has no end.
    until: () => null,
  },
];

async function detectUsers(sql: Bun.SQL, schema: string): Promise<UsersTable | null> {
  const rows = (await sql`
    SELECT n.nspname::text AS s, c.relname::text AS t, has_table_privilege(c.oid, 'SELECT') AS can_read,
           array_agg(a.attname::text) AS cols
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     WHERE c.relkind IN ('r', 'p')
       AND ((n.nspname = 'auth' AND c.relname = 'users')
         OR (n.nspname = ${schema} AND c.relname = 'directus_users'))
     GROUP BY c.oid, n.nspname, c.relname`) as unknown as {
    s: string;
    t: string;
    can_read: boolean;
    cols: string[];
  }[];
  for (const shape of USER_SHAPES) {
    const r = rows.find((x) => x.t === shape.table && x.s === (shape.schema ?? schema));
    if (!r || !shape.need.every((c) => r.cols.includes(c))) continue;
    const has = new Set(r.cols);
    const count = r.can_read
      ? Number(
          (
            (await sql.unsafe(`SELECT count(*)::text AS n FROM ${qi(r.s)}.${qi(r.t)}`)) as {
              n: string;
            }[]
          )[0]!.n,
        )
      : null;
    return {
      kind: shape.kind,
      schema: r.s,
      table: r.t,
      key: shape.key,
      idCol: 'id',
      emailCol: shape.emailCol,
      hashCol: shape.hashCol,
      nameExpr: shape.name(has),
      verifiedExpr: shape.verified(has),
      blockedExpr: shape.blocked(has),
      untilExpr: shape.until(has),
      local: r.s === schema,
      count,
    };
  }
  return null;
}

/** Supabase `storage.objects` and Directus `directus_files` (in the schema being read); the optional columns only widen the expressions. */
const FILE_SHAPES = [
  {
    kind: 'supabase' as const,
    schema: 'storage',
    table: 'objects',
    key: 'storage.objects',
    need: ['id', 'bucket_id', 'name'],
    path: () => `"bucket_id"::text || '/' || "name"::text`,
    name: () => `regexp_replace("name"::text, '^.*/', '')`,
    owner: (has: Set<string>) =>
      has.has('owner_id') && has.has('owner')
        ? `coalesce("owner_id"::text, "owner"::text)`
        : has.has('owner_id')
          ? `"owner_id"::text`
          : has.has('owner')
            ? `"owner"::text`
            : null,
  },
  {
    kind: 'directus' as const,
    schema: null,
    table: 'directus_files',
    key: 'directus_files',
    need: ['id', 'filename_disk'],
    path: () => `"filename_disk"::text`,
    name: (has: Set<string>) =>
      has.has('filename_download')
        ? `coalesce(nullif("filename_download"::text, ''), "filename_disk"::text)`
        : `"filename_disk"::text`,
    owner: (has: Set<string>) => (has.has('uploaded_by') ? `"uploaded_by"::text` : null),
  },
];

async function detectFiles(sql: Bun.SQL, schema: string): Promise<FilesTable | null> {
  const rows = (await sql`
    SELECT n.nspname::text AS s, c.relname::text AS t, has_table_privilege(c.oid, 'SELECT') AS can_read,
           array_agg(a.attname::text) AS cols
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     WHERE c.relkind IN ('r', 'p')
       AND ((n.nspname = 'storage' AND c.relname = 'objects')
         OR (n.nspname = ${schema} AND c.relname = 'directus_files'))
     GROUP BY c.oid, n.nspname, c.relname`) as unknown as {
    s: string;
    t: string;
    can_read: boolean;
    cols: string[];
  }[];
  /** Whether the table beside the files one can be read, with these columns. */
  const beside = async (table: string, cols: string[]) => {
    const [r] = (await sql`
      SELECT count(*)::int AS n FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = ${table === 'buckets' ? 'storage' : schema} AND c.relname = ${table}
         AND a.attnum > 0 AND NOT a.attisdropped AND a.attname = ANY(${sql.array(cols, 'TEXT')})
         AND has_table_privilege(c.oid, 'SELECT')`) as unknown as { n: number }[];
    return r!.n === cols.length;
  };
  for (const shape of FILE_SHAPES) {
    const r = rows.find((x) => x.t === shape.table && x.s === (shape.schema ?? schema));
    if (!r || !shape.need.every((c) => r.cols.includes(c))) continue;
    const has = new Set(r.cols);
    const count = r.can_read
      ? Number(
          (
            (await sql.unsafe(`SELECT count(*)::text AS n FROM ${qi(r.s)}.${qi(r.t)}`)) as {
              n: string;
            }[]
          )[0]!.n,
        )
      : null;
    return {
      kind: shape.kind,
      schema: r.s,
      table: r.t,
      key: shape.key,
      idCol: 'id',
      pathExpr: shape.path(),
      nameExpr: shape.name(has),
      ownerExpr: shape.owner(has),
      publicExpr:
        shape.kind === 'supabase' && (await beside('buckets', ['id', 'public']))
          ? `coalesce((SELECT b."public" FROM "storage"."buckets" b WHERE b."id" = "bucket_id"), false)`
          : null,
      folders:
        shape.kind === 'supabase'
          ? 'path'
          : has.has('folder') && (await beside('directus_folders', ['id', 'name', 'parent']))
            ? 'directus_folders'
            : null,
      local: r.s === schema,
      count,
    };
  }
  return null;
}

const qi = (id: string) => `"${id.replace(/"/g, '""')}"`;

/** The single-column foreign key of `t` that points at the users table's id, per column. */
export function userFks(t: SrcTable, users: UsersTable | null | undefined): Map<string, SrcFk> {
  const m = new Map<string, SrcFk>();
  if (!users) return m;
  for (const fk of t.fks)
    if (
      fk.cols.length === 1 &&
      fk.refTable === users.table &&
      (fk.refSchema ?? users.schema) === users.schema &&
      (fk.refCols[0] ?? users.idCol) === users.idCol &&
      !(users.local && t.name === users.table)
    )
      m.set(fk.cols[0], fk);
  return m;
}

/** As `userFks`, for the files table. */
export function fileFks(t: SrcTable, files: FilesTable | null | undefined): Map<string, SrcFk> {
  const m = new Map<string, SrcFk>();
  if (!files) return m;
  for (const fk of t.fks)
    if (
      fk.cols.length === 1 &&
      fk.refTable === files.table &&
      (fk.refSchema ?? files.schema) === files.schema &&
      (fk.refCols[0] ?? files.idCol) === files.idCol &&
      !(files.local && t.name === files.table)
    )
      m.set(fk.cols[0], fk);
  return m;
}

/** What a `--source` names: `postgres://`, `mysql://` / `mariadb://`, `mssql://` / `sqlserver://`, else a SQLite file (`sqlite:<path>` or a path). */
export const sourceKind = (source: string): 'postgres' | 'mysql' | 'mssql' | 'sqlite' =>
  /^postgres(ql)?:\/\//i.test(source)
    ? 'postgres'
    : /^(mysql|mariadb):\/\//i.test(source)
      ? 'mysql'
      : /^(mssql|sqlserver):\/\//i.test(source)
        ? 'mssql'
        : 'sqlite';

/** The name a source kind goes by in a message. */
export const kindName = (k: string) =>
  ({ postgres: 'PostgreSQL', mysql: 'MySQL', mssql: 'SQL Server', sqlite: 'SQLite' })[k] ?? k;

/** The schema a command reads: MySQL's is the database in the URL, SQL Server's `--schema` (default `dbo`). */
export function sourceSchema(kind: Introspection['kind'], source: string, opt?: string): string {
  if (kind === 'mysql') return safeMysqlDb(source);
  if (kind === 'mssql') {
    safeMssqlDb(source);
    return opt || 'dbo';
  }
  return opt || 'public';
}

/** `mysqlDatabase` for a command: a bad URL ends the command with its message, never with the DSN. */
export function safeMysqlDb(dsn: string): string {
  try {
    return mysqlDatabase(dsn);
  } catch (e) {
    console.error(
      e instanceof Error && /must name the database/.test(e.message)
        ? e.message
        : 'the MySQL source is not a valid URL',
    );
    process.exit(1);
  }
}

/** The database a MySQL DSN names (`mysql://user@host/db`): the schema read. */
export function mysqlDatabase(dsn: string): string {
  const db = decodeURIComponent(new URL(dsn).pathname.replace(/^\//, ''));
  if (!db)
    throw new Error('the MySQL source URL must name the database: mysql://user@host/<database>');
  return db;
}

interface MyColRow {
  tbl: string;
  col: string;
  nullable: string;
  data_type: string;
  column_type: string;
  gen: string | null;
  srid: number | string | null;
  dflt: string | null;
  extra: string;
}
interface MyIdxRow {
  tbl: string;
  idx: string;
  col: string | null;
  sub: number | null;
}
interface MyFkRow {
  tbl: string;
  name: string;
  col: string;
  ref_schema: string;
  ref_tbl: string;
  ref_col: string;
  del: string;
  upd: string;
}

/**
 * A MySQL connection. Bun ignores `?allowPublicKeyRetrieval=true` in the URL (it is an option),
 * and MySQL 8 needs it over a connection without TLS: read it from the URL here.
 */
export function openMysql(dsn: string): Bun.SQL {
  const u = new URL(dsn);
  if (u.searchParams.get('allowPublicKeyRetrieval') !== 'true') return new Bun.SQL(dsn);
  u.searchParams.delete('allowPublicKeyRetrieval');
  return new Bun.SQL({
    url: u.toString(),
    adapter: 'mysql',
    allowPublicKeyRetrieval: true,
  } as never);
}

/** Every MySQL read session: characters as utf8mb4 (a CAST ... AS CHAR must not degrade them) and TIMESTAMP shown in UTC. */
export async function mysqlSession(tx: Bun.SQL): Promise<void> {
  await tx.unsafe('SET NAMES utf8mb4');
  await tx.unsafe("SET time_zone = '+00:00'");
}

/** MariaDB has no ST_Latitude and keeps a column's SRID in GEOMETRY_COLUMNS. */
export async function isMariaDb(tx: Bun.SQL): Promise<boolean> {
  return /mariadb/i.test(
    String(((await tx.unsafe('SELECT VERSION() AS v')) as { v: string }[])[0].v),
  );
}

/**
 * MariaDB writes a default as SQL (`'a'`, `current_timestamp()`); MySQL writes a
 * constant bare (`a`) and marks an expression in EXTRA, `CURRENT_TIMESTAMP`
 * before 8.0 by its name alone.
 */
export function mysqlDefault(
  r: { dflt: string | null; extra: string; data_type: string },
  maria: boolean,
): SrcDefault | null {
  if (/auto_increment/i.test(r.extra)) return { expr: 'auto_increment' };
  if (r.dflt === null || maria) return readDefault(r.dflt);
  if (/DEFAULT_GENERATED/i.test(r.extra)) return { expr: r.dflt };
  if (/^(datetime|timestamp)$/.test(r.data_type) && /^current_timestamp/i.test(r.dflt))
    return { expr: r.dflt };
  return /^b'/.test(r.dflt) ? readDefault(r.dflt) : { value: r.dflt };
}

/** MySQL and MariaDB: `information_schema` of the database in the DSN, in one READ ONLY transaction. */
export async function readMysql(dsn: string): Promise<Introspection> {
  const db = mysqlDatabase(dsn);
  const root = openMysql(dsn);
  try {
    return await root.begin('read only', async (tx) => {
      await mysqlSession(tx);
      const maria = await isMariaDb(tx);
      const rows = <T>(q: string) => tx.unsafe(q, [db]) as unknown as Promise<T[]>;
      const cols = await rows<MyColRow>(
        `SELECT c.TABLE_NAME AS tbl, c.COLUMN_NAME AS col, c.IS_NULLABLE AS nullable, LOWER(c.DATA_TYPE) AS data_type,
                c.COLUMN_TYPE AS column_type, c.GENERATION_EXPRESSION AS gen, c.COLUMN_DEFAULT AS dflt, c.EXTRA AS extra,
                ${maria ? 'g.SRID' : 'c.SRS_ID'} AS srid
           FROM information_schema.COLUMNS c
           JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
           ${maria ? 'LEFT JOIN information_schema.GEOMETRY_COLUMNS g ON g.G_TABLE_SCHEMA = c.TABLE_SCHEMA AND g.G_TABLE_NAME = c.TABLE_NAME AND g.G_GEOMETRY_COLUMN = c.COLUMN_NAME' : ''}
          WHERE c.TABLE_SCHEMA = ? AND t.TABLE_TYPE = 'BASE TABLE'
          ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`,
      );
      const idx = await rows<MyIdxRow>(
        `SELECT TABLE_NAME AS tbl, INDEX_NAME AS idx, COLUMN_NAME AS col, SUB_PART AS sub
           FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = ? AND NON_UNIQUE = 0
          ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
      );
      const fks = await rows<MyFkRow>(
        `SELECT k.TABLE_NAME AS tbl, k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col,
                k.REFERENCED_TABLE_SCHEMA AS ref_schema, k.REFERENCED_TABLE_NAME AS ref_tbl,
                k.REFERENCED_COLUMN_NAME AS ref_col, r.DELETE_RULE AS del, r.UPDATE_RULE AS upd
           FROM information_schema.KEY_COLUMN_USAGE k
           JOIN information_schema.REFERENTIAL_CONSTRAINTS r
             ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME
          WHERE k.TABLE_SCHEMA = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
          ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
      );
      const tables = new Map<string, SrcTable>();
      for (const r of cols) {
        const t = tables.get(r.tbl) ?? { name: r.tbl, columns: [], pk: [], uniques: [], fks: [] };
        tables.set(r.tbl, t);
        // A point's SRID travels in its source type (`point srid 4326`): the reader and the map both read it there.
        const columnType =
          r.data_type === 'point' && Number(r.srid ?? 0) !== 0
            ? `point srid ${Number(r.srid)}`
            : r.column_type;
        t.columns.push({
          name: r.col,
          sourceType: columnType,
          nullable: r.nullable === 'YES',
          generated: Boolean(r.gen),
          default: mysqlDefault(r, maria),
          mapped: mapMysqlType({ dataType: r.data_type, columnType }),
        });
      }
      // A unique index over a prefix or an expression does not make the column unique: left out.
      const byIdx = new Map<string, MyIdxRow[]>();
      for (const r of idx)
        byIdx.set(`${r.tbl}\0${r.idx}`, [...(byIdx.get(`${r.tbl}\0${r.idx}`) ?? []), r]);
      for (const parts of byIdx.values()) {
        const t = tables.get(parts[0].tbl);
        if (!t || parts.some((p) => p.col === null || p.sub !== null)) continue;
        const cs = parts.map((p) => p.col as string);
        if (parts[0].idx === 'PRIMARY') t.pk = cs;
        else t.uniques.push(cs);
      }
      const byFk = new Map<string, SrcFk>();
      for (const r of fks) {
        const t = tables.get(r.tbl);
        if (!t) continue;
        const key = `${r.tbl}\0${r.name}`;
        const fk = byFk.get(key) ?? {
          cols: [],
          refTable: r.ref_tbl,
          refSchema: r.ref_schema,
          refCols: [],
          onDelete: r.del,
          onUpdate: r.upd,
        };
        if (!byFk.has(key)) t.fks.push(fk);
        byFk.set(key, fk);
        fk.cols.push(r.col);
        fk.refCols.push(r.ref_col);
      }
      // MySQL before 8.0.16 has no CHECK rules, and no such view.
      const checks = await rows<CheckRow>(
        `SELECT t.TABLE_NAME AS tbl, c.CONSTRAINT_NAME AS name, c.CHECK_CLAUSE AS def
           FROM information_schema.CHECK_CONSTRAINTS c
           JOIN information_schema.TABLE_CONSTRAINTS t
             ON t.CONSTRAINT_SCHEMA = c.CONSTRAINT_SCHEMA AND t.CONSTRAINT_NAME = c.CONSTRAINT_NAME
            ${maria ? 'AND t.TABLE_NAME = c.TABLE_NAME' : ''}
          WHERE c.CONSTRAINT_SCHEMA = ? AND t.CONSTRAINT_TYPE = 'CHECK' ORDER BY 1, 2`,
      ).catch(() => []);
      // MariaDB's JSON is text with this rule of its own.
      addChecks(
        tables,
        checks.filter((k) => !(maria && /^json_valid\(`[^`]+`\)$/i.test(k.def))),
      );
      const names = async (q: string) => (await rows<{ n: string }>(q)).map((r) => r.n);
      return {
        kind: 'mysql' as const,
        tables: [...tables.values()],
        manual: {
          policies: [],
          triggers: await names(
            'SELECT CONCAT(EVENT_OBJECT_TABLE, ".", TRIGGER_NAME) AS n FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY 1',
          ),
          functions: await names(
            'SELECT ROUTINE_NAME AS n FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY 1',
          ),
          views: await names(
            'SELECT TABLE_NAME AS n FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ? ORDER BY 1',
          ),
        },
      };
    });
  } finally {
    await root.close();
  }
}

// ── SQL Server ──────────────────────────────────────────────────────────────

/** What a `mssql://user:pw@host:port/<database>?encrypt=…&trustServerCertificate=…` URL says. */
export interface MssqlTarget {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  encrypt: boolean;
  trustServerCertificate: boolean;
  /** Milliseconds a statement may take before it fails (`?requestTimeout=`, default 10 minutes). */
  requestTimeout: number;
}

/** Parse a SQL Server DSN. Messages never carry the DSN (it holds the password). */
export function parseMssqlUrl(dsn: string): MssqlTarget {
  let u: URL;
  try {
    u = new URL(dsn);
  } catch {
    throw new Error('the SQL Server source is not a valid URL');
  }
  const database = decodeURIComponent(u.pathname.replace(/^\//, ''));
  if (!database)
    throw new Error(
      'the SQL Server source URL must name the database: mssql://user@host/<database>',
    );
  const flag = (name: string, dflt: boolean) => {
    const v = u.searchParams.get(name);
    if (v === null) return dflt;
    if (v === 'true' || v === 'false') return v === 'true';
    throw new Error(`the SQL Server source URL: ${name} must be true or false`);
  };
  const rt = u.searchParams.get('requestTimeout');
  const timeout = rt === null ? 600_000 : Number(rt);
  if (!Number.isInteger(timeout) || timeout < 1)
    throw new Error('the SQL Server source URL: requestTimeout must be a number of milliseconds');
  return {
    host: u.hostname.replace(/^\[|\]$/g, ''),
    port: u.port ? Number(u.port) : 1433,
    database,
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    // Encrypted by default (as the driver); a self-signed server needs trustServerCertificate=true.
    encrypt: flag('encrypt', true),
    trustServerCertificate: flag('trustServerCertificate', false),
    requestTimeout: timeout,
  };
}

/** `parseMssqlUrl` for a command: a bad URL ends the command with its message, never with the DSN. */
export function safeMssqlDb(dsn: string): string {
  try {
    return parseMssqlUrl(dsn).database;
  } catch (e) {
    console.error(e instanceof Error ? e.message : 'the SQL Server source is not a valid URL');
    process.exit(1);
  }
}

/** One SQL Server connection: statements run one at a time, parameters are text (`@p0`, `@p1`, …). */
export interface Mssql {
  query<T = Record<string, string | null>>(sql: string, params?: string[]): Promise<T[]>;
  close(): Promise<void>;
}

/**
 * Open SQL Server through `tedious` (pure JS TDS; loaded here so no other command pays for it).
 * The login only ever runs SELECTs; SQL Server has no read-only transaction, so the connection
 * says `ApplicationIntent=ReadOnly` and nothing else.
 */
export async function openMssql(dsn: string): Promise<Mssql> {
  const t = parseMssqlUrl(dsn);
  const { Connection, Request, TYPES } = await import('tedious');
  const conn = new Connection({
    server: t.host,
    authentication: { type: 'default', options: { userName: t.user, password: t.password } },
    options: {
      port: t.port,
      database: t.database,
      encrypt: t.encrypt,
      trustServerCertificate: t.trustServerCertificate,
      readOnlyIntent: true,
      appName: 'zveltio-adopt',
      // Every value is selected as text: nothing for the driver to convert.
      useUTC: true,
      rowCollectionOnRequestCompletion: false,
      connectTimeout: 15000,
      requestTimeout: t.requestTimeout,
    },
  });
  // 'end' is emitted once: record it here, so a close after a dropped connection returns at once.
  let ended = false;
  conn.on('end', () => {
    ended = true;
  });
  await new Promise<void>((resolve, reject) => {
    conn.on('error', reject);
    conn.connect((err) => (err ? reject(err) : resolve()));
  });
  let tail: Promise<unknown> = Promise.resolve();
  const exec = <T>(sql: string, params: string[]) =>
    new Promise<T[]>((resolve, reject) => {
      if (ended) return reject(Object.assign(new Error('connection lost'), { code: 'ECONNLOST' }));
      const rows: T[] = [];
      const req = new Request(sql, (err) => (err ? reject(err) : resolve(rows)));
      params.forEach((v, i) => req.addParameter(`p${i}`, TYPES.NVarChar, v));
      req.on('row', (cols: { metadata: { colName: string }; value: unknown }[]) => {
        const r: Record<string, unknown> = {};
        for (const c of cols) r[c.metadata.colName] = c.value;
        rows.push(r as T);
      });
      conn.execSql(req);
    });
  return {
    query<T>(sql: string, params: string[] = []) {
      const run = tail.then(
        () => exec<T>(sql, params),
        () => exec<T>(sql, params),
      );
      tail = run;
      return run;
    },
    close: () =>
      new Promise<void>((resolve) => {
        if (ended) return resolve();
        conn.on('end', () => resolve());
        conn.close();
      }),
  };
}

/** Lines a SQL Server source adds to a report: a clear-text connection, and no point-in-time copy. */
export function mssqlNotes(dsn: string, run: boolean): string[] {
  const t = parseMssqlUrl(dsn);
  return [
    ...(t.encrypt
      ? []
      : ['warning: encrypt=false: the password and the rows cross the network in clear text.']),
    ...(run
      ? [
          'A SQL Server copy is not point-in-time (no snapshot across pages): rows written during the run may be missed or seen twice; the next `adopt sync` reconciles them.',
        ]
      : []),
  ];
}

interface MsColRow {
  tbl: string;
  col: string;
  nullable: number | boolean;
  data_type: string;
  max_len: number;
  prec: number;
  scale: number;
  computed: number | boolean;
  dflt: string | null;
}
interface MsIdxRow {
  tbl: string;
  idx: string;
  col: string;
  pk: number | boolean;
}
interface MsFkRow {
  tbl: string;
  name: string;
  col: string;
  ref_schema: string;
  ref_tbl: string;
  ref_col: string;
  del: string;
  upd: string;
}

/** The type as written (`nvarchar(max)`, `decimal(10,2)`, `datetime2(7)`), from the catalog's numbers. */
export function mssqlColumnType(r: Pick<MsColRow, 'data_type' | 'max_len' | 'prec' | 'scale'>) {
  const t = r.data_type.toLowerCase();
  if (/^(char|varchar|binary|varbinary)$/.test(t))
    return `${t}(${r.max_len < 0 ? 'max' : r.max_len})`;
  if (/^(nchar|nvarchar)$/.test(t)) return `${t}(${r.max_len < 0 ? 'max' : r.max_len / 2})`;
  if (/^(decimal|numeric)$/.test(t)) return `${t}(${r.prec},${r.scale})`;
  if (/^(time|datetime2|datetimeoffset)$/.test(t)) return `${t}(${r.scale})`;
  return t;
}

/** SQL Server: the catalog of `schema` in the database the DSN names. */
export async function readMssql(dsn: string, schema: string): Promise<Introspection> {
  const conn = await openMssql(dsn);
  try {
    const rows = <T>(q: string) => conn.query<T>(q, [schema]);
    // An alias type resolves to its base type; a CLR type (geography, hierarchyid) keeps its own name.
    const cols = await rows<MsColRow>(
      `SELECT t.name AS tbl, c.name AS col, c.is_nullable AS nullable, ISNULL(bt.name, ty.name) AS data_type,
              c.max_length AS max_len, c.precision AS prec, c.scale AS scale, c.is_computed AS computed,
              CASE WHEN c.is_identity = 1 THEN 'identity' ELSE OBJECT_DEFINITION(c.default_object_id) END AS dflt
         FROM sys.columns c
         JOIN sys.tables t ON t.object_id = c.object_id
         JOIN sys.types ty ON ty.user_type_id = c.user_type_id
         LEFT JOIN sys.types bt ON bt.user_type_id = ty.system_type_id AND ty.is_user_defined = 1 AND ty.is_assembly_type = 0
        WHERE t.schema_id = SCHEMA_ID(@p0) AND t.is_ms_shipped = 0
        ORDER BY t.name, c.column_id`,
    );
    const idx = await rows<MsIdxRow>(
      `SELECT t.name AS tbl, i.name AS idx, c.name AS col, i.is_primary_key AS pk
         FROM sys.indexes i
         JOIN sys.tables t ON t.object_id = i.object_id
         JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0 AND ic.key_ordinal > 0
         JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
        WHERE t.schema_id = SCHEMA_ID(@p0) AND t.is_ms_shipped = 0 AND i.is_unique = 1 AND i.has_filter = 0 AND i.is_disabled = 0
        ORDER BY t.name, i.index_id, ic.key_ordinal`,
    );
    const fks = await rows<MsFkRow>(
      `SELECT t.name AS tbl, f.name AS name, c.name AS col, SCHEMA_NAME(rt.schema_id) AS ref_schema, rt.name AS ref_tbl,
              rc.name AS ref_col, f.delete_referential_action_desc AS del, f.update_referential_action_desc AS upd
         FROM sys.foreign_keys f
         JOIN sys.tables t ON t.object_id = f.parent_object_id
         JOIN sys.tables rt ON rt.object_id = f.referenced_object_id
         JOIN sys.foreign_key_columns fc ON fc.constraint_object_id = f.object_id
         JOIN sys.columns c ON c.object_id = fc.parent_object_id AND c.column_id = fc.parent_column_id
         JOIN sys.columns rc ON rc.object_id = fc.referenced_object_id AND rc.column_id = fc.referenced_column_id
        WHERE t.schema_id = SCHEMA_ID(@p0)
        ORDER BY t.name, f.name, fc.constraint_column_id`,
    );
    const tables = new Map<string, SrcTable>();
    for (const r of cols) {
      const t = tables.get(r.tbl) ?? { name: r.tbl, columns: [], pk: [], uniques: [], fks: [] };
      tables.set(r.tbl, t);
      const columnType = mssqlColumnType(r);
      t.columns.push({
        name: r.col,
        sourceType: columnType,
        nullable: Boolean(r.nullable),
        // A computed column and a rowversion are the server's to fill: not copied.
        generated: Boolean(r.computed) || /^(timestamp|rowversion)$/i.test(r.data_type),
        default: readDefault(r.dflt),
        mapped: mapMssqlType({ dataType: r.data_type, columnType }),
      });
    }
    const byIdx = new Map<string, MsIdxRow[]>();
    for (const r of idx)
      byIdx.set(`${r.tbl}\0${r.idx}`, [...(byIdx.get(`${r.tbl}\0${r.idx}`) ?? []), r]);
    for (const parts of byIdx.values()) {
      const t = tables.get(parts[0].tbl);
      if (!t) continue;
      const cs = parts.map((p) => p.col);
      if (parts[0].pk) t.pk = cs;
      else t.uniques.push(cs);
    }
    const byFk = new Map<string, SrcFk>();
    for (const r of fks) {
      const t = tables.get(r.tbl);
      if (!t) continue;
      const key = `${r.tbl}\0${r.name}`;
      const fk = byFk.get(key) ?? {
        cols: [],
        refTable: r.ref_tbl,
        refSchema: r.ref_schema,
        refCols: [],
        onDelete: r.del.replace(/_/g, ' '),
        onUpdate: r.upd.replace(/_/g, ' '),
      };
      if (!byFk.has(key)) t.fks.push(fk);
      byFk.set(key, fk);
      fk.cols.push(r.col);
      fk.refCols.push(r.ref_col);
    }
    const checks = await rows<CheckRow>(
      `SELECT t.name AS tbl, k.name AS name, k.definition AS def
         FROM sys.check_constraints k JOIN sys.tables t ON t.object_id = k.parent_object_id
        WHERE t.schema_id = SCHEMA_ID(@p0) ORDER BY 1, 2`,
    );
    addChecks(tables, checks);
    const names = async (q: string) => (await rows<{ n: string }>(q)).map((r) => r.n);
    return {
      kind: 'mssql' as const,
      tables: [...tables.values()],
      manual: {
        policies: [],
        triggers: await names(
          `SELECT CONCAT(p.name, '.', tr.name) AS n FROM sys.triggers tr JOIN sys.objects p ON p.object_id = tr.parent_id
            WHERE p.schema_id = SCHEMA_ID(@p0) ORDER BY 1`,
        ),
        functions: await names(
          `SELECT name AS n FROM sys.objects WHERE schema_id = SCHEMA_ID(@p0) AND is_ms_shipped = 0
              AND type IN ('FN', 'IF', 'TF', 'P', 'FS', 'FT', 'PC') ORDER BY 1`,
        ),
        views: await names(
          'SELECT name AS n FROM sys.views WHERE schema_id = SCHEMA_ID(@p0) AND is_ms_shipped = 0 ORDER BY 1',
        ),
      },
    };
  } finally {
    await conn.close();
  }
}

export function readSqlite(path: string): Introspection {
  if (!existsSync(path)) throw new Error(`SQLite file not found: ${path}`);
  const db = new Database(path, { readonly: true });
  try {
    const rows = (q: string) => db.query(q).all() as unknown as LiteRow[];
    const q = (id: string) => `"${id.replace(/"/g, '""')}"`;
    const tables: SrcTable[] = [];
    for (const { name } of rows(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )) {
      const t: SrcTable = { name, columns: [], pk: [], uniques: [], fks: [] };
      const pkCols: { n: string; seq: number }[] = [];
      for (const c of rows(`PRAGMA table_xinfo(${q(name)})`)) {
        if (c.hidden === 1) continue; // virtual-table internals
        t.columns.push({
          name: c.name,
          sourceType: c.type || '(none)',
          nullable: !c.notnull && !c.pk,
          generated: c.hidden === 2 || c.hidden === 3,
          default: readDefault(c.dflt_value),
          mapped: mapSqliteType(c.type ?? ''),
        });
        if (c.pk) pkCols.push({ n: c.name, seq: c.pk });
      }
      t.pk = pkCols.sort((a, b) => a.seq - b.seq).map((c) => c.n);
      for (const ix of rows(`PRAGMA index_list(${q(name)})`)) {
        if (!ix.unique || ix.origin === 'pk') continue;
        t.uniques.push(
          rows(`PRAGMA index_info(${q(ix.name)})`)
            .sort((a, b) => a.seqno - b.seqno)
            .map((c) => c.name),
        );
      }
      const fks = new Map<number, SrcFk>();
      for (const f of rows(`PRAGMA foreign_key_list(${q(name)})`)) {
        const fk: SrcFk = fks.get(f.id) ?? {
          cols: [],
          refTable: f.table,
          refCols: [],
          onDelete: f.on_delete,
          onUpdate: f.on_update,
        };
        fk.cols.push(f.from);
        fk.refCols.push(f.to);
        fks.set(f.id, fk);
      }
      t.fks = [...fks.values()];
      // SQLite keeps a CHECK only in the table's text: said, not read.
      const [def] = db
        .query('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?')
        .all('table', name) as { sql: string }[];
      if (/\bCHECK\s*\(/i.test(def?.sql ?? '')) t.checks = ['CHECK rules in its CREATE TABLE'];
      tables.push(t);
    }
    const names = (type: string) =>
      rows(
        `SELECT name FROM sqlite_master WHERE type = '${type}' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
      ).map((r) => r.name);
    return {
      kind: 'sqlite',
      tables,
      manual: { policies: [], triggers: names('trigger'), functions: [], views: names('view') },
    };
  } finally {
    db.close();
  }
}

// ── Plan: collection files + plan.json ──────────────────────────────────────

/** Pure: the collection files (path under `schema/`) and the plan for an introspected source. */
export function buildPlan(
  src: Introspection,
  schema?: string,
  /** `table.column` of password-looking columns the person accepted in an earlier plan.json. */
  keepSecrets: ReadonlySet<string> = new Set(),
): { files: Record<string, string>; plan: Plan } {
  const files: Record<string, string> = {};
  const plan: Plan = {
    source: { kind: src.kind, ...(schema ? { schema } : {}) },
    users: src.users
      ? { kind: src.users.kind, table: src.users.key, count: src.users.count }
      : null,
    files: src.files
      ? { kind: src.files.kind, table: src.files.key, count: src.files.count }
      : null,
    tables: [],
    columns: [],
    manual: { ...src.manual, checks: [] },
  };
  const relationNames = new Set<string>();
  // A users table in the schema read holds password hashes: `adopt users` moves it, never `adopt data`.
  const usersTable = src.users?.local ? src.users.table : null;
  const filesTable = src.files?.local ? src.files.table : null;
  const adopted = new Set(
    src.tables
      .filter((t) => NAME.test(t.name) && t.name !== usersTable && t.name !== filesTable)
      .map((t) => t.name),
  );

  for (const t of src.tables) {
    const notes: string[] = [];
    plan.tables.push({ name: t.name, collection: adopted.has(t.name) ? t.name : null, notes });
    const add = (
      c: SrcColumn,
      field_type: string | null,
      note: string,
      changes = c.mapped.changes,
    ) =>
      plan.columns.push({
        table: t.name,
        column: c.name,
        source_type: c.sourceType,
        field_type,
        changes_type: changes,
        accepted: false,
        note,
      });

    if (!adopted.has(t.name)) {
      notes.push(
        t.name === usersTable
          ? 'users table: moved by `zveltio adopt users` (its password hashes never become a collection)'
          : t.name === filesTable
            ? 'files table: its files are moved by `zveltio adopt files`, not copied as rows'
            : 'table name is not a valid collection name (a-z, 0-9, _; starts with a letter): not written',
      );
      for (const c of t.columns) add(c, null, 'table not written', false);
      continue;
    }
    if (t.pk.length > 1)
      notes.push(`composite primary key (${t.pk.join(', ')}) has no counterpart`);
    const singleFk = new Map<string, SrcFk>();
    const toUsers = userFks(t, src.users);
    const toFiles = fileFks(t, src.files);
    for (const fk of t.fks) {
      if (toUsers.get(fk.cols[0]) === fk || toFiles.get(fk.cols[0]) === fk) continue; // per column below
      if (fk.cols.length > 1) {
        notes.push(
          `composite foreign key (${fk.cols.join(', ')}) -> ${fk.refTable} has no counterpart`,
        );
      } else if (!adopted.has(fk.refTable) || (fk.refSchema && fk.refSchema !== schema)) {
        notes.push(`foreign key ${fk.cols[0]} -> ${fk.refTable}: target not adopted, no relation`);
      } else singleFk.set(fk.cols[0], fk);
    }
    const unique = new Set(t.uniques.filter((u) => u.length === 1).map((u) => u[0]));
    if (t.pk.length === 1) unique.add(t.pk[0]);
    const written = new Set<string>();
    // `CHECK (status IN ('a', 'b'))` is a choice of values; any other rule is written by hand.
    const choices = new Map<string, string[]>();
    for (const check of t.checks ?? []) {
      const one = checkedValues(check.slice(check.indexOf(': ') + 2));
      const col = one && t.columns.find((c) => c.name === one.column);
      const plain = col?.mapped.type === 'text' || col?.mapped.type === 'varchar';
      if (one && plain && !choices.has(one.column) && !toUsers.has(one.column))
        choices.set(one.column, one.values);
      else plan.manual.checks!.push(`${t.name}.${check}`);
    }

    const fields: Record<string, unknown>[] = [];
    const relations: Record<string, unknown>[] = [];
    for (const c of t.columns) {
      if (c.generated) {
        add(c, null, 'generated column skipped', false);
        continue;
      }
      if (!NAME.test(c.name)) {
        add(c, null, 'column name is not a valid field name: not written', false);
        continue;
      }
      const keptAs = KEPT_AS[c.name];
      if (keptAs && c.mapped.type && !t.columns.some((x) => x.name === keptAs)) {
        // The engine writes its own; the source's moment is the record's history.
        fields.push({ name: keptAs, type: c.mapped.type });
        add(
          c,
          c.mapped.type,
          [c.mapped.note, `kept as ${keptAs}: the engine writes ${c.name} itself`]
            .filter(Boolean)
            .join('; '),
        );
        continue;
      }
      if (RESERVED_FIELD_NAMES.has(c.name)) {
        add(
          c,
          null,
          c.name === t.pk[0]
            ? 'the key: every record gets a new id, and the key map keeps the pair'
            : 'reserved system field name: its values are not copied',
          false,
        );
        continue;
      }
      // A password hash must not become a readable collection field by accident: the person
      // accepts it in plan.json (kept across `adopt plan` runs), else the column is left out.
      const secret = SECRET_COLUMN.test(c.name);
      const kept = secret && keepSecrets.has(`${t.name}.${c.name}`);
      if (secret && !kept) {
        add(
          c,
          null,
          'looks like a password hash: not written. Set "accepted": true on it in plan.json and re-run `adopt plan` to copy it',
          false,
        );
        continue;
      }
      if (!c.mapped.type) {
        add(c, null, c.mapped.note, false);
        continue;
      }
      const fk = singleFk.get(c.name);
      const userFk = toUsers.get(c.name);
      const fileFk = toFiles.get(c.name);
      const extra: string[] = [];
      let relName = '';
      if (fk) {
        relName = `${t.name}_${c.name}`;
        if (relationNames.has(relName)) {
          add(c, null, `relation name ${relName} is already taken: not written`, false);
          continue;
        }
        relationNames.add(relName);
      }
      const field: Record<string, unknown> = {
        name: c.name,
        type: fk ? 'm2o' : fileFk ? 'file' : c.mapped.type,
      };
      if (!c.nullable) field.required = true;
      let changes = c.mapped.changes;
      if (fk) {
        // As `schema export` writes an m2o: no unique, the key indexed, the target named in options.
        field.indexed = true;
        field.options = { related_collection: fk.refTable };
        const onDelete = ENGINE_ACTIONS.has(fk.onDelete) ? fk.onDelete : 'NO ACTION';
        const onUpdate = ENGINE_ACTIONS.has(fk.onUpdate) ? fk.onUpdate : 'NO ACTION';
        if (onDelete !== fk.onDelete) extra.push(`ON DELETE ${fk.onDelete} becomes NO ACTION`);
        if (onUpdate !== fk.onUpdate) extra.push(`ON UPDATE ${fk.onUpdate} becomes NO ACTION`);
        relations.push({
          name: relName,
          type: 'm2o',
          field: c.name,
          target: fk.refTable,
          targetField: 'id',
          onDelete,
          onUpdate,
          metadata: {},
        });
        extra.push(`foreign key -> ${fk.refTable}`);
        if (fk.refCols[0] !== 'id') {
          extra.push(`references ${fk.refCols[0]}; resolved by key map at data time`);
        }
        if (c.sourceType !== 'uuid') {
          changes = true;
          extra.push(`${c.sourceType} key becomes a uuid reference`);
        }
        if (unique.has(c.name)) extra.push('unique not carried on a relation field');
      } else if (fileFk && src.files) {
        // A stored file is a jsonb `{ id, name, size?, type? }`, filled at data time from `adopt files`' key map.
        changes = true;
        extra.push(
          `file reference -> ${src.files.key}: becomes a file field, resolved by key map at data time; run \`adopt files\` first`,
        );
      } else if (userFk && src.users) {
        // The engine has no field that points at a user (m2o targets a managed collection):
        // the column holds the engine user id as text, resolved from `adopt users`' key map.
        field.type = 'text';
        field.indexed = true;
        extra.push(
          `user reference -> ${src.users.key}: holds the engine user id (text), resolved by key map at data time; run \`adopt users\` first`,
        );
        if (c.mapped.type !== 'text' && c.mapped.type !== 'varchar') {
          changes = true;
          extra.push(`${c.sourceType} becomes text`);
        }
        if (unique.has(c.name)) field.unique = true;
      } else {
        if (unique.has(c.name)) field.unique = true;
        if (c.mapped.options) field.options = c.mapped.options;
        const values = choices.get(c.name);
        if (values) {
          field.type = 'enum';
          field.options = { values };
          extra.push(`its CHECK becomes a choice of ${values.length} values`);
        }
      }
      if (c.default) {
        // A key of the source means nothing here, so a reference takes no default.
        const value =
          fk || fileFk || userFk
            ? undefined
            : fieldDefault(
                c.default,
                field.type as string,
                field.options as Record<string, unknown> | undefined,
              );
        if (value !== undefined) field.defaultValue = value;
        else {
          const was = 'expr' in c.default ? c.default.expr : c.default.value;
          extra.push(
            `default ${was}${NOT_CARRIED}${c.nullable ? '' : ': an insert must send a value'}`,
          );
        }
      }
      fields.push(field);
      written.add(c.name);
      add(c, field.type as string, [c.mapped.note, ...extra].filter(Boolean).join('; '), changes);
      if (kept) {
        const entry = plan.columns[plan.columns.length - 1];
        entry.accepted = true;
        entry.note = `${entry.note}; password-looking column kept because accepted`.replace(
          /^; /,
          '',
        );
      }
    }
    const multi = t.uniques.filter((u) => u.length > 1);
    const indexes = multi
      .filter((u) => u.every((n) => written.has(n)))
      .map((fields) => ({ fields, unique: true }));
    for (const u of multi.filter((u) => !u.every((n) => written.has(n)))) {
      notes.push(`unique key (${u.join(', ')}) names a column not written: no counterpart`);
    }
    files[`collections/${t.name}.json`] = `${JSON.stringify(
      {
        name: t.name,
        fields,
        ...(relations.length ? { relations } : {}),
        ...(indexes.length ? { indexes } : {}),
      },
      null,
      2,
    )}\n`;
  }
  return { files, plan };
}

/** `root/rel` or throws: nothing is written outside `root` (as `schema pull` does). */
export function containedPath(root: string, rel: string): string {
  const base = resolve(root);
  const inside = base.endsWith(sep) ? base : base + sep;
  const target = resolve(base, rel);
  if (!target.startsWith(inside)) throw new Error(`path outside ${root}: ${rel}`);
  return target;
}

function printReport(plan: Plan, out: string) {
  const none = plan.columns.filter((c) => !c.field_type);
  const changed = plan.columns.filter((c) => c.changes_type);
  console.log(
    `${plan.tables.length} table(s), ${plan.columns.length} column(s) read from ${plan.source.kind}`,
  );
  const show = (title: string, rows: string[]) => {
    if (!rows.length) return;
    console.log(`\n${title} (${rows.length})`);
    for (const r of rows) console.log(`  ${r}`);
  };
  show(
    'No counterpart / not written',
    none.map((c) => `${c.table}.${c.column}  ${c.source_type}  ${c.note}`),
  );
  show(
    'Changes type: set "accepted": true in plan.json to allow',
    changed.map((c) => `${c.table}.${c.column}  ${c.source_type} -> ${c.field_type}  ${c.note}`),
  );
  console.log(
    plan.users
      ? `\nUsers: ${plan.users.count ?? 'unreadable'} in ${plan.users.table} (${plan.users.kind}); import them with: zveltio adopt users`
      : plan.source.kind !== 'postgres'
        ? `\nUsers: not detected (${kindName(plan.source.kind)} has no standard users table)`
        : '\nUsers: no Supabase auth.users or Directus directus_users found',
  );
  console.log(
    plan.files
      ? `Files: ${plan.files.count ?? 'unreadable'} in ${plan.files.table} (${plan.files.kind}); copy them with: zveltio adopt files --files <dir | s3://bucket[/prefix]> (after adopt users)${plan.files.kind === 'supabase' ? '. Supabase keeps paths in text columns: those stay text' : ''}`
      : plan.source.kind !== 'postgres'
        ? `Files: none (${kindName(plan.source.kind)} has no standard files table)`
        : 'Files: no Supabase storage.objects or Directus directus_files found',
  );
  show(
    'Not carried',
    plan.columns
      .filter((c) => c.field_type && !c.changes_type && c.note.includes(NOT_CARRIED))
      .map((c) => `${c.table}.${c.column}  ${c.note}`),
  );
  show(
    'Table notes',
    plan.tables.flatMap((t) => t.notes.map((x) => `${t.name}: ${x}`)),
  );
  show('Manual work: RLS policies', plan.manual.policies);
  show('Manual work: triggers', plan.manual.triggers);
  show('Manual work: functions', plan.manual.functions);
  show('Manual work: views', plan.manual.views);
  show('Manual work: CHECK rules, as validation rules', plan.manual.checks ?? []);
  console.log(
    `\nWrote ${out}/plan.json and ${out}/schema/collections/. Review them, then: zveltio adopt schema --out ${out}`,
  );
}

export async function adoptPlanCommand(opts: { source?: string; schema?: string; out?: string }) {
  const out = opts.out || './adopt';
  const source = opts.source || process.env.ZVELTIO_ADOPT_SOURCE || '';
  if (!source) {
    console.error(
      'adopt plan needs --source <postgres://… | mysql://… | mariadb://… | mssql://… | sqlite:<path> | file>, or ZVELTIO_ADOPT_SOURCE',
    );
    process.exit(1);
  }
  const kind = sourceKind(source);
  const wire = kind !== 'sqlite';
  // MySQL: the database is the one the URL names.
  const schema = sourceSchema(kind, source, opts.schema);
  let src: Introspection;
  try {
    src =
      kind === 'postgres'
        ? await readPostgres(source, schema)
        : kind === 'mysql'
          ? await readMysql(source)
          : kind === 'mssql'
            ? await readMssql(source, schema)
            : readSqlite(source.replace(/^sqlite:(\/\/)?/i, ''));
  } catch (e) {
    // A driver error can carry the host or the DSN: print its code only.
    const why = wire
      ? String((e as { code?: string })?.code ?? (e as Error)?.name ?? 'error')
      : e instanceof Error
        ? e.message
        : e;
    console.error(`Could not read the source${wire ? ` (${kindName(kind)})` : ''}: ${why}`);
    process.exit(1);
  }
  // Password-looking columns the person accepted in the plan being replaced stay accepted.
  const keep = new Set<string>();
  try {
    const old = JSON.parse(readFileSync(join(out, 'plan.json'), 'utf8')) as Plan;
    for (const c of old.columns)
      if (c.accepted && SECRET_COLUMN.test(c.column)) keep.add(`${c.table}.${c.column}`);
  } catch {}
  const { files, plan } = buildPlan(src, wire ? schema : undefined, keep);
  // Every path checked before any is written.
  const writes: [string, string][] = [];
  try {
    for (const [rel, content] of Object.entries(files)) {
      writes.push([containedPath(out, join('schema', rel)), content]);
    }
    writes.push([containedPath(out, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`]);
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
  for (const [target, content] of writes) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  printReport(plan, out);
  if (kind === 'mssql') for (const n of mssqlNotes(source, false)) console.log(`\n${n}`);
}

/** `table.column` of every changes_type column the admin has not accepted. */
export function unacceptedChanges(plan: Plan): string[] {
  const into = copiedInto(plan);
  return plan.columns
    .filter((c) => c.changes_type && !c.accepted && !into.has(c.table))
    .map((c) => `${c.table}.${c.column} (${c.source_type} -> ${c.field_type})`);
}

/** The tables whose rows go into an existing collection: table -> collection (`plan.json`, `collection` changed by hand). */
export const copiedInto = (plan: Plan): Map<string, string> =>
  new Map(
    (plan.tables ?? []).flatMap((t) =>
      t.collection && t.collection !== t.name ? [[t.name, t.collection] as const] : [],
    ),
  );

/** An adopted collection file with its relations to a table copied elsewhere pointed there. */
function retarget(text: string, into: ReadonlyMap<string, string>): string {
  const file = JSON.parse(text) as {
    fields?: { options?: { related_collection?: string } }[];
    relations?: { target?: string }[];
  };
  for (const f of file.fields ?? []) {
    const to = into.get(f.options?.related_collection ?? '');
    if (to) f.options!.related_collection = to;
  }
  for (const r of file.relations ?? []) r.target = into.get(r.target ?? '') ?? r.target;
  return `${JSON.stringify(file, null, 2)}\n`;
}

export async function adoptSchemaCommand(opts: { out?: string; url?: string; yes?: boolean }) {
  const out = opts.out || './adopt';
  const planPath = join(out, 'plan.json');
  if (!existsSync(planPath)) {
    console.error(`No ${planPath}: run \`zveltio adopt plan\` first.`);
    process.exit(1);
  }
  const plan = JSON.parse(readFileSync(planPath, 'utf8')) as Plan;
  const refused = unacceptedChanges(plan);
  if (refused.length) {
    console.error('These columns change type and are not accepted; nothing was applied:');
    for (const r of refused) console.error(`  ${r}`);
    console.error(`Set "accepted": true on each in ${planPath} to allow them.`);
    process.exit(1);
  }
  // Schema apply makes the instance match the files: the adopted collections
  // alone would read as "drop every other collection and role". So the live
  // schema is pulled into <out>/apply and the adopted files laid over it.
  const applyDir = join(out, 'apply');
  await schemaPullCommand({ dir: applyDir, url: opts.url });
  const adopted = join(out, 'schema', 'collections');
  mkdirSync(join(applyDir, 'collections'), { recursive: true });
  const into = copiedInto(plan);
  for (const [table, collection] of into) {
    // Asked by name: an extension's collections are not in what `schema pull` writes.
    const res = await engineFetch(
      { url: engineUrlOf(opts.url) },
      `/api/collections/${encodeURIComponent(collection)}`,
    );
    if (!res.ok) {
      console.error(
        res.status === 404
          ? `${planPath} sends ${table} into "${collection}", and the engine has no such collection: enable the extension that declares it, or correct the name. Nothing was applied.`
          : `Cannot read the collection "${collection}" (${await errorOf(res)}). Nothing was applied.`,
      );
      process.exit(1);
    }
    const c = ((await res.json()) as { collection: Record<string, unknown> }).collection;
    // What `adopt data` fits the rows to: it runs with an API key, which need not read schemas.
    mkdirSync(join(out, 'into'), { recursive: true });
    writeFileSync(
      join(out, 'into', `${collection}.json`),
      `${JSON.stringify({ name: collection, writtenBy: c.written_by ?? undefined, fields: c.fields }, null, 2)}\n`,
    );
  }
  for (const f of readdirSync(adopted).filter((f) => f.endsWith('.json'))) {
    if (into.has(f.slice(0, -'.json'.length))) continue; // its rows go into a collection there is
    const target = join(applyDir, 'collections', f);
    if (into.size) writeFileSync(target, retarget(readFileSync(join(adopted, f), 'utf8'), into));
    else copyFileSync(join(adopted, f), target);
  }
  await schemaApplyCommand({ dir: applyDir, url: opts.url, yes: opts.yes });
}
