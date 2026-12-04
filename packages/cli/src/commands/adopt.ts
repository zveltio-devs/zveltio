import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join, resolve, sep } from 'path';
import { type Mapped, mapPgType, mapSqliteType } from './adopt-map.js';
import { schemaApplyCommand, schemaPullCommand } from './schema.js';

/**
 * `zveltio adopt plan | schema` (ADR 0054 slice 3a): read a foreign catalog,
 * write schema-as-code files a person can correct, then apply them through the
 * existing `schema apply` flow. `plan` reads the catalog only.
 */

const SECRET_COLUMN =
  /^(password|password_hash|passwd|encrypted_password|hashed_password|.*_password_hash)$/i;
const NAME = /^[a-z][a-z0-9_]*$/; // the engine's collection/field name rule

export interface SrcColumn {
  name: string;
  sourceType: string;
  mapped: Mapped;
  nullable: boolean;
  generated: boolean;
}
export interface SrcFk {
  cols: string[];
  refTable: string;
  /** PostgreSQL: the schema of the referenced table (absent for SQLite). */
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
}
interface Manual {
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
  /** The table lives in the schema the plan reads, so it would otherwise be adopted as a collection. */
  local: boolean;
  /** Null when the table cannot be read with this login. */
  count: number | null;
}

export interface Introspection {
  kind: 'postgres' | 'sqlite';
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
}
export interface Plan {
  source: { kind: string; schema?: string };
  users?: { kind: string; table: string; count: number | null } | null;
  files?: { kind: string; table: string; count: number | null } | null;
  tables: {
    name: string;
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
interface LiteRow {
  name: string;
  type: string;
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
/** Mirror of SYSTEM_COLUMNS in packages/engine/src/lib/data/ddl-manager.ts (the CLI cannot import the engine). */
const SYSTEM_COLUMNS = new Set([
  'id',
  'created_at',
  'updated_at',
  'created_by',
  'updated_by',
  'tenant_id',
  'search_vector',
  'search_text',
]);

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
             a.attgenerated <> '' AS gen, t.typname::text AS udt, t.typtype::text AS typtype,
             t.oid::int AS typ_oid, format_type(a.atttypid, a.atttypmod) AS ft,
             bt.typname::text AS base_udt, format_type(t.typbasetype, t.typtypmod) AS base_ft
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        JOIN pg_type t ON t.oid = a.atttypid
        LEFT JOIN pg_type bt ON bt.oid = t.typbasetype AND t.typtype = 'd'
       WHERE n.nspname = ${schema} AND c.relkind IN ('r', 'p')
       ORDER BY c.relname, a.attnum`;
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
        nullable: r.nullable,
        generated: r.gen,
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
    manual: src.manual,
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
      if (SYSTEM_COLUMNS.has(c.name)) {
        add(c, null, 'reserved system field name: not written; values mapped at data time', false);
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
      : plan.source.kind === 'sqlite'
        ? '\nUsers: not detected (SQLite has no standard users table)'
        : '\nUsers: no Supabase auth.users or Directus directus_users found',
  );
  console.log(
    plan.files
      ? `Files: ${plan.files.count ?? 'unreadable'} in ${plan.files.table} (${plan.files.kind}); copy them with: zveltio adopt files --files <dir | s3://bucket[/prefix]> (after adopt users)${plan.files.kind === 'supabase' ? '. Supabase keeps paths in text columns: those stay text' : ''}`
      : plan.source.kind === 'sqlite'
        ? 'Files: none (SQLite has no standard files table)'
        : 'Files: no Supabase storage.objects or Directus directus_files found',
  );
  show(
    'Table notes',
    plan.tables.flatMap((t) => t.notes.map((x) => `${t.name}: ${x}`)),
  );
  show('Manual work: RLS policies', plan.manual.policies);
  show('Manual work: triggers', plan.manual.triggers);
  show('Manual work: functions', plan.manual.functions);
  show('Manual work: views', plan.manual.views);
  console.log(
    `\nWrote ${out}/plan.json and ${out}/schema/collections/. Review them, then: zveltio adopt schema --out ${out}`,
  );
}

export async function adoptPlanCommand(opts: { source?: string; schema?: string; out?: string }) {
  const out = opts.out || './adopt';
  const source = opts.source || process.env.ZVELTIO_ADOPT_SOURCE || '';
  if (!source) {
    console.error(
      'adopt plan needs --source <postgres://… | sqlite:<path> | file>, or ZVELTIO_ADOPT_SOURCE',
    );
    process.exit(1);
  }
  const isPg = /^postgres(ql)?:\/\//i.test(source);
  const schema = opts.schema || 'public';
  let src: Introspection;
  try {
    src = isPg
      ? await readPostgres(source, schema)
      : readSqlite(source.replace(/^sqlite:(\/\/)?/i, ''));
  } catch (e) {
    // A PostgreSQL error can carry the host or the DSN: print its code only.
    const why = isPg
      ? String((e as { code?: string })?.code ?? (e as Error)?.name ?? 'error')
      : e instanceof Error
        ? e.message
        : e;
    console.error(`Could not read the source${isPg ? ' (PostgreSQL)' : ''}: ${why}`);
    process.exit(1);
  }
  // Password-looking columns the person accepted in the plan being replaced stay accepted.
  const keep = new Set<string>();
  try {
    const old = JSON.parse(readFileSync(join(out, 'plan.json'), 'utf8')) as Plan;
    for (const c of old.columns)
      if (c.accepted && SECRET_COLUMN.test(c.column)) keep.add(`${c.table}.${c.column}`);
  } catch {}
  const { files, plan } = buildPlan(src, isPg ? schema : undefined, keep);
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
}

/** `table.column` of every changes_type column the admin has not accepted. */
export function unacceptedChanges(plan: Plan): string[] {
  return plan.columns
    .filter((c) => c.changes_type && !c.accepted)
    .map((c) => `${c.table}.${c.column} (${c.source_type} -> ${c.field_type})`);
}

export async function adoptSchemaCommand(opts: { out?: string; url?: string; yes?: boolean }) {
  const out = opts.out || './adopt';
  const planPath = join(out, 'plan.json');
  if (!existsSync(planPath)) {
    console.error(`No ${planPath}: run \`zveltio adopt plan\` first.`);
    process.exit(1);
  }
  const refused = unacceptedChanges(JSON.parse(readFileSync(planPath, 'utf8')) as Plan);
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
  for (const f of readdirSync(adopted).filter((f) => f.endsWith('.json'))) {
    copyFileSync(join(adopted, f), join(applyDir, 'collections', f));
  }
  await schemaApplyCommand({ dir: applyDir, url: opts.url, yes: opts.yes });
}
