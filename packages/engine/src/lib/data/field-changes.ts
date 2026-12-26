/**
 * Renaming, retyping, requiring and dropping a field of a collection.
 *
 * `PATCH` and `DELETE /api/collections/:name/fields/:field` and the schema
 * migrations of `POST /api/admin/schema/apply` (RFC schema-as-code §4.4) all
 * run these, so a field changes one way whichever door it came through.
 */

import { type RawBuilder, sql } from 'kysely';
import { indexName } from '../pg-identifier.js';
import { m2aShapeRefusal } from './m2a.js';
import { sqlState } from '../../db/bun-sql-quirks.js';
import type { Database } from '../../db/index.js';
import {
  dynamicChangeColumnType,
  dynamicDropColumn,
  dynamicRenameColumn,
  dynamicSetColumnRequired,
  columnsNotNull,
} from '../../db/dynamic.js';
import {
  ALL_RELATION_TYPES,
  DDLManager,
  FIELD_RULE_TABLES,
  RESERVED_FIELD_NAMES,
  SYSTEM_COLUMNS,
} from './ddl-manager.js';
import { writtenByNeedsOwner } from './written-by.js';
import { announceSchemaChange } from './ddl-queue.js';
import {
  compileFormula,
  computedShapeRefusal,
  FormulaError,
  followRename,
  formulaReads,
} from './computed.js';
import { type ConversionResult, keepsColumn, resolveConversion } from './field-type-conversions.js';
import { applyColumnGuard } from './column-guard.js';
import { dropMaskView, sealColumns } from './sealed-columns.js';
import {
  fieldDefaultSql,
  fieldTypeRegistry,
  passwordKeyRefusal,
  secretCheckSql,
  encryptedFieldRefusal,
  secretFieldRefusal,
} from './field-type-registry.js';
import { toJsonb } from '../jsonb.js';
import { publishEveryTenant } from '../tenancy/index.js';
import { type FieldAad, decryptField, encryptField, isEncryptedValue } from './field-crypto.js';
import { isBoundFieldValue } from '../security/index.js';

const SAFE_NAME_RE = /^[a-z][a-z0-9_]*$/;

/** A refusal with the HTTP status the collection routes answer it with. */
export class FieldChangeError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 403 | 404 | 409 | 422,
  ) {
    super(message);
  }
}

/**
 * The refusal of a structure change on the first of `names` that an extension
 * other than `by` owns (ADR 0012): its fields, relations and settings change
 * only through that extension's own apply. Rules and grants stay the operator's.
 */
export async function ownedStructureRefusal(
  db: Database,
  names: string[],
  by?: string,
): Promise<FieldChangeError | null> {
  if (!names.length) return null;
  const rows = await db
    .selectFrom('zvd_collections')
    .select(['name', 'owner_extension'])
    .where('name', 'in', names)
    .where('owner_extension', 'is not', null)
    .execute();
  const owned = rows.find((r) => r.owner_extension !== by);
  return owned ? ownedError(owned.name, String(owned.owner_extension)) : null;
}

const ownedError = (name: string, extension: string) =>
  new FieldChangeError(
    `Collection '${name}' belongs to extension "${extension}": its fields, relations and ` +
      'settings change only with a new version of that extension. Row rules, column ' +
      'permissions, validation rules and grants can still be added to it.',
    409,
  );

/**
 * The prefix of a field an operator adds to a collection an extension owns
 * (ADR 0012 amendment 2). The SDK exports the same value for the CLI and Studio;
 * the engine keeps its own, as it imports no runtime value from the SDK, and
 * `operator-field-prefix.test.ts` holds the two together.
 */
export const OPERATOR_FIELD_PREFIX = 'my_';

/** Whether a field of an extension's collection is an operator's: decided by its name alone. */
export const isOperatorField = (name: string) => name.startsWith(OPERATOR_FIELD_PREFIX);

type FieldShape = { name: string; required?: boolean; writtenBy?: string };

/**
 * Why an operator's field may not be on `collection`, which `extension` owns:
 * a name without the prefix (never added silently, so a client reads back the
 * name it sent), or required — which fails the extension's inserts, which do
 * not know the field, even with a default: the data API demands a required
 * field's value on every create.
 */
function operatorFieldRefusal(collection: string, extension: string, field: FieldShape) {
  if (!isOperatorField(field.name)) {
    return new FieldChangeError(
      `Collection '${collection}' belongs to extension "${extension}": a field you add to it ` +
        `must start with "${OPERATOR_FIELD_PREFIX}" ("${field.name}" does not).`,
      422,
    );
  }
  if (field.required) {
    return new FieldChangeError(
      `Collection '${collection}' belongs to extension "${extension}": "${field.name}" must be ` +
        "optional, or the extension's own inserts, which do not know it, fail.",
      422,
    );
  }
  return null;
}

/**
 * Why `collection` may not take this kind of schema change, or null. A
 * schema-locked one takes no removal or drop;
 * an extension's takes none but from that extension's apply (`by`), or to an
 * operator's own `field` (ADR 0012 amendment 2). `field` is the field changed:
 * the whole definition for an add. `ddl-queue.ts` enforces the same rule for
 * the async DDL jobs.
 */
