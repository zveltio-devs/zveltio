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

/**
 * Kysely's typed builder cannot name a table resolved at runtime, and the
 * expand target is one. This is the narrow slice used below — enough to build
 * the query and hand it to the read gate, and no wider.
 */
interface RuntimeQuery {
  where(lhs: string, op: string, rhs: unknown): RuntimeQuery;
  modifyEnd(modifier: unknown): RuntimeQuery;
  execute(): Promise<DynamicRow[]>;
}
interface RuntimeDb {
  selectFrom(table: string): { selectAll(): RuntimeQuery; select(cols: string[]): RuntimeQuery };
}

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

/** Resolve `?expand=field1,field2` for a collection: returns metadata about
 * which m2o fields the caller wants hydrated and the target collection for each. */
export async function resolveExpand(
  db: Database,
  collectionDef: CollectionDef | null | undefined,
  expandParam: string | undefined,
): Promise<ExpandTarget[]> {
  const fields = normalizeFields(collectionDef);
  if (!expandParam || fields.length === 0) return [];
  const want = new Set(
    expandParam
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  if (want.size === 0) return [];

  const out: ExpandTarget[] = [];
  // An m2m field: its target comes from the relation, and only an engine
  // junction is served (ADR 0079 d1/d2).
  for (const m of await m2mFields(
    db,
    collectionDef?.name ?? '',
    fields.filter((f) => want.has(f.name)),
  )) {
    out.push({
      field: m.field,
      targetCollection: m.targetCollection,
      targetTable: DDLManager.getTableName(m.targetCollection),
      m2m: true,
    });
  }
  for (const f of fields) {
    if (!want.has(f.name)) continue;
    if (f.type === 'm2a') {
      out.push({ field: f.name, targetCollection: '', targetTable: '', m2a: true });
      continue;
    }
    if ((f.type !== 'm2o' && f.type !== 'reference') || !f.options?.related_collection) continue;
    out.push({
      field: f.name,
      targetCollection: f.options.related_collection,
      targetTable: DDLManager.getTableName(f.options.related_collection),
    });
  }
  return out;
}

/**
 * Fill an `_expanded` map on each record by fetching referenced rows in one
 * query per relation. Adds {field}_expanded: {id, label, ...} on every record.
 *
 * `?expand=` is a request to read a SECOND collection, and it used to be the
 * only way to do that without being asked for permission. Column permissions
 * on the target were applied, so the shape of the answer looked careful — but
 * the read itself was not gated and no row-level policy was applied, so
 * `?expand=owner_id` returned rows from a collection the caller has no read on
 * and rows that the target's RLS policies exclude. The classic confused
 * deputy: the caller is not authorized, the handler is, and the handler asked
 * on their behalf.
 *
 * `user` is required for both checks. Passing `null` (an internal caller with
 * no request identity) skips them, which is why the parameter is explicit
 * rather than optional — a caller has to decide.
 */
export async function applyExpand(
  db: Database,
  records: DynamicRow[],
  expandPlan: ExpandTarget[],
  role = 'public',
  user: RequestUser | null = null,
  authType?: 'session' | 'api_key' | 'anonymous',
): Promise<void> {
  if (expandPlan.length === 0 || records.length === 0) return;

  for (const exp of expandPlan) {
    if (exp.m2a) {
      await expandAnyLinks(db, records, exp.field, role, user, authType);
      continue;
    }
    const ids = [
      ...new Set(
        records.flatMap((r) => {
          const v = r[exp.field];
          return exp.m2m ? (Array.isArray(v) ? v : []) : [v];
        }),
      ),
    ].filter((v): v is string => typeof v === 'string');
    if (ids.length === 0 && !exp.m2m) continue;
    const byId =
      (ids.length > 0 && (await readTargets(db, exp, ids, role, user, authType))) ||
      (exp.m2m ? new Map<string, DynamicRow>() : null);
    if (!byId) continue;
    for (const rec of records) {
      const v = rec[exp.field];
      if (exp.m2m) {
        // Only where the field was served (a hidden column has no ids). Link
        // order; a target the caller cannot read is left out, its id stays.
        if (!Array.isArray(v)) continue;
        rec[`${exp.field}_expanded`] = v.flatMap((id) => {
          const row = typeof id === 'string' ? byId.get(id) : undefined;
          return row ? [row] : [];
        });
      } else if (typeof v === 'string' && byId.has(v)) {
        rec[`${exp.field}_expanded`] = byId.get(v) ?? null;
      }
    }
  }
}

/**
 * An m2a field's links with their records (ADR 0090): `<field>_expanded`, each
 * `{collection, id, record}`, in the order of the links. One read per linked
 * collection, each through that collection's own gate; a link to a record the
 * caller may not read, or that is gone, is left out, and stays in the field.
 */
async function expandAnyLinks(
  db: Database,
  records: DynamicRow[],
  field: string,
  role: string,
  user: RequestUser | null,
  authType?: 'session' | 'api_key' | 'anonymous',
): Promise<void> {
  const linksOf = (r: DynamicRow) =>
    Array.isArray(r[field]) ? (r[field] as unknown as AnyLink[]) : [];
  const byCollection = new Map<string, Set<string>>();
  for (const l of records.flatMap(linksOf)) {
    byCollection.set(l.collection, (byCollection.get(l.collection) ?? new Set()).add(l.id));
  }
  const found = new Map<string, Map<string, DynamicRow>>();
  for (const [collection, ids] of byCollection) {
    const def = (await DDLManager.getCollection(db, collection)) as CollectionDef | null;
    if (!def || def.source_type === 'virtual') continue;
    const target = {
      field,
      targetCollection: collection,
      targetTable: DDLManager.getTableName(collection),
    };
    const rows = await readTargets(db, target, [...ids], role, user, authType);
    if (rows) found.set(collection, rows);
  }
  for (const r of records) {
    if (!(field in r)) continue;
    r[`${field}_expanded`] = linksOf(r).flatMap(({ collection, id }) => {
      const record = found.get(collection)?.get(id);
      return record ? [{ collection, id, record }] : [];
    });
  }
}

/** The target's rows by id as the caller may read them (`null`: no read on the target). */
async function readTargets(
  db: Database,
  exp: ExpandTarget,
  ids: string[],
  role: string,
  user: RequestUser | null,
  authType?: 'session' | 'api_key' | 'anonymous',
): Promise<Map<string, DynamicRow> | null> {
  // Read on the TARGET collection, the same check the caller would face if
  // they asked for it directly. Silently skipping (rather than failing the
  // whole request) keeps `?expand=` usable across a mixed set of relations:
  // the caller gets what they may see and no hint of what they may not.
  // `checkAccess`, not `checkPermission`: a key's read is its scopes AND its
  // issuer's (`apikey:<uuid>` is no Casbin subject), so asking Casbin refused
  // every key's expansion, scoped or not.
  if (user && !(await checkAccess(db, user, exp.targetCollection, 'read').catch(() => false))) {
    return null;
  }

  // The target's read gate: row policies, extension alters, entity access and
  // column permissions, as a direct read of the target applies them. Expand
  // once applied row policies and columns only, so a row an extension's alter
  // or ownership rule hides came back nested in its referrer. Not caught: a
  // failed lookup read as "nothing to filter" expanded every hidden row.
  let rows: DynamicRow[];
  let columns: ColumnAccess;
  // Through the target's masking view (L37 layer 3); a sealed target without
  // one (layer 2) refuses `SELECT *`.
  const source = await readSource(db, exp.targetTable);
  const readable = source.view ? null : await readableColumns(db, exp.targetTable);
  if (user) {
    const scope = await readScope(db, exp.targetCollection, user, authType ?? 'session');
    const from = (db as unknown as RuntimeDb).selectFrom(source.from);
    const base = (readable ? from.select(readable) : from.selectAll())
      .where('id', 'in', ids)
      .modifyEnd(source.version);
    rows = await scope.keep(await scope.query(base).execute());
    columns = scope.columns;
  } else {
    // An internal caller with no request identity: columns by role only.
    rows = (
      await sql<DynamicRow>`
          SELECT ${readable ? sql.join(readable.map((c) => sql.id(c))) : sql`*`} FROM ${sql.table(source.view ?? exp.targetTable)}
          WHERE id = ANY(${ids}) ${source.version}
        `.execute(db)
    ).rows;
    columns = await getColumnAccess(db, exp.targetCollection, role);
  }

  const targetDef = (await DDLManager.getCollection(db, exp.targetCollection)) as CollectionDef;
  const byId = new Map<string, DynamicRow>();
  for (const r of rows) {
    const visible = await serializeRecord(r, targetDef, columns);
    // Add a default `_label`, in the order of the SDK's `recordLabel` as far as names go,
    // derived only from VISIBLE fields so a hidden column can't leak via _label.
    const idVal = visible.id;
    const person = [visible.first_name, visible.last_name]
      .filter((v) => typeof v === 'string' && v)
      .join(' ');
    const label =
      visible.name ??
      visible.full_name ??
      visible.display_name ??
      (person || undefined) ??
      visible.title ??
      visible.label ??
      visible.email ??
      (typeof idVal === 'string' ? idVal.slice(0, 8) : undefined) ??
      '—';
    byId.set(r.id as string, { ...visible, _label: label });
  }
  return byId;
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
