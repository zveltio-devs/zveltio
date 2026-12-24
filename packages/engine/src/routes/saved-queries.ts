/**
 * Saved Queries — Query Builder + Persistence
 *
 * POST   /api/saved-queries           — save a query config
 * GET    /api/saved-queries           — list user's queries (+ shared)
 * GET    /api/saved-queries/:id       — get single saved query
 * PUT    /api/saved-queries/:id       — update query
 * DELETE /api/saved-queries/:id       — delete query
 * POST   /api/saved-queries/:id/run   — execute saved query
 * POST   /api/saved-queries/execute   — execute query config without saving
 * POST   /api/saved-queries/preview-url — generate API URL preview
 */

import { problem, toFieldErrors } from '../lib/problem.js';
import { Hono } from 'hono';
import { guardSession } from '../lib/admin-guard.js';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { sql } from 'kysely';
import type { Database } from '../db/index.js';
import { checkPermission, isTenantAdmin } from '../lib/tenancy/index.js';
import {
  type CollectionDef,
  DDLManager,
  isSortable,
  readScope,
  rowFilter,
} from '../lib/data/index.js';
import { reqDb, tenantId } from '../lib/route-db.js';
import { toJsonb } from '../lib/jsonb.js';
import { readSource } from '../db/dynamic.js';

// ── Zod schemas ───────────────────────────────────────────────────────────────

/**
 * The operators the query builder understands. One not on the list is refused
 * at the boundary: dropped or read as an equality, it was reported as a
 * successful query over the wrong rows. `toFilter` says each as the data API's.
 */
const FILTER_OPERATORS = [
  'equals',
  'not_equals',
  'contains',
  'not_contains',
  'starts_with',
  'ends_with',
  'gt',
  'lt',
  'gte',
  'lte',
  'between',
  'is_empty',
  'is_null',
  'is_not_empty',
  'is_not_null',
  'is_true',
  'is_false',
  'in',
  'not_in',
] as const;

const QueryConfigSchema = z.object({
  filters: z
    .array(
      z.object({
        field: z.string(),
        operator: z.enum(FILTER_OPERATORS),
        value: z.any().optional(),
        group: z.string().optional(),
      }),
    )
    .optional()
    .default([]),
  filter_mode: z.enum(['AND', 'OR']).optional().default('AND'),
  filter_groups: z
    .array(
      z.object({
        id: z.string(),
        mode: z.enum(['AND', 'OR']),
      }),
    )
    .optional()
    .default([]),
  columns: z.array(z.string()).optional().default([]),
  sorts: z
    .array(
      z.object({
        field: z.string(),
        direction: z.enum(['asc', 'desc']).optional().default('asc'),
      }),
    )
    .optional()
    .default([]),
  limit: z.number().min(1).max(1000).optional().default(50),
  page: z.number().min(1).optional().default(1),
});

const SaveQuerySchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(1000).optional(),
  collection: z.string().min(1),
  config: QueryConfigSchema,
  is_shared: z.boolean().optional().default(false),
});

const UpdateQuerySchema = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(1000).optional(),
  config: QueryConfigSchema.optional(),
  is_shared: z.boolean().optional(),
});

// ── Types ─────────────────────────────────────────────────────────────────────

interface QueryConfig {
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  filters: Array<{ field: string; operator: string; value?: any; group?: string }>;
  filter_mode: 'AND' | 'OR';
  filter_groups: Array<{ id: string; mode: 'AND' | 'OR' }>;
  columns: string[];
  sorts: Array<{ field: string; direction: 'asc' | 'desc' }>;
  limit: number;
  page: number;
}

// ── The config as a data API request ──────────────────────────────────────────

/** Saved-query operator → the data API's, for those that only rename. */
const API_OP: Record<string, string> = {
  equals: 'eq',
  not_equals: 'neq',
  is_empty: 'null',
  is_null: 'null',
  is_not_empty: 'not_null',
  is_not_null: 'not_null',
};

