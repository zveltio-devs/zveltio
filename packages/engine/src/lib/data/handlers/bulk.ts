/**
 * Bulk write handlers (H-05 split of `routes/data.ts`):
 *   POST   /:collection/bulk — bulk insert
 *   PATCH  /:collection/bulk — bulk partial update
 *   DELETE /:collection/bulk — bulk delete
 *
 * Each checks every row (validation, column access, row rules, entity access,
 * transitions, pre-write hooks) in the request's transaction, then fires
 * `afterWrite` per row and enqueues the batch's change events (webhooks, flows)
 * in that same transaction (ADR 0035). A batch is all or nothing (ADR 0044): one
 * refused row refuses it, and the answer names every refused row.
 */

import type { Context } from 'hono';
import type { Database } from '../../../db/index.js';
import type { DynamicRecord } from '../../../db/dynamic-types.js';
import type { CollectionDef } from '../types.js';
import { DDLManager } from '../ddl-manager.js';
import { engineEvents, AbortHookError } from '../../runtime/index.js';
import { changesNoColumn, dynamicInsert, dynamicUpdate } from '../../../db/dynamic.js';
import {
  processInput,
  afterWrite,
  getDb,
  handlePgErrors,
  getTenantId,
  dynamicDb,
  selectReadable,
  runAtomic,
  bulkOnVirtual,
  isUuid,
  engineRead,
  hasTransitionRules,
  validateTransitions,
  ROW_RULE_WRITE_REFUSAL,
  newRecordId,
  unitNotWritable,
  readOnlyBody,
} from '../write-pipeline.js';
import { type ChangeEvent, enqueueChangeEvent } from '../../webhooks.js';
import { queryAlterRegistry } from '../query-alter.js';
import { engineLinks, type LinkRow, splitLinks, writeLinks } from '../m2m-write.js';
import { serializeRecord } from '../shape.js';
import { type FieldError, fieldError, problem, underPointer } from '../../problem.js';
import { rowAuthorId, checkAccess } from '../auth.js';
import {
  cascadeRefusal,
  writtenByBody,
  writtenByErrors,
  writtenByProblem,
  writtenByRefusal,
} from '../written-by.js';
import { dropReachedLists } from '../query-cache.js';
import { linkTargets, ownIds, withoutHeld } from '../link-targets.js';
import { claimRefusal, releaseRowFiles } from '../owned-files.js';
import {
  getColumnAccess,
  filterWritableFields,
  entityAccessRegistry,
  getRlsFilters,
  applyRlsFilters,
  matchesRlsFilters,
  resolveUserRole,
  inRowUnit,
  insertUnitOf,
  inWriteUnit,
  writeUnitOf,
} from '../../tenancy/index.js';

/**
 * A refused row refuses the batch (ADR 0044): 422 `bulk_refused`, every refused
 * row in `errors`. Thrown, not returned: the tenant middleware commits a request
 * whose handler returned, so only a throw rolls back the rows, revisions and
 * outbox jobs written before the refusal, and drops their after-commit events.
 */
function refuseBatch(errors: FieldError[]): never {
  throw problem(
    'bulk_refused',
    422,
    'A refused row refuses the whole batch; nothing was written',
    errors,
  );
}

/** Every key some record of a batch sends. */
/**
 * The 409 of a batch that sets what only an extension's actions write: the
 * whole batch is refused (no action writes in bulk), each entry of `errors`
 * pointing at its row's field (`/records/3/status`), or at the body when the
 * collection itself is flagged.
 */
function bulkWrittenByProblem(def: CollectionDef, records: unknown[]) {
  const keysOf = (r: unknown) => (r && typeof r === 'object' ? Object.keys(r) : []);
  const all = writtenByProblem(def, undefined, records.flatMap(keysOf));
  if (!all) return null;
  const rows = records.flatMap((r, i) =>
    underPointer(['records', i], writtenByErrors(def, undefined, keysOf(r)) ?? []),
  );
  // A flagged collection: one entry at the body, not one per row.
  return all.errors[0]?.pointer === '' ? all : { ...all, errors: rows };
}

