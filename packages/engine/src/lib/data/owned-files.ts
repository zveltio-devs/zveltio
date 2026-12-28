/**
 * ADR 0061 decision 2: a `file` field declared `ownsFile: true`.
 *
 * A file id enters such a field only when its writer could delete that file
 * (`claimRefusal`). From then on the row owns it: deleting the row, or writing
 * the field without it, deletes the stored file in the write's transaction and
 * its bytes once that commits (`releaseOwnedFiles`), with no further check —
 * the row's own rules decided who may delete or change it.
 *
 * Ceilings the owner accepted: two rows may claim one file (deleting one leaves
 * the other dangling), and the uploader can still delete it through the storage
 * API. A delete that does not go through the data API (a foreign key's cascade,
 * extension SQL), dropping the field, or a writer whose before-row withholds the
 * field (column rules) releases nothing: the file stays, never deleted wrongly.
 */

import type { Database } from '../../db/index.js';
import { type FieldError, fieldError, fieldErrorText } from '../problem.js';
import { DEFAULT_TENANT_ID } from '../route-db.js';
import { claimableFile, fileActorOf, type FileActor, releaseFiles } from '../stored-files.js';
import { inWriteUnit, onAfterCommit, writeUnitOf } from '../tenancy/index.js';
import { apiKeyHoldsScope, isApiKeyPrincipal, STORAGE_SCOPE } from './auth.js';
import { normalizeFields } from './shape.js';
import type { CollectionDef, RequestUser } from './types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The fields of `def` that own their files. */
export const ownedFileFields = (def: CollectionDef | null | undefined): string[] =>
  normalizeFields(def)
    .filter((f) => f.type === 'file' && f.ownsFile === true)
    .map((f) => f.name);

/** Does `field` of `def` open the file it owns to whoever may read the record (ADR 0106)? */
export const opensFile = (def: CollectionDef | null | undefined, field: string): boolean =>
  normalizeFields(def).some((f) => f.name === field && f.opensFile === true) &&
  ownedFileFields(def).includes(field);

/**
 * The file ids a `file` value holds: `{ id, … }` or a list of them, or the JSON
 * text of one (a jsonb column may read back so). Null when it is neither.
 */
export function fileIdsOf(value: unknown): string[] | null {
  let v = value;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (v == null) return [];
  const ids: string[] = [];
  for (const f of Array.isArray(v) ? v : [v]) {
    const id = f !== null && typeof f === 'object' ? (f as { id?: unknown }).id : undefined;
    if (typeof id !== 'string' || !UUID_RE.test(id)) return null;
    ids.push(id.toLowerCase());
  }
  return ids;
}

export const FILE_NOT_CLAIMABLE = 'file_not_claimable';

/** Every file id the owned fields of `row` hold. */
const ownedIds = (fields: string[], row: Record<string, unknown> | null | undefined) =>
  new Set(fields.flatMap((f) => fileIdsOf(row?.[f]) ?? []));

/**
 * Why `user` may not write `payload` — the final values of a create or update,
 * after hooks — to a row of `def` that held `before` (none on a create), or null.
 * A file new to an owned field must be one `user` could delete; a file the row
 * already owned is not asked about again.
 */
