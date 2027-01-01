/**
 * Write pipeline for the CRUD data path (H-05 split of `routes/data.ts`).
 *
 * Everything on the write side EXCEPT the per-handler pre/post hook calls
 * (which are tightly interleaved with the route flow and stay inline):
 *
 *  - `processInput`   — validate + deserialize + encrypt incoming field values
 *  - `mapPgError` / `handlePgErrors` — translate Postgres SQLSTATEs into 4xx
 *  - `afterWrite`     — revision log + webhook + realtime + cache + flows + events
 *  - `getVirtualConfig`, `getDb`, `writeTransaction`, `runAtomic`, `isUuid`
 *
 * Every branch, string, SQLSTATE mapping and side-effect ordering is
 * byte-identical to the pre-split inline helpers — zero behaviour change.
 */

import { asEngineRole } from '../role-window.js';
import { jsonText } from '../jsonb.js';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager, ROW_TENANT_SQL, SYSTEM_COLUMNS } from './ddl-manager.js';
import { fieldTypeRegistry } from './field-type-registry.js';
import {
  getValidationDb,
  getValidationRules,
  unitsWithRules,
  validateRecord,
} from '../validation-engine.js';
import {
  type FieldAad,
  decryptField,
  encryptField,
  encryptFieldUnbound,
  isEncryptedValue,
  maybeEncrypt,
} from './field-crypto.js';
import { type ChangeEvent, enqueueChangeEvent, withSubscriberLookup } from '../webhooks.js';
import { broadcastEvent } from '../../routes/ws.js';
import { realtimeBus } from '../runtime/index.js';
import { broadcastDataEvent } from '../../routes/realtime.js';
import { engineEvents } from '../runtime/index.js';
import { invalidateQueryCache } from './query-cache.js';
import { DEFAULT_TENANT_ID } from '../route-db.js';
import { linkFields } from './link-targets.js';
import { parseAnyLinks } from './m2a.js';
import { engineLinks, linkErrors, parseLinks, requiredRefusal } from './m2m-write.js';
import { normalizeFields, servedValues, withBytesAsBase64, withheldColumns } from './shape.js';
import type { CollectionDef } from './types.js';
import { writtenByProblem } from './written-by.js';
import { ownedFileFields } from './owned-files.js';
import { sqlState } from '../../db/bun-sql-quirks.js';
import {
  columnGuardRefusal,
  type FieldError,
  fieldError,
  problem,
  ProblemException,
  underPointer,
} from '../problem.js';
import type { DynamicDB } from '../../db/dynamic-types.js';
import { readableColumns, readSource, withEngineColumns } from '../../db/dynamic.js';
import {
  getCurrentTenantTrx,
  getCurrentTrxTenant,
  inRowUnit,
  inWriteUnit,
  onAfterCommit,
  withCollectionRead,
  writesOtherUnits,
} from '../tenancy/index.js';
import {
  isVirtualId,
  type VirtualConfig,
  VirtualRecordChanged,
  VirtualSourceError,
  virtualAuthAad,
} from '../virtual-collection-adapter.js';

/** Returns the tenant-isolated transaction DB when in multi-tenant mode, else
 * the pool. */
export function getDb(c: Context, fallback: Database): Database {
  return c.get('tenantTrx') ?? fallback;
}

/** The current request's tenant id (null in single-tenant mode). */
export function getTenantId(c: Context): string | null {
  return c.get('tenant')?.id ?? null;
}

/** Type-erased view of a Database for querying a dynamic (user-created) table
 * whose columns are only known at runtime. Kysely's schema-typed builder can't
 * express `selectFrom(runtimeTableName)`, so callers go through this single
 * documented escape hatch (`DynamicDB` is the one tracked survivor) instead of
 * scattering `as any` across every handler. */
export function dynamicDb(db: Database): DynamicDB {
  return db as unknown as DynamicDB;
}

/**
 * `selectFrom(table)` with every column the request role may read: the masking
 * view's `*` (L37 layer 3), or the table's — unless the table is sealed (layer
 * 2) and `SELECT *` would be refused.
 */
export async function selectReadable(db: Database, table: string): Promise<DynamicDB> {
  const { from, view, version } = await readSource(db, table);
  if (view) return dynamicDb(db).selectFrom(from).selectAll().modifyEnd(version);
  const cols = await readableColumns(db, table);
  const q = dynamicDb(db).selectFrom(table);
  return cols ? q.select(cols) : q.selectAll();
}

/**
 * The engine's own statements on a collection, for a caller who may write it
 * but not read it (`canRead` false): run inside `withCollectionRead`, or the
 * SELECT policy filters the before-row and the `WHERE id = …` of an update or
 * delete to nothing, and refuses `RETURNING` 42501. A caller who can read needs
 * no window.
 *
 * A write's `RETURNING *` inside the window is the row the engine hands to what
 * follows the write — revisions, webhooks, flows, realtime, listeners. It is
 * the engine's: the handler answers a caller who cannot read with the id alone.
 */
export function engineRead<T>(
  canRead: boolean,
  db: Database,
  collection: string,
  fn: () => Promise<T>,
): Promise<T> {
  // And every column (`withEngineColumns`): the row is the engine's, not the caller's.
  const own = () => withEngineColumns(db, fn);
  return canRead ? own() : withCollectionRead(db, collection, own);
}

/**
 * The transaction a data API write runs in: the tenant transaction its caller
 * opened and the async context holds — the request's (`tenantMiddleware`) or a
 * job's (`withTenantIsolation`). Only that one carries the caller's tenant,
 * identity and RLS role, runs `onAfterCommit` work after its COMMIT, and is
 * what `ctx.db` in a `record.*` listener resolves to.
 *
 * A write handed anything else is refused, never given a transaction of its
 * own. One was, on the pool (ADR 0035 slice 1), and it was none of those
 * things: the realtime broadcasts, the bus and the cache invalidation ran
 * before its COMMIT — for rows a refused enqueue then rolled back — listeners
 * met the pool, and the data flows lost the race to the COMMIT and never ran.
 * No caller reaches the data API without its transaction; this keeps it so.
 */
export function writeTransaction(trx: Database | null | undefined): Database {
  if (trx && trx === getCurrentTenantTrx()) return trx;
  throw new Error(
    "A data API write runs in its caller's tenant transaction (the request's, or a job's " +
      'withTenantIsolation), and it was handed none: refused.',
  );
}

/** Run `fn` in the write's transaction (`writeTransaction`). */
export async function runAtomic<T>(
  executor: Database | null | undefined,
  fn: (trx: Database) => Promise<T>,
): Promise<T> {
  return fn(writeTransaction(executor));
}

// RFC 4122 UUID (any version). Short-circuiting here turns an otherwise
// user-visible Postgres "invalid input syntax for uuid" 500 into a clean 404.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(v: string): boolean {
  return UUID_RE.test(v);
}

/**
 * Where the records of `collection` are for the tenant of the caller's
 * transaction, a request's or a job's (ADR 0088). Read as the engine's role:
 * the request role holds nothing on the table. No tenant or no row is a
 * refusal, never the source of another tenant, a parent unit's included. Read
 * on each use and cached nowhere.
 */