export async function schemaChangeRefusal(
  db: Database,
  collectionName: string,
  op: 'add' | 'alter' | 'remove' | 'drop',
  by?: string,
  field?: FieldShape,
): Promise<FieldChangeError | null> {
  const meta = await db
    .selectFrom('zvd_collections')
    .select(['schema_locked', 'owner_extension', 'source_type'])
    .where('name', '=', collectionName)
    .executeTakeFirst();
  if (!meta) return null; // collection-not-found is handled by caller
  // It has no table to alter: its fields are replaced whole, with their mapping.
  if (meta.source_type === 'virtual' && op !== 'drop') {
    return new FieldChangeError(
      `'${collectionName}' is a virtual collection: change its fields with PUT /api/collections/${collectionName}/virtual`,
      409,
    );
  }
  // The owner's own file sets it; an operator's field, or an unowned collection, never.
  if (field?.writtenBy !== undefined && (!meta.owner_extension || meta.owner_extension !== by)) {
    return new FieldChangeError(writtenByNeedsOwner(collectionName), 422);
  }
  if (meta.owner_extension && meta.owner_extension !== by) {
    if (by !== undefined || !field) return ownedError(collectionName, meta.owner_extension);
    if (op === 'add') {
      const refusal = operatorFieldRefusal(collectionName, meta.owner_extension, field);
      if (refusal) return refusal;
    } else if (!isOperatorField(field.name)) {
      return ownedError(collectionName, meta.owner_extension);
    }
  }
  if (meta.schema_locked === true && (op === 'remove' || op === 'drop')) {
    return new FieldChangeError(
      `Collection '${collectionName}' is schema-locked. ${op === 'drop' ? 'Dropping' : 'Removing fields from'} it is not allowed.`,
      403,
    );
  }
  return null;
}

type FieldDef = {
  name: string;
  type: string;
  required?: boolean;
  options?: unknown;
  [k: string]: unknown;
};

async function fieldsOf(
  db: Database,
  name: string,
  fieldName: string,
  op: 'alter' | 'remove',
  by: string | undefined,
) {
  if (!SAFE_NAME_RE.test(fieldName)) throw new FieldChangeError('Invalid field name', 400);
  const collection = await DDLManager.getCollection(db, name);
  if (!collection) throw new FieldChangeError('Collection not found', 404);
  const refusal = await schemaChangeRefusal(db, name, op, by, { name: fieldName });
  if (refusal) throw refusal;
  let fields: FieldDef[];
  try {
    fields =
      typeof collection.fields === 'string'
        ? JSON.parse(collection.fields)
        : ((collection.fields as unknown as FieldDef[]) ?? []);
  } catch {
    fields = [];
  }
  const fieldDef = fields.find((f) => f.name === fieldName);
  if (!fieldDef) {
    throw new FieldChangeError(`Field "${fieldName}" not found in collection "${name}"`, 404);
  }
  return { fields, fieldDef, owner: collection.owner_extension as string | null };
}

/** The keys `alterField` changes with `DDLManager.setFieldKeys`, outside its transaction. */
const KEY_CHANGES = ['defaultValue', 'unique', 'indexed'] as const;

/** What `PATCH /api/collections/:name/fields/:field` asks of a field. */
export type FieldChange = {
  newName?: string;
  newType?: string;
  required?: boolean;
  unique?: boolean;
  indexed?: boolean;
  defaultValue?: unknown;
  /** A computed field's new formula (ADR 0089); its result type stays. */
  expression?: string;
  /** The collections an m2a field links to (ADR 0090); null allows any. Links it holds stay. */
  relatedCollections?: string[] | null;
};

/** The computed fields whose formula reads `fieldName`, in words for a refusal; null when none. */
const readBy = (fields: FieldDef[], fieldName: string): string | null => {
  const names = fields.filter((f) => formulaReads(f, fieldName)).map((f) => `"${f.name}"`);
  return names.length ? names.join(', ') : null;
};

/**
 * Every refusal of `alterField`, before it changes anything. The field route
 * answers these itself before it queues a retype (DR-36), so a change the
 * engine refuses is a 4xx, not a job that fails.
 */
