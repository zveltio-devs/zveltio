import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from 'kysely';
import { indexName, pgIdentifier } from '../pg-identifier.js';
import { z } from 'zod';
import { tryAdvisoryLock } from '../../db/advisory-lock.js';
import { foldAccentsSql } from '../../db/dynamic.js';
import type { Database } from '../../db/index.js';
import {
  dynamicSetForeignKeyActions,
  type ForeignKeyChange,
  foreignKeysOf,
  forgetJsonbColumns,
  forgetReadableColumns,
  readableColumns,
  validateForeignKeyChange,
} from '../../db/dynamic.js';
import { m2aShapeRefusal } from './m2a.js';
import { computedRefusal, computedShapeRefusal } from './computed.js';
import {
  fieldDefaultSql,
  fieldTypeRegistry,
  renderSqlDefault,
  type FieldConfig,
} from './field-type-registry.js';
import { buildTenantUniqueIndex, findTenantUniqueIndex } from './unique-key-reconcile.js';
import { sqlState } from '../../db/bun-sql-quirks.js';
import { toJsonb } from '../jsonb.js';
import { invalidateRulesCache } from '../validation-engine.js';
import { withSavepoint } from '../savepoint.js';
import { TOO_COSTLY, underCeiling } from '../statement-ceiling.js';
import { dimensionsRefusal } from './vector-near.js';
import { hasWrittenBy, writtenByNeedsOwner } from './written-by.js';

// ─── Relation type sets ───────────────────────────────────────────────────────
/** FK column lives in the SOURCE table (the collection being modified). */
const RELATION_FK_TYPES = new Set(['m2o', 'reference']);
/** The field types that point at another collection, `options.related_collection`. */
export const ALL_RELATION_TYPES = new Set(['m2o', 'reference', 'o2m', 'm2m']);
const ON_DELETE_SAFE = new Set(['CASCADE', 'SET NULL', 'RESTRICT', 'NO ACTION']);
const SAFE_NAME_RE = /^[a-z][a-z0-9_]*$/;

// ─── Safe DDL helpers ─────────────────────────────────────────────────────────

/** The refusal `POST /api/collections/:name/fields` answers 409 (`code` is the route's). */
function duplicateField(message: string): Error {
  return Object.assign(new Error(message), { code: 'DUPLICATE' });
}

async function withLockTimeout(
  db: Database,
  fn: (trx: Database) => Promise<void>,
  timeout = '2s',
): Promise<void> {
  if (!/^\d+(\.\d+)?(ms|s|min)$/.test(timeout)) {
    throw new Error(
      `Invalid lock_timeout format: "${timeout}". Expected format: "2s", "500ms", "1min".`,
    );
  }
  // Same short-circuit as the twin in `db/dynamic.ts`, and for the same reason:
  // three of the five DDL queue handlers hand a transaction handle to this
  // manager, and Kysely refuses a nested `.transaction()` outright — "calling
  // the transaction method for a Transaction is not supported". Those handlers
  // threw before emitting a statement.
  //
  // `SET LOCAL` is transaction-scoped either way, so the caller's transaction
  // gets the timeout it asked for.
  if ((db as unknown as { isTransaction?: boolean }).isTransaction) {
    await sql.raw(`SET LOCAL lock_timeout = '${timeout}'`).execute(db);
    await fn(db);
    return;
  }

  await db.transaction().execute(async (trx: Database) => {
    await sql.raw(`SET LOCAL lock_timeout = '${timeout}'`).execute(trx);
    await fn(trx);
  });
}

/** `base`, or `base_<n>`, whichever no relation holds yet (a renamed column keeps its key's name). */
async function freeKeyName(db: Database, base: string): Promise<string> {
  for (let n = 0; ; n++) {
    const candidate = pgIdentifier(n ? `${base}_${n}` : base);
    const taken = await sql`SELECT to_regclass(quote_ident(${candidate})) AS r`.execute(db);
    if ((taken.rows[0] as { r: unknown }).r === null) return candidate;
  }
}

/** A reach change the caller must hear about: 404, 409 (a key collides) or 422. */
export class ReachRefusal extends Error {
  constructor(
    readonly status: 404 | 409 | 422,
    message: string,
  ) {
    super(message);
  }
}

/** A unique key a change of reach would make instance-wide, and what stands in its way. */
export interface ReachKey {
  fields: string[];
  /** Values held more than once across units; null: too many rows to count here. */
  repeated: number | null;
  /** Some of the records that hold them, those with one value together. */
  records: Array<{ id: string; tenant_id: string; tenant_name: string | null }>;
}

/** How many records of one key `reachKeys` names. */
const REACH_KEY_RECORDS = 20;

/** The unique keys of a table, with their columns in order. */
async function uniqueKeysOf(
  db: Database,
  tableName: string,
): Promise<Array<{ name: string; cols: string }>> {
  const { rows } = await sql<{ name: string; cols: string }>`
    SELECT k.conname AS name,
           (SELECT string_agg(a.attname, ',' ORDER BY u.o)
              FROM unnest(k.conkey) WITH ORDINALITY AS u(n, o)
              JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.n) AS cols
      FROM pg_constraint k
     WHERE k.conrelid = to_regclass(quote_ident(${tableName})) AND k.contype = 'u'
     ORDER BY 1
  `.execute(db);
  return rows;
}

/**
 * ADR 0074 §6: builds, CONCURRENTLY, the counterpart of every unique key of
 * `tableName` for the other reach — `(tenant_id, …cols)` → `(…cols)` toward
 * `tree`, the reverse toward `member` — and returns which replaces which. A
 * build that finds repeated values refuses with 409 naming the columns; every
 * index built so far is dropped first.
 */
async function rebuildUniqueKeys(
  db: Database,
  tableName: string,
  toTree: boolean,
): Promise<Array<{ from: string; to: string }>> {
  const rows = await uniqueKeysOf(db, tableName);
  const swaps: Array<{ from: string; to: string }> = [];
  try {
    for (const r of rows) {
      const cols = r.cols.split(',');
      const scoped = cols[0] === 'tenant_id';
      if (toTree ? !scoped || cols.length < 2 : cols.includes('tenant_id')) continue;
      const key = toTree ? cols.slice(1) : cols;
      const to = await freeKeyName(
        db,
        `${tableName}_${toTree ? '' : 'tenant_id_'}${key.join('_')}_key`,
      );
      swaps.push({ from: r.name, to });
      try {
        await buildTenantUniqueIndex(db, tableName, key, to, !toTree);
      } catch (err) {
        if (sqlState(err) !== '23505') throw err;
        throw new ReachRefusal(
          409,
          `"${key.join(', ')}" holds the same value in more than one unit: a tree collection's ` +
            'unique key is instance-wide. Make the values unique first.',
        );
      }
    }
  } catch (err) {
    for (const k of swaps) {
      await sql`DROP INDEX CONCURRENTLY IF EXISTS ${sql.id(k.to)}`.execute(db).catch(() => {});
    }
    throw err;
  }
  return swaps;
}

/**
 * CREATE TABLE and its tenant RLS (`applyTenantRLS`: tenant_id, FORCE, the
 * policies) in one transaction: the table is committed isolated, or not at all. Every collection and junction table is
 * created here. RLS used to follow a committed CREATE, and two of its callers
 * caught a failure and warned — leaving a `zvd_` table every tenant read
 * (owner decision 2026-10-14: the create fails instead). Inside a caller's
 * transaction the failure aborts that transaction, which drops the table too.
 */
async function createIsolatedTable(
  db: Database,
  table: string,
  createSql: string,
  /** A collection's fields: its unserved columns are sealed before anything can write them. */
  fields?: ReadonlyArray<{ name: string; type: string }>,
  /**
   * Its row-rule policy too, for a table complete at CREATE. A collection's
   * gets columns after this (relation FKs), so `createCollection` builds it last.
   */
  rowRules = false,
  /** An m2m junction's source collection: the junction takes its policies (ADR 0079 d5). */
  junctionOf?: string,
): Promise<void> {
  const run = async (h: Database) => {
    await sql.raw(createSql).execute(h);
    await isolateTable(h, table, fields, junctionOf);
    if (rowRules) {
      const { applyRowRulePolicy, lockRowRules } = await import('../tenancy/index.js');
      // Shared, as in `createCollection`: a rule writer either commits before
      // the rules are read here or waits for this create to commit, then sees it.
      await lockRowRules(h, 'shared');
      await applyRowRulePolicy(h, table.slice('zvd_'.length));
    }
  };
  if ((db as unknown as { isTransaction?: boolean }).isTransaction) await run(db);
  else await db.transaction().execute(run);
}

/**
 * What a collection's table is put under besides its row rules: tenant RLS
 * (`applyTenantRLS`: the policies, collection permissions), the column write
 * guard and the sealed columns. Run in the caller's transaction by
 * `createIsolatedTable` and by an extension adopting a table it created
 * (`registerMetadata`), which got none of it until the next boot.
 */
export async function isolateTable(
  h: Database,
  table: string,
  /** A collection's fields: its unserved columns are sealed. */
  fields?: ReadonlyArray<{ name: string; type: string }>,
  /** An m2m junction's source collection, before its relation row exists. */
  junctionOf?: string,
): Promise<void> {
  const { applyTenantRLS } = await import('../tenancy/index.js');
  const { applyColumnGuard } = await import('./column-guard.js');
  const { sealColumns } = await import('./sealed-columns.js');
  await applyTenantRLS(h, table, { junctionOf });
  // Column rules can outlive a table (a same-name create after a drop, rules
  // applied before the collection): the new table starts under them.
  await applyColumnGuard(h, table.slice('zvd_'.length));
  if (fields) await sealColumns(h, table.slice('zvd_'.length), fields);
}

/** The trigger that records a collection's deletes for sync pull (migration 032). */
function syncTombstoneTrigger(tableName: string): string {
  return (
    `CREATE TRIGGER zv_sync_tombstone AFTER DELETE ON ${tableName} ` +
    'REFERENCING OLD TABLE AS zv_old_rows FOR EACH STATEMENT EXECUTE FUNCTION zveltio_sync_tombstone()'
  );
}

/**
 * The tables holding rules that name a field by its column: column permissions,
 * row rules, validation rules and their groups, field permits —
 * as (table, collection column, field column).
 */
export const FIELD_RULE_TABLES = [
  ['zvd_column_permissions', 'collection_name', 'column_name'],
  ['zvd_rls_policies', 'collection', 'filter_field'],
  ['zv_validation_rules', 'collection', 'field_name'],
  ['zvd_validation_rule_groups', 'collection', 'field_name'],
  ['zv_field_permits', 'collection_name', 'field_name'],
] as const;

/** Field types whose values feed a collection's full-text search. */
export const SEARCH_FIELD_TYPES = new Set(['text', 'richtext', 'email']);

/**
 * The body of `<table>_search_trigger()`.
 *
 * Fields are read from `to_jsonb(NEW)` by key, never as `NEW."field"`. PL/pgSQL
 * resolves `NEW."field"` when the row is written, so once a column was dropped
 * or renamed — by removeField, the field routes, a schema-branch merge — every
 * INSERT and UPDATE on the collection failed with `record "new" has no field`,
 * and the collection could no longer be written at all. A missing key reads as
 * NULL instead.
 *
 * The text is stored without its accents, so "stefan" finds "Ștefan".
 */
function searchTriggerBody(fields: string[], withVector: boolean, withText: boolean): string {
  const value = (f: string) => `coalesce(${foldAccentsSql(`r->>'${f}'`)}, '')`;
  const lines: string[] = [];
  if (withVector) {
    const weights = fields
      .map((f, i) => `setweight(to_tsvector('english', ${value(f)}), '${'ABCD'[Math.min(i, 3)]}')`)
      .join(' || ');
    lines.push(`NEW.search_vector := ${weights};`);
  }
  // concat_ws skips NULLs, so an empty field adds no stray separator.
  if (withText) {
    lines.push(
      `NEW.search_text := concat_ws(' ', ${fields.map((f) => foldAccentsSql(`r->>'${f}'`)).join(', ')});`,
    );
  }
  return `
DECLARE r jsonb := to_jsonb(NEW);
BEGIN
  ${lines.join('\n  ')}
  RETURN NEW;
END
`;
}

/**
 * The tenant a row is stamped with: the transaction's tenant, or the default
 * one. The column DEFAULT below, and what a field value is sealed to before its
 * row exists (`writeTenant`), so the two cannot drift.
 */
export const ROW_TENANT_SQL =
  "COALESCE(NULLIF(current_setting('zveltio.current_tenant', true), '')::uuid, '00000000-0000-0000-0000-000000000001'::uuid)";

// Every collection table starts with these; createCollection and its preview
// share them so the preview cannot drift from what is created.
const SYSTEM_COLUMN_DDL: readonly string[] = [
  'id UUID PRIMARY KEY DEFAULT gen_random_uuid()',
  'created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()',
  'updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()',
  'created_by TEXT REFERENCES "user"(id) ON DELETE SET NULL',
  'updated_by TEXT REFERENCES "user"(id) ON DELETE SET NULL',
  // Multi-tenant: every row belongs to a tenant, defaulted from the request
  // GUC (or the default tenant). The boot/RLS-on-create reconciler then
  // FORCE-RLS's this table on tenant_id. See tenant-manager.applyTenantRLS.
  `tenant_id UUID NOT NULL DEFAULT ${ROW_TENANT_SQL}`,
];

/** CONCURRENTLY builds held back by `deferIndexBuilds`. */
const heldIndexBuilds = new AsyncLocalStorage<string[]>();

/**
 * An index build; CONCURRENTLY unless the table is the one the caller just
 * created. Inside `deferIndexBuilds` a CONCURRENTLY build is queued instead: it
 * waits for every older transaction in the database, so one started while an
 * extension's request transaction is open waits on that request, which is
 * waiting on it (measured: virtualxid, until the pool gave up).
 */
async function buildIndex(db: Database, ddl: string, concurrently = true): Promise<void> {
  const stmt = concurrently ? toConcurrentIndex(ddl) : ddl;
  const held = concurrently ? heldIndexBuilds.getStore() : undefined;
  if (held) held.push(stmt);
  else await sql.raw(stmt).execute(db);
}

