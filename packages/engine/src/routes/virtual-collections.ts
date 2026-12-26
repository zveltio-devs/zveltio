/**
 * Creating and changing a virtual collection: its registry row, whose records
 * live behind an external HTTP API. No table, no DDL job, no default grants:
 * nobody but an administrator reads one until a role is given it.
 *
 * With `source: "tenant"` (ADR 0088) that row holds no address and no
 * credential: each tenant's administrator gives its own, in
 * `/api/tenants/current/virtual-sources`, at the end of this file.
 */

import type { Context, Hono } from 'hono';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { auditLog } from '../lib/audit.js';
import {
  announceSchemaChange,
  type CollectionDefinition,
  CollectionSchema,
  DDLManager,
  decryptField,
  encryptField,
  fieldTypeRegistry,
  hasWrittenBy,
  SYSTEM_COLUMNS,
  writtenByNeedsOwner,
} from '../lib/data/index.js';
import { toJsonb } from '../lib/jsonb.js';
import { asEngineRole } from '../lib/role-window.js';
import { type FieldAad, keyList } from '../lib/security/index.js';
import {
  getCurrentDomainOrNull,
  isTenantAdmin,
  withTenantIsolation,
} from '../lib/tenancy/index.js';
import {
  type VirtualConfig,
  virtualAuthAad,
  virtualList,
  withoutAuthValue,
} from '../lib/virtual-collection-adapter.js';