/**
 * `afterWrite` for each written row, then their change events as one batch, on
 * the batch's own transaction (ADR 0035).
 *
 * Awaited, as the single-record path already does. Not awaiting looked like the
 * cheap choice, but an un-awaited call raced the commit and lost: measured,
 * every bulk create logged `trigger "insert" … did not run its automations:
 * Transaction is already committed`, so automations never fired for records
 * created in a batch — precisely when an import or a sync uses these endpoints.
 *
 * The rows are written, so a failed side effect is logged, not answered. The
 * event enqueue is not one of those: its failure is the write's (503,
 * `webhooks.enqueue_failed` or `flows.enqueue_failed`) and rolls the whole batch
 * back.
 */
async function afterBulkWrite(
  c: Context,
  trx: Database,
  collection: string,
  action: 'create' | 'update' | 'delete',
  records: DynamicRecord[],
  // An update's per-row delta, as the single PATCH records it: what was written
  // (after column access and `record.beforeUpdate`), keyed by record id.
  deltas?: Map<string, Record<string, unknown>>,
): Promise<void> {
  const user = c.get('user');
  const tenantId = getTenantId(c);
  const events: ChangeEvent[] = [];
  // The batch's m2m links in one query per field and unit, not one per row
  // (afterWrite skips a row that carries them). A delete's were read before it.
  if (action !== 'delete') {
    await engineLinks(trx, await DDLManager.getCollection(trx, collection), records, tenantId);
  }
  for (const record of records) {
    await afterWrite(trx, {
      collection,
      recordId: record.id,
      action,
      data: record,
      delta: deltas?.get(String(record.id)),
      userId: user.id,
      author: rowAuthorId(user),
      tenantId,
      events,
    }).catch((err: Error) => {
      console.warn(`[data] afterWrite(${action}, ${collection}/${record.id}) failed:`, err.message);
    });
  }
  await enqueueChangeEvent(trx, tenantId, events);
}