/** One condition as `{ operator: value }` of the data API's `?filter=`. */
function toOperators({ field, operator, value }: QueryConfig['filters'][number]) {
  // `undefined` leaves a JSON object, and the condition with it.
  const v = value ?? null;
  switch (operator) {
    case 'is_true':
      return { eq: true };
    case 'is_false':
      return { eq: false };
    case 'between':
      if (Array.isArray(v) && v.length === 2) return { gte: v[0] ?? null, lte: v[1] ?? null };
      throw problem(
        'bad_request',
        400,
        `Invalid filter value: "${field}" between needs [min, max]`,
      );
    case 'in':
    case 'not_in':
      if (Array.isArray(v)) return { [operator]: v };
      throw problem(
        'bad_request',
        400,
        `Invalid filter value: "${field}" ${operator} needs a list`,
      );
    default:
      return { [API_OP[operator] ?? operator]: v };
  }
}

/**
 * The config's filters as the data API's `?filter=` object. The one translation
 * both the run and the URL use, so a saved query and its URL answer the same
 * rows, by the data API's own grammar and refusals.
 */
function toFilter(config: QueryConfig): Record<string, unknown> | null {
  const filters = config.filters ?? [];
  const joined = (conds: QueryConfig['filters'], mode: string | undefined) => {
    const list = conds.map((f) => ({ [f.field]: toOperators(f) }));
    return list.length === 1 ? list : [{ [mode === 'OR' ? '_or' : '_and']: list }];
  };
  const groups = new Map<string, QueryConfig['filters']>();
  const ungrouped: QueryConfig['filters'] = [];
  for (const f of filters) {
    if (!f.group) ungrouped.push(f);
    else groups.set(f.group, [...(groups.get(f.group) ?? []), f]);
  }
  const members = [
    ...(config.filter_mode === 'OR' && ungrouped.length > 0
      ? joined(ungrouped, 'OR')
      : ungrouped.flatMap((f) => joined([f], 'AND'))),
    ...[...groups].flatMap(([id, conds]) =>
      joined(conds, config.filter_groups?.find((g) => g.id === id)?.mode),
    ),
  ];
  if (members.length === 0) return null;
  return members.length === 1 ? members[0]! : { _and: members };
}

/**
 * The data API request that answers a saved query, and what it leaves out: the
 * data API sorts by one field, so the field of every sort after the first is
 * named in `omitted`.
 */
function generateApiUrl(
  collection: string,
  config: QueryConfig,
): { url: string; omitted: string[] } {
  const params = new URLSearchParams();
  const filter = toFilter(config);
  if (filter) params.append('filter', JSON.stringify(filter));
  const [first, ...rest] = config.sorts ?? [];
  if (first) {
    params.append('sort', first.field);
    params.append('order', first.direction ?? 'asc');
  }
  params.append('limit', String(config.limit || 50));
  if (config.page && config.page > 1) params.append('page', String(config.page));
  return {
    url: `GET /api/data/${collection}?${params}`,
    omitted: rest.map((s) => s.field),
  };
}

// ── Query executor ────────────────────────────────────────────────────────────