export async function checkFieldChange(
  db: Database,
  name: string,
  fieldName: string,
  change: FieldChange,
  by?: string,
) {
  const { newName, newType, required } = change;
  if (SYSTEM_COLUMNS.has(fieldName) || (newName && RESERVED_FIELD_NAMES.has(newName))) {
    throw new FieldChangeError('Cannot modify system fields', 400);
  }
  if (newName !== undefined && !SAFE_NAME_RE.test(newName)) {
    throw new FieldChangeError('Invalid field name', 400);
  }
  const { fields, fieldDef, owner } = await fieldsOf(db, name, fieldName, 'alter', by);
  // An operator's field stays one: its new name and its new shape (amendment 2).
  if (owner && owner !== by) {
    const after = { name: newName ?? fieldName, required: required ?? !!fieldDef.required };
    const refusal = operatorFieldRefusal(name, owner, after);
    if (refusal) throw refusal;
  }

  const isRelation = ALL_RELATION_TYPES.has(fieldDef.type);

  if (newName) {
    if (newName === fieldName) {
      throw new FieldChangeError('New name is identical to the current name', 400);
    }
    if (fields.some((f) => f.name === newName)) {
      throw new FieldChangeError(`Field "${newName}" already exists in collection "${name}"`, 409);
    }
  }
  if (newType && isRelation) {
    throw new FieldChangeError(
      'Changing type on a relation field is not supported. Delete and re-add the field.',
      400,
    );
  }
  // ADR 0024 §6: retyping a secret would decrypt its stored values into a column
  // someone can read — the one path a declarative change must not open.
  if (newType && newType !== fieldDef.type && fieldDef.type === 'secret') {
    throw new FieldChangeError(
      `"${fieldName}" is a secret field and cannot change type: drop it and declare a new field.`,
      400,
    );
  }
  // ADR 0024: a secret takes no default, unique key or index. A retype into
  // `secret` drops the default it had (the column's too, in the transaction).
  const intoSecret = newType === 'secret' && fieldDef.type !== 'secret';
  if ((newType ?? fieldDef.type) === 'secret') {
    const refusal = secretFieldRefusal({
      name: fieldName,
      defaultValue:
        change.defaultValue !== undefined
          ? change.defaultValue
          : intoSecret
            ? undefined
            : fieldDef.defaultValue,
      unique: Boolean(change.unique ?? fieldDef.unique),
      indexed: Boolean(change.indexed ?? fieldDef.indexed),
    });
    if (refusal) throw new FieldChangeError(refusal, 400);
  }
  if ((newType ?? fieldDef.type) === 'password' && (change.unique || change.indexed)) {
    throw new FieldChangeError(passwordKeyRefusal(fieldName), 400);
  }
  if (newType && newType !== fieldDef.type && !keepsColumn(fieldDef.type, newType)) {
    const users = readBy(fields, fieldName);
    if (users) {
      throw new FieldChangeError(
        `"${fieldName}" is used by the formula of ${users}, so its type cannot change: change that formula first.`,
        409,
      );
    }
  }
  if (change.relatedCollections !== undefined && fieldDef.type !== 'm2a') {
    throw new FieldChangeError(`"${fieldName}" is not an m2a field and has no list of links.`, 400);
  }
  if (fieldDef.type === 'm2a') {
    const refusal = m2aShapeRefusal({
      type: 'm2a',
      options: { related_collections: change.relatedCollections },
      unique: change.unique,
      defaultValue: change.defaultValue,
    });
    if (refusal) throw new FieldChangeError(`"${fieldName}": ${refusal[1]}.`, 400);
  }
  // A computed field's formula, as SQL, when it changes.
  let formula: string | undefined;
  if (change.expression !== undefined && fieldDef.type !== 'computed') {
    throw new FieldChangeError(`"${fieldName}" is not a computed field and has no formula.`, 400);
  }
  if (fieldDef.type === 'computed') {
    const next = {
      ...fieldDef,
      options: {
        ...(fieldDef.options as Record<string, unknown>),
        ...(change.expression !== undefined ? { expression: change.expression } : {}),
      },
      required,
      defaultValue: change.defaultValue,
    };
    const shape = computedShapeRefusal(next);
    if (shape) throw new FieldChangeError(`"${fieldName}": ${shape[1]}.`, 400);
    if (change.expression !== undefined) {
      try {
        formula = compileFormula(next, fields as never);
      } catch (err) {
        if (err instanceof FormulaError) throw new FieldChangeError(err.message, 400);
        throw err;
      }
    }
  }
  if (
    required !== undefined &&
    isRelation &&
    fieldDef.type !== 'm2o' &&
    fieldDef.type !== 'reference'
  ) {
    throw new FieldChangeError(
      'Toggling required is only supported on m2o/reference relations among relation types.',
      400,
    );
  }

  const keyChanges = KEY_CHANGES.filter(
    (k) =>
      change[k] !== undefined && JSON.stringify(change[k]) !== JSON.stringify(fieldDef[k] ?? null),
  );
  if (keyChanges.length && (isRelation || fieldTypeRegistry.get(fieldDef.type)?.db.virtual)) {
    throw new FieldChangeError(
      `${keyChanges.join(', ')} cannot be changed on a ${fieldDef.type} field.`,
      400,
    );
  }

  const tableName = DDLManager.getTableName(name);
  // A relation's key: its column is created by the relation, not from the field,
  // so whether it is required is the column's NOT NULL (a key a relation made
  // nullable under a required field is drift the schema plan shows).
  const key = `${tableName}.${fieldName}`;
  const wasRequired =
    required !== undefined && (fieldDef.type === 'm2o' || fieldDef.type === 'reference')
      ? ((await columnsNotNull(db, [key])).get(key) ?? !!fieldDef.required)
      : !!fieldDef.required;
  // A default the column type refuses is refused before anything runs: the
  // rename and retype below commit on their own, so a failure after them
  // answered 400 for a change that had half happened.
  if (keyChanges.includes('defaultValue') && change.defaultValue !== null) {
    const type = newType ?? fieldDef.type;
    const typeDef = fieldTypeRegistry.get(type);
    const columnType = typeDef?.db.columnTypeOf?.(fieldDef) ?? typeDef?.db.columnType;
    try {
      const value = fieldDefaultSql(change.defaultValue, { ...fieldDef, type }, typeDef);
      await sql.raw(`SELECT (${value})::${columnType}`).execute(db);
    } catch (err) {
      throw new FieldChangeError(
        `Default ${JSON.stringify(change.defaultValue)} is not a ${newType ?? fieldDef.type}: ${(err as Error).message}`,
        400,
      );
    }
  }
  // An unknown type, or a conversion the engine has none for: refused with the
  // rest, not inside the transaction, so the route answers it before a job.
  let conv: Extract<ConversionResult, { ok: true }> | undefined;
  if (newType && newType !== fieldDef.type) {
    const targetDef = fieldTypeRegistry.get(newType);
    if (!targetDef) throw new FieldChangeError(`Unknown field type: "${newType}"`, 400);
    const encRefusal = encryptedFieldRefusal(
      { name: fieldName, type: newType, encrypted: fieldDef.encrypted === true },
      targetDef.db.columnType,
    );
    if (encRefusal) throw new FieldChangeError(encRefusal, 400);
    const resolved = resolveConversion(
      fieldDef.type,
      newType,
      targetDef.db.columnTypeOf?.(fieldDef) ?? targetDef.db.columnType,
      fieldName,
    );
    if (!resolved.ok) throw new FieldChangeError(resolved.reason, 400);
    conv = resolved;
  }
  return {
    fields,
    fieldDef,
    isRelation,
    intoSecret,
    keyChanges,
    wasRequired,
    tableName,
    conv,
    formula,
  };
}

