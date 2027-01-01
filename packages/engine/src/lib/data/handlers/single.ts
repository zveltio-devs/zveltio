/**
 * Single-record handlers (H-05 split of `routes/data.ts`):
 *   GET    /:collection/:id — read (with time-travel + virtual + RLS + expand)
 *   POST   /:collection     — create
 *   PUT    /:collection/:id — replace
 *   PATCH  /:collection/:id — partial update
 *   DELETE /:collection/:id — delete
 *
 * Each enforces access + entity-access, runs pre/post write hooks, and maps
 * Postgres errors via `handlePgErrors`. Byte-identical to the pre-split inline
 * handlers — zero behaviour change.
 */

import type { Context } from 'hono';
import { sql } from 'kysely';
import { withSavepoint } from '../../savepoint.js';
import type { UpdateExpect } from '@zveltio/sdk/extension';
import type { Database } from '../../../db/index.js';
import { DDLManager, SYSTEM_COLUMNS } from '../ddl-manager.js';
import { fieldTypeRegistry } from '../field-type-registry.js';
import { engineEvents, AbortHookError } from '../../runtime/index.js';
import { queryAlterRegistry, TIME_TRAVEL_ALTERED } from '../query-alter.js';
import { strangersRunOf } from '../../flow-chain.js';
import {
  entityAccessRegistry,
  getCurrentTenantTrx,
  insertUnitOf,
  inWriteUnit,
} from '../../tenancy/index.js';
import {
  changesNoColumn,
  dynamicInsert,
  dynamicUpdate,
  dynamicDelete,
} from '../../../db/dynamic.js';
import { tracedQuery } from '../../runtime/index.js';
import {
  getRlsFilters,
  applyRlsFilters,
  matchesRlsFilters,
  keepsUnnamed,
  resolveUserRole,
} from '../../tenancy/index.js';
import { getColumnAccess, filterWritableFields } from '../../tenancy/index.js';
import {
  isVirtualId,
  virtualAfter,
  virtualGetOne,
  virtualRead,
  type VirtualRecord,
  writeJudged,
  virtualCreate,
  virtualUpdate,
  virtualDelete,
  type VirtualConfig,
} from '../../virtual-collection-adapter.js';
import type { CollectionDef, JsonValue } from '../types.js';
import { normalizeFields, serializeRecord, serializeSnapshot, computeEtag } from '../shape.js';
import { attachLinks } from '../m2m-read.js';
import { applyExpand, resolveExpand } from '../expand.js';
import { parseProjection } from '../projection.js';
import { engineLinks, splitLinks, writeLinks } from '../m2m-write.js';
import {
  describeWriteRefusal,
  processInput,
  afterWrite,
  handlePgErrors,
  getVirtualConfig,
  getDb,
  writeTransaction,
  getTenantId,
  selectReadable,
  isRecordId,
  engineRead,
  hasTransitionRules,
  validateTransitions,
  ROW_RULE_WRITE_REFUSAL,
  readOnlyBody,
  newRecordId,
  unitNotWritable,
  virtualFailure,
  AS_OF_VIRTUAL,
} from '../write-pipeline.js';
import { fieldError, fieldErrorText } from '../../problem.js';
import { collectionScopeId, readScope } from '../read-scope.js';
import { sinceCreated } from '../revisions-read.js';
import { rowAuthorId, checkAccess } from '../auth.js';
import {
  cascadeRefusal,
  writtenByBody,
  writtenByProblem,
  writtenByRefusal,
} from '../written-by.js';
import { dropReachedLists } from '../query-cache.js';
import { linkTargets, missingTargetBody, ownIds, withoutHeld } from '../link-targets.js';
import { claimRefusal, claimRefusalBody, releaseRowFiles } from '../owned-files.js';
import type { RequestUser } from '../types.js';
import type { DynamicRecord } from '../../../db/dynamic-types.js';

/**
 * What a single-record write acts on, and as whom. The route builds it from its
 * own request (`routeWrite`); `ctx.internals` builds it from what the `/ext/*`
 * gate admitted, so an extension's write takes this path — the checks, the
 * hooks, `afterWrite` — as its caller and never as an identity it supplied.
 */
export interface WriteRequest {
  collection: string;
  id: string;
  /** The unique key an upsert finds its record by (`upsertRecord`). */
  on?: readonly string[];
  /** The id a create asks for (`?id=`), so that sending it again makes no second record. */
  newId?: string;
  body: () => Promise<Record<string, unknown>>;
  user: RequestUser;
  authType: 'session' | 'api_key' | 'anonymous';
  /** The request's tenant transaction; the handler's `db` when there is none. */
  trx: Database | undefined;
  tenantId: string | null;
  /** An update's precondition (`HostCollections.update`); the HTTP route sets none. */
  expect?: UpdateExpect;
  /**
   * The extension whose action or job writes, through `host.collections`: set by
   * the engine (`lib/extensions/actions.ts`, `jobs.ts`), never from a request.
   * Only it may write what its collection files flag `writtenBy: "actions"`.
   */
  writtenBy?: string;
  /**
   * What the action's run itself created, as `<collection>:<id>`,
   * which it may link though its caller may not read it. Set by the engine.
   */
  created?: ReadonlySet<string>;
}

const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * The field of `expect` that `row` does not satisfy, or null. Text comparison:
 * a numeric column reads back as a string, and the caller wrote `5`.
 */
function unmetExpectation(row: Record<string, unknown>, expect: UpdateExpect): string | null {
  for (const [field, values] of Object.entries(expect)) {
    const cell = row[field];
    const met = values.some((v) =>
      v === null
        ? cell === null || cell === undefined
        : // A JSON cell is never a scalar: `String({})` would match "[object Object]".
          cell != null && typeof cell !== 'object' && String(cell) === String(v),
    );
    if (!met) return field;
  }
  return null;
}

export function routeWrite(c: Context): WriteRequest {
  return {
    collection: c.req.param('collection')!,
    id: c.req.param('id') ?? '',
    newId: c.req.query('id'),
    body: () => c.req.json(),
    user: c.get('user'),
    authType: c.get('authType'),
    trx: c.get('tenantTrx') ?? undefined,
    tenantId: getTenantId(c),
  };
}

/**
 * Whether text tells a sent value from a negative rule's as its column would
 * (`keepsUnnamed`): `"5.0"` passed `level neq 5`, and the source stored a 5.
 */
