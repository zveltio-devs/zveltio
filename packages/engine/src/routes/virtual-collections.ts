/**
 * Creating and changing a virtual collection: its registry row, whose records
 * live behind an external HTTP API. No table, no DDL job, no default grants:
 * nobody but an administrator reads one until a role is given it.
 */

import type { Context } from 'hono';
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
import { keyList } from '../lib/security/index.js';
import {
  type VirtualConfig,
  virtualAuthAad,
  withoutAuthValue,
} from '../lib/virtual-collection-adapter.js';

const Endpoint = z.string().max(500).regex(/^\//, 'must start with "/"');

export const VirtualConfigSchema = z.strictObject({
  source_url: z.url({ protocol: /^https?$/ }).max(2000),
  auth_type: z.enum(['none', 'bearer', 'api_key', 'basic']).default('none'),
  auth_value: z.string().max(8000).optional(),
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
});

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

type ParsedConfig = z.output<typeof VirtualConfigSchema>;

function credentialProblem(config: ParsedConfig): string | null {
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
    config.auth_value
      ? { ...config, auth_value: await encryptField(config.auth_value, virtualAuthAad(name)) }
      : config,
  );

const actor = (c: Context) => (c.get('user') as { id?: string } | undefined)?.id;

/** `POST /api/collections` with a `virtual_config`. */
export async function createVirtualCollection(
  c: Context,
  db: Database,
  body: Record<string, unknown>,
): Promise<Response> {
  const config = VirtualConfigSchema.safeParse(body.virtual_config);
  const parsed = CollectionSchema.safeParse(body);
  if (!config.success || !parsed.success) {
    const issues = [
      ...(config.error?.issues.map((i) => ({ ...i, path: ['virtual_config', ...i.path] })) ?? []),
      ...(parsed.error?.issues ?? []),
    ];
    return c.json({ error: 'Invalid virtual collection', errors: issues }, 400);
  }
  const data = parsed.data;
  const problem = fieldProblem(data, config.data) ?? credentialProblem(config.data);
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
 * A credential left out is kept, but only for the server it was given for:
 * sent on to another origin, it would hand that server the first one's key.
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
  const config = VirtualConfigSchema.safeParse(body?.virtual_config);
  const parsed = CollectionSchema.safeParse({ name, fields: body?.fields ?? row.fields });
  if (!config.success || !parsed.success) {
    const errors = [...(config.error?.issues ?? []), ...(parsed.error?.issues ?? [])];
    return c.json({ error: 'Invalid virtual collection', errors }, 400);
  }
  const before = row.virtual_config as VirtualConfig;
  const next = config.data;
  if (next.auth_type !== 'none' && next.auth_value === undefined && before.auth_value) {
    if (URL.parse(before.source_url)?.origin !== URL.parse(next.source_url)?.origin) {
      return c.json(
        { error: 'The source is on another server: give its auth_value, the stored one stays.' },
        400,
      );
    }
    next.auth_value = await decryptField(before.auth_value, virtualAuthAad(name));
  }
  const problem = fieldProblem(parsed.data, next) ?? credentialProblem(next);
  if (problem) return c.json({ error: problem }, 400);

  const stored = await seal(name, next);
  await db.transaction().execute(async (trx) => {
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
      metadata: { source_url: URL.parse(next.source_url)?.origin, auth_type: next.auth_type },
    });
  });
  DDLManager.invalidateCache(name);
  announceSchemaChange(name, 'alter');
  return c.json({ success: true, virtual_config: withoutAuthValue(next) });
}
