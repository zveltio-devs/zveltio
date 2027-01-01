/**
 * SDK Local-First Sync Endpoints
 *
 * POST /api/sync/push — batch of operations from client (offline writes)
 * POST /api/sync/pull — client requests changes after its cursors
 * POST /api/sync/held — which rows the client may hold, to compare with its copy
 */

import {
  type FieldError,
  fieldError,
  fieldErrorText,
  jsonPointer,
  ProblemException,
} from '../lib/problem.js';
import { sqlState } from '../db/bun-sql-quirks.js';
import { readableColumns, readSource, withEngineColumns } from '../db/dynamic.js';
import {
  describeWriteRefusal,
  isRlsRefusal,
  openToken,
  queryAlterRegistry,
  readOnlyBody,
  sealToken,
  selectReadable,
} from '../lib/data/index.js';
import { guardSession } from '../lib/admin-guard.js';
import { type Context, Hono } from 'hono';
import { sql } from 'kysely';
import { getAuth } from '../lib/auth.js';
import type { Database } from '../db/index.js';
import {
  applyRlsFilters,
  checkPermission,
  entityAccessRegistry,
  filterWritableFields,
  getColumnAccess,
  getRlsFilters,
  insertUnitOf,
  inWriteUnit,
  matchesRlsFilters,
  resolveUserRole,
  withCollectionRead,
  writesOtherUnits,
} from '../lib/tenancy/index.js';
import {
  DDLManager,
  SYSTEM_COLUMNS,
  syncOnVirtual,
  afterWrite,
  writeTransaction,
  processInput,
  collectionScopeId,
  readScope,
  rowAuthorId,
  cascadeRefusal,
  dropReachedLists,
  serializeRecord,
  attachLinks,
  rowFilter,
  engineLinks,
  normalizeFields,
  splitLinks,
  writeLinks,
  linkTargets,
  missingTargetProblem,
  ownIds,
  withoutHeld,
  writtenByProblem,
  type RequestUser,
  releaseRowFiles,
  unitNotWritable,
} from '../lib/data/index.js';
import { tenantId } from '../lib/route-db.js';
import { withSavepoint } from '../lib/savepoint.js';
import { TOO_COSTLY, underCeiling } from '../lib/statement-ceiling.js';
import { type ChangeEvent, enqueueChangeEvent } from '../lib/webhooks.js';
import { asEngineRole } from '../lib/role-window.js';
import { SYNC_TOMBSTONE_RETENTION_DAYS } from '../lib/runtime/index.js';

/**
 * The newest `updated_at` a pull may hand out, in epoch microseconds, as text.
 *
 * A row's `updated_at` is its transaction's `now()`: when the transaction
 * STARTED (the column default on insert, the touch trigger on update; sync push
 * and `dynamicInsert` strip a client-supplied value). A transaction still open
 * can therefore commit rows older than anything a pull has already returned,
 * and a client whose cursor had moved past them never
 * received them. Every row older than the oldest open transaction's start is
 * final, so a pull delivers only those.
 *
 * Read as the engine's own login role (`asEngineRole`): inside the tenant
 * transaction the role is `zveltio_rls`, which sees `xact_start` of no session
 * but its own. Not on the pool: from inside the request that is a second
 * connection, and at `c = DB_POOL_MAX` it never arrives.
 * `ownPid` is the pull's transaction, whose own writes it sees anyway.
 * `statement_timestamp()` bounds the rest: a transaction starting now is newer.
 *
 * `0` — deliver nothing, move nothing — when a session this role may not
 * inspect (another role, without pg_read_all_stats) is inside a transaction,
 * or a prepared transaction exists: either may hold rows of any age.
 *
 * ponytail: a backend between reading its first statement and reporting its
 * transaction start is invisible here for microseconds; a transaction that
 * old at the statement start below is not covered.
 */

/** What a write statement may return: the row, as far as the request role may read it (L37 layer 2). */
type Returned = {
  execute(): Promise<Record<string, unknown>[]>;
  executeTakeFirst(): Promise<Record<string, unknown> | undefined>;
};
interface ReturningBuilder {
  returningAll(): Returned;
  returning(cols: never): Returned;
}

/**
 * `RETURNING *`, or the readable columns of a sealed collection, where `*` is
 * refused — or, on a collection with a masking view (L37 layer 3), `RETURNING
 * id` and the rows read back whole through the view, the engine's own read
 * (`withEngineColumns`). `before` is the row a DELETE took, read before it.
 */
async function returningReadable(
  db: Database,
  table: string,
  q: ReturningBuilder,
  before?: Record<string, unknown>,
): Promise<Returned> {
  const { view, version } = await readSource(db, table);
  if (!view) {
    const cols = await readableColumns(db, table);
    return cols ? q.returning(cols as never) : q.returningAll();
  }
  const ret = q.returning(['id'] as never);
  const whole = async (rows: Record<string, unknown>[]) => {
    if (before) return rows.length > 0 ? [before] : [];
    if (rows.length === 0) return rows;
    const ids = rows.map((r) => String(r.id));
    const read = await withEngineColumns(db, () =>
      sql<
        Record<string, unknown>
      >`SELECT * FROM ${sql.table(view)} WHERE id = ANY(${ids}) ${version}`.execute(db),
    );
    const byId = new Map(read.rows.map((r) => [String(r.id), r]));
    return rows.map((r) => byId.get(String(r.id)) ?? r);
  };
  return {
    execute: async () => whole(await ret.execute()),
    executeTakeFirst: async () => (await whole(await ret.execute()))[0],
  };
}

/** A row as `returningReadable` reads it back, before a DELETE takes it; undefined without a view. */
async function rowBeforeDelete(db: Database, table: string, id: string) {
  const { view, version } = await readSource(db, table);
  if (!view) return undefined;
  const r = await withEngineColumns(db, () =>
    sql<
      Record<string, unknown>
    >`SELECT * FROM ${sql.table(view)} WHERE id = ${id} ${version}`.execute(db),
  );
  return r.rows[0];
}

/**
 * A sync cursor opens only for the collection it was sealed for (ADR 0021), and
 * for the filter it was pulled with (ADR 0084): under another one the client
 * holds other rows, so its position says nothing.
 */
export const syncCursorAad = (collection: string, filter?: object) =>
  `sync\0${collection}${filter ? `\0${JSON.stringify(filter)}` : ''}`;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
export async function syncWatermarkUs(db: Database, ownPid: number): Promise<string> {
  const { rows } = await sql<{ w: string }>`
    SELECT CASE
      WHEN EXISTS (
        SELECT 1 FROM pg_stat_activity a
        JOIN pg_locks l ON l.pid = a.pid AND l.locktype = 'virtualxid'
        WHERE a.datname = current_database() AND a.backend_type IS NULL
          AND a.pid NOT IN (pg_backend_pid(), ${ownPid})
      ) OR EXISTS (SELECT 1 FROM pg_prepared_xacts WHERE database = current_database())
      THEN 0
      ELSE (extract(epoch FROM least(statement_timestamp(), (
        SELECT min(xact_start) FROM pg_stat_activity
        WHERE datname = current_database() AND backend_type = 'client backend'
          AND pid NOT IN (pg_backend_pid(), ${ownPid})
      ))) * 1000000)::bigint
    END::text AS w
  `.execute(db);
  return rows[0]!.w;
}

/**
 * A sanitized sync payload, or why it was refused. `errors` (ADR 0072) point
 * into the payload (`/title`), as `processInput` gives them.
 */
type Sanitized =
  | { safe: true; payload: Record<string, unknown> }
  | { safe: false; reason: string; errors?: FieldError[] };

/**
 * `errors` relative to an operation's payload, moved to where they sit in the
 * push body: `/title` → `/operations/3/payload/title`. One at the payload as a
 * whole (`""`, a collection only actions write) points at the operation.
 */