function textJudges(def: CollectionDef | null, field: string, value: unknown): boolean {
  const type = normalizeFields(def).find((f) => f.name === field)?.type;
  switch (type && fieldTypeRegistry.get(type)?.db.columnType) {
    case 'text':
    case 'character varying':
      return true;
    case 'boolean':
      return typeof value === 'boolean';
    case 'numeric':
    case 'bigint':
    case 'smallint':
    case 'integer':
    case 'real':
    case 'double precision':
      return typeof value === 'number';
    default:
      return false;
  }
}

/**
 * One write of a virtual collection's record. No database policy stands behind
 * the source, so everything is asked in memory before the source is asked to
 * write: row rules, alters and entity access on the record as it is, then the row
 * rules on the record as it would become, the policies' WITH CHECK (ADR 0037). A
 * create that leaves out a field a rule reads is refused, as a NULL is on a table.
 */
async function virtualWrite(
  c: Context,
  db: Database,
  config: VirtualConfig,
  w: WriteRequest,
  op: 'create' | 'update' | 'delete',
): Promise<Response> {
  const { collection, id, user, authType } = w;
  const sent: Record<string, unknown> = {};
  const def = (await DDLManager.getCollection(db, collection)) as CollectionDef | null;
  if (op !== 'delete') {
    // A key no field declares is refused, as on a table: the source's own name
    // for a field wrote it past its column permission and its row rule.
    const declared = new Set(normalizeFields(def).map((f) => f.name));
    const errors = [];
    const body = (await w.body()) ?? {};
    // A source is one tenant's: a create that names another unit is refused, as
    // on a table it may not write, never sent to this one's source (ADR 0088).
    if (
      config.source === 'tenant' &&
      op === 'create' &&
      insertUnitOf(w.tenantId, body.tenant_id, collection) !== null
    ) {
      const refusal = unitNotWritable();
      return c.json({ error: fieldErrorText([refusal]), errors: [refusal] }, 403);
    }
    for (const [key, value] of Object.entries(body)) {
      if (SYSTEM_COLUMNS.has(key) ? op === 'create' && key === 'id' : declared.has(key)) {
        sent[key] = value;
      } else if (!SYSTEM_COLUMNS.has(key)) {
        errors.push(fieldError([key], 'unknown field', 'unknown_field'));
      }
    }
    if (errors.length > 0) return c.json({ errors }, 422);
    const columns = await getColumnAccess(db, collection, await resolveUserRole(user), user);
    const { blocked } = filterWritableFields(sent, columns);
    if (blocked.length > 0) return c.json(readOnlyBody(blocked), 403);
  }

  const scope = await readScope(db, collection, user, authType);
  const rules = await getRlsFilters(collection, user, authType, op);
  let before: Record<string, unknown> = {};
  // The version something below was decided on: only that one is then written over.
  let judged: VirtualRecord | null = null;
  const judgedFields = ['id', ...normalizeFields(def).map((f) => f.name)];
  const write = <T>(send: (ifMatch?: string) => Promise<T>): Promise<T> =>
    judged ? writeJudged(config, id, judged, judgedFields, send) : send();
  if (op !== 'create') {
    // The source is asked for the record only when a gate applies to it.
    const entity = entityAccessRegistry.hasChecksFor(scope.table);
    if (scope.rls.length > 0 || rules.length > 0 || scope.altersRestrict || entity) {
      judged = scope.altersRestrict ? null : await virtualRead(config, id);
      if (!judged || !matchesRlsFilters(judged.record, scope.rls)) {
        return c.json({ error: 'Record not found' }, 404);
      }
      before = judged.record;
      if (!matchesRlsFilters(before, rules)) return c.json(ROW_RULE_WRITE_REFUSAL, 403);
      if (!(await entityAccessRegistry.isAllowed(scope.table, before, user, op))) {
        return c.json({ error: 'Forbidden' }, 403);
      }
    }
    if (op === 'delete') {
      // Asked for before it goes: its event names what was deleted, as a table's
      // does. A source that cannot serve it still deletes it.
      const gone: Record<string, unknown> | null =
        Object.keys(before).length > 0 ? before : await virtualGetOne(config, id).catch(() => ({}));
      await write((ifMatch) => virtualDelete(config, id, ifMatch));
      if (gone) await recordVirtual(db, w, def, op, id, gone);
      return c.json({ success: true });
    }
  }

  const after = virtualAfter(config, before, sent);
  const comparable = rules.every(
    ({ field, condition }) =>
      !keepsUnnamed(condition.op) ||
      after[field] === before[field] ||
      textJudges(def, field, after[field]),
  );
  if (!comparable || !matchesRlsFilters(after, rules)) return c.json(ROW_RULE_WRITE_REFUSAL, 403);

  // Types, `required` and validation rules, as on a table. The source is still
  // sent what the caller wrote, not what a column would have stored of it.
  const update = op === 'update';
  const validate = (previous: Record<string, unknown> | null | 'later') =>
    processInput(sent, def, update, previous, w.writtenBy, true);
  let input = await validate(update ? 'later' : null);
  if (update && input.errors.length === 0 && (await hasTransitionRules(def, input.processed))) {
    judged ??= await virtualRead(config, id);
    if (!judged) return c.json({ error: 'Record not found' }, 404);
    input = await validate(judged.record);
  }
  if (input.writtenBy) return c.json(writtenByBody(input.writtenBy, input.errors), 409);
  if (input.errors.length > 0) return c.json({ errors: input.errors }, 422);

  // Many sources write over the record they hold under a POSTed id, and no rule
  // was asked about that record. A table refuses the same with its primary key.
  if (op === 'create' && after.id !== undefined && after.id !== null) {
    const asked = String(after.id);
    if (!isVirtualId(asked)) {
      return c.json({ errors: [fieldError(['id'], 'not a valid id', 'invalid_id')] }, 422);
    }
    if (await virtualGetOne(config, asked)) {
      const detail = 'A record with the same id already exists.';
      const code = 'unique_violation';
      return c.json({ code, detail, errors: [fieldError(['id'], detail, code)] }, 409);
    }
  }

  const canRead = await checkAccess(db, user, collection, 'read');
  const record =
    op === 'create'
      ? await virtualCreate(config, sent)
      : await write((ifMatch) => virtualUpdate(config, id, sent, ifMatch));
  const writtenId = op === 'create' ? record?.id : id;
  if (writtenId === undefined) {
    console.warn(
      `[data] ${collection}: the source named no id for a new record; no revision, no event`,
    );
  } else {
    const left = { ...(judged?.record ?? {}), ...after, ...record };
    await recordVirtual(db, w, def, op, String(writtenId), left, update ? sent : undefined);
  }
  // The source has written, and may have stored something else than it was sent:
  // the answer is what GET would serve of it, else the id alone.
  if (canRead && (await scope.admits(record))) {
    return c.json(scope.shape(record), op === 'create' ? 201 : 200);
  }
  return op === 'create' ? c.json({ id: record?.id }, 201) : c.json({ success: true, id });
}