/** Whether a key must be built in a transaction, under the table's lock: handed one. */
function keyBuildsInLock(db: Database): boolean {
  return (db as unknown as { isTransaction?: boolean }).isTransaction === true;
}

/** Run `fn`, returning the CONCURRENTLY builds it asked for instead of running them. */
export async function deferIndexBuilds<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; indexes: string[] }> {
  const indexes: string[] = [];
  const result = await heldIndexBuilds.run(indexes, fn);
  return { result, indexes };
}

function toConcurrentIndex(indexSQL: string): string {
  return indexSQL.replace(
    /^(CREATE\s+(?:UNIQUE\s+)?INDEX\s+)(?!CONCURRENTLY\s)/i,
    '$1CONCURRENTLY ',
  );
}

// ─── Schemas ──────────────────────────────────────────────────────────────────

/**
 * Physical columns every collection table owns (see `createCollection`), so no
 * user field may claim one. Single source of truth: the collections routes
 * reject these names on create/add/rename/remove, and `introspectTable` skips
 * them. `search_text` was missing from the routes' copy of this list, so a user
 * field with that name was accepted and then silently overwritten by the FTS
 * trigger on every write.
 *
 * `status` is not one. Every table got an `active|draft|archived` column that
 * the data API stripped from every write and nothing ever set, so no
 * collection could have a writable status — and an extension's own (CRM's
 * `zvd_transactions`) was dropped from every insert. A collection that wants
 * one declares it (migration 085 registers the old column as a field).
 */
export const SYSTEM_COLUMNS: ReadonlySet<string> = new Set([
  'id',
  'created_at',
  'updated_at',
  'created_by',
  'updated_by',
  'tenant_id',
  'search_vector',
  'search_text',
]);

/**
 * Names no field may take: the engine's columns, and the ones Postgres keeps on
 * every table. A CREATE with one of those failed in the queue, after the 202.
 */
export const RESERVED_FIELD_NAMES: ReadonlySet<string> = new Set([
  ...SYSTEM_COLUMNS,
  'tableoid',
  'ctid',
  'xmin',
  'xmax',
  'cmin',
  'cmax',
]);

/**
 * ADR 0073: a label's translations, keyed by locale. A locale is a BCP 47
 * language with an optional region, in its canonical case (`ro`, `en`,
 * `pt-BR`, `es-419`), so one language is never two keys. Every text is at most
 * 200 characters, a collection's description 2000, a field's 1000 (as its own). Anything else is refused, not ignored.
 */
const LOCALE = /^[a-z]{2,3}(-([A-Z]{2}|[0-9]{3}))?$/;
const TEXT = z.string().max(200);
const byLocale = <T extends z.ZodType>(entry: T) =>
  z.record(z.string().regex(LOCALE), entry, {
    error: (issue) =>
      issue.code === 'invalid_key'
        ? `"${String(issue.path?.at(-1))}" is not a locale: a BCP 47 language and optional region, like ro, en or pt-BR`
        : undefined,
  });
/** A collection's `translations`: `{ "<locale>": { displayName?, singularName?, description? } }`. */
export const CollectionTranslationsSchema = byLocale(
  z.strictObject({
    displayName: TEXT.optional(),
    singularName: TEXT.optional(),
    description: z.string().max(2_000).optional(),
  }),
);
/** A field's `translations`: `{ "<locale>": { label?, description?, values? } }`, `values` a choice's label by stored value. */
export const FieldTranslationsSchema = byLocale(
  z.strictObject({
    label: TEXT.optional(),
    // As the field's own description (FieldSchema).
    description: z.string().max(1_000).optional(),
    values: z.record(z.string(), TEXT).optional(),
  }),
);
/**
 * A choice label names one of the field's `options.values`, and only a field
 * with them has choice labels (ADR 0073 decision 2): a renamed or removed
 * choice drops its labels in the same change.
 */
export function refineChoiceLabels(
  f: { options?: unknown; translations?: z.infer<typeof FieldTranslationsSchema> },
  ctx: z.RefinementCtx,
): void {
  const stored = (f.options as { values?: unknown } | null | undefined)?.values;
  const choices = Array.isArray(stored) ? stored.map(String) : undefined;
  for (const [locale, t] of Object.entries(f.translations ?? {})) {
    for (const value of Object.keys(t.values ?? {})) {
      if (choices?.includes(value)) continue;
      ctx.addIssue({
        code: 'custom',
        path: ['translations', locale, 'values', value],
        message: choices
          ? `"${value}" is not one of this field's options.values`
          : 'values labels the choices of a field with options.values; this field has none',
      });
    }
  }
}
/**
 * What `schema plan` checks of a collection file's translations (it reads no
 * other key of a field): the shapes above and the choice labels.
 */
export const FileTranslationsSchema = z.object({
  translations: CollectionTranslationsSchema.optional(),
  fields: z
    .array(
      z
        .object({
          options: z.unknown().optional(),
          translations: FieldTranslationsSchema.optional(),
        })
        .superRefine(refineChoiceLabels),
    )
    .optional(),
});

export const FieldSchema = z
  .object({
    name: z
      .string()
      .regex(
        /^[a-z][a-z0-9_]*$/,
        'Field name must start with a lowercase letter and contain only lowercase letters, numbers, and underscores',
      )
      // PostgreSQL cuts a longer one, and every write then names a column that is not there.
      .max(63, 'Field name must be at most 63 characters (PostgreSQL identifier limit)'),
    type: z.string().max(50),
    required: z.boolean().default(false),
    unique: z.boolean().default(false),
    indexed: z.boolean().default(false),
    defaultValue: z.any().optional(),
    options: z
      .record(
        z.string().max(100),
        z.union([z.string().max(10_000), z.number(), z.boolean(), z.null(), z.array(z.any())]),
      )
      // A relation's referential actions, refused here as a 400 rather than inside
      // the DDL transaction.
      .superRefine((o, ctx) => {
        for (const k of ['on_delete', 'on_update']) {
          if (o[k] != null && !ON_DELETE_SAFE.has(String(o[k]).toUpperCase())) {
            ctx.addIssue({
              code: 'custom',
              path: [k],
              message: `${k} must be one of ${[...ON_DELETE_SAFE].join(', ')}`,
            });
          }
        }
      })
      .optional(),
    label: z.string().max(200).optional(),
    description: z.string().max(1_000).optional(),
    encrypted: z.boolean().default(false).optional(),
    /** Written only by its extension's actions and jobs (an extension's file only). */
    writtenBy: z.literal('actions').optional(),
    /**
     * A `file` field whose row owns its files (ADR 0061 decision 2): a writer
     * hands it only a file they could delete, and the engine deletes the file
     * with the row or when the field no longer holds it (`data/owned-files.ts`).
     */
    ownsFile: z.literal(true).optional(),
    /** ADR 0073: its label, description and choice labels per locale. */
    translations: FieldTranslationsSchema.optional(),
  })
  .refine((f) => f.ownsFile === undefined || f.type === 'file', {
    message: 'ownsFile is a setting of a field of type "file"',
    path: ['ownsFile'],
  })
  .superRefine(refineChoiceLabels)
  .superRefine((f, ctx) => {
    const message = dimensionsRefusal(f);
    if (message) ctx.addIssue({ code: 'custom', path: ['options', 'dimensions'], message });
    const computed = computedShapeRefusal(f);
    if (computed) ctx.addIssue({ code: 'custom', path: computed[0], message: computed[1] });
    const m2a = m2aShapeRefusal(f);
    if (m2a) ctx.addIssue({ code: 'custom', path: m2a[0], message: m2a[1] });
  });

/** ADR 0074: a collection's `readReach` / `writeReach`. */
export const ReachSchema = z.enum(['member', 'tree']);
export type Reach = z.infer<typeof ReachSchema>;
/** ADR 0074 decision 2: the instance's schema sets a reach, never an extension's files. */
export const reachNotExtensions = (name: string) =>
  `${name}: readReach and writeReach are the instance's settings (ADR 0074); an extension's collection cannot declare them`;
/** One cannot update what one cannot read (ADR 0074 §2). */
export const reachHolds = (c: { readReach?: Reach; writeReach?: Reach }) =>
  c.writeReach !== 'tree' || c.readReach === 'tree';
/**
 * The refusal text, kept apart from the refine params below: zod's `.refine`
 * takes `message` out of the object it is given (it becomes `error`), so after
 * the first `.refine` `WRITE_REACH_NEEDS_READ.message` reads `undefined`, and a
 * `ReachRefusal` built from it answered 422 with no text.
 */
export const WRITE_REACH_NEEDS_READ_TEXT =
  'writeReach "tree" needs readReach "tree": one cannot update what one cannot read';
export const WRITE_REACH_NEEDS_READ = {
  message: WRITE_REACH_NEEDS_READ_TEXT,
  path: ['writeReach'],
};
/** What `schema plan` checks of a collection file's reach: the values, and write only with read. */
export const FileReachSchema = z
  .object({ readReach: ReachSchema.optional(), writeReach: ReachSchema.optional() })
  .refine(reachHolds, WRITE_REACH_NEEDS_READ);

// Accept both camelCase (TS-style) and snake_case (REST-style) for client
// convenience. The transform below normalizes everything to camelCase before
// the rest of the codebase sees it.
// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
const aliasCollectionKeys = (raw: any) => {
  if (!raw || typeof raw !== 'object') return raw;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  const o: any = { ...raw };
  // snake → camel aliasing
  if (o.display_name != null && o.displayName == null) o.displayName = o.display_name;
  if (o.route_group != null && o.routeGroup == null) o.routeGroup = o.route_group;
  if (o.is_permissioned != null && o.isPermissioned == null) o.isPermissioned = o.is_permissioned;
  if (o.singular_name != null && o.singularName == null) o.singularName = o.singular_name;
  if (o.is_managed != null && o.isManaged == null) o.isManaged = o.is_managed;
  if (o.is_system != null && o.isSystem == null) o.isSystem = o.is_system;
  if (o.schema_locked != null && o.schemaLocked == null) o.schemaLocked = o.schema_locked;
  if (o.read_reach != null && o.readReach == null) o.readReach = o.read_reach;
  if (o.write_reach != null && o.writeReach == null) o.writeReach = o.write_reach;
  return o;
};

const CollectionObject = z.object({
  name: z
    .string()
    // Its table is `zvd_<name>`, which PostgreSQL cuts at 63.
    .max(59, 'Collection name must be at most 59 characters (PostgreSQL identifier limit)')
    .regex(
      /^[a-z][a-z0-9_]*$/,
      'Collection name must start with a lowercase letter and contain only lowercase letters, numbers, and underscores',
    ),
  displayName: z.string().optional(),
  icon: z.string().optional(),
  routeGroup: z.enum(['public', 'partners', 'private', 'admin']).optional(),
  isPermissioned: z.boolean().optional(),
  sort: z.number().int().min(0).optional(),
  // Upper bound because Postgres has one: a table can hold at most 1600
  // columns, and the engine adds its own (id, tenant_id, created_at,
  // created_by, updated_at, updated_by, …) on top of whatever is declared.
  //
  // Without it the API answered 202 "being created" to a definition Postgres
  // could never accept, the DDL job failed with SQLSTATE 54011, and pg-boss
  // put it into `retry` — re-running a deterministic failure on a schedule.
  // The operator saw a collection that never appeared and no error anywhere
  // they would look. Measured live with 2000 fields.
  //
  // 1400 rather than 1600: it has to be wrong in the safe direction, since
  // the system columns are added after this check and a collection that
  // validates here must be creatable.
  fields: z.array(FieldSchema).min(1).max(1400),
  description: z.string().optional(),
  singularName: z.string().optional(),
  /**
   * Refused when false, not dropped: the unmanaged mode is gone (ADR 0054,
   * migration 140), and a caller asking for it must hear so.
   */
  isManaged: z
    .literal(true, {
      error:
        'Unmanaged collections are gone (ADR 0054): every collection is managed. Copy an existing database in with `zveltio adopt`.',
    })
    .optional(),
  isSystem: z.boolean().optional(),
  schemaLocked: z.boolean().optional(),
  /** Every field, create and delete written only by its extension's actions and jobs. */
  writtenBy: z.literal('actions').optional(),
  /** ADR 0073: its displayName, singularName and description per locale. */
  translations: CollectionTranslationsSchema.optional(),
  /** ADR 0074: `tree` — every unit of the request's tree reads its rows. */
  readReach: ReachSchema.optional(),
  /** ADR 0074: `tree` — every unit of the tree updates them in place; only with `readReach: "tree"`. */
  writeReach: ReachSchema.optional(),
});
export const CollectionSchema = z
  .preprocess(aliasCollectionKeys, CollectionObject)
  .refine(reachHolds, WRITE_REACH_NEEDS_READ)
  // Here, so a definition that cannot be used is a 400, not a create job that fails.
  .superRefine((c, ctx) => {
    const seen = new Set<string>();
    for (const [i, f] of c.fields.entries()) {
      if (seen.has(f.name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['fields', i, 'name'],
          message: `Two fields are named "${f.name}"`,
        });
      }
      seen.add(f.name);
      if (ALL_RELATION_TYPES.has(f.type) && !f.options?.related_collection) {
        ctx.addIssue({
          code: 'custom',
          path: ['fields', i, 'options', 'related_collection'],
          message: `Field type "${f.type}" requires options.related_collection`,
        });
      }
    }
    const bad = computedRefusal(c.fields as FieldConfig[]);
    if (!bad) return;
    const i = c.fields.findIndex((f) => f.name === bad.field);
    ctx.addIssue({
      code: 'custom',
      path: ['fields', i, 'options', 'expression'],
      message: bad.message,
    });
  });
/**
 * Schema apply only: a collection whose every field belongs to a relation is
 * created with none, and its relations add them once both ends exist (a
 * relation can close a cycle, so its field cannot be in the create). The data
 * API's create keeps `CollectionSchema`: a collection with no field at all is
 * still refused there.
 */
export const BareCollectionSchema = z
  .preprocess(aliasCollectionKeys, CollectionObject.extend({ fields: z.array(FieldSchema).max(0) }))
  .refine(reachHolds, WRITE_REACH_NEEDS_READ);

export type CollectionDefinition = z.infer<typeof CollectionSchema>;
/** What a caller may pass: `parse` fills the field defaults (`required`, `unique`, …). */
export type CollectionInput = Omit<CollectionDefinition, 'fields'> & {
  fields: z.input<typeof FieldSchema>[];
};