async function tenantSource(collection: string) {
  const trx = getCurrentTenantTrx();
  const row =
    trx &&
    (await asEngineRole(trx, () =>
      trx
        .selectFrom('zv_virtual_sources')
        .select(['tenant_id', 'source_url', 'auth_type', 'auth_value'])
        .where('collection', '=', collection)
        .where(
          'tenant_id',
          '=',
          sql<string>`NULLIF(current_setting('zveltio.current_tenant', true), '')::uuid`,
        )
        .executeTakeFirst(),
    ));
  if (!row) {
    throw problem(
      'virtual_source_missing',
      409,
      `"${collection}" has a source per tenant, and this tenant has none: its administrator gives it one.`,
    );
  }
  return {
    source_url: row.source_url,
    auth_type: row.auth_type,
    auth_value: row.auth_value
      ? await decryptField(row.auth_value, virtualAuthAad(collection, row.tenant_id))
      : undefined,
  };
}

/**
 * The parsed VirtualConfig if the collection has source_type='virtual', else
 * null. The one place that joins a collection with its tenant's source
 * (`source: "tenant"`), so every caller gets it or the 409 above.
 */
export async function getVirtualConfig(
  db: Database,
  collection: string,
): Promise<VirtualConfig | null> {
  const meta = (await DDLManager.getCollection(db, collection)) as CollectionDef | null;
  if (meta?.source_type !== 'virtual' || !meta?.virtual_config) return null;
  const config =
    typeof meta.virtual_config === 'string'
      ? (JSON.parse(meta.virtual_config) as VirtualConfig)
      : (meta.virtual_config as VirtualConfig);
  if (config.source === 'tenant') return { ...config, ...(await tenantSource(collection)) };
  if (!config.auth_value) return config;
  return {
    ...config,
    auth_value: await decryptField(config.auth_value, virtualAuthAad(collection)),
  };
}

/**
 * Whether `id` can name a record of the collection: a UUID, or whatever its
 * source uses when the collection is virtual. A numeric or text id answered 404
 * there before the source was asked, so a list served rows nobody could open.
 */
export async function isRecordId(db: Database, collection: string, id: string): Promise<boolean> {
  if (isUuid(id)) return true;
  const meta = (await DDLManager.getCollection(db, collection)) as CollectionDef | null;
  return meta?.source_type === 'virtual' && isVirtualId(id);
}

/** The answer of a virtual collection whose source failed, or changed the record meanwhile. */
export function virtualFailure(c: Context, err: unknown): Response {
  if (err instanceof VirtualRecordChanged) {
    const error = 'The record changed at its source meanwhile. Nothing was written; read it again.';
    return c.json({ error, code: 'record_changed' }, 409);
  }
  if (err instanceof VirtualSourceError) {
    return c.json({ error: err.message, code: err.code }, 502);
  }
  throw err;
}

/** A virtual collection's past is what was written through the engine, not what its source held. */
export const AS_OF_VIRTUAL =
  'as_of is not available on a virtual collection: its source may change a record without the engine';

/**
 * A bulk write goes to a table, and a virtual collection has none: it reached a
 * missing relation. Its records are written one at a time.
 */
export function bulkOnVirtual(def: unknown): string | null {
  return (def as CollectionDef | null)?.source_type === 'virtual'
    ? 'Bulk writes are not available on a virtual collection: write its records one at a time'
    : null;
}

/** Offline sync reads and writes a table, which a virtual collection has none of. */
export function syncOnVirtual(name: string, def: unknown): string | null {
  return (def as CollectionDef | null)?.source_type === 'virtual'
    ? `Sync is not available on a virtual collection: read and write "${name}" through /api/data`
    : null;
}

/** A comment belongs to the unit of its record, which a source's record has none of. */
export function commentsOnVirtual(def: unknown): string | null {
  return (def as CollectionDef | null)?.source_type === 'virtual'
    ? 'Comments are not available on a virtual collection'
    : null;
}

/**
 * The row a write's encrypted values are sealed to (ADR 0059, amendment
 * 2026-11-21): `record` is its id — on a create, one the engine chose before
 * the INSERT and passes as the row's `id` (`newRecordId`) — and `db` the write's
 * transaction, whose tenant the row gets (`writeTenant`).
 */
export interface SealTarget {
  db: Database;
  record: string;
  /**
   * A create's unit when it is not the transaction's: another unit the insert
   * names that the request writes the collection in (`insertUnitOf`: the
   * person's write set, ADR 0075 decision 9, or a `read_write` share, ADR 0080).
   * The value is sealed to, and bound by the rules of, that unit.
   */
  unit?: string;
}

/** ADR 0075 d9: an insert names a unit outside its person's write set (and its unit's `read_write` shares). */
export const unitNotWritable = (path: readonly PropertyKey[] = []): FieldError =>
  fieldError([...path, 'tenant_id'], 'is not a unit you write data in', 'unit_not_writable');

/** An id for a row about to be inserted, so its values can be sealed to it first. */
export const newRecordId = (): string => crypto.randomUUID();

/**
 * The tenant a row written in `db` belongs to: the column DEFAULT's own
 * expression, evaluated in the write's transaction. An update is held to the
 * same node by the own-node policy (tenant-manager `applyOwnNodeWrites`).
 */
export async function writeTenant(db: Database): Promise<string> {
  const r = await sql<{ t: string }>`SELECT (${sql.raw(ROW_TENANT_SQL)})::text AS t`.execute(db);
  return r.rows[0]!.t;
}