/**
 * The revision, webhooks, flows, realtime and `record.*` of a virtual collection's
 * write, in the unit that wrote. The source has already written, so what cannot be
 * recorded or queued is logged: refusing here, as a table does (ADR 0035), would answer
 * that nothing was written, and a retry would write it twice.
 *
 * Only declared fields go out: `tenant_id` or a key the collection does not name
 * is the source's own, never this engine's.
 */
async function recordVirtual(
  db: Database,
  w: WriteRequest,
  def: CollectionDef | null,
  action: 'create' | 'update' | 'delete',
  id: string,
  record: Record<string, unknown>,
  /** What an update asked for. */
  delta?: Record<string, unknown>,
): Promise<void> {
  const data: Record<string, unknown> = { id };
  for (const { name } of normalizeFields(def)) {
    if (Object.hasOwn(record, name)) data[name] = record[name];
  }
  await withSavepoint(
    w.trx ?? db,
    'zv_virtual_events',
    () =>
      afterWrite(w.trx ?? db, {
        collection: w.collection,
        recordId: id,
        action,
        data,
        delta,
        userId: w.user.id,
        author: rowAuthorId(w.user),
        tenantId: w.tenantId ?? null,
      }),
    (err) => console.error(`[data] ${w.collection}: the write of ${id} was not recorded:`, err),
  );
}

export async function getRecord(c: Context, db: Database): Promise<Response> {
  const collection = c.req.param('collection')!;
  const id = c.req.param('id')!;
  const user = c.get('user');
  const asOfRaw = c.req.query('as_of');

  if (!(await isRecordId(db, collection, id))) {
    return c.json({ error: 'Record not found' }, 404);
  }

  if (!(await checkAccess(db, user, collection, 'read'))) {
    return c.json({ error: 'Forbidden' }, 403);
  }

  // Every row, column and extension rule this caller reads under.
  const scope = await readScope(db, collection, user, c.get('authType'));

  // As on the list: judged before the record is read, so the refusal says
  // nothing about it.
  const fieldsParam = c.req.query('fields');
  const fieldsDef =
    fieldsParam === undefined ? null : await DDLManager.getCollection(db, collection);
  const projection = await parseProjection(
    db,
    fieldsParam,
    fieldsDef,
    scope.readable,
    asOfRaw || !fieldsDef
      ? []
      : await resolveExpand(db, fieldsDef, c.req.query('expand'), user, c.get('authType')),
    user,
    c.get('authType'),
  );
  if (!projection.ok) return c.json({ error: projection.error }, 400);

  // ── Time Travel: single record at a given point in time ────────
  if (asOfRaw) {
    const asOf = new Date(asOfRaw);
    if (Number.isNaN(asOf.getTime())) return c.json({ error: 'Invalid as_of date' }, 400);
    const asOfDef = (await DDLManager.getCollection(db, collection)) as CollectionDef | null;
    if (asOfDef?.source_type === 'virtual') return c.json({ error: AS_OF_VIRTUAL }, 400);

    // Before the revision is read, so the refusal says nothing about the record.
    if (scope.altersRestrict) {
      return c.json({ error: TIME_TRAVEL_ALTERED }, 403);
    }

    // P0: use effectiveDb for tenant isolation in time-travel queries
    const effectiveDbTTSingle = getDb(c, db);
    // The collection's read set decides, as on the live read (ADR 0075 decision
    // 2): the equality only when it is one unit, else the zv_revisions policy.
    const unit = await collectionScopeId(effectiveDbTTSingle, collection);
    // `zvv__revisions` (migration 077): the request role may not read the copies
    // in `zv_revisions`, and the view drops what a rule hides from the actor.
    const rev = await sql<{ action: string; data: JsonValue; created_at: string }>`
        SELECT action, data, created_at
        FROM zvv__revisions
        WHERE collection = ${collection}
          AND record_id = ${id}
          AND ${unit ? sql`tenant_id = ${unit}::uuid` : sql`true`}
          AND created_at <= ${asOf.toISOString()}
          AND ${sinceCreated('zvv__revisions.created_at', collection)}
        ORDER BY created_at DESC
        LIMIT 1
      `.execute(effectiveDbTTSingle);

    if (rev.rows.length === 0)
      return c.json({ error: 'Record not found at this point in time' }, 404);
    if (rev.rows[0].action === 'delete')
      return c.json({ error: 'Record was deleted before this point in time' }, 404);

    const data =
      typeof rev.rows[0].data === 'string' ? JSON.parse(rev.rows[0].data) : rev.rows[0].data;

    // Time travel MUST honour the same read authorization as the live read path
    // below — otherwise `?as_of=` is a bypass: a user denied entity-access to a
    // record, a row by policy, or read on a column, could read it from history.
    // In memory: the snapshot is JSON from `zv_revisions`, so there is no query
    // to attach a WHERE to.
    if (!(await scope.admits(data as Record<string, unknown>))) {
      return c.json({ error: 'Record not found' }, 404);
    }

    // The snapshot is the stored row: serialized as the live read below
    // serializes it, so a `password` hash stays out and an encrypted field
    // reads decrypted, not as `enc:v1:`.
    return c.json({
      record: projection.apply(
        await serializeSnapshot(
          data as Record<string, unknown>,
          await DDLManager.getCollection(db, collection),
          scope.columns,
        ),
      ),
      time_travel: { as_of: asOf.toISOString(), snapshot_at: rev.rows[0].created_at },
    });
  }

  // Virtual collection: proxy to external API. Every virtual single-record
  // answer is the flat record, as for a regular collection; it used to come
  // wrapped in `{ record }`, so a client read one shape or the other.
  const virtualConfigSingle = await getVirtualConfig(db, collection);
  if (virtualConfigSingle) {
    try {
      const record = await virtualGetOne(virtualConfigSingle, id);
      // Row policies, alters and entity access in memory, as for `?as_of=`:
      // the record comes from an upstream API, so there is no query to attach
      // them to. Only the columns were gated before — a row its policy hides
      // was served whole.
      if (!record || !(await scope.admits(record))) {
        return c.json({ error: 'Record not found' }, 404);
      }
      // Column permissions apply to virtual collections too — hide columns the
      // role can't read instead of proxying them through verbatim.
      return c.json(projection.apply(scope.shape(record)));
    } catch (err) {
      return virtualFailure(c, err);
    }
  }

  const collectionDef = await DDLManager.getCollection(db, collection);
  if (!collectionDef) return c.json({ error: 'Collection not found' }, 404);

  const tableName = DDLManager.getTableName(collection);
  const effectiveDb = getDb(c, db);

  // Row policies and extension alters in the WHERE, so a user cannot fetch a
  // record they're not allowed to see by guessing its ID.
  // Dynamic user-created table — tableName is resolved at runtime, cannot be statically typed
  const record = await scope
    .query((await selectReadable(effectiveDb, tableName)).where('id', '=', id))
    .executeTakeFirst();

  // Per-record entity-access check. A 404 (not 403) hides whether the
  // record exists at all from a viewer without permission.
  if (!record || (await scope.keep([record])).length === 0) {
    return c.json({ error: 'Record not found' }, 404);
  }

  const whole = await serializeRecord(record, collectionDef, scope.columns);

  await attachLinks(effectiveDb, [whole], collectionDef, scope.columns);

  // Expand m2o / m2m relations on demand
  const singleExpand = await resolveExpand(
    effectiveDb,
    collectionDef,
    c.req.query('expand'),
    user,
    c.get('authType'),
  );
  if (singleExpand.length > 0) {
    await applyExpand(
      effectiveDb,
      [whole],
      singleExpand,
      await resolveUserRole(user),
      user,
      c.get('authType'),
    );
  }

  const serializedRecord = projection.apply(whole);

  // ETag + Cache-Control for single record
  const singleEtag = `"${computeEtag([serializedRecord])}"`;
  c.header('ETag', singleEtag);
  c.header('Cache-Control', 'private, max-age=0, must-revalidate');
  c.header('Vary', 'Cookie, X-API-Key, Authorization');

  const ifNoneMatchSingle = c.req.header('If-None-Match');
  if (ifNoneMatchSingle && ifNoneMatchSingle === singleEtag) {
    return c.body(null, 304);
  }

  return c.json(serializedRecord);
}