/** An extension-declared collection's owner and its `defaultGrants` setting (ADR 0012). */
export interface CollectionOwner {
  extension: string;
  defaultGrants: boolean;
}

// ─── In-memory metadata cache ──────────────────────────────────────────────────

const METADATA_CACHE_TTL_MS = 30_000;

interface CacheEntry {
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  data: any;
  ts: number;
}

const collectionCache = new Map<string, CacheEntry>();
// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
let _collectionsListCache: { data: any[]; ts: number } | null = null;
let _cacheGen = 0;

/** The PostgreSQL extensions a field type may require (`db.requiresExtensions`). */
const ALLOWED_PG_EXTENSIONS = new Set([
  'vector', // pgvector's extension name; 'pgvector' made every vector field uncreatable
  'postgis',
  'postgis_topology',
  'uuid-ossp',
  'pg_trgm',
  'unaccent',
  'btree_gist',
  'btree_gin',
  'hstore',
  'citext',
  'intarray',
  'fuzzystrmatch',
]);

/**
 * Install what `fields`' types require, refusing an extension off the list.
 * On a create and on an added field alike: the add used to skip it, so a
 * `vector` or `location` field added to an existing collection failed with
 * Postgres's "type does not exist" on a database without the extension.
 */
export async function ensurePgExtensions(db: Database, fields: FieldConfig[]): Promise<void> {
  for (const ext of fieldTypeRegistry.getRequiredExtensions(fields)) {
    if (!ALLOWED_PG_EXTENSIONS.has(ext)) {
      throw new Error(`PostgreSQL extension "${ext}" is not in the allowed extensions whitelist.`);
    }
    try {
      await sql`CREATE EXTENSION IF NOT EXISTS ${sql.id(ext)}`.execute(db);
    } catch (err) {
      // Not installed on the server, or the engine's role may not create it:
      // say which field type needs what, not Postgres's bare "is not available".
      const types = fields
        .filter((f) => fieldTypeRegistry.getRequiredExtensions([f]).includes(ext))
        .map((f) => `"${f.name}" (${f.type})`)
        .join(', ');
      throw new Error(
        `Field ${types} needs the PostgreSQL extension "${ext}", which this database could not ` +
          `create: ${err instanceof Error ? err.message : String(err)}. Install it on the ` +
          `PostgreSQL server and run CREATE EXTENSION ${ext} as a superuser, then retry.`,
      );
    }
  }
}

/**
 * The two key columns of an m2m junction, from its relation's source and target
 * collections: `<source>_id` and `<target>_id`, and for a relation from a
 * collection to itself `related_<target>_id` (both were `<c>_id`, and the create
 * failed "column specified more than once"). Every reader, writer and migration
 * of a junction derives them here (ADR 0079 d8); migration 148 spells the same
 * rule in SQL.
 */
export function junctionColumns(source: string, target: string) {
  return {
    source: `${source}_id`,
    target: source === target ? `related_${target}_id` : `${target}_id`,
  };
}

/**
 * Why `source` → `target` can have no junction: a key column longer than
 * PostgreSQL's 63-byte identifiers would be truncated with only a NOTICE, and
 * two long names sharing 63 characters would be one column. Refused at create
 * (`createJunctionTable`, and 422 from `createRelation`); a junction made before
 * keeps the column Postgres truncated it to.
 */
export function junctionKeyTooLong(source: string, target: string): string | undefined {
  const cols = junctionColumns(source, target);
  const long = [cols.source, cols.target].find((c) => c.length > 63);
  if (!long) return undefined;
  return (
    `an m2m from "${source}" to "${target}" needs the key column "${long}", longer than ` +
    "PostgreSQL's 63-character identifiers: collection names of an m2m are at most 60 " +
    'characters (52 for a relation from a collection to itself)'
  );
}

export class DDLManager {
  static getTableName(collectionName: string): string {
    return `zvd_${collectionName}`;
  }

  static invalidateCache(name?: string): void {
    _cacheGen++;
    forgetReadableColumns(name ? this.getTableName(name) : undefined);
    if (name) {
      collectionCache.delete(name);
    } else {
      collectionCache.clear();
    }
    _collectionsListCache = null;
  }

  static async tableExists(db: Database, collectionName: string): Promise<boolean> {
    const tableName = this.getTableName(collectionName);
    const result = await sql<{ exists: boolean }>`
      SELECT EXISTS (
        SELECT FROM pg_tables
        WHERE schemaname = 'public'
        AND tablename = ${tableName}
      ) as exists
    `.execute(db);
    return result.rows[0]?.exists ?? false;
  }

  // ── Shared relation helpers ──────────────────────────────────────────────────

  /**
   * Adds a UUID FK column to `tableName` referencing `targetTable(id)` with
   * lock_timeout, then creates a CONCURRENTLY index on it. On a column that
   * already exists it adds the key (or gives it these actions), validated after
   * the commit: rows that break it, a column that is not a uuid or one that
   * references another table refuse, and no key is left behind (DR-39).
   *
   * Must be called OUTSIDE an open transaction unless `concurrently` is false
   * (`createCollection`, inside its own) — and that is checked rather than only
   * written down. `CREATE INDEX CONCURRENTLY` inside a transaction
   * block raises SQLSTATE 25001 several statements after the mistake, which
   * reads as a database problem rather than a call in the wrong place. The
   * comment has been here since the method was written and did not stop the DDL
   * queue handing this a transaction handle.
   */
  static async applyRelationFK(
    db: Database,
    tableName: string,
    fieldName: string,
    targetTable: string,
    onDelete = 'SET NULL',
    onUpdate = 'CASCADE',
    /** False from `createCollection`, for the table it just made; see the note there. */
    concurrently = true,
    /** The field is required: the key is NOT NULL, as a required plain column is. */
    required = false,
  ): Promise<void> {
    if (concurrently && (db as unknown as { isTransaction?: boolean }).isTransaction) {
      throw new Error(
        'DDLManager.applyRelationFK must run on the pool, not inside a transaction: ' +
          'it issues CREATE INDEX CONCURRENTLY, which PostgreSQL refuses in a ' +
          'transaction block (SQLSTATE 25001).',
      );
    }
    // The three identifiers below are interpolated into a `sql.raw` template.
    // `onDelete` / `onUpdate` were already checked against an allow-list; the
    // names were not, and a name is the easier thing for a caller to get wrong.
    for (const n of [tableName, fieldName, targetTable]) {
      if (!SAFE_NAME_RE.test(n)) {
        throw new Error(`Unsafe identifier for a relation FK: "${n}"`);
      }
    }

    const od = onDelete.toUpperCase();
    const ou = onUpdate.toUpperCase();
    if (!ON_DELETE_SAFE.has(od) || !ON_DELETE_SAFE.has(ou)) {
      throw new Error(`Invalid on_delete/on_update value: ${od}/${ou}`);
    }
    const { dropMaskView, sealColumns } = await import('./sealed-columns.js');
    const k = `${tableName}.${fieldName}`;
    let change: ForeignKeyChange | undefined;
    let madeNotNull = false;
    await withLockTimeout(db, async (trx) => {
      await dropMaskView(trx, tableName);
      // The lock the ADD takes, taken before the check so the check holds.
      await sql`LOCK TABLE ${sql.id(tableName)} IN ACCESS EXCLUSIVE MODE`.execute(trx);
      const col = (
        await sql<{ type: string; notnull: boolean }>`
          SELECT format_type(atttypid, atttypmod) AS type, attnotnull AS notnull
            FROM pg_attribute
           WHERE attrelid = to_regclass(quote_ident(${tableName}))
             AND attname = ${fieldName} AND NOT attisdropped`.execute(trx)
      ).rows[0];
      if (!col) {
        await sql`ALTER TABLE ${sql.id(tableName)} ADD COLUMN IF NOT EXISTS ${sql.id(fieldName)} UUID
          REFERENCES ${sql.id(targetTable)}(id) ON DELETE ${sql.raw(od)} ON UPDATE ${sql.raw(ou)}`.execute(
          trx,
        );
      } else {
        // The column exists (an o2m's `target_field`, a uuid field made a
        // relation, a retry): `ADD COLUMN IF NOT EXISTS … REFERENCES` skipped
        // the key with the column, and the relation was recorded unenforced
        // (DR-39). The key is added NOT VALID here; its rows are checked after
        // the commit, outside this lock, and rows that break it refuse.
        if (col.type !== 'uuid') {
          throw new Error(
            `"${fieldName}" on ${tableName} is ${col.type}: a relation's key column is a uuid`,
          );
        }
        const fk = (await foreignKeysOf(trx, [k])).get(k);
        if (fk && fk.ref !== targetTable) {
          throw new Error(`"${fieldName}" on ${tableName} already references ${fk.ref}`);
        }
        change = await dynamicSetForeignKeyActions(trx, tableName, fieldName, targetTable, od, ou);
        madeNotNull = required && !col.notnull;
      }
      // Separate from the ADD: it also holds for a column that already existed.
      if (required) {
        await sql`ALTER TABLE ${sql.id(tableName)} ALTER COLUMN ${sql.id(fieldName)} SET NOT NULL`.execute(
          trx,
        );
      }
      await sealColumns(trx, tableName.slice('zvd_'.length));
    });
    if (change) {
      await validateForeignKeyChange(db, change, async (trx) => {
        if (madeNotNull) {
          await sql`ALTER TABLE ${sql.id(tableName)} ALTER COLUMN ${sql.id(fieldName)} DROP NOT NULL`.execute(
            trx,
          );
        }
      });
    }
    // Index the FK column for join performance
    await buildIndex(
      db,
      `CREATE INDEX IF NOT EXISTS ${indexName(tableName, fieldName)} ON "${tableName}"("${fieldName}")`,
      concurrently,
    );
  }

  /**
   * Inserts a row into zvd_relations. Idempotent via ON CONFLICT DO NOTHING. An
   * m2m records CASCADE, what its junction keys do (ADR 0079 d8).
   */
  static async registerRelation(
    db: Database,
    rel: {
      name: string;
      type: string;
      source_collection: string;
      source_field: string;
      target_collection: string;
      target_field: string;
      on_delete?: string;
      on_update?: string;
      junction_table?: string;
    },
  ): Promise<void> {
    const insert = async () => {
      await db
        .insertInto('zvd_relations')
        .values(rel.type === 'm2m' ? { ...rel, on_delete: 'CASCADE' } : rel)
        // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
        .onConflict((oc: any) => oc.doNothing())
        .execute();
    };
    const warn = (err: unknown) =>
      console.warn('[registerRelation]', (err as Error)?.message ?? err);
    // In a transaction (createCollection's) a caught failure would still abort it (25P02).
    if ((db as unknown as { isTransaction?: boolean }).isTransaction) {
      await withSavepoint(db, 'zv_register_relation', insert, warn);
    } else await insert().catch(warn);
  }

  /** A junction the engine made (`zvd_jnc_*`); an extension's own m2m table is its to drop. */
  static isEngineJunction(junctionTable: string): boolean {
    return /^zvd_jnc_[a-z][a-z0-9_]*$/.test(junctionTable);
  }

  /**
   * Drops a m2m junction table by its full name. Validates the name is a safe
   * zvd_jnc_ table. One that another relation still names stays: before
   * `createJunctionTable` took the relation's field, two m2m between one pair
   * shared a table, and removing either dropped the other's links.
   */
  static async dropJunctionTable(db: Database, junctionTable: string): Promise<void> {
    if (!DDLManager.isEngineJunction(junctionTable)) {
      throw new Error(`Invalid junction table name: "${junctionTable}"`);
    }
    // Callers drop the table before deleting their own relation row.
    const holders = await db
      .selectFrom('zvd_relations')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('junction_table', '=', junctionTable)
      .executeTakeFirst();
    if (Number(holders?.n ?? 0) > 1) return;
    await withLockTimeout(db, async (trx) => {
      // raw-ident-ok: isEngineJunction (above) admits only ^zvd_jnc_[a-z][a-z0-9_]*$
      await sql.raw(`DROP TABLE IF EXISTS "${junctionTable}" CASCADE`).execute(trx);
    });
  }

  /**
   * Creates a m2m junction table `zvd_jnc_{sourceName}_{targetName}` with FK columns
   * for both sides (`junctionColumns`): `UNIQUE (source, target)`, a link is a
   * set member (ADR 0079 d8), and that key serves source lookups too, so only
   * the target has a plain index. The table is the one this call creates (IF
   * NOT EXISTS only makes a retry idempotent). Not CONCURRENTLY — a concurrent
   * build waits on every open transaction, and one still running when the next
   * request dropped the junction waited on that request while its DROP waited
   * on the build (55P03 after lock_timeout).
   * Returns the junction table name.
   *
   * `field`: the m2m field the junction is for. A name another relation's
   * junction has is skipped for the next free one, so two m2m between one pair
   * (`posts.tags`, `posts.featured`) get a table each — they shared one, and
   * removing either dropped the other's links. The name is the relation row's
   * `junction_table`; nothing derives it again.
   */
  static async createJunctionTable(
    db: Database,
    sourceName: string,
    targetName: string,
    field?: string,
  ): Promise<string> {
    // Validated here, not only in the caller. Both names are interpolated into
    // identifiers below, and `createCollection` happens to test `target` before
    // calling — which protects this call and not the next one somebody writes.
    // The check belongs where the interpolation is.
    for (const n of [sourceName, targetName]) {
      if (!SAFE_NAME_RE.test(n)) {
        throw new Error(`Unsafe collection name for a junction table: "${n}"`);
      }
    }

    const sourceTable = this.getTableName(sourceName);
    const targetTable = this.getTableName(targetName);
    const base = `zvd_jnc_${sourceName}_${targetName}`;
    let junctionTable = pgIdentifier(base);
    for (let n = 2; field; n++) {
      const holder = await db
        .selectFrom('zvd_relations')
        .select(['source_collection', 'source_field'])
        .where('junction_table', '=', junctionTable)
        .executeTakeFirst();
      // Free, or this field's own (a retried create).
      if (!holder || (holder.source_collection === sourceName && holder.source_field === field)) {
        break;
      }
      junctionTable = pgIdentifier(`${base}_${n}`);
    }
    const tooLong = junctionKeyTooLong(sourceName, targetName);
    if (tooLong) throw new Error(tooLong);
    const cols = junctionColumns(sourceName, targetName);
    // The links are tenant rows: the collection tables' tenant_id, policy and
    // narrow-role grants. Without them any tenant read and deleted every other
    // tenant's links (migration 042). IF NOT EXISTS makes a retry idempotent.
    await createIsolatedTable(
      db,
      junctionTable,
      `CREATE TABLE IF NOT EXISTS "${junctionTable}" (` +
        `id UUID PRIMARY KEY DEFAULT gen_random_uuid(), ` +
        `"${cols.source}" UUID REFERENCES "${sourceTable}"(id) ON DELETE CASCADE, ` +
        `"${cols.target}" UUID REFERENCES "${targetTable}"(id) ON DELETE CASCADE, ` +
        `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), ` +
        `UNIQUE ("${cols.source}", "${cols.target}")` +
        `)`,
      undefined,
      // Rules outlive a junction (a relation removed and added again) and the
      // boot reconcile puts them on it; RESTRICTIVE, so missing they restricted nothing.
      true,
      // Its policies are the source collection's from the start: the relation
      // row that names the source is written after this (ADR 0079 d5).
      sourceName,
    );
    await buildIndex(
      db,
      `CREATE INDEX IF NOT EXISTS ${indexName(junctionTable, 'tgt')} ON "${junctionTable}"("${cols.target}")`,
      false,
    );
    return junctionTable;
  }