/** Validate and deserialize incoming data using the field-type registry. */
export async function processInput(
  data: Record<string, unknown>,
  collectionDef: CollectionDef | null | undefined,
  partial = false,
  /**
   * What `transition` rules compare against: `null` on create, the stored
   * record on an update, `'later'` when the caller reads and locks that record
   * after this and runs `validateTransitions` itself. Left out, a write that
   * touches a field with a transition rule is refused: this path never read
   * what the field held, so the rule cannot be evaluated.
   */
  previous?: Record<string, unknown> | null | 'later',
  /**
   * The extension whose action or job this write comes from (`WriteRequest.
   * writtenBy`); undefined on every other path. A field or collection flagged
   * `writtenBy: "actions"` refuses the write unless it is that collection's
   * owner — here, because every create and update runs through this.
   */
  writer?: string,
  /**
   * What the caller asks of the write's final values itself: `'links'`, that
   * the writer may read each new target (`linkTargets`, ADR 0102); `true` (the
   * data API handlers), also `claimRefusal`. Any other path refuses a value for
   * such a field: it would link a record, or hand the row a file (ADR 0061),
   * that nobody checked was the writer's to use.
   */
  asks: boolean | 'links' = false,
  /**
   * The row an `encrypted` or `secret` value is sealed to. Without it such a
   * value is refused: a path that names no record cannot bind one.
   * `'unbound'`: the one v1 surface that names no row (an inline extension's
   * bulk `ctx.db` update) keeps its unbound `enc:v1:` until v2-candidates.
   */
  seal?: SealTarget | 'unbound',
  /**
   * With `'unbound'`: the units of the rows the update matches, or null when
   * the caller cannot tell. On a `writeReach: "tree"` collection the patch is
   * then held to each of those units' rules (ADR 0075 decision 1), and the
   * caller must restrict its UPDATE to them.
   */
  matchedUnits?: () => Promise<string[] | null>,
): Promise<{
  errors: FieldError[];
  processed: Record<string, unknown>;
  writtenBy?: string;
  /** The row's unit, read for an update of a `writeReach: "tree"` row (ADR 0075). */
  unit?: string;
}> {
  const errors: FieldError[] = [];
  // ADR 0075 decision 1: an update is sealed to, and bound by the rules of, the
  // row's unit. Only a `writeReach: "tree"` collection's row (ADR 0074), or any
  // row a `write_scope: "subtree"` person (decision 9) or a `read_write` share's
  // grantee (ADR 0080 d7) writes, can be in another
  // unit than the transaction writes as; there it is read, by its id, once — and
  // only when it can matter: a value to seal, or a rule some unit holds on the
  // collection (`unitsWithRules`). Every other write is the transaction's unit,
  // asked as before. Measured: read on every tree update, it cost +23% on 100k
  // same-unit updates.
  let rowUnit: Promise<string | undefined> | undefined;
  const unitOfRow = (): Promise<string | undefined> => {
    if (seal && seal !== 'unbound' && seal.unit) return Promise.resolve(seal.unit);
    const name = collectionDef?.name;
    if (
      previous === null ||
      !seal ||
      seal === 'unbound' ||
      !name ||
      (collectionDef.write_reach !== 'tree' && !writesOtherUnits(name)) ||
      !isUuid(seal.record)
    ) {
      return Promise.resolve(undefined);
    }
    // The caller may update without reading: its tenant_id alone, as the engine.
    rowUnit ??= withCollectionRead(seal.db, name, () =>
      sql<{ t: string }>`
        SELECT tenant_id::text AS t FROM ${sql.table(DDLManager.getTableName(name))}
         WHERE id = ${seal.record}`.execute(seal.db),
    ).then((r) => r.rows[0]?.t);
    return rowUnit;
  };
  let tenant: Promise<string> | undefined;
  const aadFor = async (field: string): Promise<FieldAad | null> => {
    if (!seal || seal === 'unbound' || !collectionDef?.name) return null;
    const db = seal.db;
    tenant ??= unitOfRow().then((u) => u ?? writeTenant(db));
    return { tenant: await tenant, collection: collectionDef.name, field, record: seal.record };
  };
  const processed: Record<string, unknown> = {};
  // What the rules below judge: `processed` before encryption. An encrypted or
  // `secret` field's `minLength` and `pattern` measured its ciphertext.
  const plain: Record<string, unknown> = {};

  const refused = writtenByProblem(
    collectionDef,
    writer,
    Object.keys(data ?? {}).filter((k) => data[k] !== undefined),
  );
  if (refused) return { errors: refused.errors, processed, writtenBy: refused.error };
  if (asks !== true) {
    for (const f of ownedFileFields(collectionDef)) {
      if (data?.[f] !== undefined) {
        errors.push(fieldError([f], 'owns its file, so it is written only through the data API'));
      }
    }
    if (asks !== 'links') {
      const many = normalizeFields(collectionDef).filter(
        (f) => f.type === 'm2m' || f.type === 'm2a',
      );
      for (const { name } of [...linkFields(collectionDef), ...many]) {
        if (data?.[name] != null) {
          errors.push(
            fieldError([name], 'links a record, so it is written only through the data API'),
          );
        }
      }
    }
    if (errors.length > 0) return { errors, processed };
  }

  const fields = normalizeFields(collectionDef);
  if (fields.length === 0) return { errors, processed: data };

  // A key no field declares is refused, not dropped: `{"price": 49}` on a
  // collection whose field is `price_cents` stored a free plan with a 201.
  // System columns stay ignored here; their own paths own them.
  const declared = new Set(fields.map((f) => f.name));
  for (const key of Object.keys(data)) {
    if (data[key] !== undefined && !declared.has(key) && !SYSTEM_COLUMNS.has(key)) {
      errors.push(fieldError([key], 'unknown field', 'unknown_field'));
    }
  }

  for (const field of fields) {
    const typeDef = fieldTypeRegistry.get(field.type);

    // The database works a computed field out (ADR 0089). A value sent for it is
    // refused, not dropped: the answer would hold another one.
    if (field.computed) {
      if (data[field.name] !== undefined) {
        errors.push(
          fieldError(
            [field.name],
            'is computed from other fields and cannot be written',
            'computed_field',
          ),
        );
      }
      continue;
    }

    // A field type the registry cannot resolve is an ERROR, not a skip.
    //
    // This was `if (!typeDef || ...) continue`, which meant the field was never
    // validated and never copied into `processed` — so the value the caller sent
    // was dropped on the floor and the write returned 201 as though it had been
    // stored. Reading the record back showed the column empty, with nothing
    // anywhere saying why.
    //
    // It matters more than a typo would, because extensions REGISTER field
    // types. Disable the extension that owns a type, or load it after the first
    // write, and every column of that type silently stops accepting data on a
    // collection that still declares it. Nothing distinguishes that from a user
    // who left the field blank.
    //
    // A virtual field is a different statement: it is declared as having no
    // column, so skipping it is correct.
    if (!typeDef) {
      // Only when something is actually at stake: the caller sent a value for
      // this field (which would otherwise be silently dropped), or the field is
      // required on a full write and we cannot enforce a constraint we cannot
      // resolve. A PATCH that never mentions the field is not harmed by it, and
      // failing those would make one broken type break every update on the
      // collection.
      const sent = data[field.name] !== undefined;
      if (sent || (!partial && field.required)) {
        errors.push(
          fieldError(
            [field.name],
            `unknown field type "${field.type}" — the extension that provides it may not be enabled`,
          ),
        );
      }
      continue;
    }
    // An m2m field is the row's set of links (ADR 0079 d3): validated here and
    // handed on in `processed`, so column permissions, `writtenBy` and the hooks
    // see it; the handler takes it out of the row (`splitLinks`) and writes the
    // links after the row. It was skipped as virtual: dropped, with a 201.
    if (field.type === 'm2m') {
      const value = data[field.name];
      if (value === undefined) {
        if (previous === null && field.required) {
          errors.push(fieldError([field.name], 'needs at least one link', 'required'));
        }
        continue;
      }
      const links = parseLinks(field.name, value);
      if (linkErrors(links)) {
        errors.push(...links);
        continue;
      }
      if (field.required && requiredRefusal(links, previous === null)) {
        errors.push(fieldError([field.name], 'needs at least one link', 'required'));
        continue;
      }
      processed[field.name] = links;
      continue;
    }
    if (typeDef.db.virtual) continue;

    // An m2a field's links (ADR 0090): their shape here, their targets by
    // `linkTargets`, on the values the hooks leave.
    if (field.type === 'm2a') {
      const value = data[field.name];
      if (value === undefined) {
        if (!partial && field.required) {
          errors.push(fieldError([field.name], 'needs at least one link', 'required'));
        }
        continue;
      }
      const parsed = parseAnyLinks(field, value);
      if ('errors' in parsed) {
        errors.push(...parsed.errors);
        continue;
      }
      plain[field.name] = parsed.links;
      processed[field.name] = parsed.links;
      continue;
    }

    const value = data[field.name];

    // In partial mode (PATCH), only touch fields the caller actually sent.
    // Skipping validate here preserves required-field enforcement on create/replace.
    if (partial && value === undefined) continue;
    // On create (`previous === null`), a field left out that has a default is
    // the column's DEFAULT, not a missing value: a required `currency`
    // defaulting to RON was refused here although the insert would have stored
    // RON. A replace (PUT) still refuses it: an UPDATE applies no DEFAULT.
    if (
      previous === null &&
      value === undefined &&
      (field.defaultValue ?? typeDef.db.defaultValue) != null
    )
      continue;

    const error = fieldTypeRegistry.validate(field.type, value, field);
    if (error) errors.push(fieldError([field.name], error));

    if (value !== undefined) {
      const deserialized = await fieldTypeRegistry.deserialize(field.type, value);
      // A caller's value that is already field ciphertext would be stored as
      // given (`maybeEncrypt` keeps it for its own idempotence) and read back
      // decrypted: an `enc:v1:` envelope binds no tenant, collection or record,
      // so ciphertext copied from anywhere became plaintext (A14). A `secret`
      // seals what it is given, ciphertext included (ADR 0024).
      if (field.encrypted && field.type !== 'secret' && isEncryptedValue(deserialized)) {
        errors.push(
          fieldError(
            [field.name],
            'a value cannot start with "enc:v1:" or "enc:v2:" (it is encrypted on write)',
          ),
        );
        continue;
      }
      plain[field.name] = deserialized;
      // A `secret` is always sealed, ciphertext included (ADR 0024); an
      // `encrypted` field seals a string. Both to this row (ADR 0059).
      const sealed =
        field.type === 'secret'
          ? deserialized !== null
          : field.encrypted && typeof deserialized === 'string';
      if (!sealed) {
        processed[field.name] = deserialized;
        continue;
      }
      const aad = await aadFor(field.name);
      if (!aad && seal === 'unbound') {
        processed[field.name] =
          field.type === 'secret'
            ? await encryptFieldUnbound(String(deserialized))
            : await maybeEncrypt(deserialized, true);
        continue;
      }
      if (!aad) {
        errors.push(
          fieldError(
            [field.name],
            'an encrypted value is sealed to its record, and this write names none',
          ),
        );
        continue;
      }
      processed[field.name] =
        field.type === 'secret'
          ? await encryptField(String(deserialized), aad)
          : await maybeEncrypt(deserialized, true, aad);
    }
  }

  // Administrator-authored validation rules.
  //
  // `zv_validation_rules` has a management UI, an extension, a table and a
  // rule engine — and nothing ever called `validateRecord`. An admin could
  // write a rule, see it listed as active, and it did nothing: the field
  // constraint they believed they had put in place was not there. A feature
  // that silently does not run is worse than one that is absent, because the
  // absent one does not tell you it is protecting you.
  //
  // Applied HERE because this is the single point every write goes through —
  // the API handlers, import, and sync — so the rules land on all three at
  // once rather than in whichever path someone remembers.
  //
  // Skipped when the engine has not booted (unit tests, CLI): the rules are
  // per-collection and there is nowhere to read them from. Skipped in partial
  // mode for fields the caller did not send, which `validateRecord` gets for
  // free by iterating `plain`.
  const vdb = getValidationDb();
  if (vdb && collectionDef?.name && Object.keys(plain).length > 0) {
    // Fail CLOSED. This used to be `.catch(() => null)`, and `null` fell through
    // the `if` below as though every rule had passed — no error, no log, a 201
    // indistinguishable from a validated one.
    //
    // That inverts the posture at the one place it matters most. These are
    // constraints an administrator deliberately put in place; failing open means
    // they hold exactly when nothing is wrong and vanish exactly when something
    // is — a transient database error, a malformed `rule_config` that survived
    // JSONB storage, a rule type nobody implemented.
    //
    // The neighbouring regex path already gets this right: `safeRegexTest`
    // returns `false` — a non-match, hence a validation error — on both a bad
    // pattern and a ReDoS timeout. This was the one place the posture inverted.
    let verdict: Awaited<ReturnType<typeof validateRecord>> | null = null;
    try {
      const ruled = await unitsWithRules(vdb, collectionDef.name);
      // An update that names no row (an extension's bulk `ctx.db` update) may
      // match rows of every unit of a tree collection: held to the rules of
      // each unit it matches, which the caller then restricts it to. Refused
      // when the caller cannot name them while a unit other than the
      // transaction's holds a rule.
      const here = getCurrentTrxTenant();
      const bulk =
        previous !== null &&
        collectionDef.write_reach === 'tree' &&
        (!seal || seal === 'unbound') &&
        [...ruled].some((u) => u !== here);
      const units = bulk
        ? ((await matchedUnits?.()) ?? null)
        : [ruled.size > 0 ? await unitOfRow() : undefined];
      if (units === null) {
        errors.push(
          fieldError(
            [],
            "an update that names no row cannot be held to each row's unit's rules on this " +
              'collection, so it was refused; update each row by its id',
          ),
        );
        return { errors, processed };
      }
      for (const unit of units) {
        const v = await validateRecord(
          vdb,
          collectionDef.name,
          plain,
          new Map(fields.map((f) => [f.name, f.type])),
          {
            ...(previous === 'later'
              ? { transitions: 'skip' as const }
              : { previous, opaque: incomparableFields(fields) }),
            ...(unit ? { unit } : {}),
          },
        );
        if (!verdict || verdict.valid) verdict = v;
      }
    } catch (err) {
      console.error(
        `[validation] rules for "${collectionDef.name}" could not be evaluated; refusing the write:`,
        err instanceof Error ? err.message : err,
      );
      errors.push(
        fieldError(
          [],
          'the rules for this collection could not be evaluated, so the write was refused',
        ),
      );
    }
    if (verdict && !verdict.valid) {
      for (const [fieldName, messages] of Object.entries(verdict.errors)) {
        for (const message of messages) errors.push(fieldError([fieldName], message));
      }
    }
  }

  // For `hasTransitionRules`: read above when a unit's rule could apply, else none.
  const unit = rowUnit ? await rowUnit : undefined;
  return unit ? { errors, processed, unit } : { errors, processed };
}

