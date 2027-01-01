import { requireCollections } from '../../lib/data/index.js';
import { type Context, Hono, type Next } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { checkPermission, getEnforcer, isGodUser } from '../../lib/tenancy/index.js';
import {
  deleteColumnPermission,
  putColumnPermission,
  writeColumnRules,
} from '../../lib/tenancy/index.js';
import {
  FIELD_PERMITS,
  FieldPermitError,
  fieldTypeRegistry,
  putFieldPermit,
} from '../../lib/data/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { getCache } from '../../lib/runtime/index.js';
import { auditLog } from '../../lib/audit.js';
import type { RequestUser } from '../data.js';
import { toJsonb } from '../../lib/jsonb.js';
import { sqlState } from '../../db/bun-sql-quirks.js';
import { fieldError, problem } from '../../lib/problem.js';
import {
  invalidateRateLimitCache,
  parseTenantLimitKey,
  rateLimitDefaults,
  rateLimitTiers,
  TENANT_ADMIN_LIMITS_SETTING,
  tenantAdminsMayLimit,
} from '../../middleware/rate-limit.js';

/**
 * Admin config routes (rate-limit configs, column-level permissions, SQL editor,
 * extensions health). Extracted from admin.ts (H-07 split). Route paths are
 * byte-identical.
 */