  // ── createCollection ─────────────────────────────────────────────────────────

  /**
   * `owner`: the extension that declared it (ADR 0012), recorded with the create,
   * and whether its file lets it have the default grants (`defaultGrants`).
   * `bare`: schema apply's create of a collection whose every field belongs to
   * a relation, which the apply adds next (`BareCollectionSchema`).
   */
  static async createCollection(
    db: Database,
    definition: CollectionInput,
    owner?: CollectionOwner,
    opts?: { bare?: boolean },
  ): Promise<void> {
    // It owns its transaction: the cache drop and the default grants (which
    // refuse a transaction) must follow the commit, and a caller's commit is
    // out of sight here.
    if ((db as unknown as { isTransaction?: boolean }).isTransaction) {
      throw new Error(
        'DDLManager.createCollection must run on the pool: it commits the create itself, ' +
          'then drops caches and writes default grants.',
      );
    }
    const validated = (opts?.bare ? BareCollectionSchema : CollectionSchema).parse(
      definition,
    ) as CollectionDefinition;
    if (!owner && hasWrittenBy(validated)) throw new Error(writtenByNeedsOwner(validated.name));
    if (owner && (validated.readReach || validated.writeReach)) {
      throw new Error(reachNotExtensions(validated.name));
    }
    const reserved = await this.reservedName(validated.name);
    if (reserved) throw new Error(reserved);

    for (const field of validated.fields) {
      if (!fieldTypeRegistry.has(field.type)) {
        throw new Error(
          `Unknown field type: "${field.type}". Available types: ${fieldTypeRegistry.list().join(', ')}`,
        );
      }
      if (RELATION_FK_TYPES.has(field.type) && !field.options?.related_collection) {
        throw new Error(
          `Field "${field.name}" (${field.type}) requires options.related_collection.`,
        );
      }
    }

    const tableName = this.getTableName(validated.name);

    const SAFE_TABLE_RE = /^zvd_[a-z][a-z0-9_]*$/;
    if (!SAFE_TABLE_RE.test(tableName)) {
      throw new Error(`Invalid table name: "${tableName}".`);
    }

    if (await this.tableExists(db, validated.name)) {
      throw new Error(`Collection '${validated.name}' already exists`);
    }

    // Relation FK columns are added AFTER the table exists — we need the
    // target table present before we can declare a foreign key against it.
    const relationFields = validated.fields.filter(
      (f) => RELATION_FK_TYPES.has(f.type) && f.options?.related_collection,
    );
    const regularFields = validated.fields.filter(
      (f) => !RELATION_FK_TYPES.has(f.type) || !f.options?.related_collection,
    );

    const keyedElsewhere = validated.fields.flatMap((field) => {
      if (field.type !== 'o2m' || !field.options?.related_collection) return [];
      const options = { related_field: `${validated.name}_id`, ...field.options };
      field.options = options;
      return [{ name: field.name, options: options as Record<string, unknown> }];
    });

    const columns: string[] = [...SYSTEM_COLUMN_DDL];
    const uniqueKeys: string[] = [];

    // Not CONCURRENTLY: every index here, and in the helpers called below with
    // `concurrently` false, is on a table this call created moments ago, empty.
    // A concurrent build waits for every older transaction in the database
    // first — including the request of an extension that creates a collection
    // and fills it (ai-alchemist), which held the build forever (virtualxid).
    const indexes: string[] = [
      `CREATE INDEX IF NOT EXISTS ${indexName(tableName, 'created_at')} ON ${tableName}(created_at DESC)`,
    ];

    await ensurePgExtensions(db, regularFields as FieldConfig[]);

    for (const field of regularFields) {
      const colDDL = fieldTypeRegistry.getColumnDDL(
        field as FieldConfig,
        validated.fields as FieldConfig[],
      );
      if (!colDDL) continue;
      columns.push(colDDL);
      const uniqueKey = fieldTypeRegistry.getUniqueKeyDDL(
        field as FieldConfig,
        validated.readReach !== 'tree',
      );
      if (uniqueKey) uniqueKeys.push(uniqueKey);
      const indexDDL = fieldTypeRegistry.getIndexDDL(tableName, field as FieldConfig);
      if (indexDDL) indexes.push(indexDDL);
      // The tenant-first form beside it — the one a tenant-scoped read can use.
      const tenantIndexDDL = fieldTypeRegistry.getTenantIndexDDL(tableName, field as FieldConfig);
      if (tenantIndexDDL) indexes.push(tenantIndexDDL);
    }

    // Table constraints after every column, as CREATE TABLE has them.
    columns.push(...uniqueKeys);

    // Everything from CREATE TABLE to the junctions is one transaction. Run as
    // separate statements, a failure past CREATE TABLE (a refused relation, a
    // trigger) left a committed table with partial or no metadata, and the
    // create_collection job's retry then failed on "already exists" for good.
    // Nothing in it needs CONCURRENTLY: every index is on a table it creates.
    const build = async (h: Database) => {
      // First, before any table lock: a rule writer must not list the
      // collections, nor this create read the rules, while the other is open.
      const { lockRowRules } = await import('../tenancy/index.js');
      await lockRowRules(h, 'shared');
      await createIsolatedTable(
        h,
        tableName,
        `CREATE TABLE ${tableName} (\n  ${columns.join(',\n  ')}\n)`,
        validated.fields,
      );

      for (const indexSQL of indexes) {
        await sql.raw(indexSQL).execute(h);
      }

      // FTS support; the text half and the trigger follow the metadata below.
      const { dropMaskView, sealColumns } = await import('./sealed-columns.js');
      await withLockTimeout(h, async (trx) => {
        await dropMaskView(trx, tableName);
        await sql
          .raw(`ALTER TABLE ${tableName} ADD COLUMN IF NOT EXISTS search_vector tsvector`)
          .execute(trx);
        // The fields as created: none is recorded yet, and a password missing
        // from them would be unsealed.
        await sealColumns(trx, validated.name, validated.fields);
      });
      await sql
        .raw(
          `CREATE INDEX IF NOT EXISTS ${indexName(tableName, 'search')} ON ${tableName} USING GIN(search_vector)`,
        )
        .execute(h);

      await withLockTimeout(h, async (trx) => {
        await sql
          .raw(`
        CREATE OR REPLACE FUNCTION ${tableName}_touch_updated_at()
        RETURNS TRIGGER AS $$
        BEGIN
          NEW.updated_at = NOW();
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql
      `)
          .execute(trx);
        await sql
          .raw(`
        CREATE TRIGGER update_${tableName}_updated_at
          BEFORE UPDATE ON ${tableName}
          FOR EACH ROW
          EXECUTE FUNCTION ${tableName}_touch_updated_at()
      `)
          .execute(trx);
        // Sync pull's record of deleted rows (migration 032).
        await sql.raw(syncTombstoneTrigger(tableName)).execute(trx);
      });

      // A registry row already under this name has no table (CREATE TABLE above
      // just made it): a ghost. Its old created_at survived the upsert, and the
      // drop's rule cutoff then took rules written before this create.
      await sql`UPDATE zvd_collections SET created_at = now() WHERE name = ${validated.name}`.execute(
        h,
      );
      // Register metadata first so relation inserts can reference valid collection names
      await this.registerMetadata(h, validated);
      if (owner) {
        await h
          .updateTable('zvd_collections')
          .set({
            owner_extension: owner.extension,
            default_grants: owner.defaultGrants,
            written_by: validated.writtenBy ?? null,
          })
          .where('name', '=', validated.name)
          .execute();
      }

      await this.refreshSearchTrigger(h, validated.name, undefined, false);

      // ADR 0074: the table was isolated before its row said it reads the tree.
      if (validated.readReach === 'tree') {
        const { applyTenantRLS } = await import('../tenancy/index.js');
        await applyTenantRLS(h, tableName, { deferIndexes: true });
      }

      // Add FK columns and register m2o/reference relations after table + metadata exist
      for (const field of relationFields) {
        const target = String(field.options!.related_collection);
        if (!SAFE_NAME_RE.test(target)) {
          console.warn(
            `[createCollection] Invalid target name '${target}' for field '${field.name}' — skipping`,
          );
          continue;
        }
        if (!(await this.tableExists(h, target))) {
          console.warn(
            `[createCollection] Target '${target}' for field '${field.name}' not found — skipping FK`,
          );
          continue;
        }
        const targetTable = this.getTableName(target);
        const onDelete = String(field.options?.on_delete ?? 'SET NULL').toUpperCase();
        const onUpdate = String(field.options?.on_update ?? 'CASCADE').toUpperCase();

        await this.applyRelationFK(
          h,
          tableName,
          field.name,
          targetTable,
          onDelete,
          onUpdate,
          false,
          field.required === true,
        );
        await this.registerRelation(h, {
          name: `${validated.name}_${field.name}`,
          type: 'm2o',
          source_collection: validated.name,
          source_field: field.name,
          target_collection: target,
          target_field: 'id',
          on_delete: onDelete,
          on_update: onUpdate,
        });
      }

      // An o2m's key is a column of the target, and a field of it: unlisted, the
      // data API refused it, and nothing could be linked.
      for (const field of keyedElsewhere) {
        const target = String(field.options.related_collection);
        if (!(await this.tableExists(h, target))) {
          console.warn(
            `[createCollection] o2m target '${target}' for field '${field.name}' not found — skipping FK`,
          );
          continue;
        }
        const key = String(field.options.related_field);
        const onDelete = String(field.options.on_delete ?? 'SET NULL').toUpperCase();
        const onUpdate = String(field.options.on_update ?? 'CASCADE').toUpperCase();
        await this.applyRelationFK(
          h,
          this.getTableName(target),
          key,
          tableName,
          onDelete,
          onUpdate,
          false,
        );
        await this.registerRelation(h, {
          name: `${validated.name}_${field.name}`,
          type: 'o2m',
          source_collection: validated.name,
          source_field: field.name,
          target_collection: target,
          target_field: key,
          on_delete: onDelete,
          on_update: onUpdate,
        });
        const { addFieldToCollection } = await import('./relations.js');
        await addFieldToCollection(h, target, {
          name: key,
          type: 'm2o',
          options: { related_collection: validated.name },
        });
      }

      // Create junction tables for m2m fields
      const m2mFields = validated.fields.filter(
        (f) => f.type === 'm2m' && f.options?.related_collection,
      );
      for (const field of m2mFields) {
        const target = String(field.options!.related_collection);
        if (!SAFE_NAME_RE.test(target)) {
          console.warn(`[createCollection] Invalid m2m target '${target}' — skipping`);
          continue;
        }
        if (!(await this.tableExists(h, target))) {
          console.warn(
            `[createCollection] m2m target '${target}' not found — skipping junction table`,
          );
          continue;
        }
        const junctionTable = await this.createJunctionTable(h, validated.name, target, field.name);
        await this.registerRelation(h, {
          name: `${validated.name}_${field.name}`,
          type: 'm2m',
          source_collection: validated.name,
          source_field: field.name,
          target_collection: target,
          target_field: 'id',
          junction_table: junctionTable,
        });
      }

      // Last, over every column: the rules already written for it and the `*`
      // ones. Its rule writers found no table to put them on, and the policy is
      // RESTRICTIVE: missing, it restricted nothing until the next boot.
      const { applyRowRulePolicy } = await import('../tenancy/index.js');
      await applyRowRulePolicy(h, validated.name);
    };
    await db.transaction().execute(build);
    // registerMetadata invalidated inside the transaction; a read before commit re-cached the absence.
    this.invalidateCache(validated.name);
    if (keyedElsewhere.length > 0) {
      const { fieldsChanged } = await import('./relations.js');
      fieldsChanged(...keyedElsewhere.map((f) => String(f.options.related_collection)));
    }

    await this.grantDefaults(db, validated.name);
  }

  // Default grants for the collection `name`, on the pool after its commit:
  // `createCollection` calls it, and so does an extension adopting a table
  // through `registerMetadata`.
  //
  // A collection nobody may touch is not a collection.
  //
  // Authorization denies by default, so a table that has just come into
  // existence is reachable by owners and tenant admins and by nobody else.
  // That is the correct starting point but a useless ending one: an admin
  // creates a collection in the Studio, hands it to their team, and every one
  // of them gets a 403 with nothing on screen explaining why.
  //
  // So the default access the seeded roles used to get from a wildcard is
  // written out here as actual rows — visible in the permissions UI, revocable
  // for this collection alone, and reportable to an auditor, none of which
  // `('tenant_member', '*', '*', 'read')` ever was.
  //
  // This sits next to creation rather than in the boot sequence because the
  // same reasoning applied to RLS and the boot placement was wrong there: a
  // fresh install runs migration 034 while `zvd_collections` is still empty,
  // so if this only ran at startup the core collections would spend their
  // first run of the engine unreachable.
  //
  // Best-effort: a permissions row that fails to write must not roll back a
  // table that already exists. The boot reconcile picks it up.
  static async grantDefaults(db: Database, name: string): Promise<void> {
    try {
      // Under an engine object's name, the defaults would grant on that.
      if (await this.reservedName(name)) return;
      const { materializeDefaultGrants } = await import('../tenancy/index.js');
      await materializeDefaultGrants(db, [name]);
    } catch (err) {
      console.warn(`   ⚠  default grants for collection '${name}' failed:`, (err as Error).message);
    }
  }