/** Map Postgres SQLSTATE codes to HTTP responses with structured error bodies.
 * Without this, every constraint violation hits Hono's default error handler
 * and surfaces as 500 "Internal Server Error" plain text.
 *
 * Bun.SQL PostgresError exposes the Postgres notice fields but the property
 * names vary slightly across versions (`code` / `errno` / `routine`) — we read
 * the standard fields and fall back to message-pattern matching as a safety
 * net for cases where the SQLSTATE is missing. */
/**
 * A database refusal as the envelope's members (ADR 0072): the stable slug in
 * `code`, the sentence in `detail`, and the field it names, when it names one,
 * in `errors`. `sqlstate` reaches neither an HTTP client (the envelope keeps
 * only its own members) nor an extension: a job reads it, to tell a write the
 * database refused, and aborted, from one the rules did (`extensions/jobs.ts`).
 */
export function dbRefusal(
  code: string,
  detail: string,
  field: string | null | undefined,
  sqlstate: string,
) {
  const body = { code, detail, sqlstate };
  return field ? { ...body, errors: [fieldError([field], detail, code)] } : body;
}

/**
 * A link whose target does not exist, or is one its writer may not read (ADR
 * 0102): one text for both.
 */
export const missingTarget = (field: string): FieldError =>
  fieldError(
    [field],
    `Field "${field}" references a record that does not exist.`,
    'foreign_key_violation',
  );