export async function createRecord(
  c: Context,
  db: Database,
  w: WriteRequest = routeWrite(c),
): Promise<Response> {
  // The row and the events `afterWrite` enqueues commit together (ADR 0035), in
  // the caller's tenant transaction.
  writeTransaction(w.trx);
  const { collection, user } = w;
  const author = rowAuthorId(user);

  if (!(await checkAccess(db, user, collection, 'create'))) {
    return c.json({ error: 'Forbidden' }, 403);
  }

  // Virtual collection: proxy create to external API
  const virtualConfigCreate = await getVirtualConfig(db, collection);
  if (virtualConfigCreate) {
    try {
      return await virtualWrite(c, db, virtualConfigCreate, w, 'create');
    } catch (err) {
      return virtualFailure(c, err);
    }
  }

  const collectionDef = await DDLManager.getCollection(db, collection);
  if (!collectionDef) return c.json({ error: 'Collection not found' }, 404);

  const tableName = DDLManager.getTableName(collection);
  const body = await w.body();

  const effectiveDb = w.trx ?? db;
  // ADR 0075 d9: the insert names its unit in `tenant_id`. Another unit the
  // request writes this collection in (the person's write set, or the owner of
  // a `read_write` share, ADR 0080 d7) is written in that unit's window, held to
  // its rules and sealed to it; Casbin and columns stay the person's in the
  // request's unit.
  const unit = insertUnitOf(w.tenantId, body?.tenant_id, collection);
  if (unit === false) {
    const refusal = unitNotWritable();
    return c.json({ error: fieldErrorText([refusal]), errors: [refusal] }, 403);
  }
  // Chosen before the INSERT, so an encrypted value is sealed to its row (ADR 0059).
  const recordId = w.newId ?? newRecordId();
  if (w.newId !== undefined) {
    const at = [fieldError(['id'], 'not a record id', 'invalid_id')];
    if (!UUID_RE.test(w.newId)) return c.json({ errors: at }, 422);
    // Said only of the caller's own: whether another's exists is not theirs to learn.
    const own = await (await selectReadable(effectiveDb, tableName))
      .where('id', '=', w.newId)
      .where('created_by', '=', author)
      .executeTakeFirst();
    if (own) {
      const detail = 'You created this record already.';
      return c.json({ code: 'record_exists', detail }, 409);
    }
  }
  const { errors, processed, writtenBy } = await processInput(
    body,
    collectionDef,
    false,
    null,
    w.writtenBy,
    true,
    { db: effectiveDb, record: recordId, ...(unit ? { unit } : {}) },
  );
  if (writtenBy) return c.json(writtenByBody(writtenBy, errors), 409);
  if (errors.length > 0) return c.json({ errors }, 422);

  const colAccessCreate = await getColumnAccess(db, collection, await resolveUserRole(user), user);
  const { data: allowedData, blocked: blockedCreate } = filterWritableFields(
    processed,
    colAccessCreate,
  );
  if (blockedCreate.length > 0) {
    return c.json(readOnlyBody(blockedCreate), 403);
  }

  // A caller who may create but not read gets the id alone — see `engineRead`.
  const canRead = await checkAccess(db, user, collection, 'read');
  // Authorship travels as `system` on the insert, not inside the payload. It
  // used to be merged here and then stripped by `dynamicInsert`'s RESERVED
  // filter, so every row landed with NULL authorship. Keeping it out of
  // `toInsert` also means a `record.beforeInsert` hook cannot rewrite it — the
  // hook already receives `userId` separately if it needs to know.
  const toInsert = { ...allowedData };
  const systemColumns = { id: recordId, created_by: author, updated_by: author };

  // Pre-insert hooks: extensions can mutate the payload (e.g. geocode an
  // address, attach a computed score) or abort (e.g. quota check).
  let finalInsert: Record<string, unknown>;
  try {
    const hooked = await engineEvents.runBefore('record.beforeInsert', {
      collection,
      data: toInsert,
      userId: user.id,
    });
    finalInsert = hooked.data;
  } catch (err) {
    if (err instanceof AbortHookError) {
      return c.json({ code: 'EXT_HOOK_ABORTED', detail: err.reason, reason: err.reason }, 422);
    }
    throw err;
  }
  // A `record.before*` hook that adds a field is held to the same rule.
  const late = writtenByProblem(collectionDef, w.writtenBy, Object.keys(finalInsert));
  if (late) return c.json(late, 409);
  // A new row of another unit holds none of the writer's files (`claimRefusal`).
  const unclaimable = await claimRefusal(
    effectiveDb,
    user,
    w.tenantId,
    collectionDef,
    finalInsert,
    unit ? { tenant_id: unit } : null,
  );
  if (unclaimable) return c.json(claimRefusalBody(unclaimable), 403);
  const asked = { user, authType: w.authType, canRead, created: w.created };
  const targets = linkTargets(effectiveDb, collectionDef, asked, [finalInsert]);
  const { refused } = await targets.judge(finalInsert);
  if (refused.length > 0) return c.json(missingTargetBody(refused), 422);

  const result = await handlePgErrors(c, async () => {
    const { row, links } = splitLinks(collectionDef, finalInsert);
    const record = await tracedQuery(`${tableName}.create`, async () =>
      inWriteUnit(effectiveDb, w.tenantId, unit, collection, () =>
        canRead
          ? dynamicInsert(effectiveDb, tableName, row, systemColumns)
          : engineRead(false, effectiveDb, collection, () =>
              dynamicInsert(effectiveDb, tableName, row, systemColumns),
            ),
      ),
    ).catch((err: Error) => {
      // The id asked for is another's: refused as any row the database refuses.
      if (w.newId === undefined || !err.message.includes(`"${tableName}_pkey"`)) throw err;
      return null;
    });
    if (!record) return c.json({ error: describeWriteRefusal(`table "${tableName}"`) }, 403);
    await writeLinks(effectiveDb, {
      collection,
      def: collectionDef,
      requestUnit: w.tenantId,
      targets,
      created: true,
      rows: [{ id: record.id, unit: record.tenant_id, links }],
    });
    // Before its events: what they start may link it.
    strangersRunOf(getCurrentTenantTrx())?.add(`${collection}:${record.id}`);
    await afterWrite(effectiveDb, {
      collection,
      recordId: record.id,
      action: 'create',
      data: record,
      userId: user.id,
      author: rowAuthorId(user),
      tenantId: w.tenantId,
    });
    if (!canRead) return c.json({ id: record.id }, 201);
    const serialized: Record<string, unknown> = await serializeRecord(
      record,
      collectionDef,
      colAccessCreate,
    );
    return c.json(serialized, 201);
  });
  return result as Response;
}