export async function bulkCreate(
  c: Context,
  db: Database,
  /** The records an upsert found no match for; the body's otherwise. */
  given?: unknown[],
  /** The collection an operation of `POST /api/data` names; the path's otherwise. */
  collection: string = c.req.param('collection')!,
): Promise<Response> {
  const user = c.get('user');
  const author = rowAuthorId(user);

  if (!(await checkAccess(db, user, collection, 'create'))) {
    return c.json({ error: 'Forbidden' }, 403);
  }

  const collectionDef = await DDLManager.getCollection(db, collection);
  if (!collectionDef) return c.json({ error: 'Collection not found' }, 404);
  const virtual = bulkOnVirtual(collectionDef);
  if (virtual) return c.json({ error: virtual }, 400);

  const body = given ? { records: given } : await c.req.json().catch(() => null);
  if (!Array.isArray(body?.records) || body.records.length === 0) {
    return c.json({ error: 'Body must be { records: [...] } with at least one item' }, 400);
  }
  if (body.records.length > 500) {
    return c.json({ error: 'Bulk insert limited to 500 records per request' }, 400);
  }
  const notObjects = body.records.flatMap((r: unknown, i: number) =>
    r && typeof r === 'object' && !Array.isArray(r)
      ? []
      : [fieldError(['records', i], 'A record is an object of fields')],
  );
  if (notObjects.length > 0) refuseBatch(notObjects);
  // No action writes in bulk: a flagged collection, or a flagged field in any record, refuses all.
  const refused = bulkWrittenByProblem(collectionDef, body.records);
  if (refused) return c.json(refused, 409);

  const tableName = DDLManager.getTableName(collection);
  const effectiveDb = getDb(c, db);
  // Column-level write permission — mirror single createRecord. Without it the
  // bulk endpoint was an escalation hole around read-only columns.
  const colAccess = await getColumnAccess(db, collection, await resolveUserRole(user), user);
  // Create without read: ids only in the answer (see `engineRead`).
  const canRead = await checkAccess(db, user, collection, 'read');
  const created: DynamicRecord[] = [];
  const linked: LinkRow[] = [];
  const errors: FieldError[] = [];

  // Every row is checked, so the refusal names all of them; a hook abort is one
  // more refused row. A non-abort exception is a fault and propagates.
  // A constraint violation inside the batch is a 4xx, as it is on the
  // single-record routes (409 for a duplicate), and rolls the batch back: the
  // throw leaves the handler, and Postgres has aborted the transaction anyway.
  // After the first refusal no row is written: the batch rolls back regardless,
  // and a write could only abort the transaction and hide the later refusals.
  // The row a refused statement wrote, so a constraint names `/records/<i>/<field>`.
  let writing = -1;
  const failed = await handlePgErrors(
    c,
    async () => {
      await runAtomic(effectiveDb, async (trx: Database) => {
        const targets = linkTargets(
          trx,
          collectionDef,
          { user, authType: c.get('authType'), canRead },
          body.records,
        );
        for (let i = 0; i < body.records.length; i++) {
          const recordId = newRecordId();
          // ADR 0075 d9: each row names its unit, as on the single create.
          const unit = insertUnitOf(getTenantId(c), body.records[i]?.tenant_id, collection);
          if (unit === false) {
            errors.push(unitNotWritable(['records', i]));
            continue;
          }
          const { errors: valErrors, processed } = await processInput(
            body.records[i],
            collectionDef,
            false,
            null,
            undefined,
            true,
            { db: trx, record: recordId, ...(unit ? { unit } : {}) },
          );
          if (valErrors.length > 0) {
            errors.push(...underPointer(['records', i], valErrors));
            continue;
          }

          const { data: writable, blocked } = filterWritableFields(processed, colAccess);
          if (blocked.length > 0) {
            errors.push(...underPointer(['records', i], readOnlyBody(blocked).errors));
            continue;
          }

          let finalInsert: Record<string, unknown>;
          try {
            const hooked = await engineEvents.runBefore('record.beforeInsert', {
              collection,
              // Same as the single-record path: authorship is engine-supplied and
              // goes in as `system` below, not through a payload a hook can
              // rewrite. Merged here before and stripped by RESERVED, so
              // bulk-created rows landed with NULL authorship too.
              data: { ...writable },
              userId: user.id,
            });
            finalInsert = hooked.data;
          } catch (err) {
            if (err instanceof AbortHookError) {
              errors.push(fieldError(['records', i], err.reason, 'EXT_HOOK_ABORTED'));
              continue;
            }
            throw err;
          }
          const late =
            writtenByErrors(collectionDef, undefined, Object.keys(finalInsert)) ??
            [
              await claimRefusal(
                trx,
                user,
                getTenantId(c),
                collectionDef,
                finalInsert,
                unit ? { tenant_id: unit } : null,
              ),
            ].filter((e) => e !== null);
          const { refused } = await targets.judge(finalInsert);
          late.push(...refused);
          if (late.length > 0) {
            errors.push(...underPointer(['records', i], late));
            continue;
          }

          if (errors.length > 0) continue;
          const system = { id: recordId, created_by: author, updated_by: author };
          const { row, links } = splitLinks(collectionDef, finalInsert);
          writing = i;
          const record = await inWriteUnit(trx, getTenantId(c), unit, collection, () =>
            canRead
              ? dynamicInsert(trx, tableName, row, system)
              : engineRead(false, trx, collection, () =>
                  dynamicInsert(trx, tableName, row, system),
                ),
          );
          writing = -1;
          created.push(record as DynamicRecord);
          linked.push({ id: record.id, unit: record.tenant_id, links, at: ['records', i] });
        }
        if (errors.length > 0) return;
        // The batch's links: a few statements per field, not per row.
        await writeLinks(trx, {
          collection,
          def: collectionDef,
          requestUnit: getTenantId(c),
          targets,
          created: true,
          rows: linked,
        });
        await afterBulkWrite(c, trx, collection, 'create', created);
      });
      return null;
    },
    () => (writing < 0 ? [] : ['records', writing]),
  );
  if (failed) return failed as Response;
  if (errors.length > 0) refuseBatch(errors);

  return c.json(
    {
      created: created.length,
      records: canRead
        ? await Promise.all(created.map((r) => serializeRecord(r, collectionDef, colAccess)))
        : created.map((r) => ({ id: r.id })),
      errors,
    },
    201,
  );
}