  // ── getTableDependents ───────────────────────────────────────────────────────

  static async getTableDependents(
    db: Database,
    collectionName: string,
  ): Promise<Array<{ table: string; constraint: string; column: string }>> {
    const tableName = this.getTableName(collectionName);
    const result = await sql<{ table: string; constraint: string; column: string }>`
      SELECT
        tc.table_name    AS "table",
        tc.constraint_name AS "constraint",
        kcu.column_name  AS "column"
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name
        AND tc.table_schema = kcu.table_schema
      JOIN information_schema.constraint_column_usage ccu
        ON ccu.constraint_name = tc.constraint_name
        AND ccu.table_schema = tc.table_schema
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_schema = 'public'
        AND ccu.table_name = ${tableName}
        AND tc.table_name != ${tableName}
    `.execute(db);
    return result.rows;
  }

  /**
   * Why `name` cannot be a collection, or null: an engine object
   * (`ENGINE_CASBIN_OBJECTS`). Collections share the Casbin object column with
   * them, so a collection called `data` would be read by every `data` grant.
   */
  static async reservedName(name: string): Promise<string | null> {
    const { ENGINE_CASBIN_OBJECTS } = await import('../tenancy/index.js');
    if (!ENGINE_CASBIN_OBJECTS.includes(name)) return null;
    return `"${name}" is reserved: it names a permission object that is not a collection.`;
  }

  // ── dropCollection ───────────────────────────────────────────────────────────

  /**
   * Drop a collection, its junction tables and every rule on it (ADR 0002 rule 2).
   *
   * A caller that owns a transaction (the DDL queue) runs `dropInTransaction`
   * and passes the rules it returns to `forgetDroppedCollection` once it has
   * committed; until then — or until the next policy reconcile, if it never
   * does — the grants are gone from the table but not from the live permission
   * model. Handed a transaction, this does the drop and leaves memory to that
   * reconcile.
   */
  static async dropCollection(
    db: Database,
    name: string,
    opts: { force?: boolean } = {},
  ): Promise<void> {
    // One transaction for the DROPs and the metadata deletes: separately, a failed
    // `zvd_collections` delete left a listed collection with no table, which every
    // retry then refused as "not found". The DDL queue already passes a trx.
    if (!(db as unknown as { isTransaction?: boolean }).isTransaction) {
      const rules = await db
        .transaction()
        .execute((trx) => DDLManager.dropInTransaction(trx, name, opts));
      DDLManager.invalidateCache(name);
      await DDLManager.forgetDroppedCollection(name, rules);
      return;
    }
    await DDLManager.dropInTransaction(db, name, opts);
  }

  /**
   * Take the grants a drop deleted (`dropInTransaction`'s result) out of the
   * live permission model — this instance's and, through the policy-change bus,
   * every other's — and drop
   * the cached rules. After the COMMIT: before it, a rollback would leave the
   * collection standing with its grants gone from memory.
   *
   * The rows themselves went in the drop's transaction, so a failure here leaves
   * only memory stale, which the policy reconcile corrects; it is logged, not
   * thrown, since the drop has already happened.
   */
  static async forgetDroppedCollection(name: string, rules: string[][]): Promise<void> {
    // Every definition, not only this one: the drop took the relation fields
    // other collections held for it (`dropInTransaction`).
    DDLManager.invalidateCache();
    try {
      const tenancy = await import('../tenancy/index.js');
      // Exactly the rules the drop deleted, never "whatever is filed under the
      // name now". That used to be a re-read of the table: a same-name create
      // landing between the COMMIT and the read wrote its default grants, the
      // read found them, and every tenant grant of the old collection stayed live
      // on the new one. Each rule is checked against the table rather than
      // removed outright, so a default grant the new collection wrote again —
      // the same row the drop deleted — stays.
      await tenancy.forgetDeletedPolicies(rules);
      await tenancy.invalidateAllPermissionCaches();
      await tenancy.invalidateRlsCache(name);
      await tenancy.invalidateColumnPermCache(name);
      invalidateRulesCache(name);
    } catch (err) {
      console.warn(
        `[ddl] collection '${name}' dropped; its access rules were not cleared from memory:`,
        (err as Error).message,
      );
    }
  }

  /**
   * `dropCollection` on a transaction the caller owns; returns the Casbin rules
   * it deleted. The tables go last: the key from `created_by` makes the DROP lock
   * `"user"`, which every session lookup reads, until the transaction ends. A
   * caller with more to do after it uses `forgetInTransaction`.
   */
  static async dropInTransaction(
    db: Database,
    name: string,
    opts: { force?: boolean; gone?: boolean },
  ): Promise<string[][]> {
    const { rules, drop } = await DDLManager.forgetInTransaction(db, name, opts);
    await drop();
    return rules;
  }

  /** The first half of `dropInTransaction`: all but the tables, which `drop` takes. */
  static async forgetInTransaction(
    db: Database,
    name: string,
    /** `gone`: the table was already dropped (an extension's DOWN SQL); clear the rest. */
    opts: { force?: boolean; gone?: boolean },
  ): Promise<{ rules: string[][]; drop: () => Promise<void> }> {
    const tableName = this.getTableName(name);

    if (!opts.gone && !(await this.tableExists(db, name))) {
      // A row with no table (a create job that failed after POST registered it)
      // is still dropped: refused here, nothing could remove it, and it held
      // the name against a new create.
      const row = await db
        .selectFrom('zvd_collections')
        .select('name')
        .where('name', '=', name)
        .executeTakeFirst();
      if (!row) throw new Error(`Collection '${name}' not found`);
    }

    const deps = await this.getTableDependents(db, name);
    if (deps.length > 0 && !opts.force) {
      const list = deps
        .map((d) => `${d.table}.${d.column} (constraint ${d.constraint})`)
        .join(', ');
      throw new Error(
        `Cannot drop collection '${name}': ${deps.length} foreign key(s) reference it: ${list}. ` +
          `Retry with force=true to DROP ... CASCADE.`,
      );
    }

    // Drop m2m junction tables before dropping the main table
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const m2mRelations: any[] = await db
      .selectFrom('zvd_relations')
      .select(['source_collection', 'target_collection', 'junction_table'])
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      .where((eb: any) =>
        eb.or([eb('source_collection', '=', name), eb('target_collection', '=', name)]),
      )
      .where('type', '=', 'm2m')
      .execute();
    // No `.catch(() => [])` here.
    //
    // That turned "I could not find out which junction tables exist" into "there
    // are none", and the code below then dropped the collection and DELETEd every
    // `zvd_relations` row for it — destroying the only record of where those
    // junction tables were. The tables stay on disk, holding rows, referenced by
    // nothing, and no query can now tell you they belong to a collection that is
    // gone. Undoing that means reading table names by hand.
    //
    // A drop that cannot enumerate what it is dropping must not proceed.

    // Use stored junction_table name if available; fall back to legacy naming.
    // Only a table the engine made for the m2m (`zvd_jnc_`). A relation that
    // joins through a collection of its own (crm's contact_organizations)
    // names that collection's `zvd_` table, and dropping the far side
    // dropped it, rows and all, under a collection still registered.
    const junctions = m2mRelations
      .map(
        (rel): string =>
          rel.junction_table || `zvd_jnc_${rel.source_collection}_${rel.target_collection}`,
      )
      .filter((j) => DDLManager.isEngineJunction(j));

    // The field another collection holds for a relation to this one with no
    // column behind it — its m2m, its o2m alias — named a junction or a table
    // that is now gone, and every read that expanded it failed. It goes too.
    const { relationKey, removeFieldFromCollection } = await import('./relations.js');
    const aliases = await db
      .selectFrom('zvd_relations')
      .select(['source_collection', 'source_field'])
      .where('target_collection', '=', name)
      .where('source_collection', '!=', name)
      .where('type', 'in', ['m2m', 'o2m'])
      .execute();
    for (const a of aliases) {
      await removeFieldFromCollection(db, a.source_collection, a.source_field);
    }

    // A field that held a key to it stays, and its permit was to link this one.
    const keyed = await DDLManager.getRelations(db, name);
    for (const k of keyed.map((r) => relationKey(r))) {
      if (!k || k.holder === name) continue;
      await db
        .deleteFrom('zv_field_permits')
        .where('collection_name', '=', k.holder)
        .where('field_name', '=', k.column)
        .execute();
    }

    // Clean up relation metadata for both sides — the FK constraint goes with
    // the table (DROP TABLE CASCADE), but the zvd_relations rows would persist
    // and re-emerge as ghost relations in the schema view.
    await db
      .deleteFrom('zvd_relations')
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      .where((eb: any) =>
        eb.or([eb('source_collection', '=', name), eb('target_collection', '=', name)]),
      )
      .execute();
    // Also no `.catch`. Warning past this leaves `zvd_relations` rows pointing at
    // a collection that no longer exists, which the schema view renders as ghost
    // relations — and the row that would have told an operator what happened is
    // the row that failed to be written.

    await db.deleteFrom('zvd_collections').where('name', '=', name).execute();
    // A tree collection's name leaves its satellites' tree read (ADR 0075).
    const { reconcileSatelliteTreeRead } = await import('../tenancy/index.js');
    await reconcileSatelliteTreeRead(db);

    // Everything else keyed by the name goes with it, in the same transaction.
    // Left behind, a collection created again under this name inherited it all:
    // a grant made in any tenant's domain on the old collection read the new one,
    // and the old row rules, hidden columns and validation applied to it. A rule
    // names an existing object (migration 116), so every rule on the name, in
    // every domain, and every default revoked on it is this collection's.
    const deleted = await db
      .deleteFrom('zvd_permissions')
      .where('ptype', '=', 'p')
      .where('v2', '=', name)
      .returning(['v0', 'v1', 'v2', 'v3', 'v4', 'v5'])
      .execute();
    await sql`DELETE FROM zv_default_grant_revocations WHERE resource = ${name}`.execute(db);
    await sql`DELETE FROM zvd_rls_policies WHERE collection = ${name}`.execute(db);
    await db.deleteFrom('zvd_column_permissions').where('collection_name', '=', name).execute();
    await db.deleteFrom('zv_validation_rules').where('collection', '=', name).execute();
    await sql`DELETE FROM zvd_validation_rule_groups WHERE collection = ${name}`.execute(db);
    await db.deleteFrom('zv_field_permits').where('collection_name', '=', name).execute();

    DDLManager.invalidateCache(name);
    const rules = deleted.map((r) =>
      [r.v0, r.v1, r.v2, r.v3, r.v4, r.v5].filter((v): v is string => v !== null),
    );
    return { rules, drop: () => DDLManager.dropTables(db, name, junctions) };
  }

  /** The junctions, the masking view and the table of a collection whose metadata went. */
  private static async dropTables(db: Database, name: string, junctions: string[]): Promise<void> {
    const tableName = this.getTableName(name);
    for (const junction of junctions) {
      await withLockTimeout(db, async (trx) => {
        // raw-ident-ok: isEngineJunction admits only ^zvd_jnc_[a-z][a-z0-9_]*$
        await sql.raw(`DROP TABLE IF EXISTS "${junction}" CASCADE`).execute(trx);
      }).catch((err: Error) => {
        // Rethrown, not warned past: the relation rows that named it are gone in
        // this transaction, and committing them would orphan the table.
        throw new Error(
          `Cannot drop collection "${name}": its junction table ${junction} could not be ` +
            `dropped (${err.message}). Nothing has been deleted.`,
        );
      });
    }
    const { dropMaskView } = await import('./sealed-columns.js');
    await withLockTimeout(db, async (trx) => {
      // The view first, as a reader takes it: CASCADE would take it after the table.
      await dropMaskView(trx, tableName);
      // An imported collection is a view over a source table that is not ours:
      // the view goes, the source stays.
      const kind = await sql<{ relkind: string }>`
        SELECT c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = ${tableName}`.execute(trx);
      const what = kind.rows[0]?.relkind === 'v' ? 'VIEW' : 'TABLE';
      await sql.raw(`DROP ${what} IF EXISTS ${tableName} CASCADE`).execute(trx);
    });
  }

  /**
   * Every registered relation (`zvd_relations`), optionally only those touching
   * one collection. The read path extensions get in place of raw SQL on the
   * engine's metadata table, which `ctx.db` refuses.
   */
  static async getRelations(db: Database, collection?: string) {
    let q = db
      .selectFrom('zvd_relations')
      .select([
        'id',
        'name',
        'type',
        'source_collection',
        'source_field',
        'target_collection',
        'target_field',
        'junction_table',
      ])
      .orderBy('name');
    if (collection) {
      q = q.where((eb) =>
        eb.or([eb('source_collection', '=', collection), eb('target_collection', '=', collection)]),
      );
    }
    return q.execute();
  }

  // ── getCollections / getCollection ───────────────────────────────────────────

  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  static async getCollections(db: Database): Promise<any[]> {
    const now = Date.now();
    if (_collectionsListCache && now - _collectionsListCache.ts < METADATA_CACHE_TTL_MS) {
      return _collectionsListCache.data;
    }
    const genBefore = _cacheGen;
    const rows = await db
      .selectFrom('zvd_collections')
      .selectAll()
      .orderBy('sort')
      .orderBy('name')
      .execute();
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const normalized = (rows as any[]).map((row) => ({
      ...row,
      fields: typeof row.fields === 'string' ? JSON.parse(row.fields) : (row.fields ?? []),
    }));
    if (_cacheGen === genBefore) {
      _collectionsListCache = { data: normalized, ts: now };
    }
    return normalized;
  }

  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  static async getCollection(db: Database, name: string): Promise<any | null> {
    const now = Date.now();
    const cached = collectionCache.get(name);
    if (cached && now - cached.ts < METADATA_CACHE_TTL_MS) return cached.data;
    const genBefore = _cacheGen;
    const row = await db
      .selectFrom('zvd_collections')
      .selectAll()
      .where('name', '=', name)
      .executeTakeFirst();
    const result = row
      ? {
          ...row,
          fields:
            // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
            typeof (row as any).fields === 'string'
              ? // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
                JSON.parse((row as any).fields)
              : // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
                ((row as any).fields ?? []),
        }
      : null;
    if (_cacheGen === genBefore) {
      collectionCache.set(name, { data: result, ts: now });
    }
    return result;
  }