/**
 * Changes a field's type (through `resolveConversion`), its `required` flag and
 * its name, in that order and in one transaction; then its default, unique key
 * and index, which build CONCURRENTLY and so cannot join it. A `defaultValue`
 * of null removes the field's own default (the type's, if any, applies).
 */
export async function alterField(
  db: Database,
  name: string,
  fieldName: string,
  change: FieldChange,
  /** The extension whose apply this is (ADR 0012), when it is one. */
  by?: string,
): Promise<{ field: FieldDef; actions: string[] }> {
  const { newName, newType, required } = change;
  const {
    fields,
    fieldDef,
    isRelation,
    intoSecret,
    keyChanges,
    wasRequired,
    tableName,
    conv,
    formula,
  } = await checkFieldChange(db, name, fieldName, change, by);
  const actions: string[] = [];
  let updatedFieldShape: FieldDef = { ...fieldDef };

  // Altering a field is DDL plus the metadata that describes it, and the
  // two must not come apart.
  //
  // A rename that changes the physical column but not `zvd_relations` and
  // `zvd_collections.fields` leaves the collection definition pointing at
  // a column that no longer exists — every query built from that
  // definition fails, and the only repair is editing metadata by hand.
  // The reverse leaves metadata describing a column the table does not
  // have. Postgres runs DDL inside transactions, so this is one of the
  // few places where the schema change and its bookkeeping genuinely can
  // roll back together.
  await db.transaction().execute(async (trx) => {
    // The view first; `updateCollectionMetadata` below builds it again (L37 layer 3).
    await dropMaskView(trx, tableName);
    // ── 1) Type change ────────────────────────────────────────────
    if (newType && newType !== fieldDef.type) {
      // Within a group that stores the same thing (`textarea` → `richtext`,
      // `json` → `file`): the column and its values stay, and nothing rewrites
      // the table. Into or out of `password`, `secret` or `computed` it never is.
      if (!keepsColumn(fieldDef.type, newType)) {
        await dynamicChangeColumnType(trx, tableName, fieldName, conv!.sqlType, conv!.using);
      }
      updatedFieldShape = { ...updatedFieldShape, type: newType };
      if (intoSecret) {
        await intoSecretColumn(trx, name, tableName, fieldName, fieldDef.encrypted === true);
        // A secret is always encrypted: the `encrypted` flag of the text field it
        // was would stay in the metadata, and an extension's file never names it.
        delete updatedFieldShape.defaultValue;
        delete updatedFieldShape.encrypted;
      }
      actions.push(`type ${fieldDef.type}→${newType}`);
    }

    // ── Formula ───────────────────────────────────────────────────
    // Rewrites the column for every row, like a type change.
    if (formula !== undefined) {
      await sql`ALTER TABLE ${sql.id(tableName)} ALTER COLUMN ${sql.id(fieldName)}
                SET EXPRESSION AS (${sql.raw(formula)})`.execute(trx);
      updatedFieldShape = {
        ...updatedFieldShape,
        options: { ...(fieldDef.options as object), expression: change.expression },
      };
      actions.push('formula');
    }

    if (change.relatedCollections !== undefined) {
      const { related_collections: _, ...options } = (fieldDef.options ?? {}) as Record<
        string,
        unknown
      >;
      const list = change.relatedCollections;
      updatedFieldShape = {
        ...updatedFieldShape,
        options: list ? { ...options, related_collections: list } : options,
      };
      actions.push('related_collections');
    }

    // ── 2) Required toggle ────────────────────────────────────────
    if (required !== undefined && required !== wasRequired) {
      await dynamicSetColumnRequired(trx, tableName, fieldName, required);
      updatedFieldShape = { ...updatedFieldShape, required };
      actions.push(`required→${required}`);
    }

    // ── 3) Rename ─────────────────────────────────────────────────
    if (newName && newName !== fieldName) {
      if (isRelation) {
        // Physical column rename only for m2o/reference (FK on source).
        // o2m/m2m fields are metadata on the source side; we only
        // update zvd_relations + zvd_collections.fields.
        if (fieldDef.type === 'm2o' || fieldDef.type === 'reference') {
          await dynamicRenameColumn(trx, tableName, fieldName, newName);
        }
        await trx
          .updateTable('zvd_relations')
          .set({ source_field: newName })
          .where('source_collection', '=', name)
          .where('source_field', '=', fieldName)
          .execute();
      } else {
        await dynamicRenameColumn(trx, tableName, fieldName, newName);
        if (updatedFieldShape.encrypted || updatedFieldShape.type === 'secret') {
          await resealRenamedColumn(trx, name, tableName, fieldName, newName);
        }
      }
      // The o2m another collection has over this column. Its key is a field of
      // type `m2o` here, so this holds for a relation field too.
      if (fieldDef.type !== 'o2m' && fieldDef.type !== 'm2m') {
        await trx
          .updateTable('zvd_relations')
          .set({ target_field: newName })
          .where('type', '=', 'o2m')
          .where('target_collection', '=', name)
          .where('target_field', '=', fieldName)
          .execute();
        await renameFieldIndexes(trx, tableName, fieldName, newName);
      }
      await renameInSavedQueries(trx, name, fieldName, newName);
      await renameInFlows(trx, name, fieldName, newName);
      // The rules written against the field name it by column. Left on the old
      // name, a column hidden from a role was shown to it under the new one
      // (column permissions deny by name), and its row and validation rules
      // stopped applying. Rules already naming `newName` belong to a field
      // dropped earlier — no field has that name — and would otherwise collide
      // with, or attach to, this one.
      for (const [table, col, field] of FIELD_RULE_TABLES) {
        await sql`DELETE FROM ${sql.id(table)} WHERE ${sql.id(col)} = ${name} AND ${sql.id(field)} = ${newName}`.execute(
          trx,
        );
        await sql`UPDATE ${sql.id(table)} SET ${sql.id(field)} = ${newName}
                   WHERE ${sql.id(col)} = ${name} AND ${sql.id(field)} = ${fieldName}`.execute(trx);
      }
      updatedFieldShape = { ...updatedFieldShape, name: newName };
      actions.push(`renamed ${fieldName}→${newName}`);
    }

    // ── Persist metadata ──────────────────────────────────────────
    const updatedFields = fields.map((f) =>
      f.name === fieldName ? updatedFieldShape : newName ? followRename(f, fieldName, newName) : f,
    );
    await DDLManager.updateCollectionMetadata(trx, name, { fields: updatedFields as never });
    // The write guard names columns too (L37 layer 1). Rebuilt here, not after
    // the COMMIT: in between, the column was written under its new name past a
    // guard that named the old one.
    if (newName && newName !== fieldName) await applyColumnGuard(trx, name);
  });

  if (newName && newName !== fieldName) await DDLManager.forgetFieldRules(name);

  if (keyChanges.length) {
    const shape: FieldDef = { ...updatedFieldShape };
    for (const k of keyChanges) {
      if (change[k] === null) delete shape[k];
      else shape[k] = change[k];
    }
    try {
      await DDLManager.setFieldKeys(db, name, shape as never, keyChanges);
    } catch (err) {
      if (sqlState(err) === '23505') {
        throw new FieldChangeError(
          `"${shape.name}" repeats a value within a tenant, so it cannot be made unique.`,
          409,
        );
      }
      throw err;
    }
    const current = (await fieldsOf(db, name, shape.name, 'alter', by)).fields;
    await DDLManager.updateCollectionMetadata(db, name, {
      fields: current.map((f) => (f.name === shape.name ? shape : f)) as never,
    });
    updatedFieldShape = shape;
    actions.push(...keyChanges.map((k) => `${k}→${JSON.stringify(change[k])}`));
  }
  announceSchemaChange(name, 'alter');
  return { field: updatedFieldShape, actions };
}

