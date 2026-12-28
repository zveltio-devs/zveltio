import { Hono, type MiddlewareHandler } from 'hono';
import { zValidator } from '@hono/zod-validator';
import type { Database } from '../db/index.js';
import {
  ALL_RELATION_TYPES,
  DDLManager,
  CollectionSchema,
  definitionRefusal,
  CollectionTranslationsSchema,
  FieldSchema,
  FieldTranslationsSchema,
  refineChoiceLabels,
  hasWrittenBy,
  ownedFileFields,
  ReachRefusal,
  ReachSchema,
  RESERVED_FIELD_NAMES,
  writtenByNeedsOwner,
} from '../lib/data/index.js';
// requireInstanceAdmin, not checkPermission(uid,'admin','*'): schema DDL — collections are shared across tenants and isolated by RLS, so creating or altering one is an instance-level operation.
// The tenant_admin policy is ('*','*','*'), so the weak gate matched obj='admin'
// and admitted any delegated tenant admin.
import {
  getCurrentDomainOrNull,
  requireInstanceAdmin,
  revalidateSocketsEverywhere,
  reconcileSatelliteTreeRead,
} from '../lib/tenancy/index.js';
import {
  announceSchemaChange,
  checkFieldChange,
  apiKeyMayWatchSchema,
  dropField,
  FieldChangeError,
  ownedStructureRefusal,
  refuseRequiredKey,
  schemaChangeRefusal,
  authenticate,
  enqueueDDLJob,
  getDDLJob,
  requestApiKey,
  createRelation,
  fieldChangeAudit,
  RelationSchema,
  runAlterField,
} from '../lib/data/index.js';
import { fieldTypeRegistry } from '../lib/data/index.js';
import {
  dynamicDropColumn,
  dynamicRenameColumn,
  dynamicChangeColumnType,
  dynamicSetColumnRequired,
} from '../db/dynamic.js';
import { resolveConversion } from '../lib/data/index.js';
import { SYSTEM_COLLECTIONS, getSystemCollection } from '../lib/system-collections.js';
import { ddlRateLimit } from '../middleware/rate-limit.js';
import { auditLog } from '../lib/audit.js';
import { fieldErrorText } from '../lib/problem.js';
import { z } from 'zod';
import { toJsonb } from '../lib/jsonb.js';
import { tryAdvisoryLock } from '../db/advisory-lock.js';
import {
  virtualList,
  type VirtualConfig,
  withoutAuthValue,
} from '../lib/virtual-collection-adapter.js';
import {
  createVirtualCollection,
  replaceVirtualConfig,
  VirtualConfigSchema,
} from './virtual-collections.js';
import { guardAdmin } from '../lib/admin-guard.js';
import { recordSchemaMigration } from '../lib/schema-artifact/dev-writer.js';

/** FK column lives in the SOURCE table (the collection being modified). */
const RELATION_FK_TYPES = new Set(['m2o', 'reference']);
const ON_DELETE_RE = /^(CASCADE|SET NULL|RESTRICT|NO ACTION)$/;
const SAFE_NAME_RE = /^[a-z][a-z0-9_]*$/;

