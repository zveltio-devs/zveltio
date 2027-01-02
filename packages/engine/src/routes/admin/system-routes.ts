import { isProduction } from '../../lib/operational-modes.js';
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { sql, type ExpressionBuilder } from 'kysely';
import { type Database, getDb } from '../../db/index.js';
import type { DbSchema } from '../../db/schema.js';
import { toJsonb } from '../../lib/jsonb.js';
import {
  checkPermission,
  getEnforcer,
  revalidatePrincipalsEverywhere,
} from '../../lib/tenancy/index.js';
import { clientIpForAudit, csvCell } from '../../lib/security/index.js';
import { apiKeyUsable, escapeLike, memberKeyScopeRefusal } from '../../lib/data/index.js';
import { currentApiKeyHashVersion, generateApiKey, hashApiKey } from '../../lib/security/index.js';
import { invalidateColumnPermCache } from '../../lib/tenancy/index.js';
import { fieldTypeRegistry } from '../../lib/data/index.js';
import { DDLManager, enqueueDDLJob, readableRevisions } from '../../lib/data/index.js';
import { getCache } from '../../lib/runtime/index.js';
import { reqDb, tenantId } from '../../lib/route-db.js';
import { acceptedId, ADVISOR_ACCEPTED_KEY, ADVISOR_CHECKS, advise } from '../../lib/advisor.js';
import { auditLog, verifyAuditChains, withWholeTrail } from '../../lib/audit.js';
import { exportSchema, SCHEMA_FORMAT } from '../../lib/schema-artifact/export.js';
import { SchemaFileError } from '../../lib/schema-artifact/plan.js';
import {
  checkSchemaApply,
  planInstanceSchema,
  SchemaApplyRefused,
} from '../../lib/schema-artifact/apply.js';
import type { RequestUser } from '../data.js';
import { invalidateRateLimitCache } from '../../middleware/rate-limit.js';
import { tuning } from '../../lib/tuning.js';
import { paging } from '../../lib/utils.js';
import { sqlState } from '../../db/bun-sql-quirks.js';

/**
 * Admin system + monitoring routes (status, migrate, schema, onboarding,
 * explain, audit-log, stats, logs, slow-queries, field-types, types, api-keys,
 * revisions). Extracted from admin.ts (H-07 split); registered
 * onto the admin app by adminRoutes(). Route paths are byte-identical.
 */