/**
 * A column turned `secret` (ADR 0024 §6), in the retype's transaction, before
 * `updateCollectionMetadata` seals it:
 * - its DEFAULT goes (a boolean's `false`, a list's `{}` survive ALTER TYPE, and
 *   Postgres writes a default past the encryption);
 * - every stored value is encrypted under the field key. A value kept as it is
 *   must already decrypt AND come from an `encrypted: true` field — a planted
 *   `enc:v1:` in a plain text column is encrypted again. Without a key, a column
 *   holding values is refused here; an empty one retypes;
 * - a CHECK keeps it ciphertext from now on;
 * - the plaintext copies outside the table go: the key, and the search columns
 *   that concatenate it, leave this collection's revisions (`data`, `delta`)
 *   and its webhook delivery payloads.
 *
 * The table's rows are every tenant's, not the ones RLS lets the owner read:
 * FORCE is lifted for its statements, under the
 * ACCESS EXCLUSIVE the ALTER COLUMN above already holds. The shared tables are
 * scrubbed tenant by tenant instead, without a table lock; a row whose tenant no
 * longer exists stays, as in migration 084 — no request role reads it either.
 */
async function intoSecretColumn(
  trx: Database,
  collection: string,
  table: string,
  column: string,
  wasEncrypted: boolean,
): Promise<void> {
  const t = sql.id(table);
  const col = sql.id(column);
  await sql`ALTER TABLE ${t} ALTER COLUMN ${col} DROP DEFAULT`.execute(trx);
  await everyTenantRows(trx, table, async () => {
    await rewriteColumn(trx, table, column, async (v, aad) => {
      const bound = { ...aad, collection };
      if (!wasEncrypted || !isEncryptedValue(v)) return encryptField(v, bound);
      // A value this column already sealed must open: one that does not (its key
      // gone from the list) aborts the ALTER rather than be sealed a second time
      // around ciphertext nobody can read. An enc:v1 value is resealed bound.
      const plain = await decryptField(v, bound);
      return isBoundFieldValue(v) ? v : encryptField(String(plain), bound);
    });
    await sql`ALTER TABLE ${t} ADD ${sql.raw(secretCheckSql(column))}`.execute(trx);
  });
  await scrubCopies(trx, collection, column);
}