export function atOperation(index: number, errors: FieldError[]): FieldError[] {
  const at = jsonPointer(['operations', index]);
  return errors.map((e) => ({
    ...e,
    pointer: e.pointer === '' ? at : `${at}${jsonPointer(['payload'])}${e.pointer}`,
  }));
}

/** Where a write's link errors point: the operation's payload in the push body. */
export const payloadAt = (index: number): PropertyKey[] => ['operations', index, 'payload'];

/**
 * The ADR 0072 `errors` of a refusal thrown after the write began (the m2m
 * links: a missing target, `required`, a junction the engine does not serve),
 * that belong to operation `index`. Pointers already into the push body
 * (`payloadAt`) are kept when they are this operation's; ones relative to the
 * payload are moved there (`atOperation`). Anything else carries none.
 */
export function refusalErrors(err: unknown, index: number): FieldError[] | undefined {
  if (!(err instanceof ProblemException) || !Array.isArray(err.errors)) return undefined;
  const own = jsonPointer(['operations', index]);
  const mine = err.errors.flatMap((e) =>
    e.pointer.startsWith('/operations/')
      ? e.pointer === own || e.pointer.startsWith(`${own}/`)
        ? [e]
        : []
      : atOperation(index, [e]),
  );
  return mine.length > 0 ? mine : undefined;
}