/** The fields the caller's role may not write, one `FieldError` per field. */
export function readOnlyBody(fields: string[]) {
  return {
    error: `Fields are read-only for your role: ${fields.join(', ')}`,
    // The code the write guard's refusal has too: one fact, one code.
    code: 'column_write_denied',
    errors: fields.map((f) => fieldError([f], 'read-only for your role', 'column_write_denied')),
  };
}

export function mapPgError(
  err: unknown,
): { status: ContentfulStatusCode; body: Record<string, unknown> } | null {
  if (!err) return null;
  const e = err as Record<string, unknown>;
  // Through `sqlState`: this mapper once read `code ?? errno`, so on Bun.SQL
  // every `code === '23505'` test below was dead and only the message regexes
  // kept it working; 42501 outside the English phrasing and 23514 fell through
  // to a 500, and the driver's generic marker reached the caller as `code`.
  const code = sqlState(e);
  const message = String((e.message as string | undefined) ?? '');
  const detail = String((e.detail as string | undefined) ?? '');
  const constraint = String(
    (e.constraint_name as string | undefined) ?? (e.constraint as string | undefined) ?? '',
  );
  const column = String(
    (e.column_name as string | undefined) ?? (e.column as string | undefined) ?? '',
  );

  const matchKey = /Key \(([^)]+)\)=\(([^)]+)\)(?: is not present in table "([^"]+)")?/.exec(
    detail || message,
  );
  // A collection's unique key is `(tenant_id, <field>)`, so Postgres reports
  // `Key (tenant_id, code)=(<uuid>, X)`. The tenant is the caller's own and
  // not a field they wrote: name the field, quote the value.
  if (matchKey?.[1]?.startsWith('tenant_id, ')) {
    matchKey[1] = matchKey[1].slice('tenant_id, '.length);
    matchKey[2] = (matchKey[2] ?? '').replace(/^[0-9a-f-]{36}, /i, '');
  }

  // Under RLS Postgres withholds DETAIL (measured: Bun.SQL then carries only
  // `table` and `constraint`), and every collection is under RLS. The message
  // still names both tables, and the engine's own constraint names say the
  // field: `<table>_tenant_id_<field>_key`, `<table>_<field>_fkey`.
  const referencedBy =
    /is (?:still )?referenced from table "([^"]+)"/.exec(detail || message)?.[1] ??
    /^update or delete on table "[^"]+" violates foreign key constraint "[^"]+" on table "([^"]+)"/.exec(
      message,
    )?.[1];
  const table = String(
    (e.table_name as string | undefined) ?? (e.table as string | undefined) ?? '',
  );
  const constraintField = (suffix: string): string | null => {
    if (!table || !constraint.startsWith(`${table}_`) || !constraint.endsWith(suffix)) return null;
    const f = constraint.slice(table.length + 1, -suffix.length).replace(/^tenant_id_/, '');
    return f || null;
  };

  // The column write guard (migration 072): the same answer the engine's own
  // filter gives, so a path that forgot the filter still reads as a 403.
  const guarded = columnGuardRefusal(err);
  if (guarded) {
    return {
      status: 403,
      body: {
        code: 'column_write_denied',
        detail: `Fields are read-only for your role: ${guarded.join(', ')}`,
        errors: readOnlyBody(guarded).errors,
        sqlstate: '42501',
      },
    };
  }
  // 42501 — insufficient_privilege: in practice, row-level security rejected
  // the statement (e.g. a write whose tenant context doesn't match the row's
  // tenant). Surfacing the raw 500 hid the real cause of the "insert fails on
  // an RLS-enabled instance" class; a clean 403 names it.
  if (code === '42501' || /row-level security/i.test(message)) {
    return {
      status: 403,
      body: {
        code: 'row_level_security_violation',
        detail:
          "The operation violates the collection's row-level security policy for the current tenant context.",
        sqlstate: code || '42501',
      },
    };
  }
  // 40P01 — deadlock_detected: two requests wrote the same records in opposite
  // order and PostgreSQL ended this one. Nothing was written: safe to repeat.
  if (code === '40P01') {
    return {
      status: 409,
      body: {
        code: 'write_conflict',
        detail: 'Another request was writing the same records. Nothing was written; try again.',
        sqlstate: code,
      },
    };
  }
  // 23503 — foreign_key_violation
  if (code === '23503' || /foreign key constraint/i.test(message)) {
    const field = referencedBy ? null : matchKey?.[1] || column || constraintField('_fkey');
    return {
      status: 422,
      body: dbRefusal(
        'foreign_key_violation',
        // Two directions share this SQLSTATE (and 23001 for RESTRICT). A write
        // naming a parent that does not exist, and a delete of a parent a child
        // still points at -- the second used to be told the record it was
        // deleting "does not exist".
        referencedBy
          ? `This record is still referenced by "${referencedBy.replace(/^zvd_/, '')}" and cannot be deleted.`
          : matchKey
            ? `Field "${matchKey[1]}" references "${(matchKey[3] ?? '').replace(/^zvd_/, '') || 'another collection'}" but no record with id "${matchKey[2]}" exists.`
            : field
              ? missingTarget(field).detail
              : 'Referenced record does not exist.',
        field,
        code || '23503',
      ),
    };
  }
  // 23505 — unique_violation
  if (
    code === '23505' ||
    /duplicate key value/i.test(message) ||
    /unique constraint/i.test(message)
  ) {
    return {
      status: 409,
      body: dbRefusal(
        'unique_violation',
        matchKey
          ? `A record with the same ${matchKey[1]} already exists (value: ${matchKey[2]}).`
          : constraintField('_key')
            ? `A record with the same ${constraintField('_key')} already exists.`
            : 'A record with the same unique value already exists.',
        matchKey?.[1] ?? constraintField('_key'),
        code || '23505',
      ),
    };
  }
  // 23502 — not_null_violation
  if (
    code === '23502' ||
    /not-null constraint/i.test(message) ||
    /violates not-null/i.test(message)
  ) {
    return {
      status: 422,
      body: dbRefusal(
        'not_null_violation',
        column ? `Field "${column}" is required.` : 'A required field is missing.',
        column || null,
        code || '23502',
      ),
    };
  }
  // 23514 — check_violation (status enum, etc.)
  if (code === '23514' || /check constraint/i.test(message)) {
    return {
      status: 422,
      body: dbRefusal(
        'check_violation',
        constraint
          ? `One of the values does not satisfy the constraint "${constraint}".`
          : 'One of the values does not satisfy the field constraints.',
        constraintField('_check'),
        code || '23514',
      ),
    };
  }
  // A text Postgres cannot read as the column's type: 22P02 (e.g. a bad UUID),
  // 22007/22008/22015 (a date, a time or an interval), 22026 (a bit string of
  // another length), 22021/22P05 (a NUL). `tsvector` reports 42601 and PostGIS
  // XX000, codes of real faults too, so those are told by their words.
  if (
    /^(22P02|22007|22008|22015|22026|22021|22P05)$/.test(code) ||
    /invalid input syntax|syntax error in tsvector|invalid geometry|GeoJSON|property name separator/i.test(
      message,
    )
  ) {
    return {
      status: 422,
      body: dbRefusal(
        'invalid_value',
        'One of the values has the wrong format for its field (a UUID, a date, an address).',
        null,
        code || '22P02',
      ),
    };
  }
  // 22003 — a number its column cannot hold, or a formula over it (ADR 0089).
  if (code === '22003' || /out of range|field overflow/i.test(message)) {
    return {
      status: 422,
      body: dbRefusal(
        'invalid_value',
        'A number is too large for its field, or for a formula that uses it.',
        null,
        code || '22003',
      ),
    };
  }
  // 42703 — undefined_column (schema drift)
  if (code === '42703' || /column .* does not exist/i.test(message)) {
    return {
      status: 422,
      body: dbRefusal(
        'unknown_field',
        'A field in the request does not exist on this collection.',
        /column "([^"]+)"/.exec(message)?.[1] ?? null,
        code || '42703',
      ),
    };
  }
  return null;
}