export async function replaceRecord(c: Context, db: Database): Promise<Response> {
  // As `createRecord`: the row and its events in the caller's transaction.
  writeTransaction(c.get('tenantTrx'));
  const collection = c.req.param('collection')!;
  const id = c.req.param('id')!;
  const user = c.get('user');
  const author = rowAuthorId(user);

  if (!(await isRecordId(db, collection, id))) {
    return c.json({ error: 'Record not found' }, 404);
  }

  if (!(await checkAccess(db, user, collection, 'update'))) {
    return c.json({ error: 'Forbidden' }, 403);
  }

  // Virtual collection: proxy update to external API
  const virtualConfigPut = await getVirtualConfig(db, collection);
  if (virtualConfigPut) {
    try {
      return await virtualWrite(c, db, virtualConfigPut, routeWrite(c), 'update');
    } catch (err) {
      return virtualFailure(c, err);
    }
  }

  const collectionDef = await DDLManager.getCollection(db, collection);
  if (!collectionDef) return c.json({ error: 'Collection not found' }, 404);

  const tableName = DDLManager.getTableName(collection);
  const body = await c.req.json();

  const { errors, processed, writtenBy, unit } = await processInput(
    body,
    collectionDef,
    false,
    'later',
    undefined,
    true,
    { db: getDb(c, db), record: id },
  );
  if (writtenBy) return c.json(writtenByBody(writtenBy, errors), 409);
  if (errors.length > 0) return c.json({ errors }, 422);
  const transitions = await hasTransitionRules(collectionDef, processed, unit);

  // Column-level write permission — MUST mirror createRecord/patchRecord.
  // Without this, PUT was an escalation hole: a role denied write access to a
  // column could still overwrite it via replace, since POST and PATCH block it
  // but PUT did not.
  const colAccessPut = await getColumnAccess(db, collection, await resolveUserRole(user), user);
  const { data: allowedPut, blocked: blockedPut } = filterWritableFields(processed, colAccessPut);
  if (blockedPut.length > 0) {
    return c.json(readOnlyBody(blockedPut), 403);
  }

  const effectiveDb = getDb(c, db);
  const toUpdate = { ...allowedPut, updated_by: author };
  // Update without read: the engine's statements run in the read window, and
  // the answer names the row without returning it.
  const canRead = await checkAccess(db, user, collection, 'read');

  // Pre-update hooks need the current row for the `before` field. Read it
  // once — if the record doesn't exist (or extension query alters hide it)
  // we short-circuit before invoking any hooks.
  // Same authorisation probe as patchRecord: RLS conditions on the before-row,
  // so a row the caller cannot see cannot be replaced either.
  let beforeQuery = (await selectReadable(effectiveDb, tableName)).where('id', '=', id);
  beforeQuery = applyRlsFilters(
    beforeQuery,
    await getRlsFilters(collection, user, c.get('authType'), 'read'),
  );
  beforeQuery = queryAlterRegistry.applyAll(beforeQuery, tableName, user);
  const beforeRow = await engineRead<DynamicRecord | undefined>(
    canRead,
    effectiveDb,
    collection,
    () => beforeQuery.executeTakeFirst(),
  );
  if (!beforeRow) return c.json({ error: 'Record not found' }, 404);
  if (
    !matchesRlsFilters(
      beforeRow,
      await getRlsFilters(collection, user, c.get('authType'), 'update'),
    )
  ) {
    return c.json(ROW_RULE_WRITE_REFUSAL, 403);
  }

  // Entity-access enforcement: a row visible to query-alter still needs
  // explicit permission to be modified. 403 distinguishes "you cannot
  // touch this row" from the 404 we'd return for a hidden row.
  if (!(await entityAccessRegistry.isAllowed(tableName, beforeRow, user, 'update'))) {
    return c.json({ error: 'Forbidden' }, 403);
  }
  if (transitions) {
    const transitionErrors = await validateTransitions(
      effectiveDb,
      canRead,
      collectionDef,
      id,
      processed,
      () => beforeQuery.executeTakeFirst(),
      beforeRow.tenant_id,
    );
    if (transitionErrors.length > 0) return c.json({ errors: transitionErrors }, 422);
  }

  let finalPatch: Record<string, unknown>;
  try {
    const hooked = await engineEvents.runBefore('record.beforeUpdate', {
      collection,
      id,
      before: beforeRow,
      patch: toUpdate,
      userId: user.id,
    });
    finalPatch = hooked.patch;
  } catch (err) {
    if (err instanceof AbortHookError) {
      return c.json({ code: 'EXT_HOOK_ABORTED', detail: err.reason, reason: err.reason }, 422);
    }
    throw err;
  }
  // A `record.before*` hook that adds a field is held to the same rule.
  const late = writtenByProblem(collectionDef, undefined, Object.keys(finalPatch));
  if (late) return c.json(late, 409);
  const unclaimable = await claimRefusal(
    effectiveDb,
    user,
    getTenantId(c),
    collectionDef,
    finalPatch,
    beforeRow,
  );
  if (unclaimable) return c.json(claimRefusalBody(unclaimable), 403);
  const asked = { user, authType: c.get('authType'), canRead };
  const targets = linkTargets(effectiveDb, collectionDef, asked, [finalPatch]);
  const { refused, held } = await targets.judge(finalPatch, beforeRow, ownIds([beforeRow.id]));
  if (refused.length > 0) return c.json(missingTargetBody(refused), 422);

  const result = await handlePgErrors(c, async () => {
    // ADR 0075 d9: a row of another unit the request writes this collection in
    // (`writeUnitOf`: write set or `read_write` share, ADR 0080 d7) is written
    // in its unit's window; any other row as the request.
    const here = getTenantId(c);
    const rowUnit = beforeRow.tenant_id;
    // A link change is an update of the row (ADR 0079 d3): stamped, even alone.
    const { row, links } = splitLinks(collectionDef, finalPatch);
    const touch = Object.keys(links).length > 0 || held.length > 0;
    // Nothing to write: the row as it is, with no revision and no event.
    if (!touch && changesNoColumn(row)) {
      if (!canRead) return c.json({ success: true, id });
      return c.json(await serializeRecord(beforeRow, collectionDef, colAccessPut));
    }
    const set = withoutHeld(row, held);
    const record = await tracedQuery(`${tableName}.update`, () =>
      inWriteUnit(effectiveDb, here, rowUnit, collection, () =>
        engineRead(canRead, effectiveDb, collection, () =>
          dynamicUpdate(effectiveDb, tableName, id, set, { updated_by: author }, touch),
        ),
      ),
    );
    if (!record) return c.json({ error: 'Record not found' }, 404);
    await writeLinks(effectiveDb, {
      collection,
      def: collectionDef,
      requestUnit: here,
      targets,
      created: false,
      rows: [{ id, unit: rowUnit, links, before: beforeRow }],
    });
    await releaseRowFiles(effectiveDb, here, rowUnit, collectionDef, [
      { before: beforeRow, after: finalPatch },
    ]);
    await afterWrite(effectiveDb, {
      collection,
      recordId: id,
      action: 'update',
      data: record,
      userId: user.id,
      author: rowAuthorId(user),
      tenantId: getTenantId(c),
    });
    if (!canRead) return c.json({ success: true, id });
    const serialized: Record<string, unknown> = await serializeRecord(
      record,
      collectionDef,
      colAccessPut,
    );
    return c.json(serialized);
  });
  return result as Response;
}