async function executeQueryConfig(
  db: Database,
  collection: string,
  config: QueryConfig,
  user: { id: string; email?: string; role?: string; rlsBypass?: boolean },
  authType: 'session' | 'api_key' | 'anonymous',
): Promise<{
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  records: any[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}> {
  const tableName = DDLManager.getTableName(collection);
  const exists = await DDLManager.tableExists(db, collection);
  if (!exists) throw problem('not_found', 404, 'Collection not found');

  // Authorise the collection itself, the same way the /api/data path does.
  //
  // There was no such check before — only a "system table" branch that could
  // never fire: getTableName always returns `zvd_<name>`, and 'zvd_x' does not
  // startWith('zv_') (the third character is 'd', not '_'). So the guard was
  // dead code, and any authenticated user could POST a query config naming any
  // collection with an arbitrary `columns` list and read every row of it —
  // bypassing Casbin entirely.
  if (!(await checkPermission(user.id, collection, 'read'))) {
    throw problem('forbidden', 403, 'Forbidden');
  }

  // The read gate: row policies, extension alters, entity access and column
  // permissions, as `GET /api/data` applies them. This route once applied the
  // column permissions and nothing else, so a saved query listed the rows a
  // row policy, an alter or an ownership rule hides.
  //
  // The column half has its own history: this was the ONLY read path over a
  // collection table that did not apply them. Measured against a `member` with
  // can_read=false on one column: GET /api/data omitted it and
  // POST /api/saved-queries/execute returned its value. Resolved before the
  // query is built, so a hidden column can be neither returned, filtered on nor
  // sorted by.
  const scope = await readScope(db, collection, user, authType);

  const offset = (config.page - 1) * config.limit;
  // Row policies and alters in the WHERE, so the count and the page agree.
  // Through the masking view (L37 layer 3): the request role holds no SELECT on
  // a ruled column of the table.
  const source = await readSource(db, tableName);
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  let baseQuery: any = scope.query((db as any).selectFrom(source.from).modifyEnd(source.version));

  // An ALLOWLIST of the collection's own columns, not a denylist of bad ones.
  //
  // `selectAll()` here returns the whole physical row, and the row carries more
  // than the collection's fields: `search_vector` and `search_text` are
  // operational columns that `lib/data/shape.ts` strips from every `/api/data`
  // response — and `search_text` is a CONCATENATION of the record's text
  // fields, so it reproduced the value of a column the caller was forbidden to
  // read. Measured: with `can_read = false` on `salary`, this route answered
  // `"search_text":"a SECRET-1"` while GET /api/data on the same row answered
  // `"title":"a"` and nothing else. Hiding `salary` and then publishing a copy
  // of it is not hiding it.
  //
  // So the set of columns this route will touch is derived from the collection
  // definition plus the standard metadata, and anything else — internal,
  // undeclared, or newly added by a future migration — is outside it by default.
  const collectionDef = await DDLManager.getCollection(db, collection);
  const declared: string[] = Array.isArray(collectionDef?.fields)
    ? collectionDef.fields
        .map((f: { name?: string }) => f?.name)
        .filter((n: unknown): n is string => typeof n === 'string')
    : [];
  const METADATA_COLUMNS = [
    'id',
    'created_at',
    'updated_at',
    'created_by',
    'updated_by',
    'tenant_id',
  ];
  const allowed = new Set([...METADATA_COLUMNS, ...declared].filter(scope.readable));
  // A collection with no field metadata (legacy rows) would otherwise allow
  // nothing at all, which turns a leak into an outage. Fall back to the
  // metadata columns, which are the same on every collection.
  const visible = (name: string) => allowed.has(name);

  // The columns the result carries. Never the whole row: name the allowed
  // columns, so a column added to the table later is outside the result until
  // somebody decides it belongs.
  let selectFields: string[];
  if (config.columns?.length > 0) {
    const asked = config.columns.filter(visible);
    selectFields = asked.includes('id') ? asked : ['id', ...asked];
  } else {
    selectFields = [...allowed];
  }

  // A filter or a sort on a hidden column reads it just as surely as selecting
  // it: `WHERE salary > 100000` with a row count is the value, one bisection at
  // a time, and ORDER BY leaks the ordering. Refuse rather than silently drop —
  // dropping a filter widens the result set, which is the wrong direction.
  for (const f of config.filters ?? []) {
    if (!visible(f.field)) {
      throw problem('forbidden', 403, `Forbidden column: "${f.field}"`);
    }
  }
  for (const sort of config.sorts ?? []) {
    if (!visible(sort.field)) {
      throw problem('forbidden', 403, `Forbidden column: "${sort.field}"`);
    }
  }

  const def = collectionDef as CollectionDef;
  for (const { field } of config.sorts ?? []) {
    if (!isSortable(def, field)) throw problem('bad_request', 400, `Cannot sort by "${field}"`);
  }
  const filter = toFilter(config);
  if (filter) {
    const compiled = await rowFilter(db, def, scope, filter);
    if (!compiled.ok) throw problem('bad_request', 400, compiled.error);
    for (const cond of compiled.where) baseQuery = baseQuery.where(cond);
  }

  const countResult = await baseQuery
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    .select((eb: any) => eb.fn.countAll().as('count'))
    .execute();
  const total = parseInt(countResult[0]?.count || '0');

  if (config.sorts?.length > 0) {
    for (const sort of config.sorts)
      baseQuery = baseQuery.orderBy(sort.field, sort.direction || 'asc');
  } else {
    baseQuery = baseQuery.orderBy('created_at', 'desc');
  }

  // The whole row is read because an entity-access check judges the whole
  // record — an ownership rule reads `created_by` whether or not the query asked
  // for it. The result is then cut down to `selectFields`, so nothing else
  // leaves this function. `total` counts before the entity filter, as the list
  // path does.
  const rawRecords: Record<string, unknown>[] = await baseQuery
    .selectAll()
    .limit(config.limit)
    .offset(offset)
    .execute();
  const records = (await scope.keep(rawRecords)).map((r) =>
    // Belt and braces: `selectFields` names only allowed columns, and the shape
    // strips anything hidden that reaches here by another route.
    scope.shape(Object.fromEntries(selectFields.filter((f) => f in r).map((f) => [f, r[f]]))),
  );
  return {
    records,
    pagination: {
      page: config.page,
      limit: config.limit,
      total,
      totalPages: Math.ceil(total / config.limit),
    },
  };
}

// ── Route factory ─────────────────────────────────────────────────────────────

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function savedQueriesRoutes(db: Database, auth: any): Hono {
  const app = new Hono();

  app.use('*', async (c, next) => {
    const session = await guardSession(c, auth);
    if (session instanceof Response) return session;
    c.set('user', session.user);
    return next();
  });

  // POST /execute — execute without saving (before /:id routes)
  app.post(
    '/execute',
    zValidator('json', z.object({ collection: z.string(), config: QueryConfigSchema })),
    async (c) => {
      const user = c.get('user');
      const data = c.req.valid('json');

      const tdb = reqDb(c, db);
      const exists = await DDLManager.tableExists(tdb, data.collection);
      if (!exists) return c.json({ error: 'Collection not found' }, 404);

      // The "system table" branch that used to sit here was unreachable:
      // getTableName always returns `zvd_<name>`, and 'zvd_…' does not
      // startWith('zv_') — the third character is 'd', not '_'. It was removed
      // rather than repaired, because the real check is the Casbin one inside
      // executeQueryConfig, which this branch had been standing in for.

      const config: QueryConfig = {
        filters: data.config.filters,
        filter_mode: data.config.filter_mode,
        filter_groups: data.config.filter_groups,
        columns: data.config.columns,
        sorts: data.config.sorts,
        limit: data.config.limit,
        page: data.config.page,
      };

      const result = await executeQueryConfig(
        tdb,
        data.collection,
        config,
        user,
        c.get('authType') ?? 'session',
      );
      const { url, omitted } = generateApiUrl(data.collection, config);
      return c.json({
        collection: data.collection,
        api_url: url,
        api_url_omits: omitted,
        ...result,
      });
    },
  );

  // POST /preview-url
  app.post(
    '/preview-url',
    zValidator('json', z.object({ collection: z.string(), config: QueryConfigSchema })),
    async (c) => {
      const data = c.req.valid('json');
      const config: QueryConfig = {
        filters: data.config.filters,
        filter_mode: data.config.filter_mode,
        filter_groups: data.config.filter_groups,
        columns: data.config.columns,
        sorts: data.config.sorts,
        limit: data.config.limit,
        page: data.config.page,
      };
      const { url, omitted } = generateApiUrl(data.collection, config);
      return c.json({ api_url: url, api_url_omits: omitted });
    },
  );

  // POST / — save query
  app.post('/', zValidator('json', SaveQuerySchema), async (c) => {
    const user = c.get('user');
    const data = c.req.valid('json');

    try {
      const exists = await DDLManager.tableExists(reqDb(c, db), data.collection);
      if (!exists) return c.json({ error: 'Collection not found' }, 404);

      let isShared = data.is_shared;
      if (isShared) {
        const hasAdmin = await isTenantAdmin(user.id);
        if (!hasAdmin) isShared = false;
      }

      const result = await sql<{ id: string }>`
        INSERT INTO zv_saved_queries (name, description, collection, config, is_shared, created_by, tenant_id)
        VALUES (${data.name}, ${data.description || null}, ${data.collection}, ${toJsonb(data.config)}, ${isShared}, ${user.id}, ${tenantId(c)}::uuid)
        RETURNING id
      `.execute(reqDb(c, db));

      return c.json({ id: result.rows[0].id, success: true }, 201);
    } catch (err) {
      // Named: these five handlers swallowed the error and answered a generic
      // 500, so a broken statement left nothing anywhere to say which one it was.
      console.error(`[saved-queries] save failed:`, err instanceof Error ? err.message : err);
      return c.json({ error: 'Failed to save query' }, 500);
    }
  });

  // GET / — list queries
  app.get('/', async (c) => {
    const user = c.get('user');
    const collection = c.req.query('collection');

    try {
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      let query = (reqDb(c, db) as any)
        .selectFrom('zv_saved_queries')
        .select([
          'id',
          'name',
          'description',
          'collection',
          'config',
          'is_shared',
          'created_by',
          'created_at',
          'updated_at',
        ])
        // is_shared sharing is scoped to the tenant/organization (not global).
        .where('tenant_id', '=', tenantId(c))
        // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
        .where((eb: any) => eb.or([eb('created_by', '=', user.id), eb('is_shared', '=', true)]))
        .orderBy('created_at', 'desc');

      if (collection) {
        query = query.where('collection', '=', collection); // parametrizat corect
      }

      const rows = await query.execute();
      const ownedIds = new Set(
        // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
        rows.filter((r: any) => r.created_by === user.id).map((r: any) => r.id),
      );
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const queries = rows.map((q: any) => ({ ...q, is_owner: ownedIds.has(q.id) }));
      return c.json({ queries });
    } catch (err) {
      // Named: these five handlers swallowed the error and answered a generic
      // 500, so a broken statement left nothing anywhere to say which one it was.
      console.error(`[saved-queries] list failed:`, err instanceof Error ? err.message : err);
      return c.json({ error: 'Failed to fetch saved queries' }, 500);
    }
  });

  // GET /:id
  app.get('/:id', async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');

    try {
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const result = await sql<any>`
        SELECT id, name, description, collection, config, is_shared, created_by, created_at, updated_at
        FROM zv_saved_queries
        WHERE id = ${id} AND tenant_id = ${tenantId(c)}::uuid AND (created_by = ${user.id} OR is_shared = true)
      `.execute(reqDb(c, db));

      if (result.rows.length === 0) return c.json({ error: 'Query not found' }, 404);
      const q = result.rows[0];
      return c.json({ ...q, is_owner: q.created_by === user.id });
    } catch (err) {
      // Named: these five handlers swallowed the error and answered a generic
      // 500, so a broken statement left nothing anywhere to say which one it was.
      console.error(`[saved-queries] get failed:`, err instanceof Error ? err.message : err);
      return c.json({ error: 'Failed to fetch saved query' }, 500);
    }
  });

  // PUT /:id
  app.put('/:id', zValidator('json', UpdateQuerySchema), async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const data = c.req.valid('json');

    try {
      const existing = await sql<{ created_by: string }>`
        SELECT created_by FROM zv_saved_queries WHERE id = ${id} AND tenant_id = ${tenantId(c)}::uuid
      `.execute(reqDb(c, db));

      if (existing.rows.length === 0) return c.json({ error: 'Query not found' }, 404);
      if (existing.rows[0].created_by !== user.id)
        return c.json({ error: 'You can only edit your own queries' }, 403);

      if (data.is_shared) {
        const hasAdmin = await isTenantAdmin(user.id);
        if (!hasAdmin) return c.json({ error: 'Only admins can make queries shared' }, 403);
      }

      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const updates: Record<string, any> = { updated_at: new Date() };
      if (data.name !== undefined) updates.name = data.name;
      if (data.description !== undefined) updates.description = data.description;
      if (data.config !== undefined) updates.config = toJsonb(data.config);
      if (data.is_shared !== undefined) updates.is_shared = data.is_shared;

      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      await (reqDb(c, db) as any)
        .updateTable('zv_saved_queries')
        .set(updates)
        .where('id', '=', id)
        .where('tenant_id', '=', tenantId(c))
        .execute();
      return c.json({ success: true });
    } catch (err) {
      // Named: these five handlers swallowed the error and answered a generic
      // 500, so a broken statement left nothing anywhere to say which one it was.
      console.error(`[saved-queries] update failed:`, err instanceof Error ? err.message : err);
      return c.json({ error: 'Failed to update saved query' }, 500);
    }
  });

  // DELETE /:id
  app.delete('/:id', async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');

    try {
      const existing = await sql<{ created_by: string }>`
        SELECT created_by FROM zv_saved_queries WHERE id = ${id} AND tenant_id = ${tenantId(c)}::uuid
      `.execute(reqDb(c, db));

      if (existing.rows.length === 0) return c.json({ error: 'Query not found' }, 404);

      const hasAdmin = await isTenantAdmin(user.id);
      if (existing.rows[0].created_by !== user.id && !hasAdmin) {
        return c.json({ error: 'You can only delete your own queries' }, 403);
      }

      await sql`DELETE FROM zv_saved_queries WHERE id = ${id} AND tenant_id = ${tenantId(c)}::uuid`.execute(
        reqDb(c, db),
      );
      return c.json({ success: true });
    } catch (err) {
      // Named: these five handlers swallowed the error and answered a generic
      // 500, so a broken statement left nothing anywhere to say which one it was.
      console.error(`[saved-queries] delete failed:`, err instanceof Error ? err.message : err);
      return c.json({ error: 'Failed to delete saved query' }, 500);
    }
  });

  // POST /:id/run
  app.post('/:id/run', async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');

    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const result = await sql<any>`
      SELECT collection, config, is_shared, created_by
      FROM zv_saved_queries
      WHERE id = ${id} AND tenant_id = ${tenantId(c)}::uuid AND (created_by = ${user.id} OR is_shared = true)
    `.execute(reqDb(c, db));

    if (result.rows.length === 0) return c.json({ error: 'Query not found' }, 404);
    const saved = result.rows[0];

    // The override is request input and was trusted: this route has no
    // zValidator, so `{"limit": 5000000}` ran an uncapped query (measured: 200
    // OK), `{"page": -5}` reached Postgres as `OFFSET must not be negative`
    // and `{"limit": "abc"}` as `invalid input syntax for type bigint` — both
    // 500s. Every other entry point puts these through QueryConfigSchema, so
    // use the same bounds here.
    const OverrideSchema = z.object({
      page: z.number().int().min(1).optional(),
      limit: z.number().int().min(1).max(1000).optional(),
    });
    const parsed = OverrideSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid page or limit', errors: toFieldErrors(parsed.error.issues) },
        400,
      );
    }
    const override = parsed.data;
    const config: QueryConfig = {
      ...saved.config,
      page: override.page ?? saved.config.page ?? 1,
      limit: override.limit ?? saved.config.limit ?? 50,
    };

    const queryResult = await executeQueryConfig(
      reqDb(c, db),
      saved.collection,
      config,
      user,
      c.get('authType') ?? 'session',
    );
    return c.json({ collection: saved.collection, ...queryResult });
  });

  return app;
}