  static async updateCollectionMetadata(
    db: Database,
    name: string,
    updates: Partial<CollectionInput> & { defaultGrants?: false },
  ): Promise<void> {
    const row = await db
      .updateTable('zvd_collections')
      .set({
        ...(updates.displayName ? { display_name: updates.displayName } : {}),
        ...(updates.icon ? { icon: updates.icon } : {}),
        ...(updates.description !== undefined ? { description: updates.description } : {}),
        ...(updates.fields ? { fields: toJsonb(updates.fields) } : {}),
        // Only an extension's apply sets it (`setCollection`); null clears it.
        ...(updates.defaultGrants === false ? { default_grants: false } : {}),
        ...('writtenBy' in updates ? { written_by: updates.writtenBy ?? null } : {}),
        // ADR 0073: `{}` is none; a file that leaves it out clears it (`setCollection`).
        ...('translations' in updates ? { translations: toJsonb(updates.translations ?? {}) } : {}),
        updated_at: new Date(),
        // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      } as any)
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      .where('name' as any, '=', name)
      .returning('source_type')
      .executeTakeFirst();
    // Every path that adds, drops, renames or retypes a field records it here.
    // The search trigger first: it may add `search_text`, which the view must carry.
    // A virtual collection has no table for either.
    if (updates.fields && row?.source_type !== 'virtual') {
      await this.refreshSearchTrigger(db, name, updates.fields);
      const { sealColumns } = await import('./sealed-columns.js');
      await sealColumns(db, name, updates.fields);
    }
    DDLManager.invalidateCache(name);
  }

  /**
   * Point `<table>_search_trigger()` at the collection's current text fields.
   * Returns whether anything changed; a settled table costs two catalog reads.
   *
   * Adds `search_text` and its trigram index for a collection that gains its
   * first text field — but only on the pool, since the index is built
   * CONCURRENTLY, or for the table `createCollection` is creating in its
   * transaction. Inside any other transaction fields are only ever being
   * removed or renamed, which needs neither.
   */
  static async refreshSearchTrigger(
    db: Database,
    collectionName: string,
    fields?: { name: string; type: string }[],
    /** False from `createCollection`, for the table it just made; see the note there. */
    concurrently = true,
  ): Promise<boolean> {
    if (!SAFE_NAME_RE.test(collectionName)) return false;
    const tableName = this.getTableName(collectionName);
    const meta = await db
      .selectFrom('zvd_collections')
      .select('fields')
      .where('name', '=', collectionName)
      .executeTakeFirst();
    if (!meta) return false;
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const all: any[] =
      fields ?? (typeof meta.fields === 'string' ? JSON.parse(meta.fields) : (meta.fields ?? []));
    const names = all
      .filter((f) => SEARCH_FIELD_TYPES.has(f?.type) && SAFE_NAME_RE.test(f?.name ?? ''))
      .map((f) => f.name as string);

    const cols = await sql<{ attname: string }>`
      SELECT attname::text AS attname FROM pg_attribute
      WHERE attrelid = to_regclass(${tableName}) AND NOT attisdropped
        AND attname IN ('search_vector', 'search_text')
    `.execute(db);
    const has = new Set(cols.rows.map((c) => c.attname));
    const inTransaction = (db as unknown as { isTransaction?: boolean }).isTransaction === true;

    if (names.length > 0 && !has.has('search_text') && (!inTransaction || !concurrently)) {
      const { dropMaskView, sealColumns } = await import('./sealed-columns.js');
      await withLockTimeout(db, async (trx) => {
        await dropMaskView(trx, tableName);
        await sql
          .raw(`ALTER TABLE ${tableName} ADD COLUMN IF NOT EXISTS search_text text`)
          .execute(trx);
        await sealColumns(trx, collectionName, fields);
      });
      await buildIndex(
        db,
        `CREATE INDEX IF NOT EXISTS ${indexName(tableName, 'trgm')} ON ${tableName} USING GIN(search_text gin_trgm_ops)`,
        concurrently,
      );
      await db
        .updateTable('zvd_collections')
        .set({ has_trgm: true })
        .where('name', '=', collectionName)
        .execute();
      has.add('search_text');
    }

    const current = await sql<{ src: string | null; trg: boolean }>`
      SELECT (SELECT prosrc FROM pg_proc WHERE proname = ${`${tableName}_search_trigger`}
                AND pronamespace = current_schema()::regnamespace) AS src,
             EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = ${`${tableName}_search_update`}
                AND tgrelid = to_regclass(${tableName})) AS trg
    `.execute(db);
    const { src, trg } = current.rows[0] ?? { src: null, trg: false };

    if (names.length === 0 || !(has.has('search_vector') || has.has('search_text'))) {
      if (!trg) return false;
      await withLockTimeout(db, async (trx) => {
        await sql
          .raw(`DROP TRIGGER IF EXISTS ${tableName}_search_update ON ${tableName}`)
          .execute(trx);
      });
      return true;
    }

    const body = searchTriggerBody(names, has.has('search_vector'), has.has('search_text'));
    if (trg && src === body) return false;
    await withLockTimeout(db, async (trx) => {
      await sql
        .raw(
          `CREATE OR REPLACE FUNCTION ${tableName}_search_trigger() RETURNS trigger AS $$${body}$$ LANGUAGE plpgsql`,
        )
        .execute(trx);
      await sql
        .raw(`DROP TRIGGER IF EXISTS ${tableName}_search_update ON ${tableName}`)
        .execute(trx);
      await sql
        .raw(
          `CREATE TRIGGER ${tableName}_search_update BEFORE INSERT OR UPDATE ON ${tableName} ` +
            `FOR EACH ROW EXECUTE FUNCTION ${tableName}_search_trigger()`,
        )
        .execute(trx);
    });
    return true;
  }

  /**
   * `refreshSearchTrigger` over every collection, at boot. Collections
   * created before it carry the `NEW."field"` form, and one that already lost a
   * text field cannot be written until this runs.
   */
  static async reconcileSearchTriggers(db: Database): Promise<number> {
    const rows = await db
      .selectFrom('zvd_collections')
      .select('name')
      // A virtual collection has no table to put a trigger on.
      .where('source_type', '!=', 'virtual')
      .execute();
    let changed = 0;
    for (const { name } of rows) {
      if (await this.refreshSearchTrigger(db, name)) changed++;
    }
    return changed;
  }

  /**
   * Gives a column added to an existing table the key `createCollection` would
   * have given it — `UNIQUE (tenant_id, <col>)` for a `unique` field, nothing
   * otherwise. Every road that adds a column calls this right after it.
   *
   * Idempotent by DEFINITION, not by name: the DDL queue retries a failed job,
   * and the column's `ADD … IF NOT EXISTS` is a no-op the second time while a
   * bare `ADD UNIQUE` would stack a second key. A name check is no good either —
   * a renamed column keeps the constraint named after its old name.
   *
   * On the pool the index is built CONCURRENTLY and then attached
   * (`setTenantUniqueKey`): built inside `ADD UNIQUE` it held the table's
   * exclusive lock for the whole scan — readers and writers stalled 452 ms at
   * 1,000,000 rows (DR-37). Rows that repeat a value refuse it with 23505 and
   * leave no index. Handed a transaction (`keyBuildsInLock`), it is built in
   * the transaction, under the lock. Inside `deferIndexBuilds` a request is open,
   * and neither is acceptable: the build would wait on the request, or hold the
   * table's lock through it (v2 entry 8). The extension layer refuses it first.
   */
  static async addUniqueKey(
    db: Database,
    tableName: string,
    field: Pick<FieldConfig, 'name' | 'type' | 'unique'>,
  ): Promise<void> {
    const scoped = !(await this.readsTree(db, tableName));
    const key = fieldTypeRegistry.getUniqueKeyDDL(field, scoped);
    if (!key) return;
    if (heldIndexBuilds.getStore()) {
      throw new Error(`the unique key of ${tableName}.${field.name} is not built in a request`);
    }
    if (!keyBuildsInLock(db)) {
      await this.setTenantUniqueKey(db, tableName, [field.name], true);
      return;
    }
    const existing = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM pg_constraint k
      WHERE k.conrelid = to_regclass(quote_ident(${tableName})) AND k.contype IN ('u', 'p')
        AND k.conkey = ARRAY(
          SELECT a.attnum FROM unnest(${scoped ? ['tenant_id', field.name] : [field.name]}::text[]) WITH ORDINALITY AS c(name, i)
          JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attname = c.name ORDER BY c.i
        )::int2[]
    `.execute(db);
    if ((existing.rows[0]?.n ?? 0) > 0) return;
    await withLockTimeout(db, async (trx) => {
      await sql`ALTER TABLE ${sql.id(tableName)} ADD ${sql.raw(key)}`.execute(trx);
    });
  }

  /**
   * Adds (`on`) or drops the key `UNIQUE (tenant_id, …cols)` of an existing
   * table: a field's `unique` flag, or a collection file's `indexes` entry. The
   * index is built CONCURRENTLY, then attached as the constraint under a lock
   * timeout — the way `unique-key-reconcile.ts` widens old keys. Rows that
   * already repeat a value within a tenant fail the build with 23505, and the
   * INVALID index it leaves behind is dropped before the error goes up.
   */
  static async setTenantUniqueKey(
    db: Database,
    tableName: string,
    cols: readonly string[],
    on: boolean,
  ): Promise<void> {
    // ADR 0074 §6: a tree collection's key is instance-wide.
    const scoped = !(await this.readsTree(db, tableName));
    const found = await findTenantUniqueIndex(db, tableName, cols, scoped);
    if (on && !found?.constraint) {
      // The usual name may belong to the key of a column renamed away.
      const name =
        found?.index ??
        (await freeKeyName(db, `${tableName}_${scoped ? 'tenant_id_' : ''}${cols.join('_')}_key`));
      // Any failure — a duplicate in the build, a lock timeout in the
      // attach — drops the index: left unattached, it would go on refusing
      // duplicates while nothing says the key exists, out of reach of a removal.
      try {
        if (!found) await buildTenantUniqueIndex(db, tableName, cols, name, scoped);
        await withLockTimeout(db, async (trx) => {
          await sql`ALTER TABLE ${sql.id(tableName)} ADD CONSTRAINT ${sql.id(name)} UNIQUE USING INDEX ${sql.id(name)}`.execute(
            trx,
          );
        });
      } catch (err) {
        await sql`DROP INDEX CONCURRENTLY IF EXISTS ${sql.id(name)}`.execute(db);
        throw err;
      }
    } else if (!on && found) {
      if (found.constraint) {
        const constraint = found.constraint;
        await withLockTimeout(db, async (trx) => {
          await sql`ALTER TABLE ${sql.id(tableName)} DROP CONSTRAINT ${sql.id(constraint)}`.execute(
            trx,
          );
        });
      } else {
        await sql`DROP INDEX CONCURRENTLY IF EXISTS ${sql.id(found.index)}`.execute(db);
      }
    }
  }

  /** ADR 0074: does the collection of `tableName` read the tree? Read uncached: DDL paths only. */
  static async readsTree(db: Database, tableName: string): Promise<boolean> {
    const r = await sql<{ read_reach: string }>`
      SELECT read_reach FROM zvd_collections WHERE name = ${tableName.slice('zvd_'.length)}
    `.execute(db);
    return r.rows[0]?.read_reach === 'tree';
  }

  /**
   * ADR 0074: the unique keys `readReach: "tree"` would make instance-wide, each
   * with the records that hold one value in several units: what the 409 of
   * `setReach` is about, before it is asked. Read as the table's owner, past the
   * row rules, which the key does not know either. Ids and units, never values.
   */
  static async reachKeys(db: Database, name: string): Promise<ReachKey[]> {
    const tableName = this.getTableName(name);
    const { publishEveryTenant } = await import('../tenancy/index.js');
    return db.transaction().execute(async (trx) => {
      await publishEveryTenant(trx);
      const out: ReachKey[] = [];
      for (const { cols } of await uniqueKeysOf(trx, tableName)) {
        const [first, ...fields] = cols.split(',');
        if (first !== 'tenant_id' || fields.length === 0) continue;
        const key = sql.join(fields.map((f) => sql.id('t', f)));
        const found = await underCeiling(trx, () =>
          sql<{ repeated: number; id: string; tenant_id: string; tenant_name: string | null }>`
            WITH held AS (
              SELECT t.id, t.tenant_id,
                     count(*) OVER (PARTITION BY ${key}) AS n,
                     dense_rank() OVER (ORDER BY ${key}) AS value
                FROM ${sql.table(tableName)} t
               WHERE ${sql.join(
                 fields.map((f) => sql`${sql.id('t', f)} IS NOT NULL`),
                 sql` AND `,
               )}
            ), repeated AS (SELECT * FROM held WHERE n > 1)
            SELECT (SELECT count(DISTINCT value)::int FROM repeated) AS repeated,
                   r.id::text AS id, r.tenant_id::text AS tenant_id, u.name AS tenant_name
              FROM repeated r LEFT JOIN zv_tenants u ON u.id = r.tenant_id
             ORDER BY r.value, u.name, r.id
             LIMIT ${REACH_KEY_RECORDS}`.execute(trx),
        );
        if (found === TOO_COSTLY) out.push({ fields, repeated: null, records: [] });
        else {
          out.push({
            fields,
            repeated: found.rows[0]?.repeated ?? 0,
            records: found.rows.map(({ id, tenant_id, tenant_name }) => ({
              id,
              tenant_id,
              tenant_name,
            })),
          });
        }
      }
      return out;
    });
  }

  /**
   * ADR 0074: change a collection's `readReach` / `writeReach`. A value left
   * out keeps the stored one; `writeReach: "tree"` without `readReach: "tree"`
   * is refused (422).
   *
   * A change of `readReach` rebuilds every unique key first (§6): instance-wide
   * `(…cols)` for `tree`, `(tenant_id, …cols)` for `member`, built CONCURRENTLY
   * beside the old ones. Rows that already repeat a value across units refuse
   * the change (409, naming the column, never the rows) before anything else
   * moved. Then, in one transaction, the new keys replace the old, the stored
   * reach changes, and `applyTenantRLS` rewrites the policies from it.
   *
   * On the pool: a CONCURRENTLY build refuses a transaction.
   */
  static async setReach(
    db: Database,
    name: string,
    want: { readReach?: Reach; writeReach?: Reach },
  ): Promise<{ readReach: Reach; writeReach: Reach; changed: boolean }> {
    if ((db as unknown as { isTransaction?: boolean }).isTransaction) {
      throw new Error('DDLManager.setReach must run on the pool: it builds keys CONCURRENTLY.');
    }
    const tableName = this.getTableName(name);
    const cur = await sql<{ read_reach: Reach; write_reach: Reach }>`
      SELECT read_reach, write_reach FROM zvd_collections WHERE name = ${name}
    `.execute(db);
    const row = cur.rows[0];
    if (!row) throw new ReachRefusal(404, `Collection '${name}' not found`);
    const next = {
      readReach: want.readReach ?? row.read_reach,
      writeReach: want.writeReach ?? row.write_reach,
    };
    if (!reachHolds(next)) throw new ReachRefusal(422, WRITE_REACH_NEEDS_READ_TEXT);
    if (next.readReach === row.read_reach && next.writeReach === row.write_reach) {
      return { ...next, changed: false };
    }
    const swaps =
      next.readReach === row.read_reach
        ? []
        : await rebuildUniqueKeys(db, tableName, next.readReach === 'tree');
    try {
      await withLockTimeout(db, async (trx) => {
        for (const k of swaps) {
          await sql`ALTER TABLE ${sql.id(tableName)} ADD CONSTRAINT ${sql.id(k.to)} UNIQUE USING INDEX ${sql.id(k.to)}`.execute(
            trx,
          );
          await sql`ALTER TABLE ${sql.id(tableName)} DROP CONSTRAINT ${sql.id(k.from)}`.execute(
            trx,
          );
        }
        await sql`
          UPDATE zvd_collections
             SET read_reach = ${next.readReach}, write_reach = ${next.writeReach}, updated_at = now()
           WHERE name = ${name}
        `.execute(trx);
        const { applyTenantRLS, reconcileSatelliteTreeRead } = await import('../tenancy/index.js');
        if (await this.tableExists(trx, name)) {
          await applyTenantRLS(trx, tableName, { deferIndexes: true });
        }
        // Its m2m links read as its rows do (ADR 0079 d5): each junction it is
        // the source of takes the new read set in the same commit.
        const junctions = await sql<{ t: string }>`
          SELECT DISTINCT junction_table AS t FROM zvd_relations
           WHERE type = 'm2m' AND source_collection = ${name}
             AND to_regclass(format('public.%I', junction_table)) IS NOT NULL
        `.execute(trx);
        for (const { t } of junctions.rows) {
          if (!DDLManager.isEngineJunction(t)) continue;
          await applyTenantRLS(trx, t, { deferIndexes: true, junctionOf: name });
        }
        await reconcileSatelliteTreeRead(trx);
      });
    } catch (err) {
      for (const k of swaps) {
        await sql`DROP INDEX CONCURRENTLY IF EXISTS ${sql.id(k.to)}`.execute(db).catch(() => {});
      }
      throw err;
    }
    this.invalidateCache(name);
    return { ...next, changed: true };
  }

  /**
   * Brings an existing column's default, unique key and indexes to what
   * `field` says, as `createCollection` and `addField` would have built them.
   * Only the keys named in `keys` are touched; metadata is the caller's.
   *
   * The builds run CONCURRENTLY (outside any transaction), so the table keeps
   * taking writes while an index is built over existing rows. A unique key is
   * built as an index first, then attached as the constraint under a lock
   * timeout — the way `unique-key-reconcile.ts` widens old keys. Rows that
   * already repeat a value within a tenant fail the build with 23505, and the
   * INVALID index it leaves behind is dropped before the error goes up.
   */
  static async setFieldKeys(
    db: Database,
    collectionName: string,
    field: FieldConfig,
    keys: ReadonlyArray<string>,
  ): Promise<void> {
    const tableName = this.getTableName(collectionName);
    const typeDef = fieldTypeRegistry.get(field.type);
    if (!typeDef || typeDef.db.virtual) throw new Error(`"${field.name}" has no column`);

    if (keys.includes('defaultValue')) {
      const value =
        field.defaultValue != null
          ? fieldDefaultSql(field.defaultValue, field, typeDef)
          : typeDef.db.defaultValue != null
            ? renderSqlDefault(typeDef.db.defaultValue)
            : null;
      await withLockTimeout(db, async (trx) => {
        await sql
          .raw(
            value === null
              ? `ALTER TABLE "${tableName}" ALTER COLUMN "${field.name}" DROP DEFAULT`
              : `ALTER TABLE "${tableName}" ALTER COLUMN "${field.name}" SET DEFAULT ${value}`,
          )
          .execute(trx);
      });
    }

    if (keys.includes('unique')) {
      await this.setTenantUniqueKey(db, tableName, [field.name], field.unique === true);
    }

    if (keys.includes('indexed')) {
      if (field.indexed) {
        const plain = fieldTypeRegistry.getIndexDDL(tableName, field);
        if (plain) await buildIndex(db, plain);
        const tenant = fieldTypeRegistry.getTenantIndexDDL(tableName, field);
        if (tenant) await buildIndex(db, tenant);
      } else {
        await sql
          .raw(`DROP INDEX CONCURRENTLY IF EXISTS ${indexName(tableName, `tenant_${field.name}`)}`)
          .execute(db);
        // A type with its own index method (GIN, GiST…) gets that index
        // whatever `indexed` says; only the btree one is the flag's.
        if (!typeDef.db.indexType) {
          await sql
            .raw(`DROP INDEX CONCURRENTLY IF EXISTS ${indexName(tableName, field.name)}`)
            .execute(db);
        }
      }
    }
    this.invalidateCache(collectionName);
  }

  // ── addField ─────────────────────────────────────────────────────────────────

  static async addField(
    db: Database,
    collectionName: string,
    field: z.input<typeof FieldSchema>,
  ): Promise<void> {
    const validated = FieldSchema.parse(field);
    // An extension's apply reaches here through `runAddField`, which checks it is
    // the owner; any other caller adds no flag to a collection nobody owns.
    if (validated.writtenBy !== undefined) {
      const meta = await db
        .selectFrom('zvd_collections')
        .select('owner_extension')
        .where('name', '=', collectionName)
        .executeTakeFirst();
      if (!meta?.owner_extension) throw new Error(writtenByNeedsOwner(collectionName));
    }
    // Here, not in each route: the schema-branch merge called this layer's
    // building blocks with a name no route had checked.
    if (RESERVED_FIELD_NAMES.has(validated.name)) {
      throw new Error(`"${validated.name}" is a system column`);
    }
    if (!fieldTypeRegistry.has(validated.type)) {
      throw new Error(`Unknown field type: "${validated.type}"`);
    }
    const tableName = this.getTableName(collectionName);
    if (!(await this.tableExists(db, collectionName))) {
      throw new Error(`Collection '${collectionName}' not found`);
    }
    // One add of a name at a time, from its ADD to its append: they are two
    // transactions, the key built CONCURRENTLY between them (DR-37). A second
    // add found the first's column, recorded its own type for it, and the first
    // answered success without writing (A15). A caller's transaction holds the
    // ADD's lock to its commit, the append included, and needs no other.
    const held = async () => {
      await this.addFieldHeld(db, collectionName, tableName, validated);
      return true;
    };
    const ran = (db as unknown as { isTransaction?: boolean }).isTransaction
      ? await held()
      : await tryAdvisoryLock(db, `zveltio:add-field:${tableName}.${validated.name}`, held);
    if (!ran) {
      throw duplicateField(
        `Field "${validated.name}" is being added to collection "${collectionName}"`,
      );
    }
  }

  private static async addFieldHeld(
    db: Database,
    collectionName: string,
    tableName: string,
    validated: z.output<typeof FieldSchema>,
  ): Promise<void> {
    // Before any DDL: a refused add must not have built a key on the column.
    const meta = await db
      .selectFrom('zvd_collections')
      .selectAll()
      .where('name', '=', collectionName)
      .executeTakeFirst();
    const rawFields: unknown =
      typeof meta?.fields === 'string' ? JSON.parse(meta.fields) : meta?.fields;
    const siblings = Array.isArray(rawFields) ? (rawFields as FieldConfig[]) : [];
    const recorded = siblings.find((f) => f.name === validated.name);
    if (recorded) {
      // The same field again is a retried job whose append committed: done.
      if (Bun.deepEquals(FieldSchema.safeParse(recorded).data, validated)) return;
      throw duplicateField(
        `Field "${validated.name}" already exists in collection "${collectionName}"`,
      );
    }
    const colDDL = fieldTypeRegistry.getColumnDDL(validated as FieldConfig, siblings);
    const { dropMaskView, sealColumns, storedFields } = await import('./sealed-columns.js');
    // The column is a catalog change; its unique key is built after the
    // commit, CONCURRENTLY, unless handed a transaction (`keyBuildsInLock`).
    const keyInLock = keyBuildsInLock(db);
    let created = false;
    if (colDDL) {
      await ensurePgExtensions(db, [validated as FieldConfig]);
      await withLockTimeout(db, async (trx) => {
        await dropMaskView(trx, tableName);
        // The lock the ADD takes, taken before the check so the check holds.
        await sql`LOCK TABLE ${sql.id(tableName)} IN ACCESS EXCLUSIVE MODE`.execute(trx);
        const had = await sql<{ n: number }>`
          SELECT count(*)::int AS n FROM pg_attribute
           WHERE attrelid = to_regclass(quote_ident(${tableName}))
             AND attname = ${validated.name} AND NOT attisdropped
        `.execute(trx);
        created = had.rows[0]?.n === 0;
        await sql`ALTER TABLE ${sql.id(tableName)} ADD COLUMN IF NOT EXISTS ${sql.raw(colDDL)}`.execute(
          trx,
        );
        forgetJsonbColumns(tableName);
        // Sealed with the ADD, not after it: on a sealed table every other
        // column is granted one by one, and an unserved one must never be.
        await sealColumns(trx, collectionName, [
          ...(await storedFields(trx, collectionName)),
          validated,
        ]);
        if (keyInLock) await this.addUniqueKey(trx, tableName, validated as FieldConfig);
      });
    }
    let fields: FieldConfig[] | null;
    try {
      if (colDDL && !keyInLock) await this.addUniqueKey(db, tableName, validated as FieldConfig);
      const indexDDL = fieldTypeRegistry.getIndexDDL(tableName, validated as FieldConfig);
      if (indexDDL) await buildIndex(db, indexDDL);
      // A field added to an existing collection gets the same pair as one created
      // with it. Both sites, because the repository has been bitten by a fix that
      // landed on only one of two paths before.
      const tenantIndexDDL = fieldTypeRegistry.getTenantIndexDDL(
        tableName,
        validated as FieldConfig,
      );
      if (tenantIndexDDL) await buildIndex(db, tenantIndexDDL);
      // Read and written under the row's lock: two adds on one collection each
      // wrote back the list they had read, and the later one lost the other's field.
      const append = async (trx: Database) => {
        const row = await trx
          .selectFrom('zvd_collections')
          .selectAll()
          .where('name', '=', collectionName)
          .forUpdate()
          .executeTakeFirst();
        if (!row) return null;
        const raw: unknown = row.fields;
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        const list: FieldConfig[] = Array.isArray(parsed) ? parsed : [];
        if (list.some((f) => f.name === validated.name)) return null;
        list.push(validated as FieldConfig);
        await trx
          .updateTable('zvd_collections')
          .set({ fields: toJsonb(list), updated_at: new Date() })
          .where('name', '=', collectionName)
          .execute();
        // With the metadata, not after it: a rebuild that read the fields before
        // this one was among them has taken the seal off its column, and from
        // the commit on the column may hold values.
        if (colDDL) await sealColumns(trx, collectionName, list);
        return list;
      };
      fields = (db as unknown as { isTransaction?: boolean }).isTransaction
        ? await append(db)
        : await db.transaction().execute(append);
    } catch (err) {
      // Refused as a whole, as when the key was built with the ADD and the
      // metadata written with it: the column this call created goes, with any
      // index on it. One that was already there (a retried job, a column outside
      // the metadata) may hold rows, and stays.
      if (created) {
        await withLockTimeout(db, async (trx) => {
          await dropMaskView(trx, tableName);
          await sql`ALTER TABLE ${sql.id(tableName)} DROP COLUMN IF EXISTS ${sql.id(validated.name)}`.execute(
            trx,
          );
          forgetJsonbColumns(tableName);
          await sealColumns(trx, collectionName, await storedFields(trx, collectionName));
        }).catch((e) =>
          console.warn(
            `[ddl] ${tableName}.${validated.name}: the column of a refused field could not be ` +
              `dropped: ${(e as Error).message}`,
          ),
        );
      }
      throw err;
    }
    // What `updateCollectionMetadata` does after its write, on the pool: the
    // search trigger may add `search_text` and build its index CONCURRENTLY.
    if (fields) {
      await this.refreshSearchTrigger(db, collectionName, fields);
      await sealColumns(db, collectionName, fields);
    }
    this.invalidateCache(collectionName);
  }

  /**
   * Deletes the rules naming a field that is being dropped and rebuilds the
   * row-rule policy without them — in the drop's transaction, before the DROP
   * COLUMN: Postgres refuses to drop a column the policy names. Left behind,
   * the rules reached a field later added under the same name. Caches go after
   * the commit (`forgetFieldRules`).
   */
  static async dropFieldRules(db: Database, collection: string, field: string): Promise<void> {
    // A `*` rule's term names the column on every table that has it. Not ours
    // to delete, nor to rebuild the policy without (that lifts the rule here):
    // refused before any DDL, instead of Postgres' "other objects depend on it".
    const { starRulesNamingColumn } = await import('../tenancy/index.js');
    const blocking = await starRulesNamingColumn(db, collection, field);
    if (blocking.length > 0) {
      const { FieldChangeError } = await import('./field-changes.js');
      throw new FieldChangeError(
        `Field '${field}' is used by row rule${blocking.length > 1 ? 's' : ''} ` +
          `${blocking.join(', ')} (collection '*'). Edit or remove the rule first.`,
        409,
      );
    }
    let rowRules = 0;
    for (const [table, col, fieldCol] of FIELD_RULE_TABLES) {
      const gone = await sql`DELETE FROM ${sql.id(table)}
                              WHERE ${sql.id(col)} = ${collection} AND ${sql.id(fieldCol)} = ${field}
                              RETURNING 1`.execute(db);
      if (table === 'zvd_rls_policies') rowRules = gone.rows.length;
    }
    if (rowRules > 0) {
      const { applyRowRulePolicy } = await import('../tenancy/index.js');
      await applyRowRulePolicy(db, collection);
    }
  }

  /** After the commit that changed a collection's field rules: a read before it would re-cache the old ones. */
  static async forgetFieldRules(collection: string): Promise<void> {
    const tenancy = await import('../tenancy/index.js');
    await tenancy.invalidateColumnPermCache(collection);
    await tenancy.invalidateRlsCache(collection);
    invalidateRulesCache(collection);
  }

  // ── removeField ──────────────────────────────────────────────────────────────

  static async removeField(db: Database, collectionName: string, fieldName: string): Promise<void> {
    if (!/^[a-z][a-z0-9_]*$/.test(fieldName)) {
      throw new Error(`Invalid field name: "${fieldName}".`);
    }
    if (SYSTEM_COLUMNS.has(fieldName)) {
      throw new Error(`"${fieldName}" is a system column`);
    }
    const tableName = this.getTableName(collectionName);
    if (!(await this.tableExists(db, collectionName))) {
      throw new Error(`Collection '${collectionName}' not found`);
    }
    const { dropMaskView, sealColumns, storedFields } = await import('./sealed-columns.js');
    await withLockTimeout(db, async (trx) => {
      await dropMaskView(trx, tableName);
      await DDLManager.dropFieldRules(trx, collectionName, fieldName);
      await sql`ALTER TABLE ${sql.id(tableName)} DROP COLUMN IF EXISTS ${sql.id(fieldName)}`.execute(
        trx,
      );
      await sealColumns(
        trx,
        collectionName,
        (await storedFields(trx, collectionName)).filter((f) => f.name !== fieldName),
      );
    });
    const existing = await this.getCollection(db, collectionName);
    if (existing) {
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const fields: any[] =
        typeof existing.fields === 'string' ? JSON.parse(existing.fields) : (existing.fields ?? []);
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const updated = fields.filter((f: any) => f.name !== fieldName);
      await this.updateCollectionMetadata(db, collectionName, { fields: updated });
    }
    this.invalidateCache(collectionName);
    // Handed a transaction (the DDL queue), its owner does this after the commit.
    if (!(db as unknown as { isTransaction?: boolean }).isTransaction) {
      await DDLManager.forgetFieldRules(collectionName);
    }
  }

  // ── previewCollection ────────────────────────────────────────────────────────

  /** Returns the exact SQL that `createCollection` would run, including
   *  FK constraints for relation fields — used by the Studio "Preview" dialog. */
  static async previewCollection(schema: CollectionInput): Promise<{ sql: string[] }> {
    const SAFE_NAME = /^[a-z][a-z0-9_]*$/;
    if (!SAFE_NAME.test(schema.name)) throw new Error(`Invalid collection name: "${schema.name}"`);
    const tableName = `zvd_${schema.name}`;
    const statements: string[] = [];

    const userCols = schema.fields
      .map((f) => {
        // Relation fields: show FK column in preview
        if (RELATION_FK_TYPES.has(f.type) && f.options?.related_collection) {
          const targetTable = `zvd_${f.options.related_collection}`;
          const onDelete = String(f.options?.on_delete ?? 'SET NULL').toUpperCase();
          return `  "${f.name}" UUID REFERENCES "${targetTable}"(id) ON DELETE ${onDelete}`;
        }
        // The same column DDL createCollection writes, per-field defaults included.
        const colDDL = fieldTypeRegistry.getColumnDDL(
          f as FieldConfig,
          schema.fields as FieldConfig[],
        );
        return colDDL ? `  ${colDDL}` : null;
      })
      .filter((s): s is string => s !== null);
    // …and the same per-tenant unique keys, after the columns as there.
    const uniqueKeys = schema.fields
      .filter((f) => !RELATION_FK_TYPES.has(f.type) || !f.options?.related_collection)
      .map((f) => fieldTypeRegistry.getUniqueKeyDDL(f as FieldConfig, schema.readReach !== 'tree'))
      .filter((s): s is string => s !== null)
      .map((k) => `  ${k}`);

    statements.push(
      `CREATE TABLE IF NOT EXISTS ${tableName} (\n${[...SYSTEM_COLUMN_DDL.map((c) => `  ${c}`), ...userCols, ...uniqueKeys].join(',\n')}\n);`,
    );

    statements.push(
      `CREATE INDEX IF NOT EXISTS ${indexName(tableName, 'created_at')} ON ${tableName}(created_at DESC);`,
    );
    statements.push(
      `CREATE INDEX IF NOT EXISTS ${indexName(tableName, 'tenant_id')} ON ${tableName}(tenant_id);`,
      // The composite every list endpoint needs: `ORDER BY created_at DESC` for
      // one tenant. Without it the planner walks `created_at` and throws away
      // the other tenants' rows — 6 408 discarded to return 25, on a table with
      // 63 tenants. See the note in tenant-manager.applyTenantRLS.
      `CREATE INDEX IF NOT EXISTS ${indexName(tableName, 'tenant_created')} ON ${tableName}(tenant_id, created_at DESC);`,
      // The keyset the sync pull walks, for the same reason (see applyTenantRLS).
      `CREATE INDEX IF NOT EXISTS ${indexName(tableName, 'tenant_updated')} ON ${tableName}(tenant_id, updated_at, (id::text COLLATE "C"));`,
    );

    for (const field of schema.fields) {
      if (RELATION_FK_TYPES.has(field.type)) {
        statements.push(
          `CREATE INDEX IF NOT EXISTS ${indexName(tableName, field.name)} ON ${tableName}("${field.name}");`,
        );
        continue;
      }
      for (const ddl of [
        fieldTypeRegistry.getIndexDDL(tableName, field as FieldConfig),
        fieldTypeRegistry.getTenantIndexDDL(tableName, field as FieldConfig),
      ]) {
        if (ddl) statements.push(`${ddl};`);
      }
    }

    statements.push(`ALTER TABLE ${tableName} ADD COLUMN IF NOT EXISTS search_vector tsvector;`);
    statements.push(
      `CREATE INDEX IF NOT EXISTS ${indexName(tableName, 'search')} ON ${tableName} USING GIN(search_vector);`,
    );
    statements.push(`-- Per-table updated_at trigger`);
    statements.push(
      `CREATE OR REPLACE FUNCTION ${tableName}_touch_updated_at() RETURNS TRIGGER AS $$ BEGIN NEW.updated_at = NOW(); RETURN NEW; END; $$ LANGUAGE plpgsql;`,
    );
    statements.push(
      `CREATE TRIGGER update_${tableName}_updated_at BEFORE UPDATE ON ${tableName} FOR EACH ROW EXECUTE FUNCTION ${tableName}_touch_updated_at();`,
    );
    statements.push(`${syncTombstoneTrigger(tableName)};`);

    // Show relation registrations in preview
    const relFields = schema.fields.filter(
      (f) => RELATION_FK_TYPES.has(f.type) && f.options?.related_collection,
    );
    if (relFields.length > 0) {
      statements.push(`-- Relation metadata`);
      for (const f of relFields) {
        statements.push(
          `INSERT INTO zvd_relations (name, type, source_collection, source_field, target_collection, target_field) ` +
            `VALUES ('${schema.name}_${f.name}', 'm2o', '${schema.name}', '${f.name}', '${f.options!.related_collection}', 'id');`,
        );
      }
    }

    return { sql: statements };
  }

  // ── introspectTable ──────────────────────────────────────────────────────────

  private static pgTypeToFieldType(udtName: string, dataType: string): string {
    const udt = (udtName || '').toLowerCase();
    const dt = (dataType || '').toLowerCase();
    if (udt === 'uuid') return 'uuid';
    if (udt === 'bool') return 'boolean';
    if (udt === 'int2' || udt === 'int4' || udt === 'int8') return 'integer';
    if (udt === 'numeric' || udt === 'float4' || udt === 'float8') return 'number';
    if (udt === 'date') return 'date';
    if (udt === 'timestamp' || udt === 'timestamptz') return 'datetime';
    if (udt === 'jsonb' || udt === 'json') return 'json';
    if (dt === 'array' || udt.startsWith('_')) return 'tags';
    if (udt === 'tsvector') return 'text';
    return 'text';
  }

  /**
   * Reads field metadata from information_schema, including FK references
   * via the constraint tables — that's how introspected fields get
   * `options.related_collection` populated for sync-schema flows.
   */
  /**
   * Every physical column of a collection's table the request role may read,
   * system columns included, in table order — `[]` when the table is not there.
   *
   * `introspectTable` answers the USER fields and skips `id`, `created_at` and
   * the rest; a caller that checks a name against the table (a page sorting on
   * `created_at`, a record addressed by `id`) needs all of them. The engine
   * runs this on its own view of the catalog.
   */
  static async columnNames(db: Database, collectionName: string): Promise<string[]> {
    const tableName = this.getTableName(collectionName);
    const cols = await sql<{ column_name: string }>`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ${tableName}
      ORDER BY ordinal_position
    `.execute(db);
    const names = cols.rows.map((r) => r.column_name);
    // A sealed column (073) is not one the request role may name in a SELECT:
    // an extension building `select(columnNames)` would get 42501 for it.
    const readable = await readableColumns(db, tableName);
    return readable ? names.filter((n) => readable.includes(n)) : names;
  }

  static async introspectTable(db: Database, collectionName: string): Promise<FieldConfig[]> {
    const tableName = this.getTableName(collectionName);
    const SYSTEM_COLS = SYSTEM_COLUMNS;

    // Fetch column info
    const cols = await sql<{
      column_name: string;
      data_type: string;
      udt_name: string;
      is_nullable: string;
    }>`
      SELECT column_name, data_type, udt_name, is_nullable
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ${tableName}
      ORDER BY ordinal_position
    `.execute(db);

    const fks = await sql<{
      column_name: string;
      foreign_table_name: string;
    }>`
      SELECT
        kcu.column_name,
        ccu.table_name AS foreign_table_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
      JOIN information_schema.constraint_column_usage ccu
        ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_schema = 'public'
        AND tc.table_name = ${tableName}
        AND ccu.table_name != 'user'
    `.execute(db);

    // Map column_name → related zvd_ collection name (strip zvd_ prefix)
    const fkMap = new Map<string, string>();
    for (const fk of fks.rows) {
      if (fk.foreign_table_name.startsWith('zvd_')) {
        fkMap.set(fk.column_name, fk.foreign_table_name.slice(4)); // strip 'zvd_'
      }
    }

    return cols.rows
      .filter((r) => !SYSTEM_COLS.has(r.column_name))
      .map((r) => {
        const relatedCollection = fkMap.get(r.column_name);
        if (relatedCollection) {
          return {
            name: r.column_name,
            type: 'm2o',
            required: r.is_nullable === 'NO',
            options: { related_collection: relatedCollection },
          } as FieldConfig;
        }
        return {
          name: r.column_name,
          type: this.pgTypeToFieldType(r.udt_name, r.data_type),
          required: r.is_nullable === 'NO',
        } as FieldConfig;
      });
  }

  static async syncFieldsFromDB(db: Database, collectionName: string): Promise<number> {
    const meta = await this.getCollection(db, collectionName);
    if (!meta) return 0;
    const existing = typeof meta.fields === 'string' ? JSON.parse(meta.fields) : meta.fields;
    if (Array.isArray(existing) && existing.length > 0) return 0;
    if (!(await this.tableExists(db, collectionName))) return 0;
    const fields = await this.introspectTable(db, collectionName);
    if (fields.length === 0) return 0;
    await db
      .updateTable('zvd_collections')
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      .set({ fields: toJsonb(fields), updated_at: new Date() } as any)
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      .where('name' as any, '=', collectionName)
      .execute();
    // As in `updateCollection`: the fields just recorded decide what is sealed
    // and what the masking view carries, which until now waited for the next boot.
    await this.refreshSearchTrigger(db, collectionName, fields);
    const { sealColumns } = await import('./sealed-columns.js');
    await sealColumns(db, collectionName, fields);
    this.invalidateCache(collectionName);
    return fields.length;
  }

  static async registerMetadata(db: Database, definition: CollectionDefinition): Promise<void> {
    await db
      .insertInto('zvd_collections')
      .values({
        name: definition.name,
        display_name: definition.displayName || definition.name,
        icon: definition.icon || 'Table',
        route_group: definition.routeGroup || 'private',
        is_permissioned: definition.isPermissioned ?? true,
        is_system: definition.isSystem ?? false,
        schema_locked: definition.schemaLocked ?? false,
        sort: definition.sort ?? 99,
        singular_name: definition.singularName || definition.name,
        description: definition.description || null,
        fields: toJsonb(definition.fields),
        translations: toJsonb(definition.translations ?? {}),
        read_reach: definition.readReach ?? 'member',
        write_reach: definition.writeReach ?? 'member',
      })
      .onConflict((oc) =>
        oc.column('name').doUpdateSet({
          display_name: definition.displayName || definition.name,
          fields: toJsonb(definition.fields),
          read_reach: definition.readReach ?? 'member',
          write_reach: definition.writeReach ?? 'member',
          updated_at: new Date(),
        }),
      )
      .execute();
    // The row's reach into its satellites' tree read, and any stale name out of
    // it: a member collection must not inherit a tree name's policy (ADR 0075).
    const { reconcileSatelliteTreeRead } = await import('../tenancy/index.js');
    await reconcileSatelliteTreeRead(db);
    DDLManager.invalidateCache(definition.name);
  }
}