/**
 * Run `fn` over every tenant's rows of `table`: FORCE lifted for its statements,
 * under the ACCESS EXCLUSIVE the caller's ALTER already holds.
 */
async function everyTenantRows(
  trx: Database,
  table: string,
  fn: () => Promise<void>,
): Promise<void> {
  const force = await sql<{ forced: boolean }>`
    SELECT relforcerowsecurity AS forced FROM pg_class WHERE oid = to_regclass(quote_ident(${table}))
  `.execute(trx);
  const forced = force.rows[0]?.forced === true;
  if (forced) await sql`ALTER TABLE ${sql.id(table)} NO FORCE ROW LEVEL SECURITY`.execute(trx);
  await fn();
  if (forced) await sql`ALTER TABLE ${sql.id(table)} FORCE ROW LEVEL SECURITY`.execute(trx);
}

/**
 * Rewrite every non-NULL value of `column` through `next`, which gets the value
 * and where it lives (the collection is the caller's to fill in); a value
 * `next` returns unchanged is not written.
 */
async function rewriteColumn(
  trx: Database,
  table: string,
  column: string,
  next: (v: string, aad: Omit<FieldAad, 'collection'>) => Promise<string>,
): Promise<void> {
  const t = sql.id(table);
  const col = sql.id(column);
  const rows = await sql<{ id: string; tenant: string; v: string }>`
    SELECT id::text AS id, tenant_id::text AS tenant, ${col} AS v FROM ${t} WHERE ${col} IS NOT NULL
  `.execute(trx);
  const sealed: Record<string, string> = {};
  for (const { id, tenant, v } of rows.rows) {
    const out = await next(v, { tenant, field: column, record: id });
    if (out !== v) sealed[id] = out;
  }
  // ponytail: one jsonb parameter for the whole column; batch it if a secret column ever holds millions.
  if (Object.keys(sealed).length > 0) {
    await sql`
      UPDATE ${t} SET ${col} = m.value
      FROM jsonb_each_text(${JSON.stringify(sealed)}::text::jsonb) AS m
      WHERE ${t}.id::text = m.key
    `.execute(trx);
  }
}

/**
 * The indexes and keys the engine names after a field, under its new name. Left
 * on the old one, `CREATE INDEX IF NOT EXISTS` for a later field of that name
 * found it taken and built nothing, and a refused duplicate named the old field.
 */
async function renameFieldIndexes(
  trx: Database,
  table: string,
  from: string,
  to: string,
): Promise<void> {
  const names = (f: string) => [
    indexName(table, f),
    indexName(table, `tenant_${f}`),
    `${table}_tenant_id_${f}_key`,
    `${table}_${f}_key`,
    `${table}_${f}_fkey`,
  ];
  const next = names(to);
  for (const [i, old] of names(from).entries()) {
    const name = next[i]!;
    // Postgres cut a longer one, so it is not the name it was made with.
    if (old.length > 63 || name.length > 63) continue;
    const { rows } = await sql<{ index: boolean; fkey: boolean }>`
      SELECT EXISTS (SELECT 1 FROM pg_index WHERE indrelid = t.oid
                       AND indexrelid = to_regclass(quote_ident(${old}))) AS index,
             EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = t.oid AND contype = 'f'
                       AND conname = ${old}) AS fkey
        FROM pg_class t
       WHERE t.oid = to_regclass(quote_ident(${table})) AND to_regclass(quote_ident(${name})) IS NULL
         AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = t.oid AND conname = ${name})
    `.execute(trx);
    // A key's index and the key share a name, and are renamed together.
    if (rows[0]?.index)
      await sql`ALTER INDEX ${sql.id(old)} RENAME TO ${sql.id(name)}`.execute(trx);
    else if (rows[0]?.fkey) {
      await sql`ALTER TABLE ${sql.id(table)} RENAME CONSTRAINT ${sql.id(old)} TO ${sql.id(name)}`.execute(
        trx,
      );
    }
  }
}

/** The saved queries of every unit that show, filter or sort by the field. */
async function renameInSavedQueries(
  trx: Database,
  collection: string,
  from: string,
  to: string,
): Promise<void> {
  const inList = (key: string) => sql`
    CASE WHEN jsonb_typeof(config -> ${key}::text) = 'array' THEN jsonb_build_object(${key}::text, (
      SELECT coalesce(jsonb_agg(CASE
               WHEN e = to_jsonb(${from}::text) THEN to_jsonb(${to}::text)
               WHEN e ->> 'field' = ${from} THEN e || jsonb_build_object('field', ${to}::text)
               ELSE e END ORDER BY i), '[]')
        FROM jsonb_array_elements(config -> ${key}::text) WITH ORDINALITY AS x(e, i)
    )) ELSE '{}' END`;
  const named = sql`collection = ${collection} AND jsonb_typeof(config) = 'object'
                    AND position(to_json(${from}::text)::text IN config::text) > 0`;
  await asEachTenant(
    trx,
    sql`SELECT DISTINCT tenant_id::text AS id FROM zv_saved_queries WHERE ${named}`,
    async (id) => {
      await sql`
        UPDATE zv_saved_queries
           SET config = config || ${inList('columns')} || ${inList('filters')} || ${inList('sorts')}
         WHERE ${named} AND tenant_id = ${id}::uuid
      `.execute(trx);
    },
  );
}