export function registerSystemRoutes(app: Hono, db: Database): void {
  // ── System Status ─────────────────────────────────────────────

  // GET /status — Full system status
  app.get('/status', async (c) => {
    const cache = getCache();
    const [dbStatus, pgVersion, tableCount, cacheStatus] = await Promise.all([
      sql`SELECT 1`
        .execute(db)
        .then(() => 'connected')
        // fabricated-ok: a failed ping IS a disconnected database. The value states what happened.
        .catch(() => 'disconnected'),
      sql<{ version: string }>`SELECT version()`
        .execute(db)
        .then((r) => r.rows[0]?.version)
        // fabricated-ok: 'unknown' is what an unreadable server version is. It claims nothing.
        .catch(() => 'unknown'),
      sql<{ count: string }>`
        SELECT COUNT(*) as count FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      `
        .execute(db)
        .then((r) => r.rows[0]?.count ?? '0')
        // `null`, not '0' and not 'unknown'. Zero is a statement about the database;
        // this is a statement about the read. 'unknown' was the first attempt and it
        // went wrong for a reason worth writing down: the value is consumed as
        // `parseInt(tableCount)`, `parseInt('unknown')` is NaN, and `JSON.stringify`
        // renders NaN as `null` — so the field arrived as null anyway, by accident,
        // through a path nobody chose.
        // fabricated-ok: null is "the count could not be read", and the response keeps it apart from a count.
        .catch(() => null),
      cache
        ? cache
            .ping()
            .then(() => 'connected')
            .catch(() => 'disconnected')
        : Promise.resolve('not_configured'),
    ]);

    // `status` was the literal 'ok', always — this endpoint reported a healthy
    // system while saying three lines down that the database was disconnected. A
    // status field that cannot say anything else is not a status field, and it is
    // the one an uptime check reads.
    const degraded = dbStatus !== 'connected' || cacheStatus === 'disconnected';

    return c.json({
      status: degraded ? 'degraded' : 'ok',
      database: {
        status: dbStatus,
        version: pgVersion,
        // Null when the count could not be taken, so it is not confused with a
        // database that genuinely has no tables.
        tables: tableCount === null ? null : Number.parseInt(tableCount, 10),
      },
      cache: { status: cacheStatus },
      uptime: process.uptime(),
      memory: process.memoryUsage(),
    });
  });

  // ── API Keys ──────────────────────────────────────────────────

  // GET /api-keys — List API keys
  app.get('/api-keys', async (c) => {
    const { page = '1', limit = '50' } = c.req.query();
    const { limit: parsedLimit, offset } = paging(page, limit, 50, 200);
    const keys = await db
      .selectFrom('zv_api_keys')
      .select([
        'id',
        'name',
        'key_prefix',
        'scopes',
        'rate_limit',
        'expires_at',
        'last_used_at',
        'created_at',
      ])
      // The door's rule, not the stored flag — see `GET /api/api-keys`.
      .select((eb) => apiKeyUsable(eb).as('is_active'))
      .where('tenant_id', '=', tenantId(c))
      .orderBy('created_at', 'desc')
      .limit(parsedLimit)
      .offset(offset)
      .execute();
    return c.json({ api_keys: keys });
  });

  // POST /api-keys — Create API key
  app.post(
    '/api-keys',
    zValidator(
      'json',
      z.object({
        name: z.string().min(1),
        scopes: z
          .array(
            z.object({
              collection: z.string(),
              actions: z.array(z.string()),
            }),
          )
          .default([]),
        // The key's own limit, requests per hour; null = none. Counted next to
        // the tier's and god's `apikey:<id>` override, so it only tightens.
        rate_limit: z.number().int().min(1).max(1_000_000).nullable().default(null),
        expires_at: z.string().optional(),
      }),
    ),
    async (c) => {
      const user = c.get('user') as RequestUser;
      const { name, scopes, rate_limit, expires_at } = c.req.valid('json');

      // Generate key
      const rawKey = generateApiKey();
      const prefix = rawKey.substring(0, 12);

      // Security: HMAC-SHA256 with the auth secret as a salt.
      // SHA-256 without a secret is vulnerable to rainbow table attacks because
      // API keys follow a predictable format (zvk_ prefix + 32 hex chars).
      // `hashApiKey`, not a copy of it. Both routes that MINT a key had this
      // fourteen-line HMAC written out by hand, while `validateApiKey()` — the
      // only code that ever checks one — calls the helper. They agree today by
      // coincidence, and the helper's own docstring says what that costs: change
      // the hash there and every key minted here becomes unverifiable, silently.
      const keyHash = await hashApiKey(rawKey);

      const apiKey = await db
        .insertInto('zv_api_keys')
        .values({
          name,
          key_hash: keyHash,
          key_hash_version: currentApiKeyHashVersion(),
          key_prefix: prefix,
          // See lib/jsonb.ts — the second writer of this column, and it had
          // the same defect.
          scopes: toJsonb(scopes),
          rate_limit,
          expires_at: expires_at ? new Date(expires_at) : null,
          created_by: user.id,
          is_active: true,
          request_count: 0,
          tenant_id: tenantId(c),
        })
        .returningAll()
        .executeTakeFirst();

      await auditLog(db, {
        type: 'api_key.created',
        userId: user.id,
        resourceId: apiKey?.id,
        resourceType: 'api_key',
        metadata: { name, scopes },
      });

      // Return the raw key only once
      return c.json({ ...apiKey, key: rawKey });
    },
  );

  // DELETE /api-keys/:id — Revoke API key
  app.delete('/api-keys/:id', async (c) => {
    const keyId = c.req.param('id');
    // What the UPDATE matched decides the answer — see the twin of this handler
    // in `routes/admin.ts`, which had the identical shape. Both said
    // `{ success: true }` for an id that does not exist or belongs to another
    // firm, while the key stayed live. On a revocation that is the dangerous
    // direction: an administrator who believes a leaked credential is dead stops
    // looking for it.
    const revoked = await db
      .updateTable('zv_api_keys')
      .set({ is_active: false })
      .where('id', '=', keyId)
      .where('tenant_id', '=', tenantId(c))
      .executeTakeFirst();

    if (!revoked.numUpdatedRows) {
      return c.json({ error: 'API key not found' }, 404);
    }
    // Sockets the key opened stay open until swept — see `stillAuthenticated`.
    revalidatePrincipalsEverywhere();

    const user = c.get('user') as RequestUser;
    await auditLog(db, {
      type: 'api_key.revoked',
      userId: user?.id,
      resourceId: keyId,
      resourceType: 'api_key',
    });
    return c.json({ success: true });
  });

  // PATCH /api-keys/:id — Update API key (name, scopes, rate limit, etc.)
  app.patch(
    '/api-keys/:id',
    zValidator(
      'json',
      z
        .object({
          name: z.string().optional(),
          scopes: z
            .array(z.object({ collection: z.string(), actions: z.array(z.string()) }))
            .optional(),
          organization: z.string().nullable().optional(),
          description: z.string().nullable().optional(),
          rate_limit: z.number().int().min(1).max(1_000_000).nullable().optional(),
        })
        // `permissions_mode`, `casbin_subject` and `allowed_ips` were accepted and
        // stored, but no auth path reads them: the write answered success and
        // changed nothing (`allowed_ips`: dropped, not enforced — ADR 0058 d5).
        // Strict, so any field the engine does not apply is a 400, not a no-op.
        .strict(),
    ),
    async (c) => {
      const id = c.req.param('id');
      const data = c.req.valid('json');
      // `scopes` is JSONB: a raw array reaches the driver as a Postgres array
      // literal and was stored as the string `{"[object Object]"}`, which the
      // auth path reads as unparseable — every patched key became deny-all.
      const { scopes, ...rest } = data;
      // Nothing to set is the caller's mistake: an empty SET reached SQL and answered 500.
      if (Object.keys(data).length === 0) {
        return c.json({ error: 'No fields to update' }, 400);
      }
      // A member's key stays one an administrator could not widen past what its
      // issuance allows (`memberKeyScopeRefusal`); an admin wanting `*` mints
      // an admin key.
      const refused = scopes && memberKeyScopeRefusal(scopes);
      if (refused || data.rate_limit !== undefined) {
        const key = await db
          .selectFrom('zv_api_keys')
          .select('member_issued')
          .where('id', '=', id)
          .where('tenant_id', '=', tenantId(c))
          .executeTakeFirst();
        if (key?.member_issued && refused) return c.json({ error: refused }, 400);
        // A member's key spends its member's bucket, so `keyOwnLimitRefusal`
        // never reads its own `rate_limit` (ADR 0010 amendment 4): refused, not
        // stored as a limit that looks applied.
        if (key?.member_issued && data.rate_limit !== undefined) {
          return c.json(
            {
              error: "A member's key spends its member's rate limit; it takes no per-key limit",
              code: 'member_api_key_rate_limit',
            },
            409,
          );
        }
      }
      await db
        .updateTable('zv_api_keys')
        .set(scopes === undefined ? rest : { ...rest, scopes: toJsonb(scopes) })
        .where('id', '=', id)
        .where('tenant_id', '=', tenantId(c))
        .execute();
      // Open sockets hold the key's scopes from their upgrade; re-read them. A
      // permission change: nothing is delivered by the old scopes meanwhile.
      if (data.scopes !== undefined) revalidatePrincipalsEverywhere(false, 'all');
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const user = c.get('user' as never) as any;
      await auditLog(db, {
        type: 'api_key.created',
        userId: user?.id,
        resourceId: id,
        resourceType: 'api_key',
        metadata: { action: 'updated', fields: Object.keys(data) },
      });
      return c.json({ success: true });
    },
  );

  // GET /api-keys/:id/access-log — Access log for a specific API key
  app.get('/api-keys/:id/access-log', async (c) => {
    // Transitive isolation: the access-log row has no tenant_id of its own (it is
    // written by the auth guard before tenant resolution), so require the parent
    // key to belong to the request tenant instead.
    const logs = await sql`
      SELECT * FROM zv_api_key_access_log
      WHERE api_key_id = ${c.req.param('id')}
        AND api_key_id IN (SELECT id FROM zv_api_keys WHERE tenant_id = ${tenantId(c)})
      ORDER BY created_at DESC LIMIT 100
    `.execute(db);
    return c.json({ logs: logs.rows });
  });

  // ── Audit / Revisions ────────────────────────────────────────

  // GET /revisions — Audit trail
  app.get('/revisions', async (c) => {
    const { collection, record_id, user_id, limit = '50', page = '1' } = c.req.query();
    // I3: cap limit to prevent DoS / OOM
    const { limit: parsedLimit, offset } = paging(page, limit, 50, 500);

    // The record's read gate, as on `/api/revisions`: an instance admin reads
    // the history of the records they may read — collection `read`, row rules,
    // column permissions — and a god, who may read every one, reads all of it.
    // It used to be every revision of the tenant for anyone past the admin
    // guard, a root-tenant `admin` without read on the collection included.
    // The user's email is joined in for the same reason as on `/audit`.
    const { rows } = await readableRevisions(db, reqDb(c, db), c.get('user'), {
      collection,
      record_id,
      user_id,
      limit: parsedLimit,
      offset,
    });
    return c.json({ revisions: rows });
  });

  // ── Field Types ───────────────────────────────────────────────

  // GET /field-types — All registered field types (including from extensions)
  app.get('/field-types', (c) => {
    return c.json({ field_types: fieldTypeRegistry.getAll() });
  });

  // ── TypeScript Types ─────────────────────────────────────────

  // GET /types/:collection — Generate TypeScript types for a collection
  app.get('/types/:collection', async (c) => {
    const collection = await DDLManager.getCollection(db, c.req.param('collection'));
    if (!collection) return c.json({ error: 'Collection not found' }, 404);

    // getCollection has already parsed `fields`; parsing it again threw (500).
    const tsTypes = fieldTypeRegistry.generateTypeScript(collection.name, collection.fields);

    c.header('Content-Type', 'text/plain');
    return c.body(tsTypes);
  });

  // GET /types — TypeScript types for all collections
  app.get('/types', async (c) => {
    const collections = await DDLManager.getCollections(db);
    const types = collections
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      .map((col: any) => {
        const fields = typeof col.fields === 'string' ? JSON.parse(col.fields) : col.fields;
        return fieldTypeRegistry.generateTypeScript(col.name, fields);
      })
      .join('\n\n');

    c.header('Content-Type', 'text/plain');
    return c.body(`// Auto-generated by Zveltio\n// Do not edit manually\n\n${types}`);
  });

  // GET /schema/export — the schema as files for `zveltio schema pull`
  // (docs/engine/rfc-schema-as-code.md). Instance admins only, like the rest
  // of /api/admin: the artifact describes every tenant's collections.
  app.get('/schema/export', async (c) => {
    return c.json({ format: SCHEMA_FORMAT, files: await exportSchema(db) });
  });

  // POST /schema/plan — what `apply` would change to make this instance match
  // the files in the body, for `zveltio schema diff`. Read-only. The engine
  // computes the plan so the CLI and Studio cannot disagree on it (RFC §6).
  app.post('/schema/plan', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { files?: unknown } | null;
    try {
      const steps = await planInstanceSchema(db, body?.files as Record<string, unknown>);
      return c.json({ format: SCHEMA_FORMAT, steps });
    } catch (err) {
      if (err instanceof SchemaFileError) return c.json({ error: err.message }, 400);
      throw err;
    }
  });

  // POST /schema/apply — make this instance match the files in the body, for
  // `zveltio schema apply`. The plan is checked here: a file that does not
  // validate is a 400, and a plan with a step apply cannot run yet is a 409; in
  // both cases nothing was changed. An empty plan answers 200 with no steps.
  // Otherwise the apply is a job (DR-36): 202 with the planned `steps` and a
  // `job_id` to poll at GET /api/collections/jobs/:jobId, whose `result` holds
  // the steps it ran.
  app.post('/schema/apply', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      files?: unknown;
      allowDestructive?: unknown;
    } | null;
    const user = c.get('user' as never) as { id?: string } | undefined;
    const files = body?.files as Record<string, unknown>;
    const allowDestructive = body?.allowDestructive === true;
    try {
      const steps = await checkSchemaApply(db, files, { allowDestructive });
      if (!steps.length) return c.json({ format: SCHEMA_FORMAT, steps });
      const jobId = await enqueueDDLJob(db, 'apply_schema', {
        files,
        userId: user?.id,
        allowDestructive,
      });
      return c.json({ format: SCHEMA_FORMAT, steps, job_id: jobId }, 202);
    } catch (err) {
      if (err instanceof SchemaFileError) return c.json({ error: err.message }, 400);
      if (err instanceof SchemaApplyRefused) {
        return c.json({ error: err.message, steps: err.steps }, 409);
      }
      throw err;
    }
  });

  // ── Schema / Migrations ───────────────────────────────────────

  // POST /migrate — run pending migrations (admin only)
  app.post('/migrate', async (c) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = c.get('user' as never) as any;
    try {
      const { runMigrations, getLastAppliedMigration } = await import(
        '../../db/migrations/index.js'
      );
      const before = await getLastAppliedMigration(db);
      // Counted, not `after - before`: a migration numbered below the head
      // (merged after a higher one) is applied without moving the head.
      const applied = await runMigrations(db);
      const after = await getLastAppliedMigration(db);

      await auditLog(db, {
        type: 'settings.changed',
        tenantId: null,
        userId: user?.id,
        resourceType: 'migration',
        metadata: { applied: applied.length, files: applied, from: before, to: after },
        ip: clientIpForAudit(c) ?? undefined,
      });

      return c.json({
        success: true,
        applied: applied.length,
        schema_version: after,
      });
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    } catch (err: any) {
      return c.json({ error: err.message }, 500);
    }
  });

  // GET /schema — schema status and migration history
  app.get('/schema', async (c) => {
    const { getAppliedMigrations, migrationState } = await import('../../db/migrations/index.js');
    const { getVersionInfo, MAX_SCHEMA_VERSION } = await import('../../version.js');

    const [migrations, state] = await Promise.all([getAppliedMigrations(db), migrationState(db)]);

    return c.json({
      ...getVersionInfo(state),
      migrations,
      max_schema_version: MAX_SCHEMA_VERSION,
    });
  });

  // ── Onboarding ────────────────────────────────────────────────

  // GET /onboarding/status
  app.get('/onboarding/status', async (c) => {
    const [users, collections, branding] = await Promise.all([
      db
        .selectFrom('user')
        .select((eb) => eb.fn.count('id').as('count'))
        .executeTakeFirst(),
      DDLManager.getCollections(db),
      db.selectFrom('zv_settings').selectAll().where('key', '=', 'branding').executeTakeFirst(),
    ]);

    const userCount = Number(users?.count ?? 0);
    const brandingVal = branding
      ? typeof branding.value === 'string'
        ? JSON.parse(branding.value)
        : branding.value
      : {};

    return c.json({
      completed: userCount > 0 && collections.length > 0,
      steps: {
        branding_configured: !!brandingVal?.company_name && brandingVal.company_name !== 'Zveltio',
        first_collection_created: collections.length > 0,
        users_created: userCount > 1,
      },
    });
  });

  // ── EXPLAIN ANALYZE (dev/staging only) ───────────────────────

  // POST /explain — EXPLAIN ANALYZE a Kysely query (admin only, dev/staging only)
  app.post('/explain', async (c) => {
    if (isProduction()) {
      return c.json({ error: 'EXPLAIN endpoint is disabled in production' }, 403);
    }

    const body = await c.req.json().catch(() => null);
    if (!body?.collection) {
      return c.json({ error: 'collection is required' }, 400);
    }

    const { collection, sort = 'created_at', order = 'desc', limit = 20 } = body;

    // Validate collection name (alphanumeric + underscore only)
    if (typeof collection !== 'string' || !/^[a-zA-Z0-9_]+$/.test(collection)) {
      return c.json({ error: 'Invalid collection name' }, 400);
    }

    // Build a safe table name
    const tableName = collection.startsWith('zvd_') ? collection : `zvd_${collection}`;

    // Validate sort field
    if (typeof sort !== 'string' || !/^[a-zA-Z0-9_]+$/.test(sort)) {
      return c.json({ error: 'Invalid sort field' }, 400);
    }

    const safeOrder = order === 'asc' ? 'ASC' : 'DESC';
    const safeLimit = Math.min(Math.max(parseInt(String(limit)) || 20, 1), 500);

    try {
      const { sql: sqlHelper } = await import('kysely');
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const result = await sqlHelper<any>`
        EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
        SELECT * FROM ${sqlHelper.table(tableName)}
        ORDER BY ${sqlHelper.ref(sort)} ${sqlHelper.raw(safeOrder)}
        LIMIT ${safeLimit}
      `.execute(db);

      return c.json({ plan: result.rows[0] });
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    } catch (err: any) {
      // A collection or sort column that does not exist is the caller's input, not a fault.
      const state = sqlState(err);
      if (state === '42P01') return c.json({ error: `Unknown collection: ${collection}` }, 400);
      if (state === '42703') return c.json({ error: `Unknown sort field: ${sort}` }, 400);
      return c.json({ error: err.message }, 500);
    }
  });

  // ── Audit Log ─────────────────────────────────────────────────

  // Date-range parsing for the audit log (TECHNICAL-GAPS 2.2) — "who accessed
  // what between X and Y" is where every access-log review starts. A bare date
  // in `to` covers the whole day, which is what a reviewer means by "to Mar 31".
  const parseFrom = (v?: string): Date | null => {
    if (!v) return null;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  };
  const parseTo = (v?: string): Date | null => {
    if (!v) return null;
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return null;
    if (!v.includes('T')) d.setUTCHours(23, 59, 59, 999);
    return d;
  };

  // GET /audit — security/admin events from zv_audit_log.
  // Filters: user_id, event_type, from, to (ISO date or datetime).
  app.get('/audit', async (c) => {
    const { limit = '50', page = '1', user_id, event_type, from, to, reads } = c.req.query();
    const { limit: parsedLimit, offset } = paging(page, limit, 50, 500);

    // The email is joined here rather than left to the caller. Every consumer was
    // rendering `user_id.slice(0, 8) + '…'`, which tells a reader nothing about
    // who did the thing, and a request per row is worse than a left join on an
    // admin-only route.
    // LEFT, not INNER: a deleted user must not delete their audit trail.
    // Every firm's rows, a purged firm's and the instance's (NULL tenant): this
    // path opens no request transaction (TXN_SKIP_PREFIXES), and the pool alone
    // would show a plain-role install the default firm's only.
    const entries = await withWholeTrail(db, (trx) => {
      let query = trx
        .selectFrom('zv_audit_log')
        .leftJoin('user', 'user.id', 'zv_audit_log.user_id')
        .selectAll('zv_audit_log')
        .select('user.email as user_email')
        .orderBy('zv_audit_log.created_at', 'desc')
        .limit(parsedLimit)
        .offset(offset);

      // Qualified, now that the query has two tables — `created_at` alone is
      // ambiguous once `user` is joined.
      if (user_id) query = query.where('zv_audit_log.user_id', '=', user_id);
      if (event_type) query = query.where('zv_audit_log.event_type', '=', event_type);
      // `reads=0` leaves out what an owner only looked at. Every request of theirs
      // is kept (middleware/god-audit.ts), five or more for each page of Studio,
      // and a changed setting was not to be found between them.
      if (reads === '0') {
        query = query.where((eb) =>
          eb.not(
            eb.and([
              eb('zv_audit_log.event_type', '=', 'god_action'),
              eb(eb.fn.coalesce('zv_audit_log.resource_type', eb.val('')), 'in', ['GET', 'HEAD']),
            ]),
          ),
        );
      }
      const fromD = parseFrom(from);
      if (fromD) query = query.where('zv_audit_log.created_at', '>=', fromD);
      const toD = parseTo(to);
      if (toD) query = query.where('zv_audit_log.created_at', '<=', toD);
      return query.execute();
    });
    return c.json({ audit: entries });
  });

  // GET /audit/export — the same filtered range as CSV (TECHNICAL-GAPS 2.2).
  // Compliance reviews need the whole range in a spreadsheet, not 500-row JSON
  // pages. Capped so one request can't try to serialise an unbounded table.
  const AUDIT_EXPORT_MAX = 50_000;
  app.get('/audit/export', async (c) => {
    const { user_id, event_type, from, to } = c.req.query();

    // The same reach as GET /audit.
    const rows = await withWholeTrail(db, (trx) => {
      let query = trx
        .selectFrom('zv_audit_log')
        .selectAll()
        .orderBy('created_at', 'desc')
        .limit(AUDIT_EXPORT_MAX);
      if (user_id) query = query.where('user_id', '=', user_id);
      if (event_type) query = query.where('event_type', '=', event_type);
      const fromD = parseFrom(from);
      if (fromD) query = query.where('created_at', '>=', fromD);
      const toD = parseTo(to);
      if (toD) query = query.where('created_at', '<=', toD);
      return query.execute();
    });

    // csvCell also neutralises leading =,+,-,@ so an audit row someone planted
    // (a crafted user-agent or resource id) does not execute in the reviewer's
    // spreadsheet. An audit export is read by exactly the person you would most
    // want to attack.
    const esc = csvCell;
    const header = 'created_at,event_type,user_id,resource_type,resource_id,ip,metadata';
    const body = rows
      .map((r) =>
        [r.created_at, r.event_type, r.user_id, r.resource_type, r.resource_id, r.ip, r.metadata]
          .map(esc)
          .join(','),
      )
      .join('\n');

    // Reading the trail in bulk is itself an event on the trail.
    //
    // This route hands out up to 50 000 audit rows — every login failure, every
    // permission change, every god action on the instance, with the acting user
    // and address on each. It is the widest single read of the security record
    // there is, and it was the one privileged action leaving no mark of its own.
    // A reviewer asking "who has taken a copy of this" had nothing to look at.
    //
    // `export.executed` already existed in the event union and had no writer
    // anywhere — engine or extensions — so anyone filtering for it concluded no
    // export had ever happened. This is the writer it was declared for.
    //
    // The filters are recorded, not the rows: what was asked for is the useful
    // fact, and copying the export into the table it exports would double it on
    // every run.
    const exporter = c.get('user') as RequestUser | undefined;
    await auditLog(db, {
      type: 'export.executed',
      userId: exporter?.id,
      resourceType: 'audit_log',
      metadata: {
        rows: rows.length,
        truncated: rows.length >= AUDIT_EXPORT_MAX,
        filters: {
          user_id: user_id ?? null,
          event_type: event_type ?? null,
          from: from ?? null,
          to: to ?? null,
        },
      },
    });

    const stamp = new Date().toISOString().slice(0, 10);
    return c.text(`${header}\n${body}\n`, 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="audit-log-${stamp}.csv"`,
      // Signals truncation rather than silently handing back a partial review.
      'X-Zveltio-Row-Limit': String(AUDIT_EXPORT_MAX),
      'X-Zveltio-Row-Count': String(rows.length),
    });
  });

  // GET /audit/verify — every tenant's audit hash chain and the instance's
  // (ADR 0060 decision 3): ok with each head, or the first broken link of each.
  app.get('/audit/verify', async (c) => c.json(await verifyAuditChains(db)));

  // ── Dashboard Stats ────────────────────────────────────────────

  // GET /stats — aggregate stats for the dashboard
  app.get('/stats', async (c) => {
    // Three of these four counts named tables that did not exist —
    // `zv_collections`, `zv_webhooks` and `zv_tenant_quota`. Each failure
    // was swallowed by the `.catch(() => 0)` below, so the dashboard reported
    // zero collections, zero active webhooks and zero API calls on an instance
    // that had all three, and looked like an empty install rather than a broken
    // query.
    //
    // A swallowed failure is worse than a wrong number here: these run inside
    // the request's tenant transaction, and in Postgres one failed statement
    // aborts the whole transaction, so every later query on that connection —
    // the session lookup, the audit write, the request log — fails too. That is
    // how a mistyped table name in a stats panel became a false 401 and a
    // "database disconnected" banner elsewhere on the same page.
    //
    // The fallback stays, because a stat is not worth a 500. The silence does
    // not: `counted` logs what failed, so the next wrong name is visible on the
    // first request rather than after a year of plausible zeros.
    const counted = (label: string, q: Promise<{ rows: { count: string }[] }>) =>
      q
        .then((r) => parseInt(r.rows[0]?.count ?? '0'))
        .catch((err) => {
          console.error(
            `[admin/stats] ${label} count failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          return 0;
        });

    const [collectionsCount, webhooksCount, slowCount, apiCallsToday] = await Promise.all([
      counted(
        'collections',
        sql<{ count: string }>`
        SELECT COUNT(*) AS count FROM zvd_collections
      `.execute(db),
      ),
      counted(
        'webhooks',
        sql<{ count: string }>`
        SELECT COUNT(*) AS count FROM zvd_webhooks WHERE active = TRUE
      `.execute(db),
      ),
      counted(
        'slow_queries',
        sql<{ count: string }>`
        SELECT COUNT(*) AS count FROM zv_slow_queries
        WHERE created_at >= NOW() - INTERVAL '24 hours'
      `.execute(db),
      ),
      // From the request log, which records every /api/* call except auth,
      // health and metrics. When it samples successes the count is a fraction
      // of the traffic, so it is reported as unknown rather than as a number.
      tuning('request_log_sample_rate') < 1
        ? null
        : counted(
            'api_calls',
            sql<{ count: string }>`
        SELECT COUNT(*) AS count FROM zv_request_logs WHERE created_at >= CURRENT_DATE
      `.execute(db),
          ),
    ]);

    // Record counts per collection, one statement. The Studio used to send one
    // `?limit=1` request per collection and add the totals itself, so a failed
    // count became a silent 0 and no other client could ask for the number.
    // Virtual collections are left out: counting them calls their upstream.
    // `null` means the count failed, never that the instance is empty.
    // Only tables that exist: the collection list is cached, and one missing
    // table would fail the statement and, with it, the request transaction.
    const tables = (
      (await DDLManager.getCollections(db)) as {
        name: string;
        is_system?: boolean;
        virtual_config?: unknown;
      }[]
    )
      .filter((col) => !col.is_system && !col.virtual_config)
      .map((col) => ({ name: col.name, table: DDLManager.getTableName(col.name) }));
    const present = tables.length
      ? new Set(
          (
            await sql<{ relname: string }>`
              SELECT c.relname FROM pg_class c
              WHERE c.relname = ANY(${tables.map((t) => t.table)}::text[])
                AND c.relnamespace = current_schema()::regnamespace`.execute(db)
          ).rows.map((r) => r.relname),
        )
      : new Set<string>();
    const counts = tables.filter((t) => present.has(t.table));
    const records = counts.length
      ? await sql<{ name: string; count: string }>`${sql.join(
          counts.map(
            (t) =>
              sql`SELECT ${t.name}::text AS name, count(*)::text AS count FROM ${sql.table(t.table)}`,
          ),
          sql` UNION ALL `,
        )}`
          .execute(db)
          .then((r) => {
            const by_collection = Object.fromEntries(
              r.rows.map((row) => [row.name, parseInt(row.count)]),
            );
            const total = Object.values(by_collection).reduce((a, b) => a + b, 0);
            return { total, by_collection };
          })
          .catch((err) => {
            console.error(
              `[admin/stats] record count failed: ${err instanceof Error ? err.message : String(err)}`,
            );
            return null;
          })
      : { total: 0, by_collection: {} };

    return c.json({
      collections: collectionsCount,
      records,
      active_webhooks: webhooksCount,
      slow_queries_24h: slowCount,
      api_calls_today: apiCallsToday,
    });
  });

  // ── Advisor (ADR 0096) ────────────────────────────────────────

  // GET /advisor — the last examination; `?fresh=1` examines now.
  // The pool, not this request's unit: it looks at the whole instance.
  app.get('/advisor', async (c) => c.json(await advise(getDb(), c.req.query('fresh') === '1')));

  // PUT /advisor/accepted — say that one item is meant, or take that back.
  app.put(
    '/advisor/accepted',
    zValidator(
      'json',
      z.strictObject({
        check: z.enum(ADVISOR_CHECKS as [string, ...string[]]),
        item: z.string().min(1).max(500),
        accepted: z.boolean(),
      }),
    ),
    async (c) => {
      const user = c.get('user') as RequestUser;
      const { check, item, accepted } = c.req.valid('json');
      const id = acceptedId(check, item);
      const without = sql`COALESCE((SELECT jsonb_agg(v) FROM jsonb_array_elements(zv_settings.value) v WHERE v <> to_jsonb(${id}::text)), '[]')`;
      const added = accepted ? sql`jsonb_build_array(${id}::text)` : sql`'[]'::jsonb`;
      await db.transaction().execute(async (trx) => {
        await sql`
          INSERT INTO zv_settings (key, value, is_public)
          VALUES (${ADVISOR_ACCEPTED_KEY}, ${added}, false)
          ON CONFLICT (key) DO UPDATE SET value = ${without} || ${added}, updated_at = now()
        `.execute(trx);
        await auditLog(trx, {
          type: 'settings.changed',
          tenantId: null,
          userId: user.id,
          resourceId: ADVISOR_ACCEPTED_KEY,
          resourceType: 'settings',
          metadata: { check, item, accepted },
        });
      });
      return c.json(await advise(getDb(), true));
    },
  );

  // ── Request Logs ──────────────────────────────────────────────

  // GET /logs — recent request log (filterable by path, status, method)
  app.get('/logs', async (c) => {
    const { limit = '100', page = '1', path, status, method, user_id, request_id } = c.req.query();
    const { limit: parsedLimit, offset } = paging(page, limit, 100, 1000);

    // One place that decides what "matching" means, applied to the rows and to
    // the count.
    //
    // The count used to be an unfiltered `count(id)` over the whole table while
    // the list was filtered. Filter by `status=500` on an instance with forty
    // thousand logged requests and the response said `total: 40000` beside three
    // rows, so the caller paged through empty pages looking for the rest. A
    // total that does not describe the list it accompanies is worse than no
    // total: the reader has no way to tell it is wrong.
    //
    // `escapeLike` on the path, which `routes/users.ts` already does for its own
    // search. Without it a `%` or `_` typed into the box is a wildcard, so
    // searching for a literal `/api/v1/_internal` quietly matches far more than
    // it names.
    // One expression, handed to both queries. A generic "apply the filters to a
    // builder" helper needs the two builder types to be one type and they are
    // not, which is how the first version of this reached for `any` — and the
    // ratchet refused it, correctly: the value has a type, the helper just did
    // not want to name it.
    const conditions = (eb: ExpressionBuilder<DbSchema, 'zv_request_logs'>) => {
      const parts = [
        ...(path ? [eb('path', 'like', `%${escapeLike(path)}%`)] : []),
        ...(status ? [eb('status', '=', parseInt(status))] : []),
        ...(method ? [eb('method', '=', method.toUpperCase())] : []),
        ...(user_id ? [eb('user_id', '=', user_id)] : []),
        ...(request_id ? [eb('request_id', '=', request_id)] : []),
      ];
      return eb.and(parts);
    };

    const [logs, total] = await Promise.all([
      db
        .selectFrom('zv_request_logs')
        .selectAll()
        // Who, not an id nobody recognises. A deleted account leaves its id.
        .select((eb) =>
          eb
            .selectFrom('user')
            .select('user.email')
            .whereRef('user.id', '=', 'zv_request_logs.user_id')
            .as('user_email'),
        )
        .where(conditions)
        .orderBy('created_at', 'desc')
        .limit(parsedLimit)
        .offset(offset)
        .execute(),
      db
        .selectFrom('zv_request_logs')
        .select((eb) => eb.fn.count('id').as('count'))
        .where(conditions)
        .executeTakeFirst(),
    ]);

    return c.json({ logs, total: Number(total?.count ?? 0) });
  });

  // GET /logs/function-runs?request_id= — the edge functions a request ran, in this tenant.
  app.get('/logs/function-runs', async (c) => {
    const id = c.req.query('request_id');
    if (!id) return c.json({ error: 'request_id is required' }, 400);
    const runs = await reqDb(c, db)
      .selectFrom('zv_edge_function_logs as l')
      .innerJoin('zv_edge_functions as f', 'f.id', 'l.function_id')
      .select([
        'l.id',
        'f.name as function',
        'l.status',
        'l.duration_ms',
        'l.error',
        'l.created_at',
      ])
      .where('l.request_id', '=', id)
      .where('l.tenant_id', '=', tenantId(c))
      .orderBy('l.created_at')
      .limit(100)
      .execute();
    return c.json({ function_runs: runs });
  });

  // ── Slow Queries ──────────────────────────────────────────────

  // GET /slow-queries — list recent slow queries
  app.get('/slow-queries', async (c) => {
    const { limit = '50', min_ms = '200' } = c.req.query();
    const rows = await db
      .selectFrom('zv_slow_queries')
      .selectAll()
      .where('duration_ms', '>=', Number.isNaN(parseInt(min_ms, 10)) ? 200 : parseInt(min_ms, 10))
      .orderBy('created_at', 'desc')
      .limit(paging(undefined, limit, 50, 500).limit)
      .execute();
    return c.json({ slow_queries: rows });
  });
}