/** `split()`, its link refusal pointing into operation `index` of the push body. */
function splitAt<T>(index: number, split: () => T): T {
  try {
    return split();
  } catch (err) {
    if (err instanceof ProblemException && Array.isArray(err.errors)) {
      throw new ProblemException(
        err.code,
        err.status,
        err.problemDetail,
        atOperation(index, err.errors),
      );
    }
    throw err;
  }
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function syncRoutes(db: Database, _auth: any): Hono {
  const app = new Hono();
  const auth = getAuth();

  // Auth middleware for all /sync routes
  app.use('*', async (c, next) => {
    const session = await guardSession(c, auth);
    if (session instanceof Response) return session;
    // The REAL role, resolved from the database. `session.user.role` is always
    // undefined (not declared in better-auth's additionalFields), and this line
    // used to fabricate `'user'` — a role name that exists nowhere else in the
    // system, so every column permission and RLS role match silently missed.
    // Three routes invented three different defaults for the same absent field:
    // `'public'` in the data handlers, `'member'` in rpc, `'user'` here.
    c.set('user', { ...session.user, role: await resolveUserRole(session.user) });
    await next();
  });

  /**
   * Strips protected system fields from a sync payload and validates that the
   * remaining keys are known columns in the collection schema.
   * Returns { safe: true, payload } or { safe: false, reason }.
   */
  async function sanitizeSyncPayload(
    collectionName: string,
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    raw: Record<string, any>,
    actor: { id: string; role: string },
    operation: 'create' | 'update',
    /**
     * The row an encrypted value is sealed to, in the push's transaction (ADR
     * 0059); a create's `unit` when it names another unit of the write set.
     */
    seal: { db: Database; record: string; unit?: string },
  ): Promise<Sanitized> {
    const collectionDef = await DDLManager.getCollection(db, collectionName.replace(/^zvd_/, ''));
    if (!collectionDef) {
      return {
        safe: false,
        reason: `Collection "${collectionName}" not found`,
      };
    }

    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const allowedFields = new Set((collectionDef.fields as any[]).map((f: any) => f.name));

    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const payload: Record<string, any> = {};
    for (const [key, value] of Object.entries(raw || {})) {
      if (SYSTEM_COLUMNS.has(key)) continue; // the engine's own, as on `/api/data`
      if (!allowedFields.has(key)) {
        return {
          safe: false,
          reason: `Unknown field "${key}" in collection "${collectionName}"`,
          errors: [fieldError([key], 'unknown field', 'unknown_field')],
        };
      }
      payload[key] = value;
    }

    // Run the same field pipeline the API write path uses.
    //
    // Sanitizing stopped at the column allowlist: it kept a client from
    // writing `role` or `tenant_id`, then handed the values straight to the
    // INSERT. So a field type's `deserialize` never ran and `encrypted: true`
    // was ignored — a password pushed by an offline client was stored as
    // plaintext, and a column that is encrypted through every other path was
    // not encrypted through this one. Sync is the path that runs unattended.
    //
    // `partial: true` because a sync operation carries only the columns the
    // client actually changed. A create is judged by `transition` rules against
    // no stored value; an update reads none before it writes, so a field with
    // a transition rule refuses it.
    const { errors, processed } = await processInput(
      payload,
      collectionDef,
      true,
      operation === 'create' ? null : undefined,
      undefined,
      'links',
      seal,
    );
    if (errors.length > 0) {
      return { safe: false, reason: fieldErrorText(errors), errors };
    }

    // Column-level WRITE permissions, the same check `/api/data` makes.
    //
    // Sanitizing covered the column allowlist and the field pipeline and
    // stopped there. Measured: a member for whom `salary` is `can_write: false`
    // got 403 from `PATCH /api/data/<coll>/<id>` and wrote the same column
    // through `POST /api/sync/push`. Pull already applies `getColumnAccess`
    // (see below) — only the write half was missing.
    const writeAccess = await getColumnAccess(
      db,
      collectionName.replace(/^zvd_/, ''),
      actor.role,
      actor.id,
    );
    const { data: writable, blocked } = filterWritableFields(processed, writeAccess);
    if (blocked.length > 0) {
      const body = readOnlyBody(blocked);
      return { safe: false, reason: body.error, errors: body.errors };
    }

    return { safe: true, payload: writable };
  }

  /**
   * POST /api/sync/push
   * Receives batch of operations from client (local writes made offline).
   * Body: { operations: [{ collection, recordId, operation, payload, clientTimestamp }] }
   * Response: { results: [{ recordId, status: 'ok' | 'conflict' | 'error', serverVersion, serverData? }] }
   * A field refusal also carries `errors` (ADR 0072): pointers into this body, `atOperation`.
   * Results are matched to operations by `recordId`: refusals come first.
   */
  app.post('/push', push);

  async function push(c: Context): Promise<Response> {
    // The rows and their change events commit together (ADR 0035), in the
    // request's transaction.
    writeTransaction(c.get('tenantTrx'));
    const body = await c.req.json().catch(() => null);
    if (!body || !Array.isArray(body.operations)) {
      return c.json({ error: 'Invalid body: expected { operations: [...] }' }, 400);
    }

    const { operations } = body;

    // DDoS protection: limit batch size
    if (operations.length > 500) {
      return c.json({ error: 'Batch too large. Maximum 500 operations per push.' }, 400);
    }

    const results: Array<{
      recordId: string;
      status: 'ok' | 'conflict' | 'error';
      serverVersion?: number;
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      serverData?: any;
      error?: string;
      /** ADR 0072 field failures, pointing into this request's body (`atOperation`). */
      errors?: FieldError[];
    }> = [];

    // Security: only user-defined collections (zvd_ prefix) are writable via sync.
    // This prevents clients from pushing operations to system tables (user, casbin_rule,
    // zv_api_keys, etc.).
    const COLLECTION_RE = /^zvd_[a-z][a-z0-9_]*$/;

    // The request's unit, as `/api/data` asks it (null: no tenant, nothing to decide).
    const here = (c.get('tenant') as { id?: string } | null | undefined)?.id ?? null;

    // Group creates by collection and target unit for batch insert: a create
    // naming another unit of the write set is inserted in that unit's window
    // (ADR 0075 d9), so each unit is its own statement and its own savepoint.
    type CreateGroup = {
      collection: string;
      unit: string | null;
      creates: Array<{ recordId: string; payload: Record<string, unknown>; index: number }>;
    };
    const createsByCollection = new Map<string, CreateGroup>();
    const nonCreateOps: Array<(typeof operations)[number] & { index: number }> = [];
    // Per table: whether the caller may read it. A caller who may write but not
    // read gets no RETURNING and no ON CONFLICT outside the engine's read window —
    // both read the table, and the SELECT policy refused them (migration 058).
    const readable = new Map<string, boolean>();

    for (const [index, op] of operations.entries()) {
      const named = [op?.collection, op?.recordId, op?.operation];
      if (!named.every((v) => typeof v === 'string' && v !== '')) {
        results.push({
          recordId: typeof op?.recordId === 'string' && op.recordId ? op.recordId : 'unknown',
          status: 'error',
          error: 'Missing required fields',
        });
        continue;
      }

      // Normalize: allow short names ('orders') or full names ('zvd_orders')
      const tableName: string = op.collection.startsWith('zvd_')
        ? op.collection
        : `zvd_${op.collection}`;

      // A registered collection, not any `zvd_` table: junctions (`zvd_jnc_*`)
      // and the engine's own (`zvd_permissions`) matched the pattern.
      if (
        !COLLECTION_RE.test(tableName) ||
        !(await DDLManager.getCollection(db, tableName.slice(4)))
      ) {
        results.push({
          recordId: op.recordId,
          status: 'error',
          error: `Invalid collection name: "${op.collection}". Only user-defined collections are writable via sync.`,
        });
        continue;
      }

      // Validate operation type
      if (!['create', 'update', 'delete'].includes(op.operation)) {
        results.push({
          recordId: op.recordId,
          status: 'error',
          error: `Unknown operation: "${op.operation}". Allowed: create, update, delete.`,
        });
        continue;
      }

      // Reassign normalized table name for downstream use
      op.collection = tableName;

      // Permission check via checkPermission(), never user.role —
      // Better-Auth's session may not carry `role` on magic-link / OAuth
      // flows. checkPermission handles god bypass + Casbin in the right
      // order regardless of how the user signed in. The bare collection name,
      // as REST and realtime ask: a `data:<name>` resource no grant names was
      // met only by an instance-wide wildcard, so sync refused every user the
      // collection's own grants let read and write it.
      const collectionShortName = op.collection.replace(/^zvd_/, '');
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const user = c.get('user') as any;
      const canWrite = await checkPermission(
        user.id,
        collectionShortName,
        op.operation === 'delete' ? 'delete' : op.operation === 'create' ? 'create' : 'update',
      );
      if (!canWrite) {
        results.push({
          recordId: op.recordId,
          status: 'error',
          error: `No permission to ${op.operation} in collection "${collectionShortName}"`,
        });
        continue;
      }
      if (!readable.has(op.collection)) {
        readable.set(op.collection, await checkPermission(user.id, collectionShortName, 'read'));
      }
      const def = await DDLManager.getCollection(db, collectionShortName);
      const virtual = syncOnVirtual(collectionShortName, def);
      if (virtual) {
        results.push({ recordId: op.recordId, status: 'error', error: virtual });
        continue;
      }
      // What only an extension's actions write, sync does not: a delete included.
      const written = writtenByProblem(
        def,
        undefined,
        op.operation === 'delete' ? null : Object.keys(op.payload ?? {}),
      );
      if (written) {
        results.push({
          recordId: op.recordId,
          status: 'error',
          error: written.error,
          errors: atOperation(index, written.errors),
        });
        continue;
      }
      const reached = new Set<string>();
      const refused =
        op.operation === 'delete'
          ? await cascadeRefusal(
              collectionShortName,
              undefined,
              (c.get('tenantTrx') as Database | null) ?? db,
              reached,
            )
          : null;
      if (refused) {
        results.push({ recordId: op.recordId, status: 'error', error: refused });
        continue;
      }
      dropReachedLists(reached, here);

      // ADR 0075 d9, as on `POST /api/data`: a create names its unit in
      // `tenant_id`. Another unit the request writes the collection in (write
      // set, or a `read_write` share's owner, ADR 0080 d7) is written there;
      // any other unit is refused, whoever asks (owner 2026-12-12) — never moved
      // to the own unit, where its writer did not ask for it.
      const unit =
        op.operation === 'create'
          ? insertUnitOf(here, op.payload?.tenant_id, collectionShortName)
          : null;
      if (unit === false) {
        const refusal = unitNotWritable();
        results.push({
          recordId: op.recordId,
          status: 'error',
          error: fieldErrorText([refusal]),
          errors: atOperation(index, [refusal]),
        });
        continue;
      }

      // Sanitize payload — strip system fields, validate known columns
      if (op.operation !== 'delete') {
        const sanitized = await sanitizeSyncPayload(
          op.collection,
          op.payload,
          { id: user.id, role: user.role },
          op.operation === 'create' ? 'create' : 'update',
          {
            db: (c.get('tenantTrx') as Database | null) ?? db,
            record: String(op.recordId),
            ...(unit ? { unit } : {}),
          },
        );
        if (!sanitized.safe) {
          results.push({
            recordId: op.recordId,
            status: 'error',
            error: sanitized.reason,
            ...(sanitized.errors ? { errors: atOperation(index, sanitized.errors) } : {}),
          });
          continue;
        }
        op.payload = sanitized.payload;
      }

      if (op.operation === 'create') {
        const key = `${op.collection}\u0000${unit ?? ''}`;
        const group: CreateGroup = createsByCollection.get(key) ?? {
          collection: op.collection,
          unit,
          creates: [],
        };
        group.creates.push({ recordId: op.recordId, payload: op.payload, index });
        createsByCollection.set(key, group);
      } else {
        nonCreateOps.push({ ...op, index });
      }
    }

    // Use tenant-isolated transaction when available (RLS enforcement)
    const effectiveDb = (c.get('tenantTrx') as Database | null) ?? db;

    // What `/api/data` does after every write — revision, webhooks, realtime,
    // flows, `record.*` listeners — with the same arguments: the collection
    // NAME, not the table (revisions are read back by name, and the withheld-
    // column lookup that keeps password hashes and ciphertext out of webhooks
    // finds the collection by name), and the full stored row, since `?as_of=`
    // serves the latest revision's `data` as the record.
    const writer = c.get('user') as { id: string; authorUserId?: string | null };
    const syncTid = tenantId(c);
    // Every written row's webhook event, enqueued as one batch below.
    const events: ChangeEvent[] = [];
    const written = (
      table: string,
      recordId: string,
      action: 'create' | 'update' | 'delete',
      data: Record<string, unknown>,
      delta?: Record<string, unknown>,
    ) =>
      afterWrite(effectiveDb, {
        collection: table.slice(4),
        recordId,
        action,
        data,
        ...(delta ? { delta } : {}),
        userId: writer.id,
        author: rowAuthorId(writer),
        tenantId: syncTid,
        events,
        // As the bulk handler does: the row has landed, so a failed side effect
        // is logged, not reported as a failed write the client would retry.
        // Not the webhook enqueue: that is the push's own failure, below.
      }).catch((err: Error) => {
        console.warn(`[sync] afterWrite(${action}, ${table}/${recordId}) failed:`, err.message);
      });

    /** ADR 0102: whether the caller may read what `rows` of `table` link to. */
    const linksOfPush = async (table: string, rows: Record<string, unknown>[]) =>
      linkTargets(
        effectiveDb,
        await DDLManager.getCollection(db, table.slice(4)),
        {
          user: c.get('user') as RequestUser,
          authType: c.get('authType') ?? 'session',
          canRead: readable.get(table) === true,
        },
        rows,
      );

    // RLS conditions depend on the caller and the collection, not the row, so
    // resolve each collection once per push instead of per operation — a batch
    // commonly touches the same few collections many times.
    const rlsCache = new Map<string, Awaited<ReturnType<typeof getRlsFilters>>>();
    // The session user, shaped for getRlsFilters. `role` is defaulted where the
    // session is read at the top of this route, so it is always present.
    const syncUser = () => c.get('user') as { id: string; email?: string; role: string };
    // The write's rules, not the read's: the exemption reads every row and
    // writes none past a rule (ADR 0037).
    const syncRlsFilters = async (coll: string, op: 'read' | 'update' | 'delete') => {
      const hit = rlsCache.get(`${op}:${coll}`);
      if (hit) return hit;
      const filters = await getRlsFilters(coll, syncUser(), c.get('authType') ?? 'session', op);
      rlsCache.set(`${op}:${coll}`, filters);
      return filters;
    };

    // What an update or delete that touched nothing met (decision 4, ADR 0037):
    // a row the caller reads and its write rules refuse is said as such; a row
    // it cannot read, or that is gone, is a conflict as before.
    // Extension alters too, as `/api/data` finds the row (`readBefore`).
    const seen = async (coll: string, id: string) => {
      const q = queryAlterRegistry.applyAll(
        applyRlsFilters(
          (await selectReadable(effectiveDb, coll)).where('id', '=', id),
          await syncRlsFilters(coll, 'read'),
        ),
        coll,
        syncUser(),
      );
      const run = () => q.executeTakeFirst();
      // Under a savepoint, as each write: an extension alter whose SQL fails
      // would otherwise abort the push's transaction, every later operation
      // with it; here it fails this operation alone (its per-operation catch).
      return withSavepoint<Awaited<ReturnType<typeof run>>>(
        effectiveDb,
        'sync_push_seen',
        () => (readable.get(coll) ? run() : withCollectionRead(effectiveDb, coll.slice(4), run)),
        (err) => {
          throw err;
        },
      );
    };

    // Batch insert per collection — single INSERT with ON CONFLICT DO NOTHING.
    // One row the database refuses (a duplicate, a row rule) refuses the whole
    // statement, so a refused group is run again row by row: only the row at
    // fault is refused, as a device's other writes have nothing to do with it.
    const now = Date.now();
    const landCreates = async ({ collection, unit, creates }: CreateGroup): Promise<void> => {
      try {
        const def = await DDLManager.getCollection(db, collection.slice(4));
        // The m2m links are written after the rows (ADR 0079 d3), not columns.
        const linksOf = new Map<string, ReturnType<typeof splitLinks>['links']>();
        const indexOf = new Map(creates.map((cr) => [String(cr.recordId), cr.index]));
        const records = creates.map(({ recordId, payload, index }) => {
          const { row, links } = splitAt(index, () => splitLinks(def, payload));
          linksOf.set(String(recordId), links);
          return {
            id: recordId,
            // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
            created_by: (c.get('user') as any).id,
            // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
            updated_by: (c.get('user') as any).id,
            ...row,
          };
        });
        // RETURNING, because `onConflict(...).doNothing()` silently skips a row
        // whose id already exists. Without it every create was reported `ok`:
        // the client marked its offline write as synced and dropped it, the row
        // on the server still held the OLD values, and `afterWrite` below wrote
        // a revision for a write that never happened — so `?as_of=` showed a
        // version the table never had.
        // A SAVEPOINT per collection. Postgres aborts the WHOLE transaction on
        // any failed statement, and `effectiveDb` is the request's tenant
        // transaction — measured: a unique-violation on the first operation
        // made every later operation in the same push answer `25P02 current
        // transaction is aborted`, so one bad row lost the other 499 and blamed
        // them for it.
        const insert = (rows: unknown) =>
          effectiveDb
            // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
            .insertInto(collection as any)
            // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
            .values(rows as any)
            .onConflict((oc) => oc.column('id').doNothing());
        const inserted = await withSavepoint(
          effectiveDb,
          'sync_push_create',
          async () => {
            const targets = await linksOfPush(
              collection,
              creates.map((cr) => cr.payload),
            );
            /** Refuses a link to a row neither readable nor in `own`, the push's rows. */
            const askLinks = async (own: ReturnType<typeof ownIds>) => {
              for (const r of records) {
                const { refused } = await targets.judge(r, null, own);
                if (refused.length > 0) throw missingTargetProblem(refused);
              }
            };
            await askLinks(ownIds(creates.map((cr) => cr.recordId)));
            const landed = await inWriteUnit(
              effectiveDb,
              here,
              unit,
              collection.slice(4),
              async () =>
                readable.get(collection)
                  ? (await returningReadable(effectiveDb, collection, insert(records))).execute()
                  : // Without read: one row at a time, inside the engine's read window,
                    // which is what lets `RETURNING` see the row (migration 058).
                    withCollectionRead(effectiveDb, collection.slice(4), async () => {
                      const rows: unknown[] = [];
                      for (const r of records) {
                        const row = await (
                          await returningReadable(effectiveDb, collection, insert(r))
                        ).executeTakeFirst();
                        if (row) rows.push(row);
                      }
                      return rows;
                    }),
            );
            // An id already taken is another row, which the caller may not read.
            if (landed.length < records.length) {
              await askLinks(ownIds((landed as Array<{ id: unknown }>).map((r) => r.id)));
            }
            // Only the rows this push inserted: an id already taken is a conflict.
            await writeLinks(effectiveDb, {
              collection: collection.slice(4),
              def,
              requestUnit: here,
              targets,
              created: true,
              rows: (landed as Array<{ id: unknown }>).map((r) => ({
                id: String(r.id),
                unit: unit ?? here,
                links: linksOf.get(String(r.id)) ?? {},
                at: payloadAt(indexOf.get(String(r.id))!),
              })),
            });
            return landed;
          },
          (err) => {
            throw err;
          },
        );
        // The stored rows, as REST hands `afterWrite` its `RETURNING *`: defaults,
        // `created_at`, and the encrypted / hashed form of what was pushed.
        const insertedRows = new Map(
          (inserted as Array<Record<string, unknown>>).map((r) => [String(r.id), r]),
        );
        // Post-write side effects, per row, exactly as the bulk handler does
        // for `POST /:collection/bulk` — revision history, realtime, webhooks,
        // engine events. A sync push had none of them, so a record created
        // offline appeared in the table and nowhere else: no revision (so
        // `?as_of=` could not see it), no webhook, no realtime nudge to the
        // colleague looking at the same list.
        //
        // Per row is safe here for the same reason it is safe there: a push is
        // capped at 500 operations, the same cap the bulk endpoint enforces.
        // Import is uncapped and gets different treatment.
        // AWAITED, unlike before.
        //
        // `afterWrite` fans out to event listeners, and an async listener that
        // starts inside this request but finishes after it dies on "Transaction
        // is already committed" — inside its own try/catch, so the side effect
        // just silently does not happen. That is the same defect that meant
        // `compliance/ro/efactura` had never drafted a single submission.
        //
        // Not awaiting was deliberate, for push throughput. But a push is
        // capped at 500 operations and the work is the same work the bulk
        // endpoint already awaits per row; paying for it in latency is better
        // than a sync push that writes the rows and quietly drops every
        // revision, webhook and realtime nudge that should follow them.
        for (const { recordId } of creates) {
          const row = insertedRows.get(recordId);
          if (!row) {
            // The id is already taken. `conflict` is the status the client needs
            // to re-pull and reconcile; `ok` told it to throw its copy away.
            // Only for a row the caller reads, or made (a create whose answer
            // was lost, without read): any other is refused in the words of a
            // row the database refuses, which do not say that it exists.
            const taken = await seen(collection, recordId);
            const theirs =
              taken && (readable.get(collection) || taken.created_by === syncUser().id);
            results.push(
              theirs
                ? { recordId, status: 'conflict' }
                : {
                    recordId,
                    status: 'error',
                    error: describeWriteRefusal(`table "${collection}"`),
                  },
            );
            continue;
          }
          results.push({ recordId, status: 'ok', serverVersion: now });
          await written(collection, recordId, 'create', row);
        }
        // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      } catch (err: any) {
        if (creates.length > 1) {
          for (const one of creates) await landCreates({ collection, unit, creates: [one] });
          return;
        }
        // The same explanation `/api/data` gives. Sync used to hand back the raw
        // Postgres string, so a row refused by a row rule read as an internal
        // error — the two paths disagreed about what had just happened.
        const explained = isRlsRefusal(err) ? describeWriteRefusal(String(err.message)) : null;
        // The create carries the pointers that are its own (ADR 0072).
        for (const { recordId, index } of creates) {
          const errors = refusalErrors(err, index);
          results.push({
            recordId,
            status: 'error',
            error: explained ?? err.message ?? 'Database error',
            ...(errors ? { errors } : {}),
          });
        }
      }
    };
    for (const group of createsByCollection.values()) await landCreates(group);

    const missed = async (coll: string, id: string): Promise<(typeof results)[number]> =>
      (await seen(coll, id))
        ? { recordId: id, status: 'error', error: 'row_level_security_violation' }
        : { recordId: id, status: 'conflict' };
    // The before-row gate `/api/data` runs (`readBefore`, handlers/single.ts):
    // a row an extension alter hides is not found (a conflict, as a gone row),
    // one entity access refuses is Forbidden. The WHERE carries the write's row
    // rules only; a read's are those or fewer (ADR 0037), so they need no probe.
    // Read only where an extension registered either: otherwise no extra query.
    const refusedBefore = async (
      coll: string,
      id: string,
      op: 'update' | 'delete',
    ): Promise<(typeof results)[number] | null> => {
      if (queryAlterRegistry.count(coll) === 0 && !entityAccessRegistry.hasChecksFor(coll)) {
        return null;
      }
      const row = await seen(coll, id);
      if (!row) return { recordId: id, status: 'conflict' };
      if (!matchesRlsFilters(row, await syncRlsFilters(coll, op))) {
        return { recordId: id, status: 'error', error: 'row_level_security_violation' };
      }
      if (!(await entityAccessRegistry.isAllowed(coll, row, syncUser(), op))) {
        return { recordId: id, status: 'error', error: 'Forbidden' };
      }
      return null;
    };
    // ADR 0075 d9, as on `/api/data`: a row of another unit the request writes
    // the collection in (a `write_scope: "subtree"` person's unit below, the
    // owner unit of a `read_write` share of it, ADR 0080 d7) is
    // written in that unit's window, so the own-node policy is that unit's;
    // found as the caller reads it. Any other row runs as the request: a unit
    // outside the set is not matched, and `missed` says so. A `self` writer
    // asks nothing more: `writesOtherUnits` answers from the request's sets.
    const inRowsUnit = async <T>(coll: string, id: string, write: () => Promise<T>) =>
      writesOtherUnits(coll.slice(4))
        ? inWriteUnit(effectiveDb, here, (await seen(coll, id))?.tenant_id, coll.slice(4), write)
        : write();

    // Asked once per collection for all the updates of the push.
    const updateTargets = new Map<string, Awaited<ReturnType<typeof linksOfPush>>>();
    const targetsOf = async (table: string) => {
      const targets =
        updateTargets.get(table) ??
        (await linksOfPush(
          table,
          nonCreateOps
            .filter((op) => op.collection === table && op.operation === 'update')
            .map((op) => op.payload),
        ));
      updateTargets.set(table, targets);
      return targets;
    };

    // Update and delete remain sequential
    for (const op of nonCreateOps) {
      const { collection, recordId, operation, payload, index } = op;
      try {
        switch (operation) {
          case 'update': {
            // RLS conditions go into the WHERE, so a row the caller may not see
            // is not matched and the update is a no-op. The sync push path wrote
            // by id with no row-level check at all, which made it a way around
            // the policies the /api/data handlers enforce.
            // RETURNING again: the RLS conditions are in the WHERE, so a row the
            // caller may not touch simply does not match and the statement
            // affects nothing. Reporting `ok` for that told the client its
            // offline edit had landed on a row it is not allowed to write.
            // Same SAVEPOINT reason as the create branch above: one failed
            // statement would otherwise abort the request's transaction and
            // every later operation in the push with it.
            const updateRefused = await refusedBefore(collection, recordId, 'update');
            if (updateRefused) {
              results.push(updateRefused);
              break;
            }
            const updateFilters = await syncRlsFilters(collection, 'update');
            const def = await DDLManager.getCollection(db, collection.slice(4));
            // A link change is an update of the row (ADR 0079 d3): the row is
            // stamped, then its links written.
            const { row, links } = splitAt(index, () => splitLinks(def, payload));
            let held: string[] = [];
            const touched = await withSavepoint(
              effectiveDb,
              'sync_push_update',
              async () => {
                const targets = await targetsOf(collection);
                const own = ownIds([recordId]);
                let asked = await targets.judge(row, null, own);
                // The stored row is read only for a link refused, which it may hold
                // already, or where an entity rule may hide what it holds.
                const before =
                  asked.refused.length > 0 ||
                  (Object.keys(links).length > 0 && entityAccessRegistry.hasChecksFor(collection))
                    ? await seen(collection, recordId)
                    : undefined;
                if (asked.refused.length > 0) {
                  asked = await targets.judge(row, before ?? null, own);
                }
                if (asked.refused.length > 0) throw missingTargetProblem(asked.refused);
                held = asked.held;
                const q = applyRlsFilters(
                  effectiveDb
                    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
                    .updateTable(collection as any)
                    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
                    .set({ ...withoutHeld(row, held), updated_by: syncUser().id } as any)
                    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
                    .where('id' as any, '=', recordId),
                  updateFilters,
                );
                // The whole row, as REST's `dynamicUpdate` returns it, for the
                // revision; a caller who cannot read gets it inside the read window.
                const run = async () =>
                  (await returningReadable(effectiveDb, collection, q)).executeTakeFirst();
                const updatedRow = await inRowsUnit(collection, recordId, () =>
                  readable.get(collection)
                    ? run()
                    : withCollectionRead(effectiveDb, collection.slice(4), run),
                );
                if (updatedRow) {
                  await writeLinks(effectiveDb, {
                    collection: collection.slice(4),
                    def,
                    requestUnit: here,
                    targets,
                    created: false,
                    rows: [
                      {
                        id: String(recordId),
                        unit: (updatedRow as Record<string, unknown>).tenant_id,
                        links,
                        before,
                        at: payloadAt(index),
                      },
                    ],
                  });
                }
                return updatedRow;
              },
              (err) => {
                throw err;
              },
            );
            if (!touched) {
              results.push(await missed(collection, recordId));
              break;
            }
            results.push({ recordId, status: 'ok', serverVersion: Date.now() });
            // `payload` is the delta, as for PATCH: what was written, after
            // `sanitizeSyncPayload` filtered and encrypted it.
            await written(collection, recordId, 'update', touched, withoutHeld(payload, held));
            break;
          }

          case 'delete': {
            const deleteRefused = await refusedBefore(collection, recordId, 'delete');
            if (deleteRefused) {
              results.push(deleteRefused);
              break;
            }
            const deleteFilters = await syncRlsFilters(collection, 'delete');
            // The links go with the row (FK cascade): read first, for its
            // revision and event, in the row's unit as the caller finds it.
            const deleteDef = await DDLManager.getCollection(db, collection.slice(4));
            const held: Record<string, unknown> = { id: recordId };
            if (normalizeFields(deleteDef).some((f) => f.type === 'm2m')) {
              held.tenant_id = (await seen(collection, recordId))?.tenant_id;
              await engineLinks(effectiveDb, deleteDef, [held], here);
            }
            const removed = await withSavepoint(
              effectiveDb,
              'sync_push_delete',
              () => {
                const q = applyRlsFilters(
                  effectiveDb
                    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
                    .deleteFrom(collection as any)
                    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
                    .where('id' as any, '=', recordId),
                  deleteFilters,
                );
                // The deleted row, which REST reads before its DELETE and hands
                // to `afterWrite` — here the same row, from the statement itself,
                // or read first where the masking view is the only way to it.
                const run = async () =>
                  (
                    await returningReadable(
                      effectiveDb,
                      collection,
                      q,
                      await rowBeforeDelete(effectiveDb, collection, recordId),
                    )
                  ).executeTakeFirst();
                return inRowsUnit(collection, recordId, () =>
                  readable.get(collection)
                    ? run()
                    : withCollectionRead(effectiveDb, collection.slice(4), run),
                );
              },
              (err) => {
                throw err;
              },
            );
            if (!removed) {
              results.push(await missed(collection, recordId));
              break;
            }
            // ADR 0061: what an `ownsFile` field held goes with the row, as on
            // REST — in the row's unit when the person wrote it there (d9).
            await releaseRowFiles(
              effectiveDb,
              syncTid,
              (removed as Record<string, unknown>).tenant_id,
              await DDLManager.getCollection(db, collection.slice(4)),
              [{ before: removed as Record<string, unknown>, after: null }],
            );
            results.push({ recordId, status: 'ok', serverVersion: Date.now() });
            const { id: _held, tenant_id: _unit, ...heldLinks } = held;
            await written(collection, recordId, 'delete', { ...removed, ...heldLinks });
            break;
          }

          default:
            results.push({
              recordId,
              status: 'error',
              error: `Unknown operation: ${operation}`,
            });
        }
        // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      } catch (err: any) {
        const explained = isRlsRefusal(err) ? describeWriteRefusal(String(err.message)) : null;
        const errors = refusalErrors(err, index);
        results.push({
          recordId,
          status: 'error',
          error: explained ?? err.message ?? 'Database error',
          ...(errors ? { errors } : {}),
        });
      }
    }

    // One lookup per collection and event, one batch of jobs, outside every
    // per-operation catch: an event that cannot be queued refuses the whole
    // push (503) and rolls back its rows (ADR 0035).
    await enqueueChangeEvent(effectiveDb, syncTid, events);
    return c.json({ results });
  }

  /**
   * POST /api/sync/pull
   * Body: { collections: ['users', 'posts'], cursors?: { zvd_posts: '…' },
   *         filters?: { zvd_posts: { status: 'open' } } }
   * Response: { changes: [{ collection, id, data, operation, timestamp }],
   *             hasMore, cursors, resync }
   *
   * A collection returns at most 1000 rows per pull. `hasMore` says one
   * stopped there; `cursors` holds, per collection (keyed as `changes[].
   * collection`), an opaque position. A client pulls again with the merged
   * `cursors` until `hasMore` is false, and keeps them for the next sync. A
   * collection without a cursor is read from its start.
   *
   * The position is `(updated_at, id)`, not a timestamp: a bulk insert gives
   * every row the transaction's `now()`, and a page boundary inside those ties
   * cannot be resumed from a time. That is also why there is no `since`: a
   * timestamp-only client could not get past a page of rows in one millisecond,
   * nor say when its deletes were last complete (below). A `since` an older
   * SDK still sends is ignored.
   *
   * Only rows older than `syncWatermarkUs` go out, and no cursor passes it: a
   * transaction still open commits rows dated at its start, which a position
   * already past them would never reach.
   *
   * A deleted row comes back as `operation: 'delete'` (`data: null`), from the
   * tombstone migration 032 has every collection table write, on the same
   * keyset and under the same watermark — a tombstone is dated at its
   * transaction's start too. They are kept `SYNC_TOMBSTONE_RETENTION_DAYS`. A
   * cursor also carries where its client's deletes are complete from (the
   * watermark of its last caught-up pull); older than the retention, a purged
   * one may be missing, so the collection restarts from nothing and
   * `resync[collection]` is true — the client drops its copy before applying
   * the page. A first pull (no cursor) has nothing to delete and gets no
   * tombstones.
   *
   * `filters` (ADR 0084) narrows a collection to the rows a list's `?filter=`
   * would answer. A row the client never had is left out; one that changed after
   * the client was last caught up and does not match goes out as a `delete`,
   * since the client may hold it from before. Nothing is kept on the server.
   *
   * Known and accepted: a tombstone carries only the id, and no row rule can
   * judge a row that is gone, so a reader of the collection learns the ids of
   * deleted rows it could not see.
   */
  app.post('/pull', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || !Array.isArray(body.collections)) {
      return c.json({ error: 'Invalid body: expected { collections: string[] }' }, 400);
    }

    // Limit max collections per pull request to prevent DoS
    if (body.collections.length > 20) {
      return c.json({ error: 'Too many collections. Maximum 20 per pull request.' }, 400);
    }

    const collections = body.collections as string[];

    // `{ del, us, id }` — deletes complete from, `updated_at` in epoch
    // microseconds, id — sealed by the previous pull (ADR 0021): it is the last
    // row READ, which entity access may have hidden, and a position the client
    // wrote would be a comparison oracle on `updated_at`. One that does not open
    // (from before the seal, tampered, another collection, a rotated secret)
    // restarts its collection with `resync`. Checked here, before any SQL: a
    // bad value cast inside the tenant transaction would abort it and answer 500.
    const tableOf = (raw: unknown): string =>
      typeof raw === 'string' && raw.startsWith('zvd_') ? raw : `zvd_${raw}`;
    const pulled = new Set(collections.map(tableOf));
    const filters = new Map<string, object>();
    if (body.filters !== undefined) {
      if (!isObject(body.filters)) {
        return c.json({ error: 'Invalid body: filters must be an object' }, 400);
      }
      for (const [name, value] of Object.entries(body.filters)) {
        if (!isObject(value)) return c.json({ error: `Invalid filter for ${name}` }, 400);
        if (Object.keys(value).length > 0) filters.set(tableOf(name), value);
      }
    }
    const cursorIn = new Map<string, { del: string; us: string; id: string }>();
    const unopened = new Set<string>();
    if (body.cursors !== undefined) {
      if (!body.cursors || typeof body.cursors !== 'object' || Array.isArray(body.cursors)) {
        return c.json({ error: 'Invalid body: cursors must be an object' }, 400);
      }
      for (const [name, value] of Object.entries(body.cursors)) {
        if (typeof value !== 'string') return c.json({ error: `Invalid cursor for ${name}` }, 400);
        // Only the (at most 20) collections pulled: opening is a key derivation
        // and a decryption, and the SDK sends every cursor it holds. Opening all
        // of them let one 8 MB body hold the event loop for over a second.
        if (!pulled.has(name)) continue;
        const pos = openToken(value, syncCursorAad(name, filters.get(name))) as
          | { del?: unknown; us?: unknown; id?: unknown }
          | undefined;
        const ok =
          typeof pos?.del === 'string' &&
          /^\d{1,18}$/.test(pos.del) &&
          typeof pos.us === 'string' &&
          // Any bigint the pull sealed: before 1970 it is negative, and refusing
          // it restarted the collection on every pull (a full one, forever).
          /^-?\d{1,19}$/.test(pos.us) &&
          typeof pos.id === 'string' &&
          pos.id !== '';
        if (ok)
          cursorIn.set(name, {
            del: pos.del as string,
            us: pos.us as string,
            id: pos.id as string,
          });
        else unopened.add(name);
      }
    }

    // Limit rows per collection to prevent OOM
    const PULL_LIMIT_PER_COLLECTION = 1000;
    const cursorsOut: Record<string, string> = {};
    let hasMore = false;
    const updatedUs = sql`(extract(epoch from updated_at) * 1000000)::bigint`;
    const idText = sql`id::text COLLATE "C"`;
    const changes: Array<{
      collection: string;
      id: string;
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      data: any;
      operation: 'upsert' | 'delete';
      timestamp: number;
    }> = [];

    const COLLECTION_RE = /^zvd_[a-z][a-z0-9_]*$/;
    // Use tenant-isolated transaction when available (RLS enforcement)
    const pullDb = (c.get('tenantTrx') as Database | null) ?? db;
    // Read BEFORE the row queries: each takes its snapshot after this, so a
    // transaction that has ended by now is visible to them.
    // `horizon`: the oldest position whose deletes are all still kept, on the
    // clock the collector purges by.
    const { rows: own } = await sql<{ pid: number; horizon: string }>`
      SELECT pg_backend_pid() AS pid,
        (extract(epoch FROM now() - make_interval(days => ${SYNC_TOMBSTONE_RETENTION_DAYS}::int))
          * 1000000)::bigint::text AS horizon
    `.execute(pullDb);
    const watermarkUs = await asEngineRole(pullDb, () => syncWatermarkUs(pullDb, own[0]!.pid));
    const horizonUs = BigInt(own[0]!.horizon);
    const resync: Record<string, true> = {};
    const usToTs = (us: string) =>
      sql`('epoch'::timestamptz + ${us}::bigint * interval '1 microsecond')`;

    for (const rawName of collections) {
      const collection = tableOf(rawName);

      // Registered collections only — see push.
      if (!COLLECTION_RE.test(collection)) continue;
      const def = await DDLManager.getCollection(db, collection.slice(4));
      if (!def) continue;

      // SECURITY: verify that the user has read permission on this collection
      const collectionShortName = collection.replace(/^zvd_/, '');
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const user = c.get('user') as any;
      const canRead = await checkPermission(user.id, collectionShortName, 'read');
      if (!canRead) continue; // silently skip collections the user has no access to
      const virtual = syncOnVirtual(collectionShortName, def);
      if (virtual) return c.json({ error: virtual }, 400);

      // The read gate: row policies, extension alters, entity access and
      // column permissions, as `GET /api/data` applies them. `checkPermission`
      // above is collection-level and cannot see rows. Pull once applied row
      // policies and columns only, so an offline client synced — and kept on
      // the device — the rows an extension's alter or ownership rule hides.
      // The SHORT name: policies are stored against the logical collection,
      // not the physical `zvd_` table.
      //
      // Resolved and applied OUTSIDE the catch below, so a gate that fails
      // fails the pull (500, as `GET /api/data` answers). Inside it, a failed
      // policy lookup or a throwing entity check answered 200 with the
      // collection empty and an advanced cursor: the client never received
      // those rows again.
      const scope = await readScope(
        db,
        collectionShortName,
        c.get('user') as { id: string; email?: string; role: string },
        c.get('authType') ?? 'session',
      );
      const filter = filters.get(collection);
      const pullDef = await DDLManager.getCollection(db, collectionShortName);
      const reader = { user, authType: c.get('authType') ?? 'session' };
      const wanted =
        filter && pullDef ? await rowFilter(pullDb, pullDef, scope, filter, reader) : null;
      if (wanted?.ok === false) {
        return c.json({ error: `${collectionShortName}: ${wanted.error}`, code: wanted.code }, 400);
      }
      const matches = wanted?.matches ?? sql<boolean>`true`;
      let cursor = cursorIn.get(collection);
      if (unopened.has(collection)) resync[collection] = true;
      // Judged by where this client's deletes are complete from, not by the
      // cursor's row position: paging through rows older than the retention
      // restarted from nothing on every page, so a large old collection never
      // finished its first sync.
      if (cursor && BigInt(cursor.del) < horizonUs) {
        resync[collection] = true;
        cursor = undefined;
      }
      // `tenant_id =` and `updated_at >=` let `(tenant_id, updated_at, id::text)`
      // bound the scan; the policy's `= ANY` and a row comparison on an
      // expression cannot, so an idle pull read every row the tenant has: on
      // 200 000 rows, 63 ms and 2 535 buffers against 0,08 ms and 3. The
      // equality only when the reach is one tenant (`tenantScopeId`, db/dynamic.ts).
      const tenantScopeId = await collectionScopeId(pullDb, collectionShortName);
      // Through the masking view (L37 layer 3); a sealed collection without one
      // (layer 2) refuses `SELECT *`.
      const source = await readSource(pullDb, collection);
      const readable = source.view ? null : await readableColumns(pullDb, collection);
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const pullFrom = pullDb.selectFrom(source.from as any);
      const pullQuery = scope.query(
        (readable ? pullFrom.select(readable as never) : pullFrom.selectAll())
          .select([
            sql<string>`${updatedUs}::text`.as('__zv_pull_us'),
            sql<string>`id::text`.as('__zv_pull_id'),
            matches.as('__zv_pull_fit'),
          ])
          .where(tenantScopeId ? sql<boolean>`tenant_id = ${tenantScopeId}` : sql<boolean>`true`)
          .where(
            cursor
              ? sql<boolean>`updated_at >= ${usToTs(cursor.us)}
                  AND (${updatedUs}, ${idText}) > (${cursor.us}::bigint, ${cursor.id})`
              : sql<boolean>`true`,
          )
          // Before `del` the client was never given a row that does not match.
          .where(
            wanted && cursor
              ? sql<boolean>`(${matches} OR updated_at >= ${usToTs(cursor.del)})`
              : matches,
          )
          .where(sql<boolean>`updated_at < ${usToTs(watermarkUs)}`)
          // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
          .orderBy('updated_at' as any, 'asc')
          .orderBy(idText)
          // One past the page: tells "full" from "exactly full".
          .limit(PULL_LIMIT_PER_COLLECTION + 1)
          .modifyEnd(source.version),
      );
      // A collection without `updated_at` (42703) or without a table (42P01)
      // has nothing to pull — skip it. Under a savepoint, because the failed
      // statement aborts the tenant transaction: every later collection in the
      // same pull then failed too, was skipped the same way, and the client got
      // 200 with those collections empty — never receiving their rows again. Any other failure is a real one: 500.
      const fetch = () =>
        withSavepoint(
          pullDb,
          'sync_pull_collection',
          () => pullQuery.execute() as Promise<unknown[]>,
          (err) => {
            const code = sqlState(err);
            if (code === '42P01' || code === '42703') return null;
            throw err;
          },
        );
      // The ceiling is a SET LOCAL: without the request's transaction it binds nothing.
      const bounded = wanted?.related && c.get('tenantTrx');
      const fetched = bounded ? await underCeiling(pullDb, fetch) : await fetch();
      if (fetched === TOO_COSTLY) {
        return c.json({ error: 'filter_too_costly', code: 'filter_too_costly' }, 422);
      }
      if (!fetched) continue;
      type Row = Record<string, unknown> & {
        __zv_pull_us: string;
        __zv_pull_id: string;
        __zv_pull_fit: boolean;
      };
      const rows = (fetched as Row[]).map((row) => ({
        us: row.__zv_pull_us,
        id: row.__zv_pull_id,
        row: row.__zv_pull_fit ? row : null,
      }));
      // Deletes after the same position. `deleted_at >=` lets the index bound
      // the scan; the row comparison is the keyset (uuid order = its text's).
      const stones = !cursor
        ? []
        : (
            await sql<{ us: string; id: string }>`
                SELECT (extract(epoch FROM deleted_at) * 1000000)::bigint::text AS us,
                       row_id::text AS id
                  FROM zv_sync_tombstones
                 WHERE collection = ${collection}
                   AND deleted_at >= ${usToTs(cursor.us)}
                   AND (deleted_at, row_id::text COLLATE "C") > (${usToTs(cursor.us)}, ${cursor.id})
                   AND deleted_at < ${usToTs(watermarkUs)}
                 ORDER BY deleted_at, row_id
                 LIMIT ${PULL_LIMIT_PER_COLLECTION + 1}
              `.execute(pullDb)
          ).rows;
      // One key in both: deleted and re-inserted in one transaction. The row
      // is what exists.
      const rowKeys = new Set(rows.map((r) => `${r.us}:${r.id}`));
      const merged = [
        ...rows,
        ...stones.filter((t) => !rowKeys.has(`${t.us}:${t.id}`)).map((t) => ({ ...t, row: null })),
      ].sort((a, b) => {
        const d = BigInt(a.us) - BigInt(b.us);
        return d !== 0n ? (d < 0n ? -1 : 1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
      const full = merged.length > PULL_LIMIT_PER_COLLECTION;
      const page = full ? merged.slice(0, PULL_LIMIT_PER_COLLECTION) : merged;
      // The cursor is the last row READ, not the last one kept: a row the
      // entity-access check drops below is still behind the client.
      let last: { us: string; id: string } | undefined = page.at(-1) ?? cursor;
      // Caught up under a filter, the position is the watermark: the rows it
      // left out, after the last one that matched, would be read again each time.
      if (wanted && !full && watermarkUs !== '0' && BigInt(watermarkUs) > BigInt(last?.us ?? '0')) {
        last = { us: watermarkUs, id: '0' };
      }
      // Caught up, every tombstone below the watermark went out; a full page
      // (or a watermark of 0, which delivers nothing) still owes what it owed.
      // A client with no position holds nothing a delete could remove.
      const owed = full || watermarkUs === '0' ? (cursor?.del ?? watermarkUs) : watermarkUs;
      if (last) {
        cursorsOut[collection] = sealToken(
          { del: String(owed), us: String(last.us), id: String(last.id) },
          syncCursorAad(collection, filter),
        );
      }
      if (full) hasMore = true;
      const pageRows = page.flatMap((p) => (p.row ? [p.row] : []));
      const kept = await scope.keep(
        pageRows.map(
          ({ __zv_pull_us: _us, __zv_pull_id: _id, __zv_pull_fit: _fit, ...row }) => row,
        ),
      );
      const keptById = new Map(kept.map((row) => [String(row.id), row]));

      // Shape the rows the way every other read path does.
      //
      // Pull applied row policies and deleted hidden columns and stopped
      // there, which left two divergences from `GET /api/data`. Fields marked
      // `encrypted: true` went out as `enc:v1:…` — the offline client has no
      // key, so the column was simply unreadable on the device while the API
      // returned it in the clear. And the column mask was a hand-written
      // `delete` loop covering `hidden` but not `readOnly`, where
      // `applyColumnAccess` covers both.
      // No `.catch`: a null definition serializes nothing, so a failed read
      // would send `password` hashes out instead of failing the pull.
      // In keyset order: a delete and a later re-insert of one id must apply
      // in that order.
      // The pulled rows' m2m links, one query per field for the page.
      const pulled = [...keptById.values()];
      await attachLinks(pullDb, pulled, pullDef, scope.columns);
      for (const item of page) {
        const timestamp = Math.floor(Number(item.us) / 1000);
        if (!item.row) {
          changes.push({ collection, id: item.id, data: null, operation: 'delete', timestamp });
          continue;
        }
        const record = keptById.get(item.id);
        if (!record) continue;
        const shaped = await serializeRecord(record, pullDef, scope.columns);
        changes.push({
          collection,
          id: shaped.id as string,
          data: shaped,
          operation: 'upsert',
          timestamp: new Date((record as { updated_at: string }).updated_at).getTime(),
        });
      }
    }

    return c.json({
      changes,
      hasMore,
      cursors: cursorsOut,
      resync,
    });
  });

  /**
   * POST /api/sync/held (ADR 0084)
   * Body: { collection: 'posts', groups?: ['7f', …], filter?: { status: 'open' } }
   * Response: { groups: { '7f': <xor>, … } }, or with `groups` { ids: [...] },
   *           or { resync: true }
   *
   * The rows the caller reads now, for a client to compare its copy with. A pull
   * tells what changed; a row that enters or leaves the caller's reach while it
   * stays as it is (a row rule, a role, a share) has no change to tell, so the
   * device kept it, or never got it. Rows are grouped by the first two
   * characters of their id, and a group answers the xor of its ids' last twelve
   * hex digits: the client asks the ids only of the groups that differ.
   *
   * What the caller may not read is absent, and a collection they may not read
   * at all is empty: no hidden row is named. `resync`: a rule in extension code
   * judges these rows one by one, or an id is not hexadecimal, so SQL cannot
   * answer and the client pulls again from nothing.
   */
  app.post('/held', async (c) => {
    const body = await c.req.json().catch(() => null);
    const groups = body?.groups as unknown;
    if (
      typeof body?.collection !== 'string' ||
      (body.filter !== undefined && !isObject(body.filter)) ||
      (groups !== undefined &&
        (!Array.isArray(groups) ||
          groups.length === 0 ||
          groups.length > 32 ||
          !groups.every((g) => typeof g === 'string' && /^[0-9a-f]{1,2}$/.test(g))))
    ) {
      return c.json(
        {
          error:
            'Invalid body: expected { collection: string, groups?: 1 to 32 id prefixes, filter?: object }',
        },
        400,
      );
    }
    // Without the request's transaction no row is visible, and the client would
    // drop its whole copy.
    const trx = c.get('tenantTrx') as Database | null;
    if (!trx) return c.json({ error: 'Tenant not found' }, 404);

    const none = groups ? { ids: [] } : { groups: {} };
    const name = body.collection.replace(/^zvd_/, '');
    const def = /^[a-z][a-z0-9_]*$/.test(name) ? await DDLManager.getCollection(db, name) : null;
    if (!def) return c.json(none);
    const user = c.get('user') as { id: string; email?: string; role: string };
    if (!(await checkPermission(user.id, name, 'read'))) return c.json(none);
    const virtual = syncOnVirtual(name, def);
    if (virtual) return c.json({ error: virtual }, 400);
    const scope = await readScope(db, name, user, c.get('authType') ?? 'session');
    if (scope.entityChecks) return c.json({ resync: true });
    // What the client pulls under a filter is all it may hold.
    const wanted = await rowFilter(trx, def, scope, body.filter ?? {}, {
      user: c.get('user'),
      authType: c.get('authType') ?? 'session',
    });
    if (!wanted.ok) {
      return c.json({ error: `${name}: ${wanted.error}`, code: wanted.code }, 400);
    }

    const source = await readSource(trx, `zvd_${name}`);
    const unit = await collectionScopeId(trx, name);
    const group = sql<string>`left(id::text, 2)`;
    const readable = scope
      .query(trx.selectFrom(source.from as never))
      .where(unit ? sql<boolean>`tenant_id = ${unit}` : sql<boolean>`true`)
      .where(wanted.matches)
      .modifyEnd(source.version);
    const answer = await underCeiling(trx, () =>
      withSavepoint<{ ids: string[] } | { groups: Record<string, number> } | { resync: true }>(
        trx,
        'sync_held',
        async () => {
          if (groups) {
            const rows = await readable
              .where(group, 'in', groups as string[])
              .select(sql<string>`id::text`.as('id'))
              .execute();
            return { ids: rows.map((r) => r.id) };
          }
          const rows = await readable
            .select([
              group.as('g'),
              sql<string>`bit_xor(('x' || right(id::text, 12))::bit(48)::bigint)::text`.as('x'),
            ])
            .groupBy(sql`1`)
            .execute();
          // 48 bits: exact as a JSON number.
          return { groups: Object.fromEntries(rows.map((r) => [r.g, Number(r.x)])) };
        },
        (err) => {
          if (sqlState(err) === '22P02') return { resync: true };
          throw err;
        },
      ),
    );
    if (answer === TOO_COSTLY) {
      return c.json({ error: 'held_too_costly', code: 'held_too_costly' }, 422);
    }
    return c.json(answer);
  });

  return app;
}