export async function bulkUpdate(
  c: Context,
  db: Database,
  /** The records an upsert matched, each with its id; the body's otherwise. */
  given?: unknown[],
): Promise<Response> {
  const collection = c.req.param('collection')!;
  const user = c.get('user');
  const author = rowAuthorId(user);

  if (!(await checkAccess(db, user, collection, 'update'))) {
    return c.json({ error: 'Forbidden' }, 403);
  }

  const collectionDef = await DDLManager.getCollection(db, collection);
  if (!collectionDef) return c.json({ error: 'Collection not found' }, 404);
  const virtual = bulkOnVirtual(collectionDef);
  if (virtual) return c.json({ error: virtual }, 400);

  const body = given ? { records: given } : await c.req.json().catch(() => null);
  if (!Array.isArray(body?.records) || body.records.length === 0) {
    return c.json({ error: 'Body must be { records: [{id, ...fields}] }' }, 400);
  }
  if (body.records.length > 500) {
    return c.json({ error: 'Bulk update limited to 500 records per request' }, 400);
  }
  if (body.records.some((r: { id?: unknown }) => !isUuid(String(r?.id)))) {
    return c.json({ error: 'Every record must have a valid UUID id' }, 400);
  }
  const refused = bulkWrittenByProblem(collectionDef, body.records);
  if (refused) return c.json(refused, 409);

  const tableName = DDLManager.getTableName(collection);
  const effectiveDb = getDb(c, db);
  // Resolved once for the whole batch — the conditions depend on the caller,
  // not the row.
  const rlsFilters = await getRlsFilters(collection, user, c.get('authType'), 'read');
  const writeRules = await getRlsFilters(collection, user, c.get('authType'), 'update');
  // Column-level write permission — mirror single patchRecord.
  const colAccess = await getColumnAccess(db, collection, await resolveUserRole(user), user);
  // Update without read: the engine reads in the window, the answer names rows.
  const canRead = await checkAccess(db, user, collection, 'read');
  const updated: DynamicRecord[] = [];
  // What the answer lists: the rows written, and those an entry left as they were.
  const answered: DynamicRecord[] = [];
  const linked: LinkRow[] = [];
  const deltas = new Map<string, Record<string, unknown>>();
  const errors: FieldError[] = [];

  // Before-row fetched inside the transaction so a concurrent write between
  // read and update is at least visible in the same tx snapshot. Every row is
  // checked; a hook abort is one more refused row. A constraint violation is a
  // 4xx as on the single-record routes, and rolls the batch back. After the
  // first refusal no row is written (see bulkCreate).
  let writing = -1;
  const failed = await handlePgErrors(
    c,
    async () => {
      await runAtomic(effectiveDb, async (trx: Database) => {
        const targets = linkTargets(
          trx,
          collectionDef,
          { user, authType: c.get('authType'), canRead },
          body.records,
        );
        for (let i = 0; i < body.records.length; i++) {
          const { id, ...fields } = body.records[i];
          const {
            errors: valErrors,
            processed,
            unit,
          } = await processInput(fields, collectionDef, true, 'later', undefined, true, {
            db: trx,
            record: String(id),
          });
          if (valErrors.length > 0) {
            errors.push(...underPointer(['records', i], valErrors));
            continue;
          }
          const transitions = await hasTransitionRules(collectionDef, processed, unit);

          const { data: writable, blocked } = filterWritableFields(processed, colAccess);
          if (blocked.length > 0) {
            errors.push(...underPointer(['records', i], readOnlyBody(blocked).errors));
            continue;
          }

          // RLS conditions on the row we load, so a row the caller cannot see is
          // reported as not found rather than updated. bulk.ts applied no RLS at
          // all, which made it the easy way around the single-record path.
          //
          // Extension query alters go on the same SELECT, as the single-record path
          // does on its own before-row: "Apply query alters so a row hidden by an
          // extension filter cannot be deleted by ID". They were the third guard of
          // three, and the only one this file did not mirror -- so a row an
          // extension hid (soft-delete, tenant isolation) answered 404 to
          // `PATCH /:id` and was rewritten by `PATCH /bulk`. Measured, both.
          const beforeQuery = queryAlterRegistry.applyAll(
            applyRlsFilters(
              (await selectReadable(trx, tableName)).where('id', '=', id),
              rlsFilters,
            ),
            tableName,
            user,
          );
          const beforeRow = await engineRead<DynamicRecord | undefined>(
            canRead,
            trx,
            collection,
            () => beforeQuery.executeTakeFirst(),
          );
          if (!beforeRow) {
            errors.push(fieldError(['records', i, 'id'], 'Record not found', 'not_found'));
            continue;
          }
          // Readable under the exemption, not writable under the rules (ADR 0037).
          if (!matchesRlsFilters(beforeRow, writeRules)) {
            errors.push(
              fieldError(
                ['records', i],
                ROW_RULE_WRITE_REFUSAL.detail,
                ROW_RULE_WRITE_REFUSAL.code,
              ),
            );
            continue;
          }

          // Per-row entity-access — mirror single patchRecord/replaceRecord. Without
          // it, bulk update let a user modify rows they have no row-level access to.
          if (!(await entityAccessRegistry.isAllowed(tableName, beforeRow, user, 'update'))) {
            errors.push(fieldError(['records', i], 'Forbidden', 'forbidden'));
            continue;
          }
          if (transitions) {
            const transitionErrors = await validateTransitions(
              trx,
              canRead,
              collectionDef,
              id,
              processed,
              () => beforeQuery.executeTakeFirst(),
              beforeRow.tenant_id,
            );
            if (transitionErrors.length > 0) {
              errors.push(...underPointer(['records', i], transitionErrors));
              continue;
            }
          }

          let finalPatch: Record<string, unknown>;
          try {
            const hooked = await engineEvents.runBefore('record.beforeUpdate', {
              collection,
              id,
              before: beforeRow,
              patch: { ...writable, updated_by: author },
              userId: user.id,
            });
            finalPatch = hooked.patch;
          } catch (err) {
            if (err instanceof AbortHookError) {
              errors.push(fieldError(['records', i], err.reason, 'EXT_HOOK_ABORTED'));
              continue;
            }
            throw err;
          }
          const late =
            writtenByErrors(collectionDef, undefined, Object.keys(finalPatch)) ??
            [
              await claimRefusal(trx, user, getTenantId(c), collectionDef, finalPatch, beforeRow),
            ].filter((e) => e !== null);
          const { refused, held } = await targets.judge(
            finalPatch,
            beforeRow,
            ownIds([beforeRow.id]),
          );
          late.push(...refused);
          if (late.length > 0) {
            errors.push(...underPointer(['records', i], late));
            continue;
          }

          if (errors.length > 0) continue;
          const system = { updated_by: author };
          writing = i;
          // ADR 0075 d9: a row of another unit the person writes, in its window.
          // ponytail: one window per such row (two statements); group the rows
          // by unit if a 500-row cross-unit batch measures slow.
          // A link change is an update of the row (ADR 0079 d3): stamped, even alone.
          const { row, links } = splitLinks(collectionDef, finalPatch);
          const touch = Object.keys(links).length > 0 || held.length > 0;
          // Nothing to write: the row as it is, with no revision and no event.
          if (!touch && changesNoColumn(row)) {
            writing = -1;
            answered.push(beforeRow);
            continue;
          }
          const record = await inWriteUnit(
            trx,
            getTenantId(c),
            beforeRow.tenant_id,
            collection,
            () =>
              engineRead(canRead, trx, collection, () =>
                dynamicUpdate(trx, tableName, id, withoutHeld(row, held), system, touch),
              ),
          );
          writing = -1;
          if (record) {
            updated.push(record as DynamicRecord);
            answered.push(record as DynamicRecord);
            deltas.set(String(record.id), withoutHeld(finalPatch, held));
            linked.push({
              id,
              unit: beforeRow.tenant_id,
              links,
              before: beforeRow,
              at: ['records', i],
            });
            await releaseRowFiles(trx, getTenantId(c), beforeRow.tenant_id, collectionDef, [
              { before: beforeRow, after: finalPatch },
            ]);
          } else errors.push(fieldError(['records', i, 'id'], 'Record not found', 'not_found'));
        }
        if (errors.length > 0) return;
        await writeLinks(trx, {
          collection,
          def: collectionDef,
          requestUnit: getTenantId(c),
          targets,
          created: false,
          rows: linked,
        });
        await afterBulkWrite(c, trx, collection, 'update', updated, deltas);
      });
      return null;
    },
    () => (writing < 0 ? [] : ['records', writing]),
  );
  if (failed) return failed as Response;
  if (errors.length > 0) refuseBatch(errors);

  return c.json(
    {
      updated: updated.length,
      records: canRead
        ? await Promise.all(answered.map((r) => serializeRecord(r, collectionDef, colAccess)))
        : answered.map((r) => ({ id: r.id })),
      errors,
    },
    200,
  );
}