export function registerConfigRoutes(app: Hono, db: Database): void {
  // ── Rate Limit Configs ────────────────────────────────────────────────────

  // God only (owner decision 2026-10-05). An instance admin of the default
  // tenant used to manage every tenant's limits; a tenant's admin sets only its
  // own, tighter one, when god allows it (`/api/tenants/current/rate-limits`).
  const godOnly = async (c: Context, next: Next) => {
    const user = c.get('user') as RequestUser;
    if (!(await isGodUser(user.id))) return c.json({ error: 'Forbidden' }, 403);
    await next();
  };
  app.use('/rate-limits', godOnly);
  app.use('/rate-limits/*', godOnly);

  // GET /rate-limits — list all configurable tiers
  app.get('/rate-limits', async (c) => {
    const rows = await db
      .selectFrom('zv_rate_limit_configs')
      .selectAll()
      .orderBy('key_prefix')
      .execute();
    // `tiers`: what a `tenant:<tier>` key may name.
    return c.json({
      rate_limits: rows,
      tiers: rateLimitTiers(),
      tenant_admins_may_limit: await tenantAdminsMayLimit(db),
    });
  });

  // PUT /rate-limits/tenant-admins — may tenant admins set their own tenant's
  // limit? Turning it off removes every limit they set: none is left in force
  // that its tenant can no longer change.
  app.put(
    '/rate-limits/tenant-admins',
    zValidator('json', z.object({ enabled: z.boolean() })),
    async (c) => {
      const user = c.get('user') as RequestUser;
      const { enabled } = c.req.valid('json');
      await db.transaction().execute(async (trx) => {
        await trx
          .insertInto('zv_settings')
          .values({ key: TENANT_ADMIN_LIMITS_SETTING, value: toJsonb(enabled), is_public: false })
          .onConflict((oc) =>
            oc.column('key').doUpdateSet({ value: toJsonb(enabled), updated_at: new Date() }),
          )
          .execute();
        if (!enabled) {
          await trx
            .deleteFrom('zv_rate_limit_configs')
            .where('key_prefix', 'like', 'tenant-self:%')
            .execute();
        }
        await auditLog(trx, {
          type: 'settings.changed',
          tenantId: null,
          userId: user.id,
          resourceId: TENANT_ADMIN_LIMITS_SETTING,
          resourceType: 'rate_limit',
          metadata: { enabled },
        });
      });
      invalidateRateLimitCache();
      return c.json({ tenant_admins_may_limit: enabled });
    },
  );

  // PATCH /rate-limits/:keyPrefix — update a tier
  app.patch(
    '/rate-limits/:keyPrefix',
    zValidator(
      'json',
      z.object({
        window_ms: z.number().int().min(1000).max(3_600_000).optional(),
        max_requests: z.number().int().min(1).max(100_000).optional(),
        is_active: z.boolean().optional(),
        description: z.string().optional(),
      }),
    ),
    async (c) => {
      const user = c.get('user') as RequestUser;
      const { keyPrefix: rawKey } = c.req.param() as { keyPrefix: string };
      const body = c.req.valid('json');
      // Tenant ids are stored lowercase; an uppercase copy would be a row no
      // lookup ever matches.
      const isTenantKey = rawKey.startsWith('tenant:') || rawKey.startsWith('tenant-self:');
      const keyPrefix = isTenantKey ? rawKey.toLowerCase() : rawKey;

      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const updates: any = { updated_at: new Date(), updated_by: user.id };
      if (body.window_ms !== undefined) updates.window_ms = body.window_ms;
      if (body.max_requests !== undefined) updates.max_requests = body.max_requests;
      if (body.is_active !== undefined) updates.is_active = body.is_active;
      if (body.description !== undefined) updates.description = body.description;

      // Tenant limits have no seeded row — absent means off — so PATCH creates
      // one. The key is validated first: a typo would otherwise create a row no
      // limiter ever reads, and the operator would believe the limit applies.
      if (isTenantKey && !parseTenantLimitKey(keyPrefix) && !parseTenantLimitKey(keyPrefix, true)) {
        return c.json(
          {
            error: 'Invalid tenant rate limit key',
            detail: `Expected tenant:<tier>, tenant:<tier>:<tenant uuid> or tenant-self:<tier>:<tenant uuid>. Tiers: ${rateLimitTiers().join(', ')}`,
          },
          400,
        );
      }

      // One write either way: an upsert for tenant keys (which may not exist
      // yet), a plain update for the seeded tier and api-key rows.
      if (isTenantKey && (body.window_ms === undefined || body.max_requests === undefined)) {
        const exists = await db
          .selectFrom('zv_rate_limit_configs')
          .select('key_prefix')
          .where('key_prefix', '=', keyPrefix)
          .executeTakeFirst();
        if (!exists) {
          return c.json(
            { error: 'window_ms and max_requests are required to create a tenant limit' },
            400,
          );
        }
      }

      // The change and its audit row commit together: an unaudited limit
      // change is exactly what an operator reviewing an incident must not find.
      const row = await db.transaction().execute(async (trx) => {
        const written = isTenantKey
          ? await trx
              .insertInto('zv_rate_limit_configs')
              .values({ key_prefix: keyPrefix, ...updates })
              .onConflict((oc) => oc.column('key_prefix').doUpdateSet(updates))
              .returningAll()
              .executeTakeFirst()
          : await trx
              .updateTable('zv_rate_limit_configs')
              .set(updates)
              .where('key_prefix', '=', keyPrefix)
              .returningAll()
              .executeTakeFirst();
        if (!written) return undefined;
        await auditLog(trx, {
          type: 'settings.changed',
          userId: user.id,
          resourceId: keyPrefix,
          resourceType: 'rate_limit',
          metadata: body,
        });
        return written;
      });

      if (!row) return c.json({ error: 'Rate limit config not found' }, 404);
      invalidateRateLimitCache(keyPrefix);
      return c.json({ rate_limit: row });
    },
  );

  // POST /rate-limits/reset — restore all tiers to compiled defaults
  app.post('/rate-limits/reset', async (c) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = c.get('user' as never) as any;
    // The limiters' own compiled values. A second list here named six of the
    // thirteen tiers, so reset left the other seven wherever they had been set.
    const defaults = rateLimitDefaults();
    for (const d of defaults) {
      await db
        .insertInto('zv_rate_limit_configs')
        .values(d)
        .onConflict((oc) =>
          oc.column('key_prefix').doUpdateSet({
            window_ms: d.window_ms,
            max_requests: d.max_requests,
            updated_at: new Date(),
          }),
        )
        .execute();
    }
    invalidateRateLimitCache();
    await auditLog(db, {
      type: 'settings.changed',
      tenantId: null,
      userId: user?.id,
      resourceType: 'rate_limit_reset',
      metadata: { tiers: defaults.map((d) => d.key_prefix) },
    });
    return c.json({ success: true });
  });

  // ── Column-level Permissions ──────────────────────────────────

  // No `.default()` here: zod applies one inside `.partial()` too, so an edit that
  // left `can_read` or `can_write` out opened the column.
  const ColumnPermFields = z.object({
    collection_name: z.string().min(1),
    column_name: z.string().min(1),
    role: z.string().min(1),
    can_read: z.boolean(),
    can_write: z.boolean(),
  });
  const ColumnPermSchema = ColumnPermFields.extend({
    can_read: ColumnPermFields.shape.can_read.default(true),
    can_write: ColumnPermFields.shape.can_write.default(true),
  });

  // GET /column-permissions?collection=xxx
  app.get('/column-permissions', async (c) => {
    const { collection } = c.req.query();
    let query = db
      .selectFrom('zvd_column_permissions')
      .selectAll()
      .orderBy('collection_name')
      .orderBy('column_name');
    if (collection) query = query.where('collection_name', '=', collection);
    const rows = await query.execute();
    return c.json({ column_permissions: rows });
  });

  // POST /column-permissions
  app.post('/column-permissions', zValidator('json', ColumnPermSchema), async (c) => {
    const data = c.req.valid('json');
    await requireCollections(db, [data.collection_name], 'collection_name');
    const row = await putColumnPermission(db, data);
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = c.get('user' as never) as any;
    await auditLog(db, {
      type: 'permission.granted',
      tenantId: null,
      userId: user?.id,
      resourceId: row?.id,
      resourceType: 'column_permission',
      metadata: data,
    });
    return c.json({ column_permission: row }, 201);
  });

  // PUT /column-permissions/:id
  app.put('/column-permissions/:id', zValidator('json', ColumnPermFields.partial()), async (c) => {
    const data = c.req.valid('json');
    if (data.collection_name !== undefined) {
      await requireCollections(db, [data.collection_name], 'collection_name');
    }
    let row: Awaited<ReturnType<typeof putColumnPermission>>;
    try {
      row = await writeColumnRules(db, async (trx) => {
        // A rule moved to another collection leaves the old one masking and
        // sealing the column until that one is rebuilt too.
        const before = await trx
          .selectFrom('zvd_column_permissions')
          .select('collection_name')
          .where('id', '=', c.req.param('id'))
          .forUpdate()
          .executeTakeFirst();
        const after = await trx
          .updateTable('zvd_column_permissions')
          // An extension's permission changed here is the administrator's from now on (173).
          .set({ ...data, owner_extension: null, updated_at: new Date() })
          .where('id', '=', c.req.param('id'))
          .returningAll()
          .executeTakeFirst();
        return {
          result: after,
          collections: after && before ? [before.collection_name, after.collection_name] : [],
        };
      });
    } catch (e) {
      // Moved onto a (collection, column, role) another rule already holds.
      if (sqlState(e) === '23505') {
        return c.json({ error: 'A rule for this collection, column and role already exists' }, 409);
      }
      throw e;
    }
    if (!row) return c.json({ error: 'Not found' }, 404);
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = c.get('user' as never) as any;
    await auditLog(db, {
      type: 'permission.granted',
      tenantId: null,
      userId: user?.id,
      resourceId: c.req.param('id'),
      resourceType: 'column_permission',
      metadata: data,
    });
    return c.json({ column_permission: row });
  });

  // DELETE /column-permissions/:id
  app.delete('/column-permissions/:id', async (c) => {
    // No rule, no revoke: the audit trail recorded one that never happened.
    if (!(await deleteColumnPermission(db, c.req.param('id')))) {
      return c.json({ error: 'Not found' }, 404);
    }
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = c.get('user' as never) as any;
    await auditLog(db, {
      type: 'permission.revoked',
      tenantId: null,
      userId: user?.id,
      resourceId: c.req.param('id'),
      resourceType: 'column_permission',
    });
    return c.json({ success: true });
  });

  // ── Field permits (ADR 0102) ─────────────────────────────────────

  const FieldPermitSchema = z.object({
    collection_name: z.string().min(1),
    field_name: z.string().min(1),
    permit: z.enum(FIELD_PERMITS),
  });

  // GET /field-permits?collection=xxx
  app.get('/field-permits', async (c) => {
    const { collection } = c.req.query();
    let query = db
      .selectFrom('zv_field_permits')
      .selectAll()
      .orderBy('collection_name')
      .orderBy('field_name');
    if (collection) query = query.where('collection_name', '=', collection);
    return c.json({ field_permits: await query.execute() });
  });

  // POST /field-permits — one given already is answered as it stands
  app.post('/field-permits', zValidator('json', FieldPermitSchema), async (c) => {
    const data = c.req.valid('json');
    await requireCollections(db, [data.collection_name], 'collection_name');
    const row = await putFieldPermit(db, data).catch((err: unknown) => {
      if (!(err instanceof FieldPermitError)) throw err;
      throw problem('validation_failed', 422, err.message, [
        fieldError(['field_name'], err.message),
      ]);
    });
    await auditLog(db, {
      type: 'permission.granted',
      tenantId: null,
      userId: (c.get('user' as never) as RequestUser).id,
      resourceId: row.id,
      resourceType: 'field_permit',
      metadata: data,
    });
    return c.json({ field_permit: row }, 201);
  });

  // DELETE /field-permits/:id
  app.delete('/field-permits/:id', async (c) => {
    const gone = await db
      .deleteFrom('zv_field_permits')
      .where('id', '=', c.req.param('id'))
      .returning(['collection_name', 'field_name', 'permit'])
      .executeTakeFirst();
    if (!gone) return c.json({ error: 'Not found' }, 404);
    await auditLog(db, {
      type: 'permission.revoked',
      tenantId: null,
      userId: (c.get('user' as never) as RequestUser).id,
      resourceId: c.req.param('id'),
      resourceType: 'field_permit',
      metadata: gone,
    });
    return c.json({ success: true });
  });

  // The SQL editor used to have a second implementation here, which shadowed
  // the dedicated one behind a weaker gate. Both are gone: no SQL written by a
  // caller runs in the engine (ADR 0058); `/api/admin/sql` answers 410.

  // GET /extensions/health — per-extension runtime status.
  //
  // Returns every active extension in a single list. Worker
  // extensions carry isolation bookkeeping (workerGeneration, crash /
  // hang timestamps, in-flight + total request counts, integrity).
  // An extension without code (`contributes.engine: false`) has no process:
  // it returns a minimal record with `isolation: 'none'`.
  //
  // NOTE: rssBytes is NOT included per-extension: the extension's process
  // may be the runner's, which the engine cannot read.
  // engine_rss_mb at the response root is the total process RSS —
  // useful for capacity planning, NOT a per-extension breakdown.
  app.get('/extensions/health', async (c) => {
    const { getWorkerHostIfInitialized } = await import('../../lib/worker-extension-host.js');
    const { extensionLoader, jobsWait } = await import('../../lib/extensions/index.js');
    const host = getWorkerHostIfInitialized();
    const workers = host ? host.getHealth() : [];
    const codelessNames = extensionLoader
      .getActive()
      .filter((n) => !workers.some((w) => w.name === n));
    const codeless = codelessNames.map((name) => ({
      name,
      isolation: 'none' as const,
      status: 'running' as const,
      loadError: extensionLoader.getLastLoadError(name),
    }));
    const memoryUsage = process.memoryUsage();
    return c.json({
      engine_rss_mb: Math.round(memoryUsage.rss / 1024 / 1024),
      engine_heap_used_mb: Math.round(memoryUsage.heapUsed / 1024 / 1024),
      // Why jobs that run in the job runner wait, or null (ADR 0062 d6).
      runner_jobs_wait: jobsWait(),
      extensions: [...codeless, ...workers],
    });
  });
}