// Reserved system column names — cannot be used as user field names because the
// physical table already owns them. Imported from DDLManager so the routes and
// introspection cannot drift apart (they did: `search_text` was missing here).

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function collectionsRoutes(db: Database, auth: any): Hono {
  const app = new Hono();

  // `watchSchema`'s reads — the list and one collection — for an API key holding
  // the explicit `$schema` scope. Path-scoped, GET only: every other door here,
  // `/field-types` included, stays behind the admin gate below.
  const schemaReaders = new WeakSet<Request>();
  const schemaReader: MiddlewareHandler = async (c, next) => {
    if (c.req.method === 'GET' && c.req.param('name') !== 'field-types' && requestApiKey(c)) {
      const principal = await authenticate(c, auth, db);
      if (
        principal?.authType === 'api_key' &&
        (await apiKeyMayWatchSchema(principal.user, getCurrentDomainOrNull()))
      )
        schemaReaders.add(c.req.raw);
    }
    await next();
  };
  app.use('/', schemaReader);
  app.use('/:name', schemaReader);

  // Admin auth middleware
  app.use('*', async (c, next) => {
    if (schemaReaders.has(c.req.raw)) return next();
    const user = await guardAdmin(c, auth, requireInstanceAdmin);
    if (user instanceof Response) return user;
    c.set('user', user);
    await next();
  });

  // DDL rate limit: applies only to write methods (schema changes) — max 10/minute
  // GET requests (listing/reading schema) are exempt so studio navigation isn't blocked
  app.on(['POST', 'PUT', 'PATCH', 'DELETE'], '/', ddlRateLimit);
  app.on(['POST', 'PUT', 'PATCH', 'DELETE'], '/:name', ddlRateLimit);
  app.on(['POST', 'PUT', 'PATCH', 'DELETE'], '/:name/fields', ddlRateLimit);
  app.on(['POST', 'PUT', 'PATCH', 'DELETE'], '/:name/fields/:fieldName', ddlRateLimit);

  // A virtual collection's `auth_value` is the upstream API's credential. It is
  // write-only: Studio never reads it back, and a `$schema` API key reaches
  // these GETs, so serving it handed that key the upstream secret.
  const withoutCredential = <T>(collection: T): T => {
    const vc = (collection as { virtual_config?: unknown }).virtual_config;
    return vc ? { ...collection, virtual_config: withoutAuthValue(vc) } : collection;
  };

  // GET / — List all collections (user-defined + system)
  app.get('/', async (c) => {
    const collections = (await DDLManager.getCollections(db)).map(withoutCredential);
    // Append system collections (Better-Auth tables) so Studio can browse them
    const systemCollections = SYSTEM_COLLECTIONS.map((sc) => ({
      name: sc.name,
      display_name: sc.displayName,
      icon: sc.icon,
      is_system: true,
      readonly: sc.readonly,
      fields: sc.fields,
    }));
    return c.json({ collections: [...collections, ...systemCollections] });
  });

  // GET /field-types — Available field types (from registry, including extension types)
  app.get('/field-types', (c) => {
    const types = fieldTypeRegistry.getAll().map((t) => ({
      type: t.type,
      label: t.label,
      description: t.description,
      icon: t.icon,
      category: t.category,
      filterOperators: t.api.filterOperators || [],
      typescript: t.typescript,
    }));
    return c.json({ field_types: types });
  });

  // POST /preview — dry-run: returns DDL SQL without executing it
  app.post('/preview', zValidator('json', CollectionSchema), async (c) => {
    const data = c.req.valid('json');
    // Validate field types
    for (const field of data.fields) {
      if (!fieldTypeRegistry.has(field.type)) {
        return c.json({ error: `Unknown field type: "${field.type}"` }, 400);
      }
    }
    const refusal = await definitionRefusal(db, data);
    if (refusal) return c.json({ error: fieldErrorText([refusal]), errors: [refusal] }, 400);
    const preview = await DDLManager.previewCollection(data);
    return c.json(preview);
  });

  // POST /virtual-test — dial a draft virtual source, from the ENGINE.
  //
  // The Studio used to run this check in the browser: `fetch(source_url, {
  // Authorization: Bearer <token typed in the form> })`. Three things followed
  // from that, and all three are why this endpoint exists.
  //
  //  - It bypassed the SSRF guard completely. `safeFetch` validates the exact
  //    URL and every redirect hop; a browser validates nothing, and the network
  //    it can reach is the ADMINISTRATOR's, not the engine's. `http://192.168.1.1`
  //    typed into that form made the admin's own browser the prober.
  //  - It sent the credential to whatever host was typed, over whatever scheme
  //    was typed, before anything had been saved.
  //  - It could not succeed anyway: a third-party API does not send CORS headers
  //    for a Studio origin, so the browser refused to read the response and the
  //    check reported a network error for sources that were perfectly reachable.
  //    A check that cannot pass teaches people to ignore it.
  //
  // Same adapter the collection itself will use once created, so a green result
  // here means the real read path works — including auth headers, list_path and
  // field mapping.
  app.post('/virtual-test', zValidator('json', VirtualConfigSchema), async (c) => {
    const config = c.req.valid('json') as VirtualConfig;
    try {
      const result = await virtualList(config, { page: 1, limit: 1 });
      return c.json({ ok: true, total: result.total, sample: result.data[0] ?? null });
    } catch (err) {
      // The adapter's message already names what failed — an SSRF refusal, a
      // non-2xx from the source, a DNS failure. Passed through rather than
      // flattened into "connection failed".
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // POST / — Create collection (async via DDL queue)
  app.post('/', async (c, next) => {
    // Its own shape and its own path: `CollectionSchema` drops a key it does
    // not know, and answered 202 to a virtual collection with an empty table.
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const virtual =
      body?.source_type === 'virtual' ||
      (body?.virtual_config !== undefined && body?.virtual_config !== null);
    return body && virtual ? createVirtualCollection(c, db, body) : next();
  });
  app.post('/', zValidator('json', CollectionSchema), async (c) => {
    const data = c.req.valid('json');

    // Validate field types against registry
    for (const field of data.fields) {
      if (!fieldTypeRegistry.has(field.type)) {
        return c.json(
          {
            error: `Unknown field type: "${field.type}". Use GET /api/collections/field-types for available types.`,
          },
          400,
        );
      }
      // Block reserved system column names before enqueueing DDL — otherwise the
      // async job fails with "column X specified more than once" and leaves orphan
      // metadata in zvd_collections (ghost collection).
      if (RESERVED_FIELD_NAMES.has(field.name)) {
        return c.json(
          { error: `Field name '${field.name}' is reserved (conflicts with system column).` },
          400,
        );
      }
      // An o2m puts its key in the target, as `POST /api/relations` does.
      if (field.type === 'o2m' && field.options?.related_collection) {
        const owned = await ownedStructureRefusal(db, [String(field.options.related_collection)]);
        if (owned) return c.json({ error: owned.message }, owned.status);
      }
    }

    // Here, not only in the queued job: that would fail after the 202.
    if (hasWrittenBy(data)) return c.json({ error: writtenByNeedsOwner(data.name) }, 422);

    // Before the metadata row: the queued CREATE would refuse it and leave that
    // row behind as a ghost collection.
    const reserved = await DDLManager.reservedName(data.name);
    if (reserved) return c.json({ error: reserved }, 409);

    // Reject duplicate names immediately
    const existing = await db
      .selectFrom('zvd_collections')
      .select('name')
      .where('name', '=', data.name)
      .executeTakeFirst();
    if (existing) {
      return c.json({ error: `Collection '${data.name}' already exists` }, 409);
    }

    const refusal = await definitionRefusal(db, data);
    if (refusal) return c.json({ error: fieldErrorText([refusal]), errors: [refusal] }, 400);

    // Register metadata immediately so GET /:name works without waiting
    // for the DDL job. pg-boss has its own connection pool, so we can't
    // wrap both calls in one Kysely transaction — instead we
    // try-then-rollback: if enqueue fails, delete the metadata row we
    // just inserted to keep zvd_collections in sync with reality.
    let metadataRegistered = false;
    try {
      await DDLManager.registerMetadata(db, data);
      metadataRegistered = true;
      const jobId = await enqueueDDLJob(db, 'create_collection', data);
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const user = c.get('user') as any;
      await auditLog(db, {
        type: 'collection.created',
        userId: user?.id,
        resourceId: data.name,
        resourceType: 'collection',
        metadata: { name: data.name, fields: data.fields?.length ?? 0 },
      });
      return c.json(
        {
          success: true,
          message: `Collection '${data.name}' is being created`,
          name: data.name,
          job_id: jobId,
          collection: data,
        },
        202,
      );
    } catch (error) {
      if (metadataRegistered) {
        // Rollback the metadata row so we don't leave a ghost collection
        // visible to GET /api/collections while no physical table exists.
        await db
          .deleteFrom('zvd_collections')
          .where('name', '=', data.name)
          .execute()
          .then(() => reconcileSatelliteTreeRead(db))
          // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
          .catch((err: any) =>
            console.warn(`[collections] rollback failed for '${data.name}':`, err?.message ?? err),
          );
      }
      return c.json({ error: error instanceof Error ? error.message : 'Unknown error' }, 400);
    }
  });

  // POST /:name/sync-schema — Reconcile zvd_collections.fields with the
  // physical table by introspecting information_schema.columns.
  // Useful after a seed migration creates a table outside the DDL queue,
  // which leaves fields=[] and breaks the Studio schema view.
  app.post('/:name/sync-schema', async (c) => {
    const name = c.req.param('name');
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = c.get('user') as any;
    const exists = await DDLManager.tableExists(db, name);
    if (!exists) return c.json({ error: 'Table does not exist' }, 404);
    const owned = await ownedStructureRefusal(db, [name]);
    if (owned) return c.json({ error: owned.message }, owned.status);
    const count = await DDLManager.syncFieldsFromDB(db, name);
    if (count > 0) {
      announceSchemaChange(name, 'alter');
      await auditLog(db, {
        type: 'settings.changed',
        userId: user?.id,
        resourceId: name,
        resourceType: 'collection_schema',
        metadata: { action: 'sync_fields_from_db', fields_added: count },
      });
    }
    return c.json({
      success: true,
      message:
        count > 0
          ? `Populated ${count} field(s) for '${name}' from physical schema`
          : `No sync needed — '${name}' already has fields metadata`,
      synced: count,
    });
  });

  // GET /jobs/:jobId — Check DDL job status
  app.get('/jobs/:jobId', async (c) => {
    const job = await getDDLJob(db, c.req.param('jobId'));
    if (!job) return c.json({ error: 'Job not found' }, 404);
    return c.json({ job });
  });

  // GET /:name — Get collection details.
  // Falls back to SYSTEM_COLLECTIONS for Better-Auth tables (user, session, …)
  // so Studio's detail view is consistent with the list endpoint.
  app.get('/:name', async (c) => {
    const name = c.req.param('name');
    const collection = await DDLManager.getCollection(db, name);
    if (collection) return c.json({ collection: withoutCredential(collection) });

    const system = getSystemCollection(name);
    if (system) {
      return c.json({
        collection: {
          name: system.name,
          display_name: system.displayName,
          icon: system.icon,
          is_system: true,
          readonly: system.readonly,
          fields: system.fields,
        },
      });
    }
    return c.json({ error: 'Collection not found' }, 404);
  });

  // PATCH /:name — Update collection metadata
  app.patch(
    '/:name',
    zValidator(
      'json',
      z.object({
        displayName: z.string().optional(),
        icon: z.string().optional(),
        description: z.string().optional(),
        // ADR 0073: replaces the whole map; `{}` removes every translation.
        translations: CollectionTranslationsSchema.optional(),
        // ADR 0074: a value left out keeps the stored one.
        readReach: ReachSchema.optional(),
        writeReach: ReachSchema.optional(),
      }),
    ),
    async (c) => {
      const name = c.req.param('name');
      const { readReach, writeReach, ...updates } = c.req.valid('json');
      const owned = await ownedStructureRefusal(db, [name]);
      if (owned) return c.json({ error: owned.message }, owned.status);
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const user = c.get('user' as never) as any;
      // First: a refused reach (a key collision, write without read) changes nothing else.
      if (readReach !== undefined || writeReach !== undefined) {
        let reach: Awaited<ReturnType<typeof DDLManager.setReach>>;
        try {
          reach = await DDLManager.setReach(db, name, { readReach, writeReach });
        } catch (err) {
          if (err instanceof ReachRefusal) return c.json({ error: err.message }, err.status);
          throw err;
        }
        if (reach.changed) {
          announceSchemaChange(name, 'alter');
          // Open subscriptions re-resolve their reach, as on a change through /api/tenants.
          revalidateSocketsEverywhere();
          await auditLog(db, {
            type: 'settings.changed',
            userId: user?.id,
            resourceId: name,
            resourceType: 'collection_reach',
            metadata: { readReach: reach.readReach, writeReach: reach.writeReach },
          });
        }
      }
      if (Object.values(updates).some((v) => v !== undefined)) {
        await DDLManager.updateCollectionMetadata(db, name, updates);
        announceSchemaChange(name, 'alter');
        await auditLog(db, {
          type: 'settings.changed',
          userId: user?.id,
          resourceId: name,
          resourceType: 'collection_metadata',
          metadata: updates,
        });
      }
      return c.json({ success: true });
    },
  );

  // PUT /:name/virtual — where a virtual collection reads, and its fields
  app.put('/:name/virtual', ddlRateLimit, (c) => replaceVirtualConfig(c, db));

  // DELETE /:name — Delete collection
  app.delete('/:name', async (c) => {
    const name = c.req.param('name');
    // Use the tenant-scoped DB binding so a request from one tenant can
    // never drop a collection belonging to another.
    const effectiveDb = (c.get('tenantTrx') as Database | null) ?? db;
    const refusal = await assertMutable(name, 'drop');
    if (refusal) return c.json({ error: refusal.message }, refusal.status);
    if (!(await DDLManager.getCollection(effectiveDb, name)))
      return c.json({ error: 'Collection not found' }, 404);
    const force = c.req.query('force') === 'true';
    try {
      await DDLManager.dropCollection(effectiveDb, name, { force });
      announceSchemaChange(name, 'drop');
      recordSchemaMigration({ op: 'dropCollection', collection: name });
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const user = c.get('user') as any;
      await auditLog(db, {
        type: 'collection.deleted',
        userId: user?.id,
        resourceId: name,
        resourceType: 'collection',
        metadata: { name },
      });
      return c.json({ success: true, message: `Collection '${name}' deleted` });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Unknown error' }, 400);
    }
  });

  // Owned and schema-locked collections refuse here as in the DDL jobs, so the
  // sync HTTP paths (add_field / remove_field / drop) cannot diverge from them.
  const assertMutable = (
    collectionName: string,
    op: 'add' | 'drop',
    field?: z.infer<typeof FieldSchema>,
  ) => schemaChangeRefusal(db, collectionName, op, undefined, field);

  // POST /:name/fields — Add a field to existing collection
  app.post('/:name/fields', zValidator('json', FieldSchema), async (c) => {
    const name = c.req.param('name');
    const field = c.req.valid('json');

    if (RESERVED_FIELD_NAMES.has(field.name)) {
      return c.json({ error: `"${field.name}" is a reserved system field name` }, 400);
    }

    if (!fieldTypeRegistry.has(field.type)) {
      return c.json({ error: `Unknown field type: "${field.type}"` }, 400);
    }

    const collection = await DDLManager.getCollection(db, name);
    if (!collection) return c.json({ error: 'Collection not found' }, 404);

    const refusal = await assertMutable(name, 'add', field);
    if (refusal) return c.json({ error: refusal.message }, refusal.status);

    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    let existingFields: any[];
    try {
      existingFields =
        typeof collection.fields === 'string'
          ? JSON.parse(collection.fields)
          : (collection.fields ?? []);
    } catch {
      existingFields = [];
    }

    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    if (existingFields.some((f: any) => f.name === field.name)) {
      return c.json({ error: `Field "${field.name}" already exists in collection "${name}"` }, 409);
    }

    // Every relation type needs a target — if the caller omits it we
    // get a confusing "column X cannot reference NULL" later, so reject
    // here with a clear message instead.
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const opts = (field as any).options ?? {};
    const relatedCollection = opts.related_collection ? String(opts.related_collection) : null;
    if (ALL_RELATION_TYPES.has(field.type) && !relatedCollection) {
      return c.json(
        { error: `Field type "${field.type}" requires options.related_collection` },
        400,
      );
    }

    // Validate relation target upfront (fail-fast with proper HTTP codes before DDL)
    if (relatedCollection) {
      if (!SAFE_NAME_RE.test(relatedCollection)) {
        return c.json({ error: `Invalid target collection: '${relatedCollection}'` }, 400);
      }
      const targetExists = await DDLManager.tableExists(db, relatedCollection);
      if (!targetExists) {
        return c.json({ error: `Target collection '${relatedCollection}' not found` }, 404);
      }
      const onDelete = String(opts.on_delete ?? 'SET NULL').toUpperCase();
      const onUpdate = String(opts.on_update ?? 'CASCADE').toUpperCase();
      if (!ON_DELETE_RE.test(onDelete) || !ON_DELETE_RE.test(onUpdate)) {
        return c.json({ error: 'Invalid on_delete/on_update value' }, 400);
      }
      // An o2m puts its key in the target, as `POST /api/relations` does.
      if (field.type === 'o2m') {
        const owned = await ownedStructureRefusal(db, [relatedCollection]);
        if (owned) return c.json({ error: owned.message }, owned.status);
      }
    }

    try {
      const tableName = DDLManager.getTableName(name);
      const duplicate = () => {
        const err = new Error(
          `Field "${field.name}" already exists in collection "${name}"`,
          // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
        ) as any;
        err.code = 'DUPLICATE';
        return err;
      };
      // A relation's DDL runs here and its metadata in the transaction below,
      // under the lock `DDLManager.addField` holds for any other field. Without
      // it a concurrent add of the same name recorded its own type over the FK
      // column, or this one left its relation row behind a 409 (A15).
      const addRelation = async (): Promise<true> => {
        // Read again under the lock: the check above ran before it.
        const now = await db
          .selectFrom('zvd_collections')
          .select('fields')
          .where('name', '=', name)
          .executeTakeFirst();
        const nowFields: unknown =
          typeof now?.fields === 'string' ? JSON.parse(now.fields) : now?.fields;
        if (Array.isArray(nowFields) && nowFields.some((f) => f?.name === field.name)) {
          throw duplicate();
        }
        if (RELATION_FK_TYPES.has(field.type) && relatedCollection) {
          // m2o / reference: FK column lives in the SOURCE table. Both
          // helpers delegate to DDLManager so add-field stays in sync
          // with the create-table path's FK semantics.
          const targetTable = DDLManager.getTableName(relatedCollection);
          const onDelete = String(opts.on_delete ?? 'SET NULL').toUpperCase();
          const onUpdate = String(opts.on_update ?? 'CASCADE').toUpperCase();
          await DDLManager.applyRelationFK(
            db,
            tableName,
            field.name,
            targetTable,
            onDelete,
            onUpdate,
            true,
            field.required === true,
          );
          await DDLManager.registerRelation(db, {
            name: `${name}_${field.name}`,
            type: 'm2o',
            source_collection: name,
            source_field: field.name,
            target_collection: relatedCollection,
            target_field: 'id',
            on_delete: onDelete,
            on_update: onUpdate,
          });
        } else if (field.type === 'o2m' && relatedCollection) {
          // The key is a column and a field of the target; `POST /api/relations`
          // makes the same, both fields and the relation included.
          const key = String(opts.related_field ?? `${name}_id`);
          await createRelation(
            db,
            RelationSchema.parse({
              name: `${name}_${field.name}`,
              type: 'o2m',
              source_collection: name,
              source_field: field.name,
              target_collection: relatedCollection,
              target_field: key,
              on_delete: opts.on_delete?.toUpperCase(),
              on_update: opts.on_update?.toUpperCase(),
            }),
            { source: { ...field, options: { ...field.options, related_field: key } } },
          );
          return true;
        } else if (field.type === 'm2m' && relatedCollection) {
          // m2m — junction table with FK columns for both sides
          const junctionTable = await DDLManager.createJunctionTable(
            db,
            name,
            relatedCollection,
            field.name,
          );
          await DDLManager.registerRelation(db, {
            name: `${name}_${field.name}`,
            type: 'm2m',
            source_collection: name,
            source_field: field.name,
            target_collection: relatedCollection,
            target_field: 'id',
            junction_table: junctionTable,
          });
        }

        // Row-lock the collection (FOR UPDATE) inside a transaction so
        // two concurrent add-field calls can't both observe the same
        // pre-mutation fields[] and overwrite each other's writes.
        // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
        await db.transaction().execute(async (trx: any) => {
          // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
          const locked = await (trx as any)
            .selectFrom('zvd_collections')
            .select(['fields'])
            .where('name', '=', name)
            .forUpdate()
            .executeTakeFirst();
          if (!locked) throw new Error('Collection not found');
          // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
          let currentFields: any[];
          try {
            currentFields =
              typeof locked.fields === 'string' ? JSON.parse(locked.fields) : (locked.fields ?? []);
          } catch {
            currentFields = [];
          }
          // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
          if (currentFields.some((f: any) => f.name === field.name)) throw duplicate();
          const updatedFields = [...currentFields, field];
          // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
          await (trx as any)
            .updateTable('zvd_collections')
            .set({ fields: toJsonb(updatedFields), updated_at: new Date() })
            .where('name', '=', name)
            .execute();
        });
        return true;
      };
      if (!ALL_RELATION_TYPES.has(field.type)) {
        // Its unique key is built CONCURRENTLY, outside the table's lock (DR-37);
        // here it was built inside it, and the table stalled for the whole scan.
        await DDLManager.addField(db, name, field);
      } else if (
        !(await tryAdvisoryLock(db, `zveltio:add-field:${tableName}.${field.name}`, addRelation))
      ) {
        return c.json(
          { error: `Field "${field.name}" is being added to collection "${name}"` },
          409,
        );
      }
      DDLManager.invalidateCache(name);
      announceSchemaChange(name, 'alter');

      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const user = c.get('user' as never) as any;
      await auditLog(db, {
        type: 'settings.changed',
        userId: user?.id,
        resourceId: name,
        resourceType: 'collection_field',
        metadata: { action: 'added', field: { name: field.name, type: field.type } },
      });
      return c.json({ success: true, field });
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    } catch (error: any) {
      if (error?.code === 'DUPLICATE') return c.json({ error: error.message }, 409);
      if (error instanceof FieldChangeError) return c.json({ error: error.message }, error.status);
      return c.json({ error: error instanceof Error ? error.message : 'Failed to add field' }, 400);
    }
  });

  // PATCH /:name/fields/:field — Modify a field (rename / change type / toggle
  // required / unique / indexed / default).
  //
  // With `new_type` or `expression` it answers 202 with a `job_id` to poll at GET /jobs/:jobId,
  // whose `result` is the body below; without, 200 with that body.
  //
  // Body accepts any combination of:
  //   - new_name: string  → ALTER TABLE RENAME COLUMN + sync zvd_relations
  //   - new_type: string  → ALTER COLUMN TYPE + USING expr from
  //                          field-type-conversions.ts
  //   - expression: string → a computed field's new formula (ADR 0089)
  //   - related_collections: string[] | null → what an m2a field links to (ADR 0090)
  //   - opens_file: boolean → whether readers of the record open its file (ADR 0106)
  //   - required: boolean → ALTER COLUMN SET/DROP NOT NULL
  //   - unique, indexed: boolean, default_value → key, indexes and DEFAULT,
  //                          built CONCURRENTLY after the rest (not relations)
  //
  // Operations apply in the order: type → required → rename. Type change
  // first because the USING clause references the *current* column name.
  // Rename last so a downstream error doesn't leave us with a column that
  // has the new name but stale type metadata.
  //
  // Relation fields (m2o, reference, o2m, m2m):
  //   - rename: supported; we also update zvd_relations.source_field.
  //     For m2o/reference the FK column lives on the source table so we
  //     rename it physically; for o2m/m2m the source field is metadata
  //     (the FK lives on the target / junction table) so it's a
  //     metadata-only rename.
  //   - type/required: not supported here. Use the relation-edit flow
  //     for cardinality changes.
  app.patch(
    '/:name/fields/:field',
    zValidator(
      'json',
      z
        .object({
          new_name: z.string().regex(SAFE_NAME_RE, 'lowercase, snake_case').optional(),
          new_type: z
            .string()
            .regex(/^[a-z][a-z0-9_]*$/, 'lowercase identifier')
            .optional(),
          required: z.boolean().optional(),
          unique: z.boolean().optional(),
          indexed: z.boolean().optional(),
          // null removes the field's own default.
          default_value: z
            .union([
              z.string(),
              z.number(),
              z.boolean(),
              z.null(),
              z.array(z.unknown()),
              z.record(z.string(), z.unknown()),
            ])
            .refine((v) => JSON.stringify(v).length <= 10_000, 'At most 10000 characters')
            .optional(),
          // A computed field's formula (ADR 0089).
          expression: z.string().max(10_000).optional(),
          // The collections an m2a field links to; null allows any (ADR 0090).
          related_collections: z.array(z.string().max(100)).nullable().optional(),
          // ADR 0073: replaces the field's whole map; `{}` removes every translation.
          translations: FieldTranslationsSchema.optional(),
          // ADR 0106: whether the record opens the file it owns in this field.
          opens_file: z.boolean().optional(),
        })
        .refine((d) => Object.values(d).some((v) => v !== undefined), {
          message: 'At least one change must be provided',
        }),
    ),
    async (c) => {
      const body = c.req.valid('json');
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const user = c.get('user' as never) as any;
      const collection = c.req.param('name');
      const field = c.req.param('field');
      // Metadata only, written first under the field's current name; a column
      // change in the same body then reads the stored fields as usual.
      const saveSetting = async (key: string, value: unknown, audited: Record<string, unknown>) => {
        const fields = ((await DDLManager.getCollection(db, collection))?.fields ?? []) as Array<
          Record<string, unknown>
        >;
        const next = fields.map((f) => {
          if (f.name !== field) return f;
          const { [key]: _, ...rest } = f;
          return value === undefined ? rest : { ...rest, [key]: value };
        });
        await DDLManager.updateCollectionMetadata(db, collection, { fields: next as never });
        DDLManager.invalidateCache(collection);
        announceSchemaChange(collection, 'alter');
        await auditLog(db, {
          type: 'settings.changed',
          userId: user?.id,
          resourceId: collection,
          resourceType: 'collection_field',
          metadata: { ...audited, field },
        });
      };
      if (body.translations !== undefined || body.opens_file !== undefined) {
        // Who opens a field's files is the administrator's on every collection
        // (ADR 0106); the texts of an extension's field are the extension's.
        if (body.translations !== undefined) {
          const owned = await ownedStructureRefusal(db, [collection]);
          if (owned) return c.json({ error: owned.message }, owned.status);
        }
        const def = await DDLManager.getCollection(db, collection);
        const current = ((def?.fields ?? []) as Array<Record<string, unknown>>).find(
          (f) => f.name === field,
        );
        if (!current)
          return c.json({ error: `Field '${field}' not found in '${collection}'` }, 404);
        if (body.opens_file && !ownedFileFields(def).includes(field)) {
          return c.json(
            { error: `Field '${field}' does not own its files (ownsFile), so it cannot open them` },
            422,
          );
        }
        if (body.translations !== undefined) {
          const checked = z
            .object({ options: z.unknown(), translations: FieldTranslationsSchema })
            .superRefine(refineChoiceLabels)
            .safeParse({ options: current.options, translations: body.translations });
          if (!checked.success) {
            return c.json({ error: 'Invalid translations', errors: checked.error.issues }, 400);
          }
          await saveSetting(
            'translations',
            Object.keys(body.translations).length ? body.translations : undefined,
            { action: 'translations' },
          );
        }
        if (body.opens_file !== undefined) {
          await saveSetting('opensFile', body.opens_file || undefined, {
            action: 'opens_file',
            on: body.opens_file,
          });
        }
        const rest = { ...body, translations: undefined, opens_file: undefined };
        if (Object.values(rest).every((v) => v === undefined)) return c.json({ success: true });
      }
      const change = {
        newName: body.new_name,
        newType: body.new_type,
        required: body.required,
        unique: body.unique,
        indexed: body.indexed,
        defaultValue: body.default_value,
        expression: body.expression,
        relatedCollections: body.related_collections,
      };
      try {
        // A retype or a new formula can rewrite the table, about 10 s per million rows: it is a
        // job, answered 202 like a new collection (DR-36). Everything the
        // engine would refuse is refused here first, with its status.
        if (body.new_type !== undefined || body.expression !== undefined) {
          if (body.required === true) await refuseRequiredKey(db, collection, field);
          await checkFieldChange(db, collection, field, change);
          const jobId = await enqueueDDLJob(db, 'alter_field', {
            collection,
            field,
            change,
            userId: user?.id,
          });
          return c.json(
            {
              success: true,
              message: `Field '${field}' of '${collection}' is being changed`,
              job_id: jobId,
            },
            202,
          );
        }
        const result = await runAlterField(db, collection, field, change, user?.id);
        await auditLog(db, fieldChangeAudit(collection, field, result, user?.id));
        return c.json({ success: true, ...result });
      } catch (error) {
        if (error instanceof FieldChangeError)
          return c.json({ error: error.message }, error.status);
        return c.json(
          { error: error instanceof Error ? error.message : 'Failed to modify field' },
          400,
        );
      }
    },
  );

  // DELETE /:name/fields/:field — Remove a field
  app.delete('/:name/fields/:field', async (c) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = c.get('user' as never) as any;
    try {
      await dropField(db, c.req.param('name'), c.req.param('field'));
      recordSchemaMigration({
        op: 'dropField',
        collection: c.req.param('name'),
        field: c.req.param('field'),
      });
      await auditLog(db, {
        type: 'settings.changed',
        userId: user?.id,
        resourceId: c.req.param('name'),
        resourceType: 'collection_field',
        metadata: { action: 'removed', field: c.req.param('field') },
      });
      return c.json({ success: true });
    } catch (error) {
      if (error instanceof FieldChangeError) return c.json({ error: error.message }, error.status);
      return c.json(
        { error: error instanceof Error ? error.message : 'Failed to delete field' },
        400,
      );
    }
  });

  return app;
}