/**
 * Say WHICH boundary refused the write, as far as the database tells us.
 *
 * Two different rules answer with the same SQLSTATE. The tenant policy refuses a
 * row belonging to another firm; a generated row rule refuses a row the caller
 * would not be allowed to READ — because a RESTRICTIVE policy without its own
 * `WITH CHECK` uses the read predicate for writes.
 *
 * The old message named only the first, so a developer whose insert was refused
 * by a row rule went looking at tenancy. Postgres does not name the policy, so
 * neither does this: it names both possibilities and where they are configured,
 * which is the honest amount of help.
 */
export function describeWriteRefusal(message: string): string {
  const guarded = columnGuardRefusal({ errno: '42501', message });
  if (guarded) return `Fields are read-only for your role: ${guarded.join(', ')}`;
  const table = /table "([^"]+)"/.exec(message)?.[1];
  const on = table ? ` on ${table}` : '';
  return (
    `The database refused this row${on}. Either it belongs to another tenant, or a row ` +
    `rule for this collection does not allow the caller to see a row in this shape — a ` +
    `rule that restricts reading restricts writing into that shape too. Row rules are ` +
    `managed at /api/admin/rls.`
  );
}

/**
 * A row the caller may read and may not write under its row rules (ADR 0037):
 * the refusal the database's write policy is the backstop for, said by the
 * handler on the before-row — not "Record not found", not a silent no-op.
 */
export const ROW_RULE_WRITE_REFUSAL = {
  code: 'row_level_security_violation',
  detail: "The collection's row rules do not allow this caller to write this row.",
  sqlstate: '42501',
} as const;

/** Whether this error is the database refusing a row, whatever raised it. */
export function isRlsRefusal(err: unknown): boolean {
  return (
    sqlState(err) === '42501' ||
    /row-level security/i.test((err as { message?: string } | null)?.message ?? '')
  );
}

/** Run an async handler and translate known Postgres errors into 4xx responses
 * before they escape as Hono's default 500. Anything we don't recognize is
 * re-thrown so the global error handler can log it. */
export async function handlePgErrors<T>(
  c: Context,
  fn: () => Promise<T>,
  /** Where in the body the failing statement's row is (a batch: `['records', i]`). */
  at?: () => readonly PropertyKey[],
): Promise<T | Response> {
  try {
    return await fn();
  } catch (err) {
    const mapped = mapPgError(err);
    if (mapped) {
      const { errors, ...rest } = mapped.body as { errors?: FieldError[] };
      const row = at?.() ?? [];
      return c.json(
        { ...rest, ...(errors ? { errors: underPointer(row, errors) } : {}) },
        mapped.status,
      );
    }
    if (err instanceof ProblemException) throw err; // already an answer (a refused enqueue: 503)
    // Surface the raw error shape so we can extend mapPgError() later.
    const e = err as { name?: string; code?: string; errno?: string; message?: string };
    console.warn(
      '[handlePgErrors] unmapped error:',
      e?.name,
      'code=',
      e?.code ?? e?.errno,
      'msg=',
      e?.message,
    );
    throw err;
  }
}

/** A write's name in its change event: what a webhook and a flow trigger subscribe to. */
const changeEventName = (action: 'create' | 'update' | 'delete') =>
  action === 'create' ? 'insert' : action;

