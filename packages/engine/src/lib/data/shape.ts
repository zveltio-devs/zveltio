/**
 * Response shaping for the CRUD data path (H-05 split of `routes/data.ts`).
 *
 * Turns raw DB rows into API payloads: field serialization via the field-type
 * registry, numeric coercion, internal-column stripping, `?expand=` relation
 * hydration, and ETag computation. Every branch, string and side effect is
 * byte-identical to the pre-split inline helpers — zero behaviour change.
 */

import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { readableColumns, readSource } from '../../db/dynamic.js';
import { DDLManager, SYSTEM_COLUMNS } from './ddl-manager.js';
import { readScope } from './read-scope.js';
import { fieldTypeRegistry } from './field-type-registry.js';
import { computedResult } from './computed.js';
import { unservedFields } from './sealed-columns.js';
import { type FieldAad, maybeDecrypt } from './field-crypto.js';
import { getColumnAccess, applyColumnAccess, type ColumnAccess } from '../tenancy/index.js';
import { checkAccess } from './auth.js';
import type { AnyLink } from './m2a.js';
import { m2mFields } from './m2m-read.js';
import type {
  CollectionDef,
  CollectionField,
  DynamicRow,
  ExpandTarget,
  JsonValue,
  RequestUser,
} from './types.js';

/** Internal columns that are operational, not user data. They leak into API
 * responses by default because Kysely returns the full row; strip them unless
 * the caller explicitly opts in with ?include_internal=1. */
export const INTERNAL_COLUMNS = new Set(['search_vector', 'search_text']);

/** Field types whose value a client reads as a JSON number. Postgres `numeric`
 * and `bigint` come back as strings via the driver; `asExactNumber` turns them
 * back when that loses nothing. */
export const NUMERIC_FIELD_TYPES = new Set([
  'number',
  'integer',
  'int',
  'bigint',
  'smallint',
  'float',
  'double',
  'real',
  'decimal',
  'money',
]);

/**
 * A numeric column's value as JSON answers it: a number when the number holds
 * every digit, else the digits as a string, the form a write accepts back.
 * `Number()` alone rounded 9007199254740993 to ...992, and a client that saved
 * the record it had read wrote the rounded value over the exact one.
 */
export function asExactNumber(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const n = Number(v);
  if (v.trim() === '' || !Number.isFinite(n)) return v;
  // A double holds any 15 significant digits; past that, only what it prints back.
  const digits = v.replace(/^-|\./g, '').replace(/^0+/, '');
  const significant = v.includes('.') ? digits.replace(/0+$/, '') : digits;
  if (significant.length <= 15) return n;
  return String(n) === (v.includes('.') ? v.replace(/\.?0+$/, '') : v) ? n : v;
}

/** A row as JSON keeps it: bytes as base64, the form the API reads and writes.
 * A Buffer stringifies to `{"type":"Buffer","data":[...]}`, which no reader of
 * a revision, a webhook or a change event takes for the field's value. */
export function withBytesAsBase64(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).map(([k, v]) => [
      k,
      v instanceof Uint8Array ? Buffer.from(v).toString('base64') : v,
    ]),
  );
}

/** A computed field as its readers see it: a field of its result type, marked (ADR 0089). */
const asRead = (fields: CollectionField[]): CollectionField[] =>
  fields.some((f) => f?.type === 'computed')
    ? fields.map((f) =>
        f?.type === 'computed' ? { ...f, type: computedResult(f), computed: true } : f,
      )
    : fields;

/** Normalize a collection definition's `fields` (which may be a JSON string or
 * an already-parsed array) into a typed array. A computed field comes out as a
 * field of its result type with `computed: true`: for reading the definition,
 * never for storing it back. */
export function normalizeFields(
  collectionDef: CollectionDef | null | undefined,
): CollectionField[] {
  const raw = collectionDef?.fields;
  if (!raw) return [];
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? asRead(parsed as CollectionField[]) : [];
    } catch {
      return [];
    }
  }
  return Array.isArray(raw) ? asRead(raw) : [];
}

/**
 * The columns a payload built without `serializeRecord` leaves out. Realtime
 * events (`ReadScope.shape`) and webhooks carry the STORED row, and shipped it
 * whole: the argon2 hash and the `enc:v1:` ciphertext reached every subscriber.
 *
 * - `unserved`: a field whose type serializes to nothing (`password`) is served
 *   to no one, god included. The read gate counts it as a hidden column, so it
 *   is not filterable or sortable either — a `like` on it read the hash back
 *   through the row count.
 * - `sealed`: what REST serves only transformed. An `encrypted` field is
 *   decrypted by `serializeRecord` alone: a stream payload cannot (`shape` is
 *   synchronous), and a plaintext copy in a broadcast frame or a webhook
 *   delivery row is the copy encryption exists to prevent. The FTS columns:
 *   `search_text` concatenates every text field, hidden ones included.
 *
 * Electric's shape proxy withholds the same set.
 */
export function withheldColumns(collectionDef: CollectionDef | null | undefined): {
  unserved: string[];
  sealed: string[];
} {
  const fields = normalizeFields(collectionDef);
  return {
    unserved: unservedFields(fields),
    sealed: [...INTERNAL_COLUMNS, ...fields.filter((f) => f.encrypted).map((f) => f.name)],
  };
}