const Endpoint = z.string().max(500).regex(/^\//, 'must start with "/"');

/** Where the records are: a shared collection's own, or one tenant's. */
const Source = {
  source_url: z.url({ protocol: /^https?$/ }).max(2000),
  auth_type: z.enum(['none', 'bearer', 'api_key', 'basic']).default('none'),
  auth_value: z.string().max(8000).optional(),
};

/** What a record looks like, whoever's it is. */
const Shape = {
  field_mapping: z.record(z.string(), z.string().min(1)).default({}),
  list_path: z.string().max(500).default('$.data'),
  id_field: z.string().min(1).max(200).default('id'),
  list_endpoint: Endpoint.optional(),
  get_endpoint: Endpoint.refine((v) => v.includes(':id'), 'must contain ":id"').optional(),
  supported_operators: z
    .array(z.enum(['eq', 'neq', 'gt', 'lt', 'gte', 'lte', 'in', 'like', 'search']))
    .optional(),
  pagination_style: z.enum(['offset', 'page']).optional(),
  max_page_size: z.number().int().min(1).max(1000).optional(),
};

export const VirtualConfigSchema = z.strictObject({
  source: z.literal('shared', { error: 'must be "shared" or "tenant"' }).default('shared'),
  ...Source,
  ...Shape,
});
const TenantConfigSchema = z.strictObject({ source: z.literal('tenant'), ...Shape });

const parseConfig = (raw: unknown) =>
  (raw as { source?: unknown } | null | undefined)?.source === 'tenant'
    ? TenantConfigSchema.safeParse(raw)
    : VirtualConfigSchema.safeParse(raw);

/** Kept in a column, a file store or another table: a source's JSON answer holds none of them. */
const NO_VIRTUAL_TYPES = new Set([
  'm2o',
  'reference',
  'o2m',
  'm2m',
  'm2a',
  'computed',
  'file',
  'image',
  'password',
  'secret',
  'vector',
]);

function fieldProblem(data: CollectionDefinition, config: { field_mapping: object }) {
  if (hasWrittenBy(data)) return writtenByNeedsOwner(data.name);
  if ((data.readReach ?? 'member') !== 'member' || (data.writeReach ?? 'member') !== 'member') {
    return 'A virtual collection has no rows of a unit, so it takes no readReach or writeReach.';
  }
  const names = new Set<string>();
  for (const field of data.fields) {
    if (!fieldTypeRegistry.has(field.type)) return `Unknown field type: "${field.type}".`;
    if (NO_VIRTUAL_TYPES.has(field.type)) {
      return `Field '${field.name}': a virtual collection takes no "${field.type}" field.`;
    }
    if (field.encrypted || field.unique) {
      return `Field '${field.name}': "encrypted" and "unique" are the source's to keep.`;
    }
    if (SYSTEM_COLUMNS.has(field.name)) return `Field name '${field.name}' is reserved.`;
    if (names.has(field.name)) return `Field '${field.name}' is declared twice.`;
    names.add(field.name);
  }
  const stray = Object.keys(config.field_mapping).find((name) => !names.has(name));
  return stray ? `field_mapping names '${stray}', which is not a field of the collection.` : null;
}

type ParsedSource = z.output<z.ZodObject<typeof Source>>;
type ParsedConfig = z.output<typeof VirtualConfigSchema> | z.output<typeof TenantConfigSchema>;

function credentialProblem(config: ParsedSource): string | null {
  if (config.auth_type === 'none') {
    return config.auth_value ? 'auth_value is given, and auth_type is "none".' : null;
  }
  if (!config.auth_value) return `auth_type "${config.auth_type}" needs an auth_value.`;
  return keyList('field').currentOk
    ? null
    : 'The credential is stored encrypted, and FIELD_ENCRYPTION_KEY is not set: set it (`openssl rand -hex 32`) and restart.';
}

const seal = async (name: string, config: ParsedConfig) =>
  toJsonb(
    config.source === 'shared' && config.auth_value
      ? { ...config, auth_value: await encryptField(config.auth_value, virtualAuthAad(name)) }
      : config,
  );

/**
 * A credential left out of `next` is the stored one, but only for the server it
 * was given for: sent on to another origin, it would hand that server the first
 * one's key. The refusal, or null.
 */
async function keepCredential(
  before: { source_url: string; auth_value?: string | null } | undefined,
  next: ParsedSource,
  aad: FieldAad,
): Promise<string | null> {
  if (next.auth_type === 'none' || next.auth_value !== undefined || !before?.auth_value)
    return null;
  if (URL.parse(before.source_url)?.origin !== URL.parse(next.source_url)?.origin) {
    return 'The source is on another server: give its auth_value, the stored one stays.';
  }
  next.auth_value = await decryptField(before.auth_value, aad);
  return null;
}

/** What the audit trail keeps of a source: its server, no path, no query, no credential. */
const audited = (s: ParsedSource) => ({
  source_url: URL.parse(s.source_url)?.origin,
  auth_type: s.auth_type,
});

const actor = (c: Context) => (c.get('user') as { id?: string } | undefined)?.id;

/** `POST /api/collections` with a `virtual_config`. */
export async function createVirtualCollection(
  c: Context,
  db: Database,
  body: Record<string, unknown>,
): Promise<Response> {
  const config = parseConfig(body.virtual_config);
  const parsed = CollectionSchema.safeParse(body);
  if (!config.success || !parsed.success) {
    const issues = [
      ...(config.error?.issues.map((i) => ({ ...i, path: ['virtual_config', ...i.path] })) ?? []),
      ...(parsed.error?.issues ?? []),
    ];
    return c.json({ error: 'Invalid virtual collection', errors: issues }, 400);
  }
  const data = parsed.data;
  const problem =
    fieldProblem(data, config.data) ??
    (config.data.source === 'shared' ? credentialProblem(config.data) : null);
  if (problem) return c.json({ error: problem }, 400);
  const reserved = await DDLManager.reservedName(data.name);
  if (reserved) return c.json({ error: reserved }, 409);
  const taken =
    (await db
      .selectFrom('zvd_collections')
      .select('name')
      .where('name', '=', data.name)
      .executeTakeFirst()) ?? (await DDLManager.tableExists(db, data.name));
  if (taken) return c.json({ error: `Collection '${data.name}' already exists` }, 409);

  const stored = await seal(data.name, config.data);
  await db.transaction().execute(async (trx) => {
    await DDLManager.registerMetadata(trx, data);
    await trx
      .updateTable('zvd_collections')
      .set({ source_type: 'virtual', virtual_config: stored })
      .where('name', '=', data.name)
      .execute();
    await auditLog(trx, {
      type: 'collection.created',
      userId: actor(c),
      resourceId: data.name,
      resourceType: 'collection',
      metadata: { name: data.name, fields: data.fields.length, virtual: true },
    });
  });
  // After the commit: before it, a read could cache the row as it was.
  DDLManager.invalidateCache(data.name);
  announceSchemaChange(data.name, 'create');
  return c.json(
    {
      success: true,
      name: data.name,
      collection: { ...data, virtual_config: withoutAuthValue(config.data) },
    },
    201,
  );
}

/**
 * `PUT /api/collections/:name/virtual`: `{ virtual_config, fields? }`, whole.
 * A credential left out may be kept (`keepCredential`). `source` stays `tenant`
 * while a tenant has a source.
 */
export async function replaceVirtualConfig(c: Context, db: Database): Promise<Response> {
  const name = c.req.param('name') ?? '';
  const row = await db
    .selectFrom('zvd_collections')
    .select(['source_type', 'virtual_config', 'fields'])
    .where('name', '=', name)
    .executeTakeFirst();
  if (!row) return c.json({ error: 'Collection not found' }, 404);
  if (row.source_type !== 'virtual') {
    return c.json({ error: `Collection '${name}' is not a virtual collection` }, 409);
  }
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const config = parseConfig(body?.virtual_config);
  const parsed = CollectionSchema.safeParse({ name, fields: body?.fields ?? row.fields });
  if (!config.success || !parsed.success) {
    const errors = [...(config.error?.issues ?? []), ...(parsed.error?.issues ?? [])];
    return c.json({ error: 'Invalid virtual collection', errors }, 400);
  }
  const before = row.virtual_config as VirtualConfig;
  const next = config.data;
  const problem =
    fieldProblem(parsed.data, next) ??
    (next.source === 'shared'
      ? ((await keepCredential(before, next, virtualAuthAad(name))) ?? credentialProblem(next))
      : null);
  if (problem) return c.json({ error: problem }, 400);

  const stored = await seal(name, next);
  const changed = await db.transaction().execute(async (trx) => {
    // Locked before the sources are looked for: a tenant's save holds this row
    // FOR SHARE, so it is counted here or finds the new mode.
    await trx
      .selectFrom('zvd_collections')
      .select('name')
      .where('name', '=', name)
      .forUpdate()
      .execute();
    const inUse =
      next.source === 'shared' &&
      (await trx
        .selectFrom('zv_virtual_sources')
        .select('collection')
        .where('collection', '=', name)
        .limit(1)
        .executeTakeFirst());
    if (inUse) return false;
    await trx
      .updateTable('zvd_collections')
      .set({
        virtual_config: stored,
        fields: toJsonb(parsed.data.fields),
        updated_at: new Date(),
      })
      .where('name', '=', name)
      .execute();
    await auditLog(trx, {
      type: 'settings.changed',
      userId: actor(c),
      resourceId: name,
      resourceType: 'collection_source',
      metadata: { source: next.source, ...(next.source === 'shared' ? audited(next) : {}) },
    });
    return true;
  });
  if (!changed) {
    return c.json(
      {
        error: `Tenants have sources of their own for '${name}': "source" stays "tenant" until the last one is deleted.`,
        code: 'virtual_source_in_use',
      },
      409,
    );
  }
  DDLManager.invalidateCache(name);
  announceSchemaChange(name, 'alter');
  return c.json({ success: true, virtual_config: withoutAuthValue(next) });
}

/**
 * A tenant's own source. Its address is served back, so it holds no credential,
 * in a user, a password or a query; and the paths of a record follow it, which a
 * query or a fragment would swallow.
 */
const TenantSourceSchema = z.strictObject({
  ...Source,
  source_url: Source.source_url.refine((raw) => {
    const u = URL.parse(raw);
    return !!u && !u.username && !u.password && !/[?#]/.test(raw);
  }, 'takes no user, password, query or fragment: a credential goes in auth_value'),
});

/**
 * `/api/tenants/current/virtual-sources` (ADR 0088): where the request's tenant
 * keeps the records of each `source: "tenant"` collection. Its administrator
 * reads and writes that tenant's rows and no other's: the tenant is the
 * request's, never one named in the URL, and the row policy holds it to that.
 * A change needs the step-up window like the rest of `/api/tenants`.
 */
export function registerVirtualSourceRoutes(router: Hono): void {
  const inTenant = async (
    c: Context,
    run: (trx: Database, tenant: string) => Promise<Response>,
  ): Promise<Response> => {
    if (!(await isTenantAdmin(actor(c) ?? ''))) return c.json({ error: 'Forbidden' }, 403);
    const tenant = getCurrentDomainOrNull();
    if (tenant === null) return c.json({ error: 'Tenant not found' }, 404);
    return withTenantIsolation(tenant, (trx) => asEngineRole(trx, () => run(trx, tenant)));
  };
  const perTenant = (trx: Database) =>
    trx
      .selectFrom('zvd_collections as c')
      .where('c.source_type', '=', 'virtual')
      .where(sql<boolean>`c.virtual_config->>'source' = 'tenant'`);
  // One answer for a shared, a table and an unknown collection: which it is, is not said.
  const notPerTenant = (c: Context) =>
    c.json(
      { error: `No virtual collection '${c.req.param('collection')}' with a source per tenant` },
      404,
    );

  router.get('/current/virtual-sources', (c) =>
    inTenant(c, async (trx, tenant) => {
      const rows = await perTenant(trx)
        .leftJoin('zv_virtual_sources as s', (j) =>
          j.onRef('s.collection', '=', 'c.name').on('s.tenant_id', '=', tenant),
        )
        .select(['c.name', 'c.display_name', 's.collection as mine'])
        .orderBy('c.name')
        .execute();
      return c.json({
        collections: rows.map(({ mine, ...r }) => ({ ...r, has_source: mine !== null })),
      });
    }),
  );

  router.get('/current/virtual-sources/:collection', (c) =>
    inTenant(c, async (trx, tenant) => {
      const row = await perTenant(trx)
        .leftJoin('zv_virtual_sources as s', (j) =>
          j.onRef('s.collection', '=', 'c.name').on('s.tenant_id', '=', tenant),
        )
        .select(['s.source_url', 's.auth_type', 's.updated_by', 's.updated_at'])
        .where('c.name', '=', c.req.param('collection'))
        .executeTakeFirst();
      if (!row) return notPerTenant(c);
      return c.json({ source: row.source_url === null ? null : row });
    }),
  );

  router.put('/current/virtual-sources/:collection', async (c) => {
    const parsed = TenantSourceSchema.safeParse(await c.req.json().catch(() => null));
    return inTenant(c, async (trx, tenant) => {
      if (!parsed.success) {
        return c.json({ error: 'Invalid source', errors: parsed.error.issues }, 400);
      }
      const collection = c.req.param('collection');
      // FOR SHARE: see `replaceVirtualConfig`.
      const takesOne = await perTenant(trx)
        .select('c.name')
        .where('c.name', '=', collection)
        .forShare()
        .executeTakeFirst();
      if (!takesOne) return notPerTenant(c);
      const before = await trx
        .selectFrom('zv_virtual_sources')
        .select(['source_url', 'auth_value'])
        .where('tenant_id', '=', tenant)
        .where('collection', '=', collection)
        .forUpdate()
        .executeTakeFirst();
      const next = parsed.data;
      const aad = virtualAuthAad(collection, tenant);
      const problem = (await keepCredential(before, next, aad)) ?? credentialProblem(next);
      if (problem) return c.json({ error: problem }, 400);
      const values = {
        source_url: next.source_url,
        auth_type: next.auth_type,
        auth_value: next.auth_value ? await encryptField(next.auth_value, aad) : null,
        updated_by: actor(c) ?? null,
        updated_at: new Date(),
      };
      await trx
        .insertInto('zv_virtual_sources')
        .values({ tenant_id: tenant, collection, ...values })
        .onConflict((oc) => oc.columns(['tenant_id', 'collection']).doUpdateSet(values))
        .execute();
      await auditLog(trx, {
        type: 'settings.changed',
        userId: actor(c),
        resourceId: collection,
        resourceType: 'virtual_source',
        tenantId: tenant,
        metadata: audited(next),
      });
      const { auth_value: _, ...source } = values;
      return c.json({ source });
    });
  });

  // As `/api/collections/virtual-test`, for a source not saved yet. Dialled after
  // `inTenant`, so a slow source holds no database connection of its own.
  router.post('/current/virtual-sources/:collection/test', async (c) => {
    const parsed = TenantSourceSchema.safeParse(await c.req.json().catch(() => null));
    let config: VirtualConfig | null = null;
    const refused = await inTenant(c, async (trx, tenant) => {
      if (!parsed.success) {
        return c.json({ error: 'Invalid source', errors: parsed.error.issues }, 400);
      }
      const collection = c.req.param('collection');
      const row = await perTenant(trx)
        .leftJoin('zv_virtual_sources as s', (j) =>
          j.onRef('s.collection', '=', 'c.name').on('s.tenant_id', '=', tenant),
        )
        .select(['c.virtual_config', 's.source_url', 's.auth_value'])
        .where('c.name', '=', collection)
        .executeTakeFirst();
      if (!row) return notPerTenant(c);
      const next = parsed.data;
      const before = row.source_url === null ? undefined : { ...row, source_url: row.source_url };
      const problem =
        (await keepCredential(before, next, virtualAuthAad(collection, tenant))) ??
        credentialProblem(next);
      if (problem) return c.json({ error: problem }, 400);
      config = { ...(row.virtual_config as unknown as VirtualConfig), ...next };
      return c.body(null, 204);
    });
    if (!config) return refused;
    try {
      const { total } = await virtualList(config, { page: 1, limit: 1 });
      return c.json({ ok: true, total });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.delete('/current/virtual-sources/:collection', (c) =>
    inTenant(c, async (trx, tenant) => {
      const collection = c.req.param('collection');
      const gone = await trx
        .deleteFrom('zv_virtual_sources')
        .where('tenant_id', '=', tenant)
        .where('collection', '=', collection)
        .returning('collection')
        .executeTakeFirst();
      if (!gone) return c.json({ error: 'This tenant has no source for that collection' }, 404);
      await auditLog(trx, {
        type: 'settings.changed',
        userId: actor(c),
        resourceId: collection,
        resourceType: 'virtual_source',
        tenantId: tenant,
        metadata: { deleted: true },
      });
      return c.json({ success: true });
    }),
  );
}