export async function patchRecord(
  c: Context,
  db: Database,
  w: WriteRequest = routeWrite(c),
): Promise<Response> {
  // As `createRecord`: the row and its events in the caller's transaction.
  writeTransaction(w.trx);
  const { collection, id, user } = w;
  const author = rowAuthorId(user);

  if (!(await isRecordId(db, collection, id))) {
    return c.json({ error: 'Record not found' }, 404);
  }

  if (!(await checkAccess(db, user, collection, 'update'))) {
    return c.json({ error: 'Forbidden' }, 403);
  }

  // Virtual collection: proxy patch to external API
  const virtualConfigPatch = await getVirtualConfig(db, collection);
  if (virtualConfigPatch && w.expect) {
    // The upstream API offers no conditional write to hold the precondition.
    return c.json(
      {
        error: 'A precondition is not supported on a virtual collection',
        code: 'expect_unsupported',
      },
      400,
    );
  }
  if (virtualConfigPatch) {
    try {
      return await virtualWrite(c, db, virtualConfigPatch, w, 'update');
    } catch (err) {
      return virtualFailure(c, err);
    }
  }

  const collectionDef = await DDLManager.getCollection(db, collection);
  if (!collectionDef) return c.json({ error: 'Collection not found' }, 404);
  // A set of links is no scalar to compare (ADR 0079 d3).
  const linkExpected = Object.keys(w.expect ?? {}).find(
    (k) => normalizeFields(collectionDef).find((f) => f.name === k)?.type === 'm2m',
  );
  if (linkExpected) {
    return c.json(
      {
        error: `A precondition cannot test the many-to-many field "${linkExpected}"`,
        code: 'expect_unsupported',
        field: linkExpected,
      },
      400,
    );
  }

  const tableName = DDLManager.getTableName(collection);
  const body = await w.body();

  const { errors, processed, writtenBy, unit } = await processInput(
    body,
    collectionDef,
    true,
    'later',
    w.writtenBy,
    true,
    { db: w.trx ?? db, record: id },
  );
  if (writtenBy) return c.json(writtenByBody(writtenBy, errors), 409);
  if (errors.length > 0) return c.json({ errors }, 422);
  const transitions = await hasTransitionRules(collectionDef, processed, unit);

  const colAccessPatch = await getColumnAccess(db, collection, await resolveUserRole(user), user);
  const { data: allowedPatch, blocked: blockedPatch } = filterWritableFields(
    processed,
    colAccessPatch,
  );
  if (blockedPatch.length > 0) {
    return c.json(readOnlyBody(blockedPatch), 403);
  }

  const effectiveDb = w.trx ?? db;
  const toUpdate = { ...allowedPatch, updated_by: author };
  // As in replaceRecord: without read, the engine reads in the window and the
  // answer names the row.
  const canRead = await checkAccess(db, user, collection, 'read');

  // The before-row fetch doubles as the authorisation probe: run the caller's
  // RLS conditions on it, so a row they are not allowed to see is simply not
  // found and the UPDATE never happens. Without this the policies applied to
  // reads only, and any member could patch another user's record by id.
  if (w.expect && !canRead) {
    // Its 409-or-200 would tell the caller what the row holds.
    return c.json(
      { error: 'A precondition needs read access to the collection', code: 'expect_unreadable' },
      403,
    );
  }
  let beforeQuery = (await selectReadable(effectiveDb, tableName)).where('id', '=', id);
  beforeQuery = applyRlsFilters(
    beforeQuery,
    await getRlsFilters(collection, user, w.authType, 'read'),
  );
  beforeQuery = queryAlterRegistry.applyAll(beforeQuery, tableName, user);
  const writeRules = await getRlsFilters(collection, user, w.authType, 'update');
  const readBefore = async (): Promise<DynamicRecord | Response> => {
    const row = await engineRead<DynamicRecord | undefined>(canRead, effectiveDb, collection, () =>
      beforeQuery.executeTakeFirst(),
    );
    if (!row) return c.json({ error: 'Record not found' }, 404);
    // Before the `FOR UPDATE` below, which meets the database's UPDATE policy.
    if (!matchesRlsFilters(row, writeRules)) return c.json(ROW_RULE_WRITE_REFUSAL, 403);
    if (!(await entityAccessRegistry.isAllowed(tableName, row, user, 'update'))) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    return row;
  };
  let beforeRow = await readBefore();
  if (beforeRow instanceof Response) return beforeRow;

  if (w.expect) {
    // Locked after the row proved visible, so a row the caller cannot see
    // answers its 404/403 without waiting on another writer's lock (the wait
    // would tell a guessed id exists). Then read again: the precondition is
    // tested on the row this UPDATE writes, since a concurrent precondition
    // write waits here and READ COMMITTED takes a new snapshot per statement.
    // The caller can read, so this runs as the caller, under its RLS.
    // In the row's unit window when the person writes that unit (ADR 0075 d9):
    // `FOR UPDATE` meets the UPDATE policy, which skips a row of another unit.
    await inWriteUnit(effectiveDb, w.tenantId, beforeRow.tenant_id, collection, () =>
      sql`SELECT 1 FROM ${sql.table(tableName)} WHERE id = ${id} FOR UPDATE`.execute(effectiveDb),
    );
    beforeRow = await readBefore();
    if (beforeRow instanceof Response) return beforeRow;
  }

  if (w.expect) {
    // Only what the caller may read: the row as a GET answers it, so a hidden
    // column is refused outright and no answer depends on a value the caller
    // cannot see. Not `applyColumnAccess` alone: the before-row is the engine's
    // (`engineRead`), and its `search_text` / `search_vector` carry every text
    // field, the hidden ones included — `expect: { search_text: [guess] }`
    // answered 200 or 409 on a hidden column's value. Serialized as JSON, too,
    // so an encrypted field compares as its plaintext and a timestamp as the
    // ISO string the caller read.
    const visible = JSON.parse(
      JSON.stringify(await serializeRecord(beforeRow, collectionDef, colAccessPatch)),
    ) as Record<string, unknown>;
    for (const field of Object.keys(w.expect)) {
      if (!Object.hasOwn(visible, field)) {
        return c.json(
          { error: `Field "${field}" cannot be tested`, code: 'expect_unreadable', field },
          403,
        );
      }
    }
    const unmet = unmetExpectation(visible, w.expect);
    if (unmet) {
      return c.json(
        {
          error: `The record's "${unmet}" is not what the update expects`,
          code: 'precondition_failed',
          field: unmet,
        },
        409,
      );
    }
  }
  if (transitions) {
    const transitionErrors = await validateTransitions(
      effectiveDb,
      canRead,
      collectionDef,
      id,
      processed,
      () => beforeQuery.executeTakeFirst(),
      beforeRow.tenant_id,
    );
    if (transitionErrors.length > 0) return c.json({ errors: transitionErrors }, 422);
  }

  let finalPatch: Record<string, unknown>;
  try {
    const hooked = await engineEvents.runBefore('record.beforeUpdate', {
      collection,
      id,
      before: beforeRow,
      patch: toUpdate,
      userId: user.id,
    });
    finalPatch = hooked.patch;
  } catch (err) {
    if (err instanceof AbortHookError) {
      return c.json({ code: 'EXT_HOOK_ABORTED', detail: err.reason, reason: err.reason }, 422);
    }
    throw err;
  }
  // A `record.before*` hook that adds a field is held to the same rule.
  const late = writtenByProblem(collectionDef, w.writtenBy, Object.keys(finalPatch));
  if (late) return c.json(late, 409);
  const unclaimable = await claimRefusal(
    effectiveDb,
    user,
    w.tenantId,
    collectionDef,
    finalPatch,
    beforeRow,
  );
  if (unclaimable) return c.json(claimRefusalBody(unclaimable), 403);
  const asked = { user, authType: w.authType, canRead, created: w.created };
  const targets = linkTargets(effectiveDb, collectionDef, asked, [finalPatch]);
  const { refused, held } = await targets.judge(finalPatch, beforeRow, ownIds([beforeRow.id]));
  if (refused.length > 0) return c.json(missingTargetBody(refused), 422);

  const result = await handlePgErrors(c, async () => {
    // ADR 0075 d9: as in replaceRecord.
    const rowUnit = beforeRow.tenant_id;
    // A link change is an update of the row (ADR 0079 d3): stamped, even alone.
    const { row, links } = splitLinks(collectionDef, finalPatch);
    const touch = Object.keys(links).length > 0 || held.length > 0;
    // Nothing to write: the row as it is, with no revision and no event.
    if (!touch && changesNoColumn(row)) {
      if (!canRead) return c.json({ success: true, id });
      return c.json(await serializeRecord(beforeRow, collectionDef, colAccessPatch));
    }
    const set = withoutHeld(row, held);
    const record = await inWriteUnit(effectiveDb, w.tenantId, rowUnit, collection, () =>
      engineRead(canRead, effectiveDb, collection, () =>
        dynamicUpdate(effectiveDb, tableName, id, set, { updated_by: author }, touch),
      ),
    );
    if (!record) return c.json({ error: 'Record not found' }, 404);
    await writeLinks(effectiveDb, {
      collection,
      def: collectionDef,
      requestUnit: w.tenantId,
      targets,
      created: false,
      rows: [{ id, unit: rowUnit, links, before: beforeRow }],
    });
    await releaseRowFiles(effectiveDb, w.tenantId, rowUnit, collectionDef, [
      { before: beforeRow, after: finalPatch },
    ]);
    await afterWrite(effectiveDb, {
      collection,
      recordId: id,
      action: 'update',
      data: record,
      // `finalPatch`, not `body`. The raw body is the one copy of the write
      // that has not been through `processInput`, so for a field declared
      // `encrypted: true` the column went to disk as `enc:v1:...` while the
      // revision kept what it was encrypted from, in the clear, on every PATCH.
      // Measured: the column matched `enc:v1:`, the delta held the plaintext.
      //
      // It is also the more truthful delta. The body is what the caller asked
      // for; `finalPatch` is what was written -- after column-access filtering
      // and after a `record.beforeUpdate` hook has had its say. The audit UI
      // labels this field "what changed".
      delta: withoutHeld(finalPatch, held),
      userId: user.id,
      author: rowAuthorId(user),
      tenantId: w.tenantId,
    });
    if (!canRead) return c.json({ success: true, id });
    const serialized: Record<string, unknown> = await serializeRecord(
      record,
      collectionDef,
      colAccessPatch,
    );
    return c.json(serialized);
  });
  return result as Response;
}