/**
 * Where a stored row's encrypted value lives (ADR 0059): its own `tenant_id`
 * and `id`, so a parent tenant reading a child's row opens it under the child.
 * Undefined when the row was read without them — an `enc:v2:` value then stays
 * sealed rather than open under a guess.
 */
export function fieldAadOf(
  row: Record<string, unknown>,
  collectionDef: CollectionDef | null | undefined,
  field: string,
): FieldAad | undefined {
  if (!collectionDef?.name || row.id == null || row.tenant_id == null) return undefined;
  return {
    tenant: String(row.tenant_id),
    collection: collectionDef.name,
    field,
    record: String(row.id),
  };
}

/** A stored value as the API answers it. One already answered comes back unchanged. */
function servedValue(field: CollectionField, stored: unknown): unknown {
  const value = fieldTypeRegistry.serialize(field.type, stored);
  return NUMERIC_FIELD_TYPES.has(field.type) ? asExactNumber(value) : value;
}

/**
 * A stored row with each value as the API answers it, for what does not pass
 * through `serializeRecord`: an event, a webhook, a flow's record, a saved
 * query. The driver reads a `numeric` or a `bigint` as text and a point as
 * `(lng,lat)`, and they left like that. The same object when nothing changes, so
 * a broadcast frames it once. A virtual collection's values are its source's.
 */
export function servedValues(
  row: Record<string, unknown>,
  collectionDef: CollectionDef | null | undefined,
): Record<string, unknown> {
  if (collectionDef?.source_type === 'virtual') return row;
  let out = row;
  for (const field of normalizeFields(collectionDef)) {
    const stored = row[field.name];
    if (stored === undefined || stored === null || field.encrypted) continue;
    const value = servedValue(field, stored);
    if (value === stored) continue;
    if (out === row) out = { ...row };
    out[field.name] = value;
  }
  return out;
}

/** Serialize a record's field values using the field-type registry.
 *
 * Input is a loosely typed DB row (values `unknown` — dynamic tables can't be
 * statically typed); output is a validated `DynamicRow` (JSON values).
 *
 * `columns` is the caller's column access, and it is required: this is where a
 * row becomes a payload, and a payload is a read whoever asked for it. The
 * write handlers serialized without it — `GET` masked a column the caller may
 * not read while `POST`, `PUT`, `PATCH` and the bulk writes echoed the written
 * row whole, hidden values included. Hidden columns go first, so an encrypted
 * one is not even decrypted. */
export async function serializeRecord(
  record: Record<string, unknown>,
  collectionDef: CollectionDef | null | undefined,
  columns: ColumnAccess,
): Promise<DynamicRow> {
  const fields = normalizeFields(collectionDef);
  // Work on a loosely typed copy (DB rows carry `unknown` values); the returned
  // shape is the validated `DynamicRow` — the single JSON boundary cast is here.
  const result: Record<string, unknown> = { ...applyColumnAccess(record, columns) };
  if (fields.length === 0) {
    for (const k of INTERNAL_COLUMNS) delete result[k];
    return result as DynamicRow;
  }
  for (const field of fields) {
    if (result[field.name] !== undefined && result[field.name] !== null) {
      if (field.encrypted) {
        result[field.name] = await maybeDecrypt(
          result[field.name] as string,
          true,
          fieldAadOf(record, collectionDef, field.name),
        );
      }
      result[field.name] = servedValue(field, result[field.name]);
    }
  }
  // A type that serializes to nothing (`password`) is dropped whatever its
  // value. Only a set value went through the serializer, so an unset one
  // stayed `null` and the key's presence told a caller whether it was set.
  for (const k of withheldColumns(collectionDef).unserved) delete result[k];
  // Strip internal/operational columns from public payloads.
  for (const k of INTERNAL_COLUMNS) delete result[k];
  return result as DynamicRow;
}

/**
 * A stored copy of a row (`zv_revisions.data`) serialized as a live read is.
 * The copy carries the fields the collection had when it was written, and
 * `serializeRecord` judges keys against the CURRENT definition: a field since
 * dropped or renamed passed through raw, so an old revision of a removed
 * `password` field served its argon2 hash. Only current fields and the system
 * columns survive.
 */
export async function serializeSnapshot(
  snapshot: Record<string, unknown>,
  collectionDef: CollectionDef | null | undefined,
  columns: ColumnAccess,
): Promise<DynamicRow> {
  // No definition to judge by: as serializeRecord, pass the copy through. A
  // definition whose last field was dropped is still one: its copies keep the
  // system columns only.
  if (!collectionDef) return serializeRecord(snapshot, collectionDef, columns);
  const current = new Set(normalizeFields(collectionDef).map((f) => f.name));
  const kept: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(snapshot)) {
    if (current.has(k) || SYSTEM_COLUMNS.has(k)) kept[k] = v;
  }
  return serializeRecord(kept, collectionDef, columns);
}

/** Compute a strong ETag over a serialized payload (SHA-256, full hex). */
export async function computeEtag(data: DynamicRow[]): Promise<string> {
  const str = JSON.stringify(data);
  // SHA-256: stronger than SHA-1 and not truncated — avoids collision risk
  // (truncated SHA-1 to 64 bits had birthday-attack probability of ~2^-32).
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