/** Post-write side-effects: revision log, webhook, realtime broadcast, embeddings, events. */
export async function afterWrite(
  db: Database,
  opts: {
    collection: string;
    recordId: string;
    action: 'create' | 'update' | 'delete';
    /** The written row (DB-shaped: values `unknown`). Only stringified +
     * forwarded to webhooks/realtime/events, never indexed field-by-field. */
    data: Record<string, unknown>;
    delta?: Record<string, unknown>;
    userId: string;
    /**
     * Who the revision row is recorded as — `rowAuthorId(user)`, NOT `userId`.
     * `zv_revisions.user_id` is a foreign key into `user`; an API key's id is
     * `apikey:<uuid>`, so writing it there failed with 23503, aborted the
     * request transaction, and turned EVERY key-authenticated write into a 500.
     */
    author: string | null;
    /**
     * Tenant id from the request's `tenantTrx` context. Forwarded onto
     * `engineEvents.emit('record.*')` so subscribers (notably the
     * `ai` extension's auto-embedding hook) can tag their writes with
     * the right tenant — they run on the GLOBAL pool, NOT inside the
     * request transaction, so they cannot rely on
     * `current_setting('zveltio.current_tenant')`.
     */
    tenantId?: string | null;
    /**
     * A bulk write's collector: the change event goes here instead of being
     * enqueued, and the caller enqueues the batch with `enqueueChangeEvent`
     * on the same transaction, outside the failures it may ignore (ADR 0035).
     */
    events?: ChangeEvent[];
  },
): Promise<void> {
  const { collection, recordId, action, data, delta, userId, author, events } = opts;
  // ADR 0075 decision 1: a row's satellites live in the row's unit — its
  // revision, its change event (webhooks, flows, realtime, the bus, `record.*`)
  // and its cache. It differs from the request's only when another unit writes
  // the row (a `writeReach: "tree"` sibling, a `list` reader from another tree);
  // then the revision keeps the writer's unit in `actor_tenant_id`.
  const requestUnit = opts.tenantId ?? null;
  const rowUnit = typeof data.tenant_id === 'string' ? data.tenant_id : null;
  const crossUnit = rowUnit !== null && requestUnit !== null && rowUnit !== requestUnit;
  const tenantId = crossUnit ? rowUnit : requestUnit;

  // Revision log — awaited so callers see a consistent DB state after the write.
  // Non-fatal, and that takes a SAVEPOINT: `db` is the request's transaction,
  // and a `.catch` alone left it aborted — the next statement (the event enqueue)
  // failed with 25P02 and the write answered 500 after the row was in.
  //
  // Minus the columns served to no one (`password`): `zv_revisions` is readable
  // on the request role, and a copy of the hash there undid its seal on the
  // table (L37 layer 2). Nothing reads it back — time travel and revert serve
  // what REST serves, which never includes it.
  const def = await DDLManager.getCollection(db, collection);
  const { unserved } = withheldColumns(def);
  // The row carries its m2m links as every read does (ADR 0079 d2): the revision,
  // the change event and the write's own answer (which column permissions
  // serialize after this) hold the set — the engine's copy, read in the row's
  // unit whatever the caller may read. A delete's links went with the row: its
  // handler read them before the DELETE.
  if (action !== 'delete') await engineLinks(db, def, [data], requestUnit);
  // A delta's m2m entry is what was asked (`{add, remove}`); it records the set
  // the write left.
  const links = new Set(
    normalizeFields(def)
      .filter((f) => f.type === 'm2m')
      .map((f) => f.name),
  );
  const changed =
    delta &&
    Object.fromEntries(
      Object.entries(delta).map(([k, v]) => [k, links.has(k) && k in data ? data[k] : v]),
    );
  const withoutUnserved = (o: Record<string, unknown>) => {
    const copy = withBytesAsBase64(o);
    for (const k of unserved) delete copy[k];
    return copy;
  };
  // As the row's unit (the unit window): the table's WITH CHECK is the own node.
  //
  // One statement: `zveltio_log_revision` (migration 167) is the savepoint and the
  // INSERT, and answers what failed. The JSON goes as text and becomes `jsonb` in it:
  // a string bound to a `jsonb` parameter is stored as a jsonb STRING holding the
  // text (`data->>'field'` is NULL). Measured.
  //
  // The row's unit, so the audit trail and time travel (`?as_of=`) are not read across
  // tenants; the table's WITH CHECK takes no other, hence the window.
  const revision = sql<string | null>`zveltio_log_revision(
        ${collection}::text, ${recordId}::text, ${action}::text,
        ${jsonText(withoutUnserved(data))}::text,
        ${changed ? jsonText(withoutUnserved(changed)) : null}::text,
        ${author}::text,
        ${tenantId ?? DEFAULT_TENANT_ID}::uuid,
        ${crossUnit ? requestUnit : null}::uuid
      )`;
  // A write that announces itself below finds its subscribers in the same trip. Not
  // a bulk write's row (one lookup serves the batch), nor one of another unit, whose
  // lookup has a window of its own.
  const failed =
    db.isTransaction && !events && !crossUnit
      ? await withSubscriberLookup(db, requestUnit, changeEventName(action), collection, revision)
      : await inRowUnit(db, requestUnit, tenantId, async () => {
          const { rows } = await sql<{ failed: string | null }>`
            SELECT ${revision} AS failed`.execute(db);
          return rows[0]?.failed;
        });
  if (failed) console.error('[afterWrite] revision log failed:', failed);

  await announceWrite(db, {
    collection,
    recordId,
    action,
    data,
    def,
    userId,
    tenantId: requestUnit,
    rowUnit: crossUnit ? rowUnit : null,
    events,
  });
}

/**
 * Tells the rest of the engine that a record was written: webhooks and flows
 * (jobs on this transaction), realtime, the bus, the query cache and `record.*`.
 */
