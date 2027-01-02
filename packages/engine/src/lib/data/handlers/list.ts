/**
 * GET /:collection list handler (H-05 split of `routes/data.ts`).
 *
 * The single hottest read path: query-result cache, time-travel, virtual
 * sources, filter/sort parsing, RLS injection, cursor + offset pagination,
 * column access, m2o expansion, ETag/304 and next_cursor. The validated
 * query is passed in (the `zValidator('query', QuerySchema)` middleware stays
 * on the route) so this stays a plain `(c, db, query)` function. Byte-identical
 * to the pre-split inline handler — zero behaviour change.
 */

import type { Context } from 'hono';
import { type RawBuilder, sql } from 'kysely';
import type { Database } from '../../../db/index.js';
import type { DynamicRecord } from '../../../db/dynamic-types.js';
import { DDLManager, SEARCH_FIELD_TYPES } from '../ddl-manager.js';
import { TIME_TRAVEL_ALTERED } from '../query-alter.js';
import { dynamicSelect, exactSort, ftsCondition, ftsRank } from '../../../db/dynamic.js';
import { tracedQuery } from '../../runtime/index.js';
import { resolveUserRole, rlsJsonConditions } from '../../tenancy/index.js';
import { collectionScopeId, readScope } from '../read-scope.js';
import { tenantId } from '../../route-db.js';
import { toJsonb } from '../../jsonb.js';
import { buildQueryCacheKey, getQueryCache, setQueryCache } from '../query-cache.js';
import {
  getTimeTravelCount,
  isCacheableAsOf,
  setTimeTravelCount,
  timeTravelCountKey,
} from '../time-travel-count.js';
import { virtualList } from '../../virtual-collection-adapter.js';
import type { CollectionDef, JsonValue } from '../types.js';
import { serializeRecord, serializeSnapshot, computeEtag, normalizeFields } from '../shape.js';
import { applyExpand, resolveExpand } from '../expand.js';
import { parseProjection } from '../projection.js';
import { attachLinks } from '../m2m-read.js';
import { compileFilter, hasNoOrder } from '../row-filter.js';
import {
  buildAllowedCols,
  buildLocationCols,
  buildM2aCols,
  buildM2mCols,
  buildRelationCols,
  parseFilters,
  openCursor,
  sealCursor,
  START_CURSOR,
} from '../query-parse.js';
import type { ParsedQuery } from '../query-parse.js';
import {
  AS_OF_VIRTUAL,
  getDb,
  getVirtualConfig,
  selectReadable,
  virtualFailure,
} from '../write-pipeline.js';
import { sinceCreated } from '../revisions-read.js';
import { checkAccess } from '../auth.js';
import { fieldTypeRegistry } from '../field-type-registry.js';
import {
  BLEND_DEPTH,
  BLEND_K,
  DISTANCE_KEY,
  distanceTo,
  SCORE_KEY,
  vectorCols,
} from '../vector-near.js';
import { TOO_COSTLY, underCeiling } from '../../statement-ceiling.js';

/**
 * What `?search=` matches: the stored search columns, which cover every text
 * field (undefined), or, for a caller who may not read one of them, the ones it
 * can read.
 */
export function searchColumns(
  def: CollectionDef,
  readable: (column: string) => boolean,
): string[] | undefined {
  const searchable = normalizeFields(def)
    .filter((f) => SEARCH_FIELD_TYPES.has(f.type) && f.name && !f.computed)
    .map((f) => f.name);
  return searchable.every(readable) ? undefined : searchable.filter(readable);
}