export async function deleteRecord(
  c: Context,
  db: Database,
  w: WriteRequest = routeWrite(c),
): Promise<Response> {
  // As `createRecord`: the row and its events in the caller's transaction.
  writeTransaction(w.trx);
  const { collection, id, user } = w;

  if (!(await isRecordId(db, collection, id))) {
    return c.json({ error: 'Record not found' }, 404);
  }

  if (!(await checkAccess(db, user, collection, 'delete'))) {
    return c.json({ error: 'Forbidden' }, 403);
  }

  // Virtual collection: proxy delete to external API
  const virtualConfigDelete = await getVirtualConfig(db, collection);
  if (virtualConfigDelete) {
    try {
      return await virtualWrite(c, db, virtualConfigDelete, w, 'delete');
    } catch (err) {
      return virtualFailure(c, err);
    }
  }

  const collectionDef = await DDLManager.getCollection(db, collection);
  if (!collectionDef) return c.json({ error: 'Collection not found' }, 404);
  const reached = new Set<string>();
  const refused =
    writtenByRefusal(collectionDef, w.writtenBy, null) ??
    (await cascadeRefusal(collection, w.writtenBy, w.trx ?? db, reached));
  if (refused) return c.json(writtenByBody(refused), 409);

  const tableName = DDLManager.getTableName(collection);
  const effectiveDb = w.trx ?? db;
  // Delete without read: the lookup and the DELETE run in the read window.
  const canRead = await checkAccess(db, user, collection, 'read');

  // Dynamic user-created table — tableName is resolved at runtime, cannot be statically typed
  // Fetch existing for revision log, then delete atomically. Apply query
  // alters so a row hidden by an extension filter cannot be deleted by ID.
  let existingQuery = (await selectReadable(effectiveDb, tableName)).where('id', '=', id);
  existingQuery = applyRlsFilters(
    existingQuery,
    await getRlsFilters(collection, user, w.authType, 'read'),
  );
  existingQuery = queryAlterRegistry.applyAll(existingQuery, tableName, user);
  const existing = await engineRead<DynamicRecord | undefined>(
    canRead,
    effectiveDb,
    collection,
    () => existingQuery.executeTakeFirst(),
  );

  if (!existing) return c.json({ error: 'Record not found' }, 404);
  if (!matchesRlsFilters(existing, await getRlsFilters(collection, user, w.authType, 'delete'))) {
    return c.json(ROW_RULE_WRITE_REFUSAL, 403);
  }

  if (!(await entityAccessRegistry.isAllowed(tableName, existing, user, 'delete'))) {
    return c.json({ error: 'Forbidden' }, 403);
  }
  // The links go with the row (FK cascade): read now, for its revision and event.
  await engineLinks(effectiveDb, collectionDef, [existing], w.tenantId);

  try {
    await engineEvents.runBefore('record.beforeDelete', {
      collection,
      id,
      record: existing,
      userId: user.id,
    });
  } catch (err) {
    if (err instanceof AbortHookError) {
      return c.json({ code: 'EXT_HOOK_ABORTED', detail: err.reason, reason: err.reason }, 422);
    }
    throw err;
  }

  // Wrapped, like create, replace and patch above. Delete has its own
  // constraint to hit -- a foreign key from a child row -- and unwrapped it
  // escaped as a 500 saying nothing, where the same violation on the other three
  // routes answers 422 and names the field.
  const result = await handlePgErrors(c, async () => {
    // ADR 0075 d9: as in replaceRecord.
    const deleted = await tracedQuery(`${tableName}.delete`, () =>
      inWriteUnit(effectiveDb, w.tenantId, existing.tenant_id, collection, () =>
        engineRead(canRead, effectiveDb, collection, () =>
          dynamicDelete(effectiveDb, tableName, id),
        ),
      ),
    );
    if (!deleted) return c.json({ error: 'Record not found' }, 404);
    await releaseRowFiles(effectiveDb, w.tenantId, existing.tenant_id, collectionDef, [
      { before: existing, after: null },
    ]);
    // An `m2a` link has no foreign key to miss it.
    strangersRunOf(getCurrentTenantTrx())?.delete(`${collection}:${existing.id}`);

    await afterWrite(effectiveDb, {
      collection,
      recordId: id,
      action: 'delete',
      data: existing,
      userId: user.id,
      author: rowAuthorId(user),
      tenantId: w.tenantId,
    });
    dropReachedLists(reached);

    return c.json({ success: true, id });
  });
  return result as Response;
}
