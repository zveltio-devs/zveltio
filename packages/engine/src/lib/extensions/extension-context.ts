/**
 * extension-context.ts
 *
 * What is left of the inline extension's `ctx.db` (ADR 0062 d4): the field
 * pipeline an extension's write goes through (`runFieldPipeline`), still used
 * by `ctx.internals.dynamicInsert`, and the error it throws. The restricted
 * Kysely proxy, its SQL analyzer and its database role are gone: every
 * extension runs as a worker, which has no SQL, and reaches data through
 * `host.collections`.
 */

import { fieldErrorText } from '../problem.js';
import { getCurrentTenantTrx } from '../tenancy/index.js';
import type { Database } from '../../db/index.js';

/**
 * Run a write's payload through the engine's field pipeline.
 *
 * `ctx.db.insertInto('zvd_x').values({...})` reached Postgres untouched, so a
 * field type's `deserialize` never ran and `encrypted: true` was ignored. The
 * same value written through POST /api/data was hashed and encrypted; written
 * by an extension it was stored verbatim. Nothing above the storage layer
 * showed a difference — the field renders the same either way, and only the
 * bytes on disk differ.
 *
 * That is the gap import and sync had before they were routed through
 * `processInput`, and it is the same fix. Applying it on the engine's side rather
 * than offering extensions a helper to call is the point: every extension may write
 * `zvd_*`, so a helper is forty-four chances to forget, and this campaign has
 * already found six rules that went missing in exactly that way.
 *
 * Runs before hooks, matching the HTTP handlers (processInput, then
 * `record.beforeInsert`). Throws on a validation error rather than writing
 * anyway — an extension putting data in that the collection says is invalid is
 * the thing worth interrupting, and a thrown error is visible where silent
 * acceptance is not.
 *
 * `partial` is true for updates: a `set()` carries only the columns being
 * changed, so required-field enforcement must not fire on the absent ones.
 *
 * Collections are metadata-cached, so the steady state costs no query.
 */
export async function runFieldPipeline(
  db: Database,
  table: string,
  extName: string,
  data: Record<string, unknown>,
  partial: boolean,
  /**
   * The row an encrypted value is sealed to (ADR 0059): an update's id, or on
   * an insert the id the row will get — the caller's `data.id`, else one
   * chosen here and returned as `id`. Null on an update whose WHERE names no
   * single row: one value for many rows binds none of them, so it keeps the
   * unbound `enc:v1:` this surface wrote (frozen v1; v2-candidates).
   */
  record?: string | null,
  /** A bulk update's matched units, for `processInput` (ADR 0075). */
  matchedUnits?: () => Promise<string[] | null>,
): Promise<Record<string, unknown>> {
  const { DDLManager, linkTargets, processInput, normalizeFields, newRecordId } = await import(
    '../data/index.js'
  );
  const collection = table.replace(/^zvd_/, '');
  // No `.catch`: a failed metadata read (a lock_timeout behind DDL on
  // zvd_collections, a dropped connection) used to read as "not a collection"
  // and the row went in verbatim — plaintext in an `encrypted` field, no
  // validation. The read runs on `db`, as the engine or request role: both may
  // read zvd_collections.
  const collectionDef = await DDLManager.getCollection(db, collection);
  // No collection definition means no field metadata to apply — the table is
  // not a user collection (or is being written during its own creation).
  if (!collectionDef) return data;

  // An insert has no stored record for a `transition` rule to compare with
  // (`null`). An update here reads none, so a transition rule on a field it
  // sets refuses it: such writes go through the data API instead.
  const sealsAny = normalizeFields(collectionDef).some((f) => f.encrypted || f.type === 'secret');
  const insertId =
    partial || !sealsAny || record === null
      ? undefined
      : (record ?? (typeof data.id === 'string' ? data.id : newRecordId()));
  const sealTo = partial ? record : insertId;
  const { errors, processed } = await processInput(
    data,
    collectionDef,
    partial,
    partial ? undefined : null,
    undefined,
    // Extension SQL, which names no writer to ask about a link's target: the
    // foreign key answers, and the existence check below where there is none.
    // This older surface gets nothing new.
    'links',
    // ponytail: a bulk update seals nothing to a row; per-row sealing needs the matched ids first.
    sealTo ? { db, record: sealTo } : partial && record === null ? 'unbound' : undefined,
    matchedUnits,
  );
  if (errors.length === 0) {
    const targets = linkTargets(getCurrentTenantTrx() ?? db, collectionDef, null, [processed]);
    errors.push(...(await targets.judge(processed)).refused);
  }
  if (errors.length > 0) {
    throw new ExtensionSecurityError(
      `Extension "${extName}" wrote invalid data to "${table}": ${fieldErrorText(errors)}. ` +
        `Extension writes go through the same field pipeline as the data API — ` +
        `validation, type deserialization and field encryption — so what an ` +
        `extension stores matches what every other path stores.`,
    );
  }

  // `processed` holds ONLY the collection's declared fields — that is what the
  // HTTP handlers want, because they add `id`, `created_by` and the timestamps
  // themselves afterwards. An extension puts them in the same object, so
  // returning `processed` alone would drop the primary key on the floor and
  // the insert would write a row nobody asked for.
  //
  // So: keep every key that is NOT a declared field, and let the pipeline's
  // output win for the ones that are. Fields the pipeline deliberately omitted
  // — virtual columns, and in partial mode anything the caller did not send —
  // stay omitted, which is the point of it having omitted them.
  const declared = new Set(normalizeFields(collectionDef).map((f) => f.name));
  const passthrough: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (!declared.has(k)) passthrough[k] = v;
  }
  // An m2m field has no column: its links are written through the data API
  // (`host.collections`, ADR 0079 d10). This frozen v1 surface leaves them out,
  // as it always has; refusing them would narrow it (v2-candidates).
  for (const f of normalizeFields(collectionDef)) {
    if (f.type === 'm2m') delete processed[f.name];
  }
  return { ...passthrough, ...processed, ...(insertId ? { id: insertId } : {}) };
}

export class ExtensionSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExtensionSecurityError';
  }
}