export async function claimRefusal(
  db: Database,
  user: RequestUser,
  tenantId: string | null,
  def: CollectionDef | null | undefined,
  payload: Record<string, unknown>,
  before?: Record<string, unknown> | null,
): Promise<FieldError | null> {
  const fields = ownedFileFields(def).filter((f) => payload[f] !== undefined);
  if (fields.length === 0) return null;
  const had = ownedIds(ownedFileFields(def), before);
  // A row's owned file lives in the row's unit (ADR 0075 d1), and is released
  // there. A row of another unit the writer writes — of their write set
  // (decision 9), or the owner unit of a `read_write` share (ADR 0080 d7) — takes
  // a file of that unit the writer could delete there — one they uploaded into
  // it (`POST /api/storage/upload` `tenant_id`); they are no admin of that unit.
  // Any other row of another unit (a tree sibling's) takes none: a claim never
  // moves a file across units, and the row's release would never find it.
  const here = tenantId ?? DEFAULT_TENANT_ID;
  const rowUnit = typeof before?.tenant_id === 'string' ? before.tenant_id : here;
  const inRowUnit = rowUnit === here || writeUnitOf(tenantId, rowUnit, def?.name ?? null) !== null;
  let actor: FileActor | undefined;
  // A key holds `$storage` delete to delete a file through `/api/storage`.
  const keyMayDelete =
    !isApiKeyPrincipal(user) || apiKeyHoldsScope(user.scopes, STORAGE_SCOPE, 'delete');
  for (const field of fields) {
    const ids = fileIdsOf(payload[field]);
    if (!ids) {
      return fieldError(
        [field],
        'holds stored files by id ({ "id": … }, or a list of them)',
        FILE_NOT_CLAIMABLE,
      );
    }
    for (const id of ids) {
      if (had.has(id)) continue;
      if (!inRowUnit) {
        return fieldError(
          [field],
          `file ${id} is not in this record's unit, so this record cannot own it`,
          FILE_NOT_CLAIMABLE,
        );
      }
      actor ??=
        rowUnit === here
          ? await fileActorOf(user, here)
          : { ...(await fileActorOf(user, here)), tenantId: rowUnit, seesAll: false };
      // One answer whether the file is missing, in another unit, unreadable or not theirs to delete.
      if (!(await claimableFile(db, actor, id, keyMayDelete))) {
        return fieldError(
          [field],
          `file ${id} is not one you may delete, so this record cannot own it`,
          FILE_NOT_CLAIMABLE,
        );
      }
    }
  }
  return null;
}

/**
 * The 403 a data API write answers when `claimRefusal` refuses it: `errors`
 * points at the field (ADR 0072), `error` keeps the `field: why` line.
 */
export const claimRefusalBody = (refusal: FieldError) => ({
  error: fieldErrorText([refusal]),
  code: FILE_NOT_CLAIMABLE,
  errors: [refusal],
});

/**
 * Release what `rows` owned: each `before` is a row as it was, `after` what the
 * write set on it (null: the row is gone). A file an owned field held before and
 * no owned field holds after is deleted in `db`, the write's transaction, and
 * its bytes once that commits. Call it after the write succeeded.
 */
export async function releaseOwnedFiles(
  db: Database,
  tenantId: string | null,
  def: CollectionDef | null | undefined,
  rows: Array<{ before: Record<string, unknown>; after: Record<string, unknown> | null }>,
): Promise<void> {
  const fields = ownedFileFields(def);
  if (fields.length === 0) return;
  const released = new Set<string>();
  for (const { before, after } of rows) {
    const kept = after ? ownedIds(fields, { ...before, ...after }) : new Set<string>();
    for (const id of ownedIds(fields, before)) if (!kept.has(id)) released.add(id);
  }
  await releaseFiles(db, tenantId ?? DEFAULT_TENANT_ID, [...released], (remove) =>
    onAfterCommit(remove),
  );
}

/**
 * `releaseOwnedFiles` for `rows` of one unit, `rowUnit`. A row the person writes
 * in another unit (`writeUnitOf`: their write set, ADR 0075 decision 9, or a
 * `read_write` share of the collection, ADR 0080 d7) owned that unit's
 * files: they are released there, in its window. Any other row, as the request.
 */
export async function releaseRowFiles(
  db: Database,
  requestUnit: string | null,
  rowUnit: unknown,
  def: CollectionDef | null | undefined,
  rows: Array<{ before: Record<string, unknown>; after: Record<string, unknown> | null }>,
): Promise<void> {
  const unit =
    ownedFileFields(def).length > 0 ? writeUnitOf(requestUnit, rowUnit, def?.name ?? null) : null;
  if (!unit) return releaseOwnedFiles(db, requestUnit, def, rows);
  await inWriteUnit(db, requestUnit, unit, def?.name ?? null, () =>
    releaseOwnedFiles(db, unit, def, rows),
  );
}