/** Batches the keyset walk reads to fill one page (ADR 0021). */
export const LIST_REFILL_ROUNDS = 10;
export async function listRecords(c: Context, db: Database, query: ParsedQuery): Promise<Response> {
  const collection = c.req.param('collection')!;
  const user = c.get('user');

  // The metadata reads go on the REQUEST's connection, not the pool.
  //
  // Access, the collection definition, its virtual config and the column
  // permissions are all read while the request already holds its tenant
  // transaction — so reading them from the pool asks for a SECOND connection,
  // and at `c = DB_POOL_MAX` the second one can never arrive. Measured: this
  // path took one extra connection whenever the caches were cold, which in CI
  // is most of the time and in production is every restart.
  //
  // All four tables are instance-level configuration the request's own role can
  // read, so nothing is lost by asking on the connection already in hand.
  if (!(await checkAccess(getDb(c, db), user, collection, 'read'))) {
    return c.json({ error: 'Forbidden' }, 403);
  }

  // Every row, column and extension rule this caller reads under. Before the
  // cache, whose entries were filtered by it: filed under the user alone, a page
  // outlived a role's place in the hierarchy, or a grant to read every row, by
  // the TTL.
  const scope = await readScope(getDb(c, db), collection, user, c.get('authType'));

  // ── Query result cache (Valkey) ────────────────────────────────
  // Only cache standard offset queries (no time-travel, no cursor, no virtual sources)
  // Tenant id is part of the cache namespace so a user who is a member of
  // multiple tenants doesn't get tenant A's rows from cache while
  // querying as tenant B.
  // ADR 0075 decision 6: only a read of one unit is cached. A write invalidates
  // its row's unit only, so a page that also holds a child's or a sibling's rows
  // (a subtree reader, a tree collection) would stay stale up to the TTL; and a
  // reach widened since an entry was written must not be served it.
  // A list that expands is not cached: its entry holds records of the expanded
  // collections, and is found only under the listed one. A column permission, a
  // row rule or a write on an expanded collection left it served up to the TTL.
  // An extension's action or job reads beside its own uncommitted writes, so it
  // neither reads the cache nor fills it (`ReadCaller.fresh`).
  // ponytail: no multi-unit cache; index an entry under every unit it covers if
  // HQ list latency ever needs it.
  const qcUnit =
    !c.get('freshRead') && !query.as_of && !query.cursor && !c.req.query('expand')
      ? await collectionScopeId(getDb(c, db), collection)
      : null;
  const qcKey =
    qcUnit &&
    (await buildQueryCacheKey(collection, user.id, `${c.req.url}|${scope.fingerprint}`, qcUnit));
  if (qcKey) {
    const cached = await getQueryCache(qcKey);
    if (cached) {
      // Still compute ETag from cached records so If-None-Match / 304 works on cache hits
      const etag = `"${computeEtag(cached.records ?? [])}"`;
      c.header('ETag', etag);
      c.header('Cache-Control', 'private, max-age=0, must-revalidate');
      c.header('Vary', 'Cookie, X-API-Key, Authorization');
      if (c.req.header('If-None-Match') === etag) return c.body(null, 304);
      return c.json(cached);
    }
  }

  // Judged before anything is read, like a filter: a name it cannot serve is a
  // 400 on every path below. Only the live path expands.
  const fieldsDef =
    query.fields === undefined
      ? null
      : ((await DDLManager.getCollection(getDb(c, db), collection)) as CollectionDef | null);
  // No collection has no fields to be wrong about: a caller that names some is
  // told what one that names none is.
  if (query.fields !== undefined && !fieldsDef) {
    return c.json({ error: 'Collection not found' }, 404);
  }
  const projection = await parseProjection(
    getDb(c, db),
    query.fields,
    fieldsDef,
    scope.readable,
    query.as_of || !fieldsDef
      ? []
      : await resolveExpand(
          getDb(c, db),
          fieldsDef,
          c.req.query('expand'),
          user,
          c.get('authType'),
        ),
    user,
    c.get('authType'),
  );
  if (!projection.ok) return c.json({ error: projection.error }, 400);

  // ── Time Travel: reconstruct state at a given point in time ────
  if (query.as_of) {
    const asOfDef = (await DDLManager.getCollection(
      getDb(c, db),
      collection,
    )) as CollectionDef | null;
    if (asOfDef?.source_type === 'virtual') return c.json({ error: AS_OF_VIRTUAL }, 400);
    const asOf = new Date(query.as_of);
    if (Number.isNaN(asOf.getTime())) return c.json({ error: 'Invalid as_of date' }, 400);
    // A snapshot page applies no filter or search: skipped, they answered every
    // row the caller may read, as if it had matched (ADR 0019 decision 6).
    if (query.filter || query.search || Object.keys(c.req.query()).some((k) => k.includes('['))) {
      return c.json({ error: 'as_of does not support filter or search' }, 400);
    }
    if (scope.altersRestrict) {
      return c.json({ error: TIME_TRAVEL_ALTERED }, 403);
    }

    // One page, from the database.
    //
    // This used to be `SELECT DISTINCT ON (record_id) …` with no LIMIT: every
    // revision of every record in the collection came back, each snapshot was
    // JSON-parsed in this process, the row policies were applied to the array,
    // and only then was a page sliced out of it. Measured on 200 000 records
    // with two revisions each, 336 ms — of which the policy filtering was
    // 2,2 ms. The reading was the cost, and it grew with the collection while
    // the answer stayed 25 rows. It also materialised the whole set (~50 MB
    // there) inside the process serving every other request.
    //
    // `rlsJsonConditions` is the same four operators against the JSONB
    // snapshot, rendered from the one table in `lib/tenancy/rule-operators.ts`
    // that all four appliers read — see it for why the comparison is textual and
    // why a missing key drops the row on the negative operators too.
    const effectiveDbTT = getDb(c, db);
    // The collection's read set decides, as on the live list (ADR 0075 decision
    // 2): the equality only when it is one unit, else the zv_revisions policy.
    const unit = await collectionScopeId(effectiveDbTT, collection);
    const inUnit = unit ? sql`tenant_id = ${unit}::uuid` : sql`true`;
    const rlsTT = scope.rls;
    const conds = rlsJsonConditions(rlsTT);
    const where =
      conds.length === 0
        ? sql`action <> 'delete'`
        : sql`action <> 'delete' AND ${sql.join(conds, sql` AND `)}`;
    // Snapshots are not all shaped alike: `zv_revisions.data` is jsonb, but some
    // rows hold a jsonb STRING containing serialised JSON rather than the object
    // itself — which is why the code that read them did
    // `typeof r.data === 'string' ? JSON.parse(r.data) : r.data`, and why there
    // is a suite called "time-travel string JSON". A key lookup against the
    // string form finds nothing, silently, so the shape is normalised once here
    // and everything downstream sees an object.
    //
    // `latest` reads `zvv__revisions` (migration 077), as `?as_of=` on one record
    // does; `latestKeys` reads no copy, so the table.
    //
    // The `{` guard keeps a string that is not an object from reaching the cast:
    // a failed cast aborts the statement, and this one runs inside the request's
    // transaction.
    const latest = sql`
        SELECT DISTINCT ON (record_id) record_id, action,
               CASE
                 WHEN jsonb_typeof(data) = 'string' AND left(data #>> '{}', 1) = '{'
                   THEN (data #>> '{}')::jsonb
                 ELSE data
               END AS data
          FROM zvv__revisions
         WHERE collection = ${collection}
           AND ${inUnit}
           AND created_at <= ${asOf.toISOString()}
           AND ${sinceCreated('zvv__revisions.created_at', collection)}
         ORDER BY record_id, created_at DESC
      `;

    // The same set, without the snapshot column: the count never looks inside a
    // document, and carrying 200 000 JSON values through the sort to throw them
    // away is pure cost. The row policies DO look inside, so this second form is
    // only used when there is nothing to look for.
    const latestKeys =
      conds.length === 0
        ? sql`
        SELECT DISTINCT ON (record_id) record_id, action
          FROM zv_revisions
         WHERE collection = ${collection}
           AND ${inUnit}
           AND created_at <= ${asOf.toISOString()}
           AND ${sinceCreated('zv_revisions.created_at', collection)}
         ORDER BY record_id, created_at DESC
      `
        : latest;

    const offset = (query.page - 1) * query.limit;
    const pageRows = await sql<{ data: JsonValue }>`
        WITH latest AS (${latest})
        SELECT data FROM latest
         WHERE ${where}
         ORDER BY record_id
         LIMIT ${query.limit} OFFSET ${offset}
      `.execute(effectiveDbTT);

    // `total` is the expensive half, and it is remembered rather than made
    // cheaper — because it cannot be made cheaper. Measured on 200 000 records
    // with 400 000 revisions, single tenant: the page is 0,25 ms and reads 49
    // rows; the count is 262 ms and reads all 400 000, because knowing how many
    // records existed at an instant means visiting every revision up to it,
    // however small the page is. Three other formulations were measured and
    // none wins; a loose index scan is 17x worse. See `time-travel-count.ts`.
    //
    // `data` is left out of the count query on purpose: it saves ~18 ms and
    // nothing more, because counting only needs to know which revision is the
    // latest and whether it was a delete.
    //
    // An earlier note here said making `total` optional would be an API change
    // and so was out of scope. That was wrong twice over: a parameter whose
    // default did not move would have been additive rather than breaking, and
    // it turned out not to be needed. The answer is to ask for it less often,
    // not to make it cheaper or optional.
    //
    // The key deliberately omits page and limit: paging through one point in
    // time asks the same question repeatedly, so page 2 onward is free.
    const cacheable = isCacheableAsOf(asOf);
    let countKey = '';
    let total: number | null = null;
    if (cacheable) {
      const born = await sql<{ at: string }>`
          SELECT created_at::text AS at FROM zvd_collections WHERE name = ${collection}
        `.execute(effectiveDbTT);
      countKey = timeTravelCountKey({
        tenantId: tenantId(c),
        collection,
        asOf: asOf.toISOString(),
        incarnation: born.rows[0]?.at ?? '',
        userId: user.id,
        filters: JSON.stringify(rlsTT),
      });
      total = await getTimeTravelCount(countKey);
    }
    if (total === null) {
      const counted = await sql<{ n: string }>`
          WITH latest AS (${latestKeys})
          SELECT count(*)::text AS n FROM latest WHERE ${where}
        `.execute(effectiveDbTT);
      total = Number(counted.rows[0]?.n ?? 0);
      if (cacheable) await setTimeTravelCount(countKey, total, user.id);
    }

    // Time travel MUST hide columns the role can't read, same as the live list
    // path below — otherwise `?as_of=` leaks columns hidden by column permissions.
    // Entity access before column access, as on the live path below: a check
    // reads the whole record, so it must see the columns the role cannot. The
    // single-record `?as_of=` read ran it; this list did not, so an ownership
    // rule was bypassed by adding `?as_of=<now>` to the URL. `total` counts
    // before this filter here too — see the live path for why.
    const snapshots = pageRows.rows.map(
      (r) => (typeof r.data === 'string' ? JSON.parse(r.data) : r.data) as Record<string, unknown>,
    );
    // Serialized as the live list is: `scope.shape` alone left the password
    // hash in and served encrypted fields as ciphertext.
    const def = await DDLManager.getCollection(getDb(c, db), collection);
    const page = await Promise.all(
      (await scope.keep(snapshots)).map((r) => serializeSnapshot(r, def, scope.columns)),
    );

    return c.json({
      records: page.map(projection.apply),
      pagination: {
        total,
        page: query.page,
        limit: query.limit,
        pages: Math.ceil(total / query.limit),
      },
      time_travel: { as_of: asOf.toISOString() },
    });
  }

  // Virtual collection: proxy to external API
  const virtualConfig = await getVirtualConfig(getDb(c, db), collection);
  if (virtualConfig) {
    try {
      // The same parser as a managed collection, so a filter it cannot apply
      // is a 400 here too (ADR 0019 decision 6) and both forms are read; the
      // upstream receives canonical operators. A hidden column is not among
      // the allowed ones: the upstream filters on what it is sent.
      const virtualDef = (await DDLManager.getCollection(
        getDb(c, db),
        collection,
      )) as CollectionDef | null;
      const parsedV = parseFilters(
        c.req.query(),
        query.filter,
        new Set([...buildAllowedCols(virtualDef)].filter(scope.readable)),
      );
      if (!parsedV.ok) return c.json({ error: parsedV.error }, 400);
      // The upstream takes a flat list of conditions, all of which hold.
      if (parsedV.any || parsedV.all) {
        const error = "'_or' and '_and' do not apply to a virtual collection";
        return c.json({ error }, 400);
      }
      const vFilters = Object.entries(parsedV.filters).flatMap(([field, conds]) =>
        [conds].flat().map((f) => ({ field, op: f.op, value: f.value })),
      );

      // Upstream filters, sorts and searches on what it is sent, so a hidden
      // column must not be sent. Refused as the managed path refuses an unknown
      // field. The upstream's search covers columns we cannot name, so a caller
      // with any hidden column cannot search it.
      if (query.sort && !scope.readable(query.sort)) {
        return c.json({ error: `Unknown sort field: '${query.sort}'` }, 400);
      }
      if (query.search && scope.columns.hidden.size > 0) {
        return c.json({ error: 'Search is not available on this collection' }, 400);
      }

      const { data, total } = await virtualList(virtualConfig, {
        filters: vFilters,
        sort: query.sort ? { field: query.sort, direction: query.order } : undefined,
        page: query.page,
        limit: query.limit,
        search: query.search,
      });
      // Row policies, alters and entity access in memory — the rows come from
      // an upstream API, so there is no query to attach them to. Only the
      // columns were gated before. When any row gate applies, the upstream's
      // total counts rows this caller may not see, so it is not reported.
      const admitted = await Promise.all(
        data.map(async (r: Record<string, unknown>) => ((await scope.admits(r)) ? r : null)),
      );
      const visible = admitted.filter((r): r is Record<string, unknown> => r !== null);
      const gated = scope.rls.length > 0 || scope.altersRestrict || visible.length < data.length;
      // Column permissions apply to virtual collections too.
      return c.json({
        records: visible.map((r) => projection.apply(scope.shape(r))),
        pagination: {
          total: gated ? -1 : total,
          page: query.page,
          limit: query.limit,
          pages: gated ? -1 : Math.ceil(total / query.limit),
        },
      });
    } catch (err) {
      return virtualFailure(c, err);
    }
  }

  const collectionDef = (await DDLManager.getCollection(
    getDb(c, db),
    collection,
  )) as CollectionDef | null;
  if (!collectionDef) return c.json({ error: 'Collection not found' }, 404);

  const tableName = DDLManager.getTableName(collection);

  // Columns clients may sort/filter by. Unknown columns become a clean 400
  // at the edge instead of a Postgres 500. A column the caller may not read is
  // not among them, so a predicate on it answers as one on a column that does
  // not exist: filtering on a hidden column read it back through the row count.
  const allowedCols = new Set([...buildAllowedCols(collectionDef)].filter(scope.readable));

  const ftsColumns = searchColumns(collectionDef, scope.readable);

  // Parse filters — bracket + JSON formats (JSON wins on the same field).
  const locationCols = buildLocationCols(collectionDef);
  const m2mCols = new Set([...buildM2mCols(collectionDef)].filter(scope.readable));
  const vectors = new Map(
    [...vectorCols(normalizeFields(collectionDef))].filter(([f]) => scope.readable(f)),
  );
  const parsed = parseFilters(
    c.req.query(),
    query.filter,
    allowedCols,
    locationCols,
    m2mCols,
    vectors,
    buildM2aCols(collectionDef),
    new Set([...buildRelationCols(collectionDef)].filter(scope.readable)),
  );
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const filter = await compileFilter(getDb(c, db), collectionDef, parsed, {
    user,
    authType: c.get('authType'),
  });
  if (!filter.ok) return c.json({ error: filter.error, code: filter.code }, 400);
  // The ceiling is a SET LOCAL: without the request's transaction it binds nothing.
  if (filter.related && !c.get('tenantTrx')) return c.json({ error: 'Tenant not found' }, 404);

  if (query.sort && !allowedCols.has(query.sort)) {
    return c.json({ error: `Unknown sort field: '${query.sort}'` }, 400);
  }
  // A point or an XML text has no ordering operator: `ORDER BY loc` was a 500.
  const sorted = query.sort && normalizeFields(collectionDef).find((f) => f.name === query.sort);
  if (sorted && hasNoOrder(fieldTypeRegistry.get(sorted.type)?.db.columnType)) {
    return c.json({ error: `Cannot sort by '${query.sort}': its type has no order` }, 400);
  }

  // `near` is the order, and a cursor's position is a sort column's value.
  const near = parsed.near;
  if (near && (query.sort || query.cursor)) {
    return c.json({ error: "'near' orders the rows: it takes no sort and no cursor" }, 400);
  }

  if (near?.blend && !query.search?.trim()) {
    return c.json({ error: "'blend' ranks by words too: it takes a search" }, 400);
  }

  // ── RLS injection ──────────────────────────────────────────────
  // ANDed onto the query as a LIST, through `applyRlsFilters` like every other
  // reader. They used to be merged into the client's filter map by field, which
  // holds one condition per field: a second rule on the same field replaced the
  // first (whose rows were then listed), and a rule on a field the client
  // filtered on replaced the client's condition.
  // The client's filter rides with the row rules: every path below applies both
  // on every query it builds (page, count, each cursor run).
  const applyAlters = <Q extends { where(e: RawBuilder<boolean>): Q }>(q: Q): Q =>
    scope.query(filter.where.reduce((acc, e) => acc.where(e), q));

  const effectiveDb = getDb(c, db);
  // The default order ranks rows by `created_at`, which a role that cannot see
  // the column must not learn. `id` is a random uuid and ranks nothing.
  const sortField = query.sort ?? (scope.readable('created_at') ? 'created_at' : 'id');

  // ── Cursor-based pagination ────────────────────────────────────
  // Used when `cursor` is provided and page is still default (1).
  // Avoids OFFSET cost on large tables.
  const useCursor = !!query.cursor && query.page === 1;
  const search = query.search ? query.search.trim().substring(0, 500) : undefined;
  let result: { records: DynamicRecord[]; total: number };
  // Null whenever a hierarchy or a tree collection (ADR 0074) is in play.
  const tenantScopeId = await collectionScopeId(effectiveDb, collection);
  // The row the next page starts after, or 'start'; null when nothing follows.
  let resumeAfter: DynamicRecord | 'start' | null = null;
  let keyset = false;
  const desc = query.order !== 'asc';
  const col = sql.ref(sortField);
  // The columns `positionOf` needs more of than a JS Date holds.
  const timestamp =
    sortField === 'created_at' ||
    sortField === 'updated_at' ||
    (!!sorted && /^timestamp/i.test(fieldTypeRegistry.get(sorted.type)?.db.columnType ?? ''));
  const sortsJson = !!sorted && fieldTypeRegistry.get(sorted.type)?.db.columnType === 'jsonb';

  // A row's position as the keyset compares it. A JS Date holds milliseconds
  // and a timestamp column microseconds: the truncated value sorts BEFORE the
  // row, so ascending it came back as the first row of the next page — and,
  // with only hidden rows after it, as the only one, forever. So with a `real`,
  // bound as a double, and with bytes and JSON, bound as the text of their object.
  const positionOf = async (row: DynamicRecord): Promise<{ id: string; val: JsonValue }> => {
    const v = row[sortField];
    if (v instanceof Uint8Array) {
      return { id: String(row.id), val: `\\x${Buffer.from(v).toString('hex')}` };
    }
    if (typeof v === 'number' && !sortsJson) return { id: String(row.id), val: String(v) };
    if (!(v instanceof Date)) return { id: String(row.id), val: (v ?? null) as JsonValue };
    const known = exactSort(row);
    if (known !== undefined) return { id: String(row.id), val: known };
    const exact = (await (
      await selectReadable(effectiveDb, tableName)
    )
      .clearSelect()
      .select(sql<string>`to_jsonb(${col}) #>> '{}'`.as('v'))
      .where('id', '=', row.id)
      .executeTakeFirst()) as { v: string } | undefined;
    return { id: String(row.id), val: exact?.v ?? v.toISOString() };
  };

  // Which related records a filter asks about is the caller's choice, and so is
  // what it costs (ADR 0085 d9).
  const bounded = <T>(run: () => Promise<T>) =>
    filter.related ? underCeiling(effectiveDb, run) : run();
  const tooCostly = () =>
    c.json({ error: 'filter_too_costly: narrow the filter', code: 'filter_too_costly' }, 422);

  // A cursor carries the row's id and sort value, so it exists only where the
  // caller may read both — and is refused, so must not be issued, elsewhere.
  const cursorable = allowedCols.has(sortField) && allowedCols.has('id');
  // Sealed (ADR 0021), and opens only for this collection, sort and order.
  const binding = { collection: tableName, sort: sortField, desc };
  // A resume position the walk READ but did not serve: set at the read ceiling.
  let resumeAt: { id: string; val: JsonValue } | null = null;

  if (near) {
    // The ceiling is a SET LOCAL: without the request's transaction it binds nothing.
    if (!c.get('tenantTrx')) return c.json({ error: 'Tenant not found' }, 404);
    // Another record's vector, read as that record would be: a caller who may
    // not read it must not learn what lies near it.
    let vector: number[];
    let subject: string | null = null;
    if ('vector' in near.target) {
      vector = near.target.vector;
    } else {
      subject = near.target.record;
      const row = (await scope
        .query((await selectReadable(effectiveDb, tableName)).where('id', '=', subject))
        .executeTakeFirst()) as DynamicRecord | undefined;
      const [seen] = row ? await scope.keep([row]) : [];
      const stored = seen && fieldTypeRegistry.serialize('vector', seen[near.field]);
      if (!Array.isArray(stored) || stored.every((n) => n === 0)) {
        return c.json(
          { error: `Malformed 'near' on '${near.field}': no such record, or it has no value` },
          400,
        );
      }
      vector = stored;
    }
    const distance = distanceTo(near.field, vector);
    type Rows = Awaited<ReturnType<typeof selectReadable>>;
    const allowed = (q: Rows) => {
      if (tenantScopeId) q = q.where('tenant_id', '=', tenantScopeId);
      if (subject) q = q.where('id', '!=', subject);
      return applyAlters(q);
    };
    const similar = (q: Rows) => {
      q = q.where(sql.ref(near.field), 'is not', null);
      return near.max === undefined ? q : q.where(distance, '<=', near.max);
    };
    const worded = (q: Rows) =>
      search ? q.where(ftsCondition(search, !!collectionDef.has_trgm, ftsColumns)) : q;
    const narrow = (given: Rows) => allowed(worded(similar(given)));

    // Words and meaning each rank the rows the caller may read; a row's score is
    // the sum of what its two places are worth (ADR 0098).
    const blended = async () => {
      const ranked = async (keep: (q: Rows) => Rows, by: RawBuilder<unknown>) =>
        allowed(keep(await selectReadable(effectiveDb, tableName)))
          .clearSelect()
          .select(['id', sql<number>`rank() OVER (ORDER BY ${by})`.as('place')])
          .orderBy(by)
          .orderBy('id')
          .limit(BLEND_DEPTH);
      const words = await ranked(worded, sql`${ftsRank(search!, ftsColumns)} DESC`);
      const meaning = await ranked(similar, distance);
      const { rows } = await sql<{ id: string; score: number }>`
        SELECT id, sum(1.0 / (${sql.lit(BLEND_K)} + place))::float8 AS score
          FROM (SELECT * FROM ${words} AS w UNION ALL SELECT * FROM ${meaning} AS m) AS places
         GROUP BY id ORDER BY score DESC, id`.execute(effectiveDb);
      const page = rows.slice((query.page - 1) * query.limit, query.page * query.limit);
      const found =
        page.length === 0
          ? []
          : ((await allowed(await selectReadable(effectiveDb, tableName))
              .select(distance.as(DISTANCE_KEY))
              .where(
                'id',
                'in',
                page.map((r) => r.id),
              )
              .execute()) as DynamicRecord[]);
      const byId = new Map(found.map((r) => [String(r.id), r]));
      const records = page.flatMap(({ id, score }) => {
        const row = byId.get(String(id));
        return row ? [{ ...row, [SCORE_KEY]: score }] : [];
      });
      return { records, total: query.count === 'none' ? -2 : rows.length };
    };
    const found = await underCeiling(effectiveDb, async () => {
      if (near.blend) return blended();
      const page = narrow(await selectReadable(effectiveDb, tableName))
        .select(distance.as(DISTANCE_KEY))
        .orderBy(distance)
        .orderBy('id')
        .limit(query.limit)
        .offset((query.page - 1) * query.limit);
      const records = (await page.execute()) as DynamicRecord[];
      if (query.count === 'none') return { records, total: -2 };
      const counted = await narrow(await selectReadable(effectiveDb, tableName))
        .clearSelect()
        .select(sql<number>`count(*)::int`.as('total'))
        .executeTakeFirst();
      return { records, total: Number(counted?.total ?? 0) };
    });
    if (found === TOO_COSTLY) {
      return c.json({ error: 'near_too_costly: narrow the filter', code: 'near_too_costly' }, 422);
    }
    result = found;
  } else if (useCursor) {
    // The keyset compares the cursor's value with the sort column: one the
    // client wrote would be a comparison oracle on it. A cursor this engine did
    // not seal for this walk is treated as malformed.
    const decoded = cursorable ? openCursor(query.cursor, binding) : null;

    if (decoded) {
      // Up to `n` rows after `from` (null: from the start), in the order the
      // offset path sorts: NULLs last ascending, first descending, `id` breaking
      // ties. A row comparison `(col, id) > (v, i)` is NULL on a NULL `col`, so
      // the NULL rows are a second run keyed on `id` alone. Each run seeks an
      // index; one OR across both, like the OR form of a row comparison, cannot: at
      // offset 100 000 it filtered 100 001 rows, 11 449 ms against 0.069 ms.
      const after = async (from: { id: string; val: JsonValue } | null, n: number) => {
        const cmp = sql.raw(desc ? '<' : '>');
        const runs = desc ? [true, false] : [false, true]; // NULL run?
        const first = from === null ? 0 : runs.indexOf(from.val === null);
        const rows: DynamicRecord[] = [];
        for (let i = first; i < runs.length && rows.length < n; i++) {
          const anchor = i === first ? from : null;
          // Dynamic user-created table — tableName is resolved at runtime.
          let q = await selectReadable(effectiveDb, tableName);
          // `?search=` too, as the offset path applies it: the walk used to drop
          // it, so every page after the first answered unsearched rows.
          if (search) q = q.where(ftsCondition(search, !!collectionDef.has_trgm, ftsColumns));
          // The client's filter, row rules and extension alters, as the offset path applies them
          // through `dynamicSelect`. Both were once bypassed by a cursor.
          q = applyAlters(q);
          if (runs[i]) {
            q = q.where(
              anchor ? sql`${col} IS NULL AND id ${cmp} ${anchor.id}` : sql`${col} IS NULL`,
            );
          } else {
            q = q
              .where(
                anchor
                  ? sql`(${col}, id) ${cmp} (${sortsJson ? toJsonb(anchor.val) : anchor.val}, ${anchor.id})`
                  : sql`${col} IS NOT NULL`,
              )
              .orderBy(sortField, desc ? 'desc' : 'asc');
          }
          rows.push(
            ...((await q
              .orderBy('id', desc ? 'desc' : 'asc')
              .limit(n - rows.length)
              .execute()) as DynamicRecord[]),
          );
        }
        return rows;
      };

      // A page is `limit` rows the caller may SEE. Entity access judges rows in
      // code after the query, so reading one batch and filtering it left pages
      // short — and a page it emptied carried no cursor, ending the walk
      // although later rows were visible. So batches are read until the page is
      // full or the rows run out, and the cursor is the last row SERVED: one
      // the caller may see, so the cursor does not hand out the id and sort
      // value of a row entity access withheld.
      // At most LIST_REFILL_ROUNDS batches (ADR 0021): a caller who sees few
      // rows of a large table read it all in one request. Stopped there with
      // the page short, the page is what was found and the cursor the last row
      // READ — maybe one the caller may not see, which the seal keeps unread.
      const seen: DynamicRecord[] = [];
      let from = decoded === 'start' ? null : decoded;
      let more = true;
      let rounds = 0;
      while (more && seen.length < query.limit && rounds < LIST_REFILL_ROUNDS) {
        rounds++;
        const batch = await bounded(() => after(from, query.limit + 1));
        if (batch === TOO_COSTLY) return tooCostly();
        more = batch.length > query.limit;
        const read = more ? batch.slice(0, query.limit) : batch;
        seen.push(...(await scope.keep(read)));
        if (read.length > 0) from = await positionOf(read[read.length - 1]!);
      }
      const short = more && seen.length < query.limit;
      const hasMore = more || seen.length > query.limit;
      const records = seen.slice(0, query.limit);
      result = { records, total: hasMore ? -1 : records.length };
      keyset = true;
      if (short) resumeAt = from;
      else if (hasMore) resumeAfter = records[records.length - 1]!;
    } else {
      // Malformed cursor — fall back to offset
      const offset = (query.page - 1) * query.limit;
      const page = await bounded(() =>
        tracedQuery(`${tableName}.list`, () =>
          dynamicSelect(effectiveDb, tableName, {
            sort: { field: sortField, direction: query.order },
            limit: query.limit,
            offset,
            fts: search,
            hasTrgm: !!collectionDef.has_trgm,
            ftsColumns,
            tenantScopeId,
            applyAlters,
          }),
        ),
      );
      if (page === TOO_COSTLY) return tooCostly();
      result = page;
    }
  } else {
    // Standard OFFSET-based pagination (backwards-compatible)
    const offset = (query.page - 1) * query.limit;
    // FTS + filters run in a single query via dynamicSelect (fts param adds
    // search_vector @@ websearch_to_tsquery() alongside any other WHERE conditions)
    const page = await bounded(() =>
      dynamicSelect(effectiveDb, tableName, {
        sort: { field: sortField, direction: query.order },
        limit: query.limit,
        offset,
        fts: search,
        hasTrgm: !!collectionDef.has_trgm,
        ftsColumns,
        countMode: query.count,
        exactSort: timestamp,
        tenantScopeId,
        applyAlters,
      }),
    );
    if (page === TOO_COSTLY) return tooCostly();
    result = page;
  }

  // Per-record entity access, the same check `GET /:id` has always run.
  //
  // Reading one record was gated; listing the collection was not. So a viewer
  // denied a record by an extension's rule got 404 on the direct read and the
  // record itself in the list — the check protected the narrow door and left the
  // wide one open. An extension registering an ownership rule ("agents see only
  // their own tickets") had it enforced on exactly one of the two ways to read.
  //
  // It happens here rather than in SQL because a check is a JS callback over the
  // whole record, so there is no WHERE to push it into. That has a consequence
  // worth stating rather than hiding: `total` below counts rows BEFORE this
  // filter, so a caller can still infer how many records exist that they may not
  // see. A count is not the rows, and counting through the callback is a query
  // per row.
  //
  // The keyset branch ran it per batch. An offset page is the rows at its
  // offset, so it is not refilled; its cursor is its last row the caller may
  // see, and when there is none on page 1, the start — the cursor walk then
  // reads past the hidden rows. It used to come from nowhere, so the walk ended.
  if (!keyset) {
    const read = result.records.length;
    result.records = await scope.keep(result.records);
    const more =
      result.total === -1 ||
      (result.total >= 0 && (query.page - 1) * query.limit + read < result.total);
    if (more && !near) resumeAfter = result.records.at(-1) ?? (query.page === 1 ? 'start' : null);
  }

  const whole = await Promise.all(
    result.records.map((r) => serializeRecord(r, collectionDef, scope.columns)),
  );

  // The links of an m2m field nobody asked for are not read.
  const linkDef = {
    ...collectionDef,
    fields: normalizeFields(collectionDef).filter((f) => projection.wants(f.name)),
  };
  await attachLinks(effectiveDb, whole, linkDef, scope.columns);

  // ── Expand m2o / m2m relations on demand (?expand=customer_id,tags) ──
  const expandPlan = await resolveExpand(
    effectiveDb,
    collectionDef,
    c.req.query('expand'),
    user,
    c.get('authType'),
  );
  await applyExpand(
    effectiveDb,
    whole,
    expandPlan,
    await resolveUserRole(user),
    user,
    c.get('authType'),
  );

  // A row's distance stays whatever `fields` names: it is why the row is there.
  const serialized = whole.map((row) => {
    const out = projection.apply(row);
    if (!near) return out;
    const placed = { ...out, [DISTANCE_KEY]: row[DISTANCE_KEY] ?? null };
    return near.blend ? { ...placed, [SCORE_KEY]: row[SCORE_KEY] } : placed;
  });

  // ── ETag + Cache-Control ───────────────────────────────────────
  const etag = `"${computeEtag(serialized)}"`;
  c.header('ETag', etag);
  c.header('Cache-Control', 'private, max-age=0, must-revalidate');
  c.header('Vary', 'Cookie, X-API-Key, Authorization');

  const ifNoneMatch = c.req.header('If-None-Match');
  if (ifNoneMatch && ifNoneMatch === etag) {
    return c.body(null, 304);
  }

  // ── Build next_cursor ─────────────────────────────────────────
  // From the stored row, not the serialized one: the keyset compares what the
  // column holds. A NULL sort value stays null — it used to become `created_at`,
  // compared with the sort column (a 400 on an integer one).
  const next_cursor = !cursorable
    ? null
    : resumeAt
      ? sealCursor(resumeAt, binding)
      : resumeAfter === 'start'
        ? START_CURSOR
        : resumeAfter
          ? sealCursor(await positionOf(resumeAfter), binding)
          : null;

  // Response shape matches the rest of the list endpoints (time-travel, virtual)
  // and the contract consumed by Studio + SDK: { records, pagination, next_cursor? }.
  // A prior refactor renamed these to { data, total, page, limit, pages } which
  // silently broke every client — the studio data tab was stuck on its spinner
  // because `dataRes.records` was undefined and rendering threw on records.length.
  const listResponse = {
    records: serialized,
    pagination: {
      total: result.total >= 0 ? result.total : undefined,
      page: query.page,
      limit: query.limit,
      pages: result.total >= 0 ? Math.ceil(result.total / query.limit) : undefined,
    },
    next_cursor,
  };

  // Cache the response (fire-and-forget, non-blocking). A cache write
  // failure is recoverable — the next request just goes back to the DB
  // — but a chronic failure indicates Valkey trouble worth surfacing.
  // Not one that asks about a related record: a write to that collection changes
  // which rows match, and drops only its own entries (ADR 0085 d10).
  if (qcKey && !filter.related) {
    setQueryCache(qcKey, listResponse, user.id).catch((err) => {
      console.warn(`[data] setQueryCache failed for ${collection}:`, (err as Error).message);
    });
  }

  return c.json(listResponse);
}