/** A step's config, which a driver may hand back as JSON text; null for one that is no object. */
function objectOf(config: unknown): Record<string, unknown> | null {
  if (typeof config !== 'string') return config as Record<string, unknown> | null;
  try {
    const parsed = JSON.parse(config);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The flows of every unit that read the field of the record that starts them,
 * or export its column. On the old name a condition stopped the run and a mail
 * failed on the missing value. A failed run that waits to be started again holds
 * that record, so the record in it follows too.
 */
async function renameInFlows(
  trx: Database,
  collection: string,
  from: string,
  to: string,
): Promise<void> {
  // Not at the top: lib/flows imports this module's barrel.
  const { renameInStep } = await import('../flows/index.js');
  const named = sql`
    zv_flow_steps s JOIN zv_flows f ON f.id = s.flow_id
     WHERE f.tenant_id IS NOT NULL AND position(${from}::text IN s.config::text) > 0
       AND (f.trigger_config ->> 'collection' = ${collection}
            OR s.config ->> 'collection' IN (${collection}, ${`zvd_${collection}`}))`;
  const waiting = sql`
    zv_flow_dlq q JOIN zv_flows f ON f.id = q.flow_id
     WHERE q.payload ->> 'collection' = ${collection}
       AND jsonb_typeof(q.payload -> 'record') = 'object'
       AND jsonb_exists(q.payload -> 'record', ${from})`;
  await asEachTenant(
    trx,
    sql`SELECT f.tenant_id::text AS id FROM ${named}
        UNION
        SELECT f.tenant_id::text FROM ${waiting} AND f.tenant_id IS NOT NULL`,
    async (id) => {
      const steps = await sql<{
        id: string;
        type: string;
        config: unknown;
        starts: string | null;
      }>`
        SELECT s.id::text AS id, s.type, s.config, f.trigger_config ->> 'collection' AS starts
          FROM ${named} AND f.tenant_id = ${id}::uuid
      `.execute(trx);
      for (const step of steps.rows) {
        const config = objectOf(step.config);
        if (!config) continue;
        const renamed = renameInStep(step.type, config, from, to, {
          ofTrigger: step.starts === collection,
          ofExport: [collection, `zvd_${collection}`].includes(String(config.collection)),
        });
        await sql`UPDATE zv_flow_steps SET config = ${toJsonb(renamed)} WHERE id = ${step.id}::uuid`.execute(
          trx,
        );
      }
      await sql`
        UPDATE zv_flow_dlq d
           SET payload = jsonb_set(d.payload, '{record}', (d.payload -> 'record') - ${from}::text
                 || jsonb_build_object(${to}::text, d.payload -> 'record' -> ${from}::text))
         WHERE d.id IN (SELECT q.id FROM ${waiting} AND f.tenant_id = ${id}::uuid)
      `.execute(trx);
    },
  );
}

/**
 * A renamed encrypted or `secret` column: its `enc:v2:` values are sealed to
 * the field name (ADR 0059), so each is opened under the old name and sealed
 * under the new one, in the rename's transaction. `enc:v1:` values bind no name
 * and stay; a value that does not open under the old name was unreadable
 * before and is left as it is.
 */
async function resealRenamedColumn(
  trx: Database,
  collection: string,
  table: string,
  from: string,
  to: string,
): Promise<void> {
  await everyTenantRows(trx, table, () =>
    rewriteColumn(trx, table, to, async (v, aad) => {
      if (!isBoundFieldValue(v)) return v;
      const plain = await decryptField(v, { ...aad, collection, field: from }).catch(() => null);
      return plain === null ? v : encryptField(plain, { ...aad, collection, field: to });
    }),
  );
}

/** `j` as an object: a copy stored as a jsonb string (the shape migration 009 unwrapped) is parsed. */
const asObject = (j: string) =>
  sql.raw(
    `(CASE WHEN jsonb_typeof(${j}) = 'string' AND pg_input_is_valid(${j} #>> '{}', 'jsonb') ` +
      `THEN (${j} #>> '{}')::jsonb ELSE ${j} END)`,
  );

/**
 * Run `fn` for each tenant `owners` lists, as its own writer (the policies' WITH
 * CHECK is the own node), and put the caller's tenant settings back.
 */
async function asEachTenant(
  trx: Database,
  owners: RawBuilder<{ id: string }>,
  fn: (tenant: string) => Promise<void>,
): Promise<void> {
  const prev = await sql<{
    cur: string | null;
    vis: string | null;
    tree: string | null;
    share: string | null;
  }>`
    SELECT current_setting('zveltio.current_tenant', true) AS cur,
           current_setting('zveltio.visible_tenants', true) AS vis,
           current_setting('zveltio.tree_tenants', true) AS tree,
           current_setting('zveltio.share_tenants', true) AS share
  `.execute(trx);
  await publishEveryTenant(trx);
  const tenants = await owners.execute(trx);
  for (const { id } of tenants.rows) {
    await sql`SELECT set_config('zveltio.current_tenant', ${id}, true)`.execute(trx);
    await fn(id);
  }
  await sql`
    SELECT set_config('zveltio.current_tenant', ${prev.rows[0]?.cur ?? ''}, true),
           set_config('zveltio.visible_tenants', ${prev.rows[0]?.vis ?? ''}, true),
           set_config('zveltio.tree_tenants', ${prev.rows[0]?.tree ?? ''}, true),
           set_config('zveltio.share_tenants', ${prev.rows[0]?.share ?? ''}, true)
  `.execute(trx);
}

/**
 * Removes `column`, and the search columns that copy it, from `collection`'s
 * revisions and webhook delivery payloads, in every tenant.
 */
async function scrubCopies(trx: Database, collection: string, column: string): Promise<void> {
  const data = asObject('data');
  const delta = asObject('delta');
  const body = asObject(`payload -> 'data'`);
  // With the search columns: a stored row's copy of them concatenates every
  // text field, this one's plaintext included.
  const keys = sql`ARRAY[${column}::text, 'search_text', 'search_vector']`;
  const owners = sql<{ id: string }>`
    SELECT DISTINCT tenant_id::text AS id FROM zv_revisions
     WHERE collection = ${collection} AND (${data} ?| ${keys} OR ${delta} ?| ${keys})
    UNION
    SELECT DISTINCT tenant_id::text FROM zvd_webhook_deliveries
     WHERE payload ->> 'collection' = ${collection} AND ${body} ?| ${keys}
  `;
  await asEachTenant(trx, owners, async (id) => {
    await sql`
      UPDATE zv_revisions
         SET data = CASE WHEN jsonb_typeof(${data}) = 'object' THEN ${data} - ${keys} ELSE data END,
             delta = CASE WHEN jsonb_typeof(${delta}) = 'object' THEN ${delta} - ${keys} ELSE delta END
       WHERE collection = ${collection} AND tenant_id = ${id}::uuid
         AND (${data} ?| ${keys} OR ${delta} ?| ${keys})
    `.execute(trx);
    await sql`
      UPDATE zvd_webhook_deliveries
         SET payload = jsonb_set(payload, '{data}', ${body} - ${keys})
       WHERE payload ->> 'collection' = ${collection} AND tenant_id = ${id}::uuid
         AND jsonb_typeof(${body}) = 'object' AND ${body} ?| ${keys}
    `.execute(trx);
  });
}

/** Drops a field: its column (or, for o2m and m2m, the column or junction it stands for), its relation and its metadata. */
export async function dropField(
  db: Database,
  name: string,
  fieldName: string,
  by?: string,
): Promise<void> {
  if (SYSTEM_COLUMNS.has(fieldName)) {
    throw new FieldChangeError(`"${fieldName}" is a reserved system field name`, 400);
  }
  const { fields } = await fieldsOf(db, name, fieldName, 'remove', by);
  const tableName = DDLManager.getTableName(name);
  const fieldDef = fields.find((f) => f.name === fieldName);
  const users = readBy(fields, fieldName);
  if (users) {
    throw new FieldChangeError(
      `"${fieldName}" is used by the formula of ${users}: change that formula, or delete that field first.`,
      409,
    );
  }

  // DROP and metadata in one transaction: separately, a failed metadata write
  // left the collection describing a column the table no longer has.
  const ruled = [name];
  await db.transaction().execute(async (trx) => {
    // The view first; `updateCollectionMetadata` below builds it again (L37 layer 3).
    await dropMaskView(trx, tableName);
    await DDLManager.dropFieldRules(trx, name, fieldName);
    if (fieldDef?.type === 'o2m') {
      // o2m: FK column lives in TARGET table — look up and drop it there
      const relation = await trx
        .selectFrom('zvd_relations')
        .select(['target_collection', 'target_field'])
        .where('source_collection', '=', name)
        .where('source_field', '=', fieldName)
        .executeTakeFirst();
      if (relation?.target_collection && relation?.target_field) {
        const targetTable = DDLManager.getTableName(relation.target_collection);
        await DDLManager.dropFieldRules(trx, relation.target_collection, relation.target_field);
        ruled.push(relation.target_collection);
        await dropMaskView(trx, targetTable);
        await dynamicDropColumn(trx, targetTable, relation.target_field);
        await sealColumns(trx, relation.target_collection);
      }
    } else if (fieldDef?.type === 'm2m') {
      // m2m: drop the junction table (no column in source table)
      const relation = await trx
        .selectFrom('zvd_relations')
        .select(['junction_table'])
        .where('source_collection', '=', name)
        .where('source_field', '=', fieldName)
        .executeTakeFirst();
      if (relation?.junction_table) {
        if (!DDLManager.isEngineJunction(relation.junction_table)) {
          throw new FieldChangeError(
            `Field "${fieldName}" joins through "${relation.junction_table}", which an extension made; remove it through that extension.`,
            409,
          );
        }
        await DDLManager.dropJunctionTable(trx, relation.junction_table);
      }
    } else {
      await dynamicDropColumn(trx, tableName, fieldName);
    }

    // Drop the relation row (dangling metadata causes re-add to hit UNIQUE
    // constraint). No `.catch`: inside the transaction a failure aborts it anyway.
    await trx
      .deleteFrom('zvd_relations')
      .where('source_collection', '=', name)
      .where('source_field', '=', fieldName)
      .execute();

    const updatedFields = fields.filter((f) => f.name !== fieldName);
    await DDLManager.updateCollectionMetadata(trx, name, { fields: updatedFields as never });
  });
  DDLManager.invalidateCache(name);
  for (const c of ruled) await DDLManager.forgetFieldRules(c);
  announceSchemaChange(name, 'alter');
}