export async function bulkDelete(c: Context, db: Database): Promise<Response> {
  const collection = c.req.param('collection')!;
  const user = c.get('user');

  if (!(await checkAccess(db, user, collection, 'delete'))) {
    return c.json({ error: 'Forbidden' }, 403);
  }

  const collectionDef = await DDLManager.getCollection(db, collection);
  if (!collectionDef) return c.json({ error: 'Collection not found' }, 404);
  const virtual = bulkOnVirtual(collectionDef);
  if (virtual) return c.json({ error: virtual }, 400);
  const reached = new Set<string>();
  const refused =
    writtenByRefusal(collectionDef, undefined, null) ??
    (await cascadeRefusal(collection, undefined, getDb(c, db), reached));
  if (refused) return c.json(writtenByBody(refused), 409);

  const body = await c.req.json().catch(() => null);
  if (!Array.isArray(body?.ids) || body.ids.length === 0) {
    return c.json({ error: 'Body must be { ids: [...] }' }, 400);
  }
  if (body.ids.length > 500) {
    return c.json({ error: 'Bulk delete limited to 500 records per request' }, 400);
  }
  if (body.ids.some((id: unknown) => !isUuid(String(id)))) {
    return c.json({ error: 'All ids must be valid UUIDs' }, 400);
  }

  const tableName = DDLManager.getTableName(collection);
  const effectiveDb = getDb(c, db);
  // Delete without read: the lookup and the DELETE run in the read window.
  const canRead = await checkAccess(db, user, collection, 'read');

  // Same RLS conditions as the single delete path — rows the caller cannot see
  // never enter the delete set.
  // ...and the extension query alters the single delete path applies to its own
  // lookup. A row hidden by an alter never enters the delete set; without this
  // the batch endpoint deleted rows `DELETE /:id` answers 404 for.
  const deleteFilters = await getRlsFilters(collection, user, c.get('authType'), 'read');
  const writeRules = await getRlsFilters(collection, user, c.get('authType'), 'delete');
  const existing = await engineRead<DynamicRecord[]>(canRead, effectiveDb, collection, async () =>
    queryAlterRegistry
      .applyAll(
        applyRlsFilters(
          (await selectReadable(effectiveDb, tableName)).where('id', 'in', body.ids),
          deleteFilters,
        ),
        tableName,
        user,
      )
      .execute(),
  );

  // Every id is checked, so the refusal names all of them (ADR 0044): one the
  // caller cannot see is not found, as `DELETE /:id` answers 404 for it.
  const found = new Map(existing.map((r) => [String(r.id), r]));
  const seen = new Set<string>();
  const errors: FieldError[] = [];
  const allowed: DynamicRecord[] = [];
  for (const [index, sent] of (body.ids as unknown[]).entries()) {
    const id = String(sent);
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const record = found.get(key);
    if (!record) {
      errors.push(fieldError(['ids', index], 'Record not found', 'not_found'));
      continue;
    }
    // The row rules a read exemption stood down (ADR 0037), then per-row
    // entity-access — mirror single deleteRecord.
    if (!matchesRlsFilters(record, writeRules)) {
      errors.push(
        fieldError(['ids', index], ROW_RULE_WRITE_REFUSAL.detail, ROW_RULE_WRITE_REFUSAL.code),
      );
      continue;
    }
    if (!(await entityAccessRegistry.isAllowed(tableName, record, user, 'delete'))) {
      errors.push(fieldError(['ids', index], 'Forbidden', 'forbidden'));
      continue;
    }
    try {
      await engineEvents.runBefore('record.beforeDelete', {
        collection,
        id: record.id,
        record,
        userId: user.id,
      });
      allowed.push(record);
    } catch (err) {
      if (!(err instanceof AbortHookError)) throw err;
      errors.push(fieldError(['ids', index], err.reason, 'EXT_HOOK_ABORTED'));
    }
  }
  if (errors.length > 0) refuseBatch(errors);
  // The links go with the rows (FK cascade): read now, for their revisions and events.
  await engineLinks(effectiveDb, collectionDef, allowed, getTenantId(c));

  // A foreign key that refuses one of these rows is a 422, not a 500 -- the
  // single delete path says so too.
  const deleteErrors: FieldError[] = [];
  const failed = await handlePgErrors(c, async () => {
    await runAtomic(effectiveDb, async (trx: Database) => {
      // ADR 0075 d9: grouped by the unit each row is deleted as — its own unit's
      // window for another unit the request writes the collection in (below the
      // person's, or a `read_write` share's owner, ADR 0080 d7), else the request
      // (one group, one statement, for every `self` writer).
      const here = getTenantId(c);
      const groups = new Map<string | null, DynamicRecord[]>();
      for (const r of allowed) {
        const unit = writeUnitOf(here, r.tenant_id, collection);
        groups.set(unit, [...(groups.get(unit) ?? []), r]);
      }
      const removed: DynamicRecord[] = [];
      for (const [unit, rows] of groups) {
        const gone = await inRowUnit(trx, here, unit ?? here, () =>
          engineRead<{ id: string }[]>(canRead, trx, collection, () =>
            dynamicDb(trx)
              .deleteFrom(tableName)
              .where(
                'id',
                'in',
                rows.map((r) => r.id),
              )
              .returning('id')
              .execute(),
          ),
        );
        // Only the rows this statement removed: one a concurrent delete took
        // first has had its event already.
        const ids = new Set(gone.map((r) => r.id));
        const out = rows.filter((r) => ids.has(r.id));
        await releaseRowFiles(
          trx,
          here,
          unit ?? here,
          collectionDef,
          out.map((before) => ({ before, after: null })),
        );
        removed.push(...out);
      }
      // A row the statement did not remove — one the caller reads but does not
      // write (a `subtree` reader, a unit outside the write set), or one a
      // concurrent delete took — refuses the batch, as the update does: the
      // answer never names a row as deleted that is still there.
      const done = new Set(removed.map((r) => String(r.id)));
      for (const [index, sent] of (body.ids as unknown[]).entries()) {
        const r = found.get(String(sent).toLowerCase());
        if (r && !done.has(String(r.id))) {
          deleteErrors.push(fieldError(['ids', index], 'Record not found', 'not_found'));
          done.add(String(r.id));
        }
      }
      if (deleteErrors.length === 0) await afterBulkWrite(c, trx, collection, 'delete', removed);
    });
    return null;
  });
  if (failed) return failed as Response;
  if (deleteErrors.length > 0) refuseBatch(deleteErrors);
  dropReachedLists(reached, getTenantId(c));

  return c.json({ deleted: allowed.length, ids: allowed.map((r) => r.id) }, 200);
}