export async function announceWrite(
  db: Database,
  opts: {
    collection: string;
    recordId: string;
    action: 'create' | 'update' | 'delete';
    data: Record<string, unknown>;
    def: CollectionDef | null;
    userId: string;
    /** The request's unit. */
    tenantId: string | null;
    /** The row's unit, when it is not the request's (ADR 0075). */
    rowUnit?: string | null;
    /** As in `afterWrite`: a bulk write's collector. */
    events?: ChangeEvent[];
  },
): Promise<void> {
  const { collection, recordId, action, data, def, userId, events } = opts;
  const requestUnit = opts.tenantId;
  const rowUnit = opts.rowUnit ?? null;
  const crossUnit = rowUnit !== null;
  const tenantId = rowUnit ?? requestUnit;
  const { unserved, sealed } = withheldColumns(def);
  const eventName = changeEventName(action);

  // Everything below leaves the write path — a webhook (POSTed and kept in
  // `zvd_webhook_deliveries`), WS/SSE, the cross-instance bus, data flows (a
  // step can template a field into an email or an HTTP call) and
  // `record.*` listeners (search indexes, AI embeddings) — so it gets what REST
  // would serve, not the stored row: no `password` hash, no ciphertext, no
  // search columns (see `withheldColumns`). The revision keeps the
  // stored row. A consumer that needs an encrypted value reads it through the
  // record API, under that API's rules (owner decision 2026-10-08). The values
  // stay as stored until a reader's row rules have judged them: `scope.shape`
  // then gives each as REST answers it.
  const outbound = withBytesAsBase64(data);
  for (const k of [...unserved, ...sealed]) delete outbound[k];
  // A webhook delivery and a data-triggered flow are jobs in this transaction
  // (ADR 0035): they commit with the row, and a match that cannot be queued
  // refuses the write (503). `id` is this write's, the same for every webhook,
  // every flow and every retry.
  const change: ChangeEvent = {
    id: crypto.randomUUID(),
    event: eventName,
    collection,
    data: outbound,
    timestamp: new Date().toISOString(),
    ...(crossUnit ? { unit: rowUnit } : {}),
  };
  if (events) events.push(change);
  else await enqueueChangeEvent(db, requestUnit, change);
  // tenant id flows into WS + SSE broadcasts so a write in tenant A
  // doesn't fan out to subscribers in tenant B (collection names
  // collide across tenants on both channel namespaces).
  //
  // After the commit, like the bus below. Run here, inside the request
  // transaction, they told every local subscriber of a record that a failed
  // COMMIT then undid. Two jobs, so one door's failure does not close the other.
  onAfterCommit(() =>
    broadcastEvent(
      collection,
      eventName as 'insert' | 'update' | 'delete',
      outbound,
      tenantId ?? null,
    ),
  );
  onAfterCommit(() => broadcastDataEvent(collection, eventName, outbound, tenantId ?? null));

  // Publish to the cross-instance realtime bus (Valkey if
  // configured, else pg_notify). The bus filters its own echo so the
  // local `broadcastEvent` above doesn't double-deliver.
  //
  // After the commit: pg_notify runs on the pool, and from inside the request
  // transaction that was a second connection on every write (and a remote
  // event for a write a later rollback undid). Nor on that transaction: Postgres
  // commits those that notify one at a time (41 % fewer writes with ten writers).
  const busEvent = {
    event: `record.${action === 'create' ? 'created' : action === 'update' ? 'updated' : 'deleted'}`,
    collection,
    record_id: recordId as string,
    data: outbound,
    timestamp: new Date().toISOString(),
    tenantId: tenantId ?? null,
  };
  //
  // Not awaited: the answer does not wait for the other instances to be told. The
  // bus sends in the order it is called.
  onAfterCommit(() => {
    realtimeBus()
      .publish(busEvent)
      .catch((err) => console.error('[afterWrite] realtime publish failed:', err));
  });

  // Embedding triggered via engineEvents.emit('record.created' | 'record.updated')
  // below — the `ai` extension subscribes to those events. No core call needed.

  // Invalidate query cache for this collection on every write, scoped
  // to the writing tenant — invalidating across tenants would just
  // churn other tenants' hot caches with no correctness benefit since
  // the cache key already includes the tenant id.
  // If this fails the read path serves stale data until TTL expires —
  // log so a chronic failure (Valkey down, eviction storm) is visible.
  // After the commit: a read between an earlier invalidation and the COMMIT
  // cached the old rows again, for the whole TTL.
  //
  // The row's unit, and the writer's too when they differ: the writer's cached
  // list of a tree collection holds the row as well.
  // ponytail: a third unit that reads the row stays stale until TTL; ADR 0075
  // slice 6 stops caching a response that spans units.
  for (const unit of crossUnit ? [tenantId, requestUnit] : [tenantId]) {
    onAfterCommit(() =>
      invalidateQueryCache(collection, unit ?? null).catch((err) => {
        console.warn(
          `[data] invalidateQueryCache failed for ${collection}:`,
          (err as Error).message,
        );
      }),
    );
  }

  const engineEvent =
    action === 'create'
      ? 'record.created'
      : action === 'update'
        ? 'record.updated'
        : 'record.deleted';
  // Awaited, so an async listener finishes while this request's tenant
  // transaction is still open.
  //
  // Plain `emit` is EventEmitter's synchronous fan-out: an `async` listener
  // returns a promise at its first `await` and the emitter discards it, so the
  // remainder ran after the write had committed and `ctx.db` — which resolves
  // the request transaction through AsyncLocalStorage — pointed at a closed
  // one. Such listeners failed on "Transaction is already committed" inside
  // their own try/catch, so the symptom was not an error anywhere: the side
  // effect simply never happened. `operations/traceability` builds its chain on
  // `record.created` and had never built a link.
  //
  // The bus isolates each listener, so a slow or throwing extension is logged
  // and skipped rather than failing the write that triggered it.
  await engineEvents.emitAsync(engineEvent, {
    collection,
    record: servedValues(outbound, def),
    id: recordId,
    userId,
    tenantId: tenantId ?? null,
  });
}

/**
 * Does any active `transition` rule sit on a field this write sends? The
 * update paths ask before reading the stored record, to lock it first: a rule
 * judged against a value a concurrent write has since replaced would admit a
 * move the rule forbids.
 */
export async function hasTransitionRules(
  collectionDef: CollectionDef | null | undefined,
  processed: Record<string, unknown>,
  /** The row's unit, from `processInput` (ADR 0075). */
  unit?: string,
): Promise<boolean> {
  const vdb = getValidationDb();
  if (!vdb || !collectionDef?.name) return false;
  for (const field of Object.keys(processed)) {
    const rules = await getValidationRules(vdb, collectionDef.name, field, unit);
    if (rules.some((r) => r.rule_type === 'transition')) return true;
  }
  return false;
}

/**
 * Fields a transition rule cannot compare: ciphertext (`encrypted`, and a
 * `secret`, which encrypts in its own type without the flag).
 */
function incomparableFields(fields: ReturnType<typeof normalizeFields>): Set<string> {
  return new Set(fields.filter((f) => f.encrypted || f.type === 'secret').map((f) => f.name));
}

/**
 * The `transition` rules `processInput(..., 'later')` left out, judged against
 * the stored row. Call it once the caller's own probes (RLS, query alters,
 * entity access) have found the row, so the lock below waits only on a row the
 * caller may write. It locks the row `FOR UPDATE` and reads it again through
 * `readStored`, so a concurrent write cannot change what the rule was judged
 * against before this UPDATE commits. Without a transaction there is nothing
 * to hold the lock: the write is refused. Fails closed like the other rules.
 */
export async function validateTransitions(
  db: Database,
  canRead: boolean,
  collectionDef: CollectionDef,
  id: string,
  processed: Record<string, unknown>,
  readStored: () => Promise<Record<string, unknown> | undefined>,
  /** The unit of the row as the caller read it: locked in its window (`inWriteUnit`). */
  rowUnit?: unknown,
): Promise<FieldError[]> {
  const vdb = getValidationDb();
  const name = collectionDef.name;
  if (!vdb || !name || Object.keys(processed).length === 0) return [];
  const refused = [
    fieldError(
      [],
      'the rules for this collection could not be evaluated, so the write was refused',
    ),
  ];
  if (!(db as unknown as { isTransaction?: boolean }).isTransaction) {
    console.error(
      `[validation] transition rules for "${name}" need the request transaction to lock the row; refusing the write`,
    );
    return refused;
  }
  const fields = normalizeFields(collectionDef);
  try {
    const table = DDLManager.getTableName(name);
    // `FOR UPDATE` meets the UPDATE policy: a row of another unit the person
    // writes is locked in that unit's window, or it is skipped, not locked.
    const stored = await inWriteUnit(db, getCurrentTrxTenant(), rowUnit, name, () =>
      engineRead(canRead, db, name, async () => {
        await sql`SELECT 1 FROM ${sql.table(table)} WHERE id = ${id} FOR UPDATE`.execute(db);
        return readStored();
      }),
    );
    if (!stored) return [fieldError([], 'Record not found', 'not_found')];
    // The rules of the row's unit (ADR 0075 decision 1).
    const unit = typeof stored.tenant_id === 'string' ? stored.tenant_id : undefined;
    const verdict = await validateRecord(
      vdb,
      name,
      processed,
      new Map(fields.map((f) => [f.name, f.type])),
      {
        previous: stored,
        transitions: 'only',
        opaque: incomparableFields(fields),
        ...(unit ? { unit } : {}),
      },
    );
    return Object.entries(verdict.errors).flatMap(([field, messages]) =>
      messages.map((m) => fieldError([field], m)),
    );
  } catch (err) {
    console.error(
      `[validation] transition rules for "${name}" could not be evaluated; refusing the write:`,
      err instanceof Error ? err.message : err,
    );
    return refused;
  }
}
