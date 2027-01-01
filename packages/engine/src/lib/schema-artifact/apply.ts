/**
 * Schema as code, step 3a (docs/engine/rfc-schema-as-code.md §6): apply.
 *
 * `applySchema` makes the instance match the files, for the steps the plan
 * gives an `op`: creating collections, adding fields, collection settings,
 * field order, row rules, column permissions, validation rules and their
 * groups, roles and global grants. Anything else in the plan — a drop, a field
 * alteration, a relation — refuses the whole apply before a single change, so a
 * half-applied file set is never the result of an unsupported step.
 *
 * Each op runs through the functions the collection and permission routes
 * use (`runCreateCollection`, `runAddField`, `updateCollectionMetadata`, the
 * Casbin enforcer), under one advisory lock so two applies cannot interleave.
 */

import type { z } from 'zod';
import type { Database } from '../../db/index.js';
import { withAdvisoryLock } from '../../db/advisory-lock.js';
import { auditLog } from '../audit.js';
import {
  alterField,
  announceSchemaChange,
  keepsColumn,
  createRelation,
  reservedRelationField,
  FieldChangeError,
  queueRuleIndexes,
  RelationSchema,
  dropField,
  BareCollectionSchema,
  type CollectionDefinition,
  CollectionSchema,
  DDLManager,
  dropWidenedPermit,
  type FIELD_PERMITS,
  FieldSchema,
  fieldTypeRegistry,
  hasWrittenBy,
  putFieldPermit,
  isOperatorField,
  OPERATOR_FIELD_PREFIX,
  reachNotExtensions,
  ReachRefusal,
  runAddField,
  runCreateCollection,
  schemaChangeRefusal,
  RESERVED_FIELD_NAMES,
  updateRelation,
  widensLinks,
  writtenByNeedsOwner,
} from '../data/index.js';
import { toJsonb } from '../jsonb.js';
import {
  createRlsPolicy,
  deleteColumnPermission,
  deleteRole,
  ENGINE_SEEDED_ROLES,
  deleteRlsPolicy,
  getEnforcer,
  invalidateAllPermissionCaches,
  putColumnPermission,
  reconcilePolicies,
  revalidateSocketsEverywhere,
  revokeDefaultGrant,
  UnenforceableRuleError,
  updateRlsPolicy,
} from '../tenancy/index.js';
import { invalidateRulesCache, ruleConfigRefusal } from '../validation-engine.js';
import { exportSchema, memberKey } from './export.js';
import { sql } from 'kysely';
import { sqlState } from '../../db/bun-sql-quirks.js';
import {
  type ApplyOp,
  type MigrationOp,
  extensionEntriesOnly,
  type PlanStep,
  planSchema,
  SchemaFileError,
  withFieldLinks,
} from './plan.js';

/** An op after `prepare`: its definition parsed into the shape the engine takes. */
type Field = z.infer<typeof FieldSchema>;
type Prepared =
  | {
      kind: 'createCollection';
      definition: CollectionDefinition;
      defaultGrants: boolean;
      bare?: true;
    }
  | { kind: 'addField'; collection: string; field: Field }
  | { kind: 'alterField'; collection: string; field: Field; keys: string[] }
  | {
      kind: 'putRelation';
      data: z.infer<typeof RelationSchema>;
      fields: { source?: Field; target?: Field };
    }
  | Exclude<ApplyOp, { kind: 'createCollection' | 'addField' | 'alterField' | 'putRelation' }>;

/** The plan has steps `apply` cannot run yet; nothing was changed. */
export class SchemaApplyRefused extends Error {
  constructor(
    public readonly steps: PlanStep[],
    why = `apply cannot run ${steps.length} step(s) yet`,
  ) {
    super(
      `${why}, so it changed nothing: ` +
        steps.map((s) => `${s.change} ${s.target} ${s.action}`).join('; '),
    );
  }
}

/**
 * The plan that makes this instance match `files` (`planSchema`), with every
 * grant and revoked default on an object the instance will not have left
 * without an op: apply refuses the plan before any step runs (ADR 0002 step 5),
 * where the database would refuse the rule (migration 116) after the steps
 * before it ran. The instance will have the collections its files declare, and
 * every object the database admits now (`zveltio_rule_object_exists`) but an
 * instance collection the files leave out.
 */
export async function planInstanceSchema(
  db: Database,
  files: Record<string, unknown>,
): Promise<PlanStep[]> {
  const current = await exportSchema(db);
  const steps = planSchema(current, files, await appliedMigrations(db));
  const object = (s: PlanStep) =>
    s.op?.kind === 'grant' || s.op?.kind === 'revokeDefault' ? s.op.resource : undefined;
  const asked = [...new Set(steps.map(object).filter((o): o is string => o !== undefined))];
  if (asked.length === 0) return steps;
  const collection = (path: string) => /^collections\/([^/]+)\.json$/.exec(path)?.[1] ?? [];
  const declared = new Set(Object.keys(files).flatMap(collection));
  const exported = new Set(Object.keys(current).flatMap(collection));
  const { rows } = await sql<{ o: string }>`
    SELECT o FROM (VALUES ${sql.join(asked.map((o) => sql`(${o})`))}) AS v(o)
     WHERE zveltio_rule_object_exists(o)`.execute(db);
  const target = new Set([...declared, ...rows.map((r) => r.o).filter((o) => !exported.has(o))]);
  return steps.map((s) => {
    const o = object(s);
    if (o === undefined || target.has(o)) return s;
    const { op: _refused, ...step } = s;
    return { ...step, action: `${s.action} (${o} is no collection this instance will have)` };
  });
}

/** Migration id → checksum, for every schema migration this instance ran. */
export async function appliedMigrations(db: Database): Promise<Map<string, string>> {
  const rows = await sql<{ id: string; checksum: string }>`
    SELECT id, checksum FROM zv_schema_migrations`.execute(db);
  return new Map(rows.rows.map((r) => [r.id, r.checksum]));
}

const ROLE_NAME = /^[a-z][a-z0-9_-]*$/;

function checkFields(target: string, fields: { name: string; type: string }[]) {
  for (const f of fields) {
    if (RESERVED_FIELD_NAMES.has(f.name))
      throw new SchemaFileError(`${target}: "${f.name}" is a system column`);
    if (!fieldTypeRegistry.has(f.type)) {
      throw new SchemaFileError(`${target}: field ${f.name} has unknown type "${f.type}"`);
    }
  }
}

function parsed<T>(
  target: string,
  result:
    | { success: true; data: T }
    | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } },
): T {
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  throw new SchemaFileError(`${target}: ${issue.path.join('.') || 'value'}: ${issue.message}`);
}

/** Does `op` add, change or remove a `writtenBy` flag? */
function setsWrittenBy(op: ApplyOp): boolean {
  const flagged = (f?: Record<string, unknown>) => f?.writtenBy !== undefined;
  switch (op.kind) {
    case 'createCollection':
      return hasWrittenBy(op.definition);
    case 'addField':
      return flagged(op.field);
    case 'alterField':
      return op.keys.includes('writtenBy');
    case 'setCollection':
      return op.key === 'writtenBy';
    case 'putRelation':
      return flagged(op.fields.source) || flagged(op.fields.target);
    default:
      return false;
  }
}

/** Does `op` set a reach (ADR 0074)? */
function setsReach(op: ApplyOp): boolean {
  if (op.kind === 'setReach') return true;
  if (op.kind !== 'createCollection') return false;
  return op.definition.readReach !== undefined || op.definition.writeReach !== undefined;
}

/** Validates one op before anything runs, and returns it in the shape the engine takes. */
async function prepare(
  db: Database,
  step: PlanStep,
  op: ApplyOp,
  owner: string | undefined,
): Promise<Prepared> {
  const target = `${step.target} ${step.action}`;
  // An extension's setting, from its own collection files only.
  if (!owner && setsWrittenBy(op)) throw new SchemaFileError(writtenByNeedsOwner(target));
  // ADR 0074 decision 2: the instance's setting, never an extension's files.
  if (owner && setsReach(op)) throw new SchemaFileError(reachNotExtensions(target));
  switch (op.kind) {
    case 'createCollection': {
      // A file whose every field is a relation's (an m2o closing a cycle,
      // say) creates the collection bare; its relations add the fields.
      const definition = parsed(
        target,
        (op.bare ? BareCollectionSchema : CollectionSchema).safeParse(op.definition),
      ) as CollectionDefinition;
      checkFields(target, definition.fields);
      // The export leaves engine, extension and BYOD collections out, so the
      // plan cannot tell a new name from one of those; the catalog can.
      const taken = await db
        .selectFrom('zvd_collections')
        .select('name')
        .where('name', '=', definition.name)
        .executeTakeFirst();
      if (taken || (await DDLManager.tableExists(db, definition.name))) {
        throw new SchemaFileError(
          owner
            ? `${target}: a collection or table named ${definition.name} exists and extension "${owner}" does not own it`
            : `${target}: a collection or table named ${definition.name} exists outside the schema files`,
        );
      }
      // ADR 0012: an extension's setting. An instance withholds a default with
      // roles.json `revokedDefaults`.
      const { defaultGrants } = op.definition;
      if (defaultGrants !== undefined && (!owner || typeof defaultGrants !== 'boolean')) {
        throw new SchemaFileError(
          owner
            ? `${target}: defaultGrants must be true or false`
            : `${target}: defaultGrants is an extension collection's setting; withhold a default with roles.json revokedDefaults`,
        );
      }
      return {
        ...op,
        definition,
        defaultGrants: defaultGrants !== false,
      };
    }
    case 'addField': {
      const field = parsed(target, FieldSchema.safeParse(op.field));
      checkFields(target, [field]);
      return { ...op, field };
    }
    case 'createRole':
      if (!ROLE_NAME.test(op.name)) {
        throw new SchemaFileError(`${target}: role name must be lowercase letters, digits, _ or -`);
      }
      return op;
    case 'grant':
      if (!ROLE_NAME.test(op.role) || !op.resource || !op.action) {
        throw new SchemaFileError(
          `${target}: a grant needs a valid role, a resource and an action`,
        );
      }
      return op;
    case 'setRole':
    case 'revoke':
    case 'revokeDefault':
    case 'setCollection':
    case 'setReach':
    case 'reorderFields':
    case 'intoSecret':
    case 'retype':
      return op;
    case 'putEntry':
    case 'removeEntry':
      checkEntry(target, op.list, op.entry);
      return op;
    case 'alterField':
      return { ...op, field: parsed(target, FieldSchema.safeParse(op.field)) };
    case 'putRelation': {
      const e = op.entry;
      const data = parsed(
        target,
        RelationSchema.safeParse({
          name: e.name,
          type: e.type,
          source_collection: op.collection,
          source_field: e.field,
          target_collection: e.target,
          // Only an o2m names a column on the target; for the others the
          // engine sets it (`id`).
          target_field: e.type === 'o2m' ? e.targetField : undefined,
          on_delete: e.onDelete ?? undefined,
          on_update: e.onUpdate ?? undefined,
          metadata: e.metadata ?? undefined,
        }),
      );
      const reserved = reservedRelationField(data);
      if (reserved) throw new SchemaFileError(`${target}: "${reserved}" is a system column`);
      const def = (f?: Record<string, unknown>) => f && parsed(target, FieldSchema.safeParse(f));
      return {
        kind: 'putRelation',
        data,
        fields: { source: def(op.fields.source), target: def(op.fields.target) },
      };
    }
    case 'migration': {
      const c = op.change;
      if (c.op === 'changeFieldType' && !fieldTypeRegistry.has(c.to)) {
        throw new SchemaFileError(`${target}: unknown type "${c.to}"`);
      }
      if (c.op === 'renameField' && RESERVED_FIELD_NAMES.has(c.to)) {
        throw new SchemaFileError(`${target}: "${c.to}" is a system column`);
      }
      if (c.op === 'dropRole') {
        // A role the engine seeds holds every tenant's admins and members;
        // dropping it takes their access, and the next boot seeds it back.
        // One the instance never had (`noop`) has no row to look for.
        const custom =
          !ENGINE_SEEDED_ROLES.includes(c.role) &&
          (op.noop ||
            (await db
              .selectFrom('zv_roles')
              .select('name')
              .where('name', '=', c.role)
              .executeTakeFirst()));
        if (!custom) throw new SchemaFileError(`${target}: ${c.role} is not a custom role`);
      }
      if (c.op === 'dropCollection') {
        // The plan cannot see a collection the export leaves out, so it lets
        // the name through (a rerun finds it gone). The catalog can: an engine,
        // extension or BYOD collection is not the files' to drop, and a
        // schema-locked one is refused here as `DELETE /api/collections` does.
        const meta = await db
          .selectFrom('zvd_collections')
          .select(['is_system', 'owner_extension'])
          .where('name', '=', c.collection)
          .executeTakeFirst();
        const why =
          meta?.is_system || meta?.owner_extension
            ? `Collection '${c.collection}' is an engine or extension collection.`
            : (await schemaChangeRefusal(db, c.collection, 'drop'))?.message;
        if (why) throw new SchemaFileError(`${target}: ${why}`);
      }
      return op;
    }
  }
}

const fieldsOf = async (db: Database, collection: string) => {
  const col = await DDLManager.getCollection(db, collection);
  return (
    typeof col?.fields === 'string' ? JSON.parse(col.fields) : (col?.fields ?? [])
  ) as CollectionDefinition['fields'];
};

/**
 * Runs one migration op through the function its route uses. Each is a no-op
 * when its effect is already there, so an apply that failed part-way through
 * a migration can run it again from the top.
 */
async function migrate(db: Database, op: MigrationOp, owner: string | undefined) {
  if (op.op === 'dropRole') return deleteRole(db, op.role);
  if (op.op === 'dropCollection') {
    if (!(await DDLManager.getCollection(db, op.collection))) return;
    await DDLManager.dropCollection(db, op.collection);
    return announceSchemaChange(op.collection, 'drop');
  }
  const field = (await fieldsOf(db, op.collection)).find(
    (f) => f.name === (op.op === 'renameField' ? op.from : op.field),
  );
  if (!field) return;
  if (op.op === 'renameField') {
    await alterField(db, op.collection, op.from, { newName: op.to }, owner);
  } else if (op.op === 'changeFieldType') {
    if (field.type !== op.to) {
      await alterField(db, op.collection, op.field, { newType: op.to }, owner);
    }
  } else {
    await dropField(db, op.collection, op.field, owner);
  }
}

const str = (v: unknown) => typeof v === 'string' && v !== '';
const optional = (v: unknown, type: string) => v === undefined || v === null || typeof v === type;

/** What each list entry needs (text), and may hold, as `exportSchema` writes them. */
const ENTRY_KEYS = {
  rowRules: {
    needs: ['role', 'field', 'op', 'value'],
    may: { enabled: 'boolean', description: 'string' },
  },
  columnPermissions: { needs: ['role', 'column'], may: { read: 'boolean', write: 'boolean' } },
  fieldPermits: { needs: ['field', 'permit'], may: {} },
  validation: {
    needs: ['field', 'rule', 'message'],
    may: { description: 'string', active: 'boolean' },
  },
} as const;

/** The first key of an entry that is missing or has the wrong type, in words; null when none. */
function entryProblem(list: keyof typeof ENTRY_KEYS, e: Record<string, unknown>): string | null {
  const { needs, may } = ENTRY_KEYS[list];
  for (const key of needs) {
    if (e[key] === undefined) return `${key} is missing`;
    if (!str(e[key])) return `${key} must be a non-empty string`;
  }
  for (const [key, type] of Object.entries(may)) {
    if (!optional(e[key], type)) return `${key} must be a ${type}`;
  }
  return null;
}

function checkEntry(target: string, list: string, e: Record<string, unknown>) {
  // The plan checked a group's keys, and that each member is a rule in the files;
  // and an index's fields.
  if (list === 'validationGroups' || list === 'indexes') return;
  const problem = entryProblem(list as keyof typeof ENTRY_KEYS, e);
  if (problem) throw new SchemaFileError(`${target}: ${problem}`);
  if (list === 'validation') {
    // The same check the validation rules API runs before storing a rule.
    const refusal = ruleConfigRefusal(String(e.rule), e.config);
    if (refusal) throw new SchemaFileError(`${target}: ${refusal}`);
  }
}

type Entry = Record<string, unknown>;

/** The extension's own of several equal ones: nothing stops two rows with one key. */
async function findRowRule(db: Database, collection: string, e: Entry, owner?: string) {
  const r = await sql<{ id: string }>`
    SELECT id FROM zvd_rls_policies
     WHERE collection = ${collection} AND role = ${e.role} AND filter_field = ${e.field}
       AND filter_op = ${e.op} AND filter_value_source = ${e.value}
     ORDER BY (owner_extension IS NOT DISTINCT FROM ${owner ?? null}) DESC, created_at, id`.execute(
    db,
  );
  return r.rows[0]?.id;
}

const findColumnPermission = (db: Database, collection: string, e: Entry) =>
  db
    .selectFrom('zvd_column_permissions')
    .select('id')
    .where('collection_name', '=', collection)
    .where('column_name', '=', String(e.column))
    .where('role', '=', String(e.role))
    .executeTakeFirst()
    .then((r) => r?.id);

// Migration 098 keeps one instance rule per key, so this answers one id or none.
const findValidation = (db: Database, collection: string, e: Entry) =>
  db
    .selectFrom('zv_validation_rules')
    .select('id')
    .where('collection', '=', collection)
    .where('field_name', '=', String(e.field))
    .where('rule_type', '=', String(e.rule))
    // The file holds instance rules; a tenant's own rule with the same key is not one.
    .where('tenant_id', 'is', null)
    .where(sql<boolean>`COALESCE(rule_config, 'null'::jsonb) = ${toJsonb(e.config ?? null)}`)
    .executeTakeFirst()
    .then((r) => r?.id);

/**
 * A group as `ctx.internals.writeValidationRuleGroup` writes it, keyed by its
 * name. Each member is resolved here to this instance's rule id: the instance
 * rule on the group's field with that rule and config, which the steps before
 * this one put.
 */
async function putRuleGroup(
  db: Database,
  collection: string,
  e: Entry,
  userId?: string,
  owner?: string,
) {
  const ids: string[] = [];
  for (const m of (e.rules as Entry[] | undefined) ?? []) {
    const found = await findValidation(db, collection, { ...m, field: e.field });
    if (!found) {
      throw new SchemaFileError(
        `${collection} validation group ${e.name}: no instance rule ${memberKey(m)} on ${e.field}`,
      );
    }
    ids.push(found);
  }
  await sql`
    INSERT INTO zvd_validation_rule_groups
      (name, collection, field_name, description, logic, rule_ids, is_active, created_by, owner_extension)
    VALUES (${e.name}, ${collection}, ${e.field}, ${e.description ?? null}, ${e.logic ?? 'AND'},
            ${[...new Set(ids)]}::uuid[], ${e.active !== false}, ${userId ?? 'schema-apply'}, ${owner ?? null})
    ON CONFLICT (collection, name) DO UPDATE
      SET field_name = EXCLUDED.field_name, description = EXCLUDED.description,
          logic = EXCLUDED.logic, rule_ids = EXCLUDED.rule_ids, is_active = EXCLUDED.is_active,
          owner_extension = EXCLUDED.owner_extension`.execute(db);
}

/**
 * A unique key over several fields, `(tenant_id, …fields)` like a field's own,
 * built or dropped the way `alterField` builds a field's. Its fields exist by
 * now: relations and fields run before every list entry.
 */
async function setIndex(db: Database, collection: string, e: Entry, on: boolean) {
  const names = e.fields as string[];
  const key = `${collection} unique index (${names.join(', ')})`;
  if (on) {
    const fields = await fieldsOf(db, collection);
    for (const n of names) {
      const type = fields.find((f) => f.name === n)?.type;
      if (!type || fieldTypeRegistry.get(type)?.db.virtual) {
        throw new SchemaFileError(`${key}: ${n} has no column`);
      }
    }
  }
  try {
    await DDLManager.setTenantUniqueKey(db, DDLManager.getTableName(collection), names, on);
  } catch (err) {
    if (sqlState(err) === '23505') {
      throw new SchemaFileError(`${key}: rows already repeat these values within a tenant`);
    }
    throw err;
  }
}

/** Adds an entry, or changes the one with its natural key (the plan's `id`). */
async function putEntry(
  db: Database,
  collection: string,
  list: string,
  e: Entry,
  userId: string | undefined,
  owner: string | undefined,
) {
  if (list === 'indexes') await setIndex(db, collection, e, true);
  else if (list === 'validationGroups') {
    await putRuleGroup(db, collection, e, userId, owner);
    invalidateRulesCache(collection);
  } else if (list === 'rowRules') {
    const id = await findRowRule(db, collection, e, owner);
    const is_enabled = e.enabled !== false;
    // ponytail: updateRlsPolicy COALESCEs, so a description removed from the file stays; clear it in Studio.
    const description = (e.description as string | undefined) ?? undefined;
    if (id) await updateRlsPolicy(id, { is_enabled, description }, owner);
    else {
      await createRlsPolicy(
        {
          collection,
          role: String(e.role),
          filter_field: String(e.field),
          filter_op: String(e.op),
          filter_value_source: String(e.value),
          is_enabled,
          description,
        },
        owner,
      );
    }
    await queueRuleIndexes(db, collection);
  } else if (list === 'columnPermissions') {
    await putColumnPermission(
      db,
      {
        collection_name: collection,
        column_name: String(e.column),
        role: String(e.role),
        can_read: e.read !== false,
        can_write: e.write !== false,
      },
      owner,
    );
  } else if (list === 'fieldPermits') {
    await putFieldPermit(db, {
      collection_name: collection,
      field_name: String(e.field),
      // The plan refused any other.
      permit: e.permit as (typeof FIELD_PERMITS)[number],
    });
  } else {
    const values = {
      error_message: e.message as string,
      nl_description: (e.description as string | undefined) ?? null,
      is_active: e.active !== false,
      owner_extension: owner ?? null,
    };
    const id = await findValidation(db, collection, e);
    if (id) {
      await db
        .updateTable('zv_validation_rules')
        .set({ ...values, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
    } else {
      await db
        .insertInto('zv_validation_rules')
        .values({
          ...values,
          collection,
          field_name: String(e.field),
          rule_type: String(e.rule),
          rule_config: toJsonb(e.config ?? null),
        })
        .execute();
    }
    invalidateRulesCache(collection);
  }
}

/**
 * Creates the relation, or — when one already holds its field (a collection
 * created with an m2o field registers one) — sets what `PATCH /api/relations`
 * sets: its name, its actions and its metadata.
 */
async function putRelation(
  db: Database,
  data: z.infer<typeof RelationSchema>,
  fields: { source?: Field; target?: Field },
  owner: string | undefined,
) {
  const existing = await db
    .selectFrom('zvd_relations')
    .selectAll()
    .where('source_collection', '=', data.source_collection)
    .where('source_field', '=', data.source_field)
    .executeTakeFirst();
  if (!existing) {
    await createRelation(db, data, fields, owner);
    return;
  }
  await updateRelation(db, existing, data);
}

async function removeEntry(
  db: Database,
  collection: string,
  list: string,
  e: Entry,
  owner: string | undefined,
) {
  if (list === 'indexes') await setIndex(db, collection, e, false);
  else if (list === 'validationGroups') {
    await sql`DELETE FROM zvd_validation_rule_groups
               WHERE collection = ${collection} AND name = ${e.name}`.execute(db);
    invalidateRulesCache(collection);
  } else if (list === 'rowRules') {
    const id = await findRowRule(db, collection, e, owner);
    if (id) await deleteRlsPolicy(id);
  } else if (list === 'columnPermissions') {
    const id = await findColumnPermission(db, collection, e);
    if (id) await deleteColumnPermission(db, id);
  } else if (list === 'fieldPermits') {
    await db
      .deleteFrom('zv_field_permits')
      .where('collection_name', '=', collection)
      .where('field_name', '=', String(e.field))
      .where('permit', '=', String(e.permit))
      .execute();
  } else {
    const id = await findValidation(db, collection, e);
    if (id) await db.deleteFrom('zv_validation_rules').where('id', '=', id).execute();
    invalidateRulesCache(collection);
  }
}

async function run(
  db: Database,
  op: Prepared,
  userId: string | undefined,
  owner: string | undefined,
): Promise<void> {
  switch (op.kind) {
    case 'createCollection':
      // The owner is written in the create's own transaction (ADR 0012).
      return runCreateCollection(
        db,
        op.definition,
        owner ? { extension: owner, defaultGrants: op.defaultGrants } : undefined,
        op.bare ? { bare: true } : undefined,
      );
    case 'addField':
      return runAddField(db, op.collection, op.field, owner);
    case 'intoSecret': {
      // A unique key or an index goes in the same change: a secret holds
      // ciphertext under a random IV, and `alterField` refuses one that keeps them.
      const field = (await fieldsOf(db, op.collection)).find((f) => f.name === op.field);
      await alterField(
        db,
        op.collection,
        op.field,
        {
          newType: 'secret',
          ...(field?.unique ? { unique: false } : {}),
          ...(field?.indexed ? { indexed: false } : {}),
        },
        owner,
      );
      return;
    }
    case 'retype': {
      // Asked again of the field as it is now, not as it was planned.
      const was = (await fieldsOf(db, op.collection)).find((f) => f.name === op.field)?.type;
      if (!keepsColumn(was, op.to)) {
        throw new SchemaFileError(
          `${op.collection}.${op.field}: ${String(was)} → ${op.to} does not keep its column`,
        );
      }
      return void (await alterField(db, op.collection, op.field, { newType: op.to }, owner));
    }
    case 'setCollection':
      await DDLManager.updateCollectionMetadata(db, op.collection, { [op.key]: op.value });
      return announceSchemaChange(op.collection, 'alter');
    case 'setReach': {
      const { readReach, writeReach } = op;
      try {
        await DDLManager.setReach(db, op.collection, { readReach, writeReach });
      } catch (err) {
        if (err instanceof ReachRefusal)
          throw new SchemaFileError(`${op.collection}: ${err.message}`);
        throw err;
      }
      announceSchemaChange(op.collection, 'alter');
      // Open subscriptions re-resolve their reach, as on a change through /api/tenants.
      return revalidateSocketsEverywhere();
    }
    case 'createRole':
      await db
        .insertInto('zv_roles')
        .values({ name: op.name, description: op.description ?? null })
        .execute();
      return;
    case 'setRole':
      await db
        .updateTable('zv_roles')
        .set({ description: op.description })
        .where('name', '=', op.name)
        .execute();
      return;
    case 'grant':
      // Domain '*': roles.json holds global grants only (RFC §4.2).
      await (await getEnforcer()).addPolicy(op.role, '*', op.resource, op.action);
      return;
    case 'revoke':
      await (await getEnforcer()).removePolicy(op.role, '*', op.resource, op.action);
      return;
    case 'revokeDefault':
      return revokeDefaultGrant(op.role, op.resource, op.action);
    case 'reorderFields': {
      const fields = await fieldsOf(db, op.collection);
      const at = (n: string) => {
        const i = op.order.indexOf(n);
        return i === -1 ? op.order.length : i;
      };
      await DDLManager.updateCollectionMetadata(db, op.collection, {
        fields: [...fields].sort((a, b) => at(a.name) - at(b.name)),
      });
      return announceSchemaChange(op.collection, 'alter');
    }
    case 'migration':
      try {
        // The plan found nothing for it to act on: recorded, not run.
        if (!op.noop) await migrate(db, op.change, owner);
      } catch (err) {
        // The migrations before this one are recorded and stay applied.
        throw new SchemaFileError(`migration ${op.id}: ${(err as Error).message}`);
      }
      if (op.last) {
        await sql`INSERT INTO zv_schema_migrations (id, checksum, applied_by)
                  VALUES (${op.id}, ${op.checksum}, ${userId ?? null})
                  ON CONFLICT (id) DO NOTHING`.execute(db);
      }
      return;
    case 'alterField': {
      const columnKeys = ['required', 'unique', 'indexed', 'defaultValue'];
      const has = (k: string) => op.keys.includes(k);
      // A formula is its column's; `result` cannot change (the plan has no op for it).
      const formula = op.field.type === 'computed' && has('options');
      if (columnKeys.some(has) || formula) {
        await alterField(
          db,
          op.collection,
          op.field.name,
          {
            expression: formula ? String(op.field.options?.expression) : undefined,
            required: has('required') ? op.field.required : undefined,
            unique: has('unique') ? op.field.unique : undefined,
            indexed: has('indexed') ? op.field.indexed : undefined,
            // Gone from the file: the field's own default goes too.
            defaultValue: has('defaultValue') ? (op.field.defaultValue ?? null) : undefined,
          },
          owner,
        );
      }
      const rest = op.keys.filter((k) => !columnKeys.includes(k));
      if (!rest.length) return;
      // label, description, options: what the field says about itself, not
      // its column — metadata only, like Studio's field editor.
      const stored = await fieldsOf(db, op.collection);
      const was = stored.find((f) => f.name === op.field.name);
      const fields = stored.map((f) =>
        f.name === op.field.name
          ? Object.fromEntries(
              Object.entries({
                ...f,
                ...Object.fromEntries(rest.map((k) => [k, op.field[k as keyof Field]])),
              }).filter(([, v]) => v !== undefined),
            )
          : f,
      ) as CollectionDefinition['fields'];
      // Before the list grows, so no write finds both.
      if (owner && was?.type === 'm2a' && widensLinks(was.options, op.field.options)) {
        await dropWidenedPermit(db, op.collection, op.field.name);
      }
      await DDLManager.updateCollectionMetadata(db, op.collection, { fields });
      DDLManager.invalidateCache(op.collection);
      return announceSchemaChange(op.collection, 'alter');
    }
    case 'putRelation':
      return putRelation(db, op.data, op.fields, owner);
    case 'putEntry':
      // A row rule is checked against the columns it names, which an earlier
      // step may have added, so only now; the steps before it stay applied.
      return putEntry(db, op.collection, op.list, op.entry, userId, owner).catch((err) => {
        if (err instanceof UnenforceableRuleError) {
          throw new SchemaFileError(`${op.collection} row rule: ${err.message}`);
        }
        throw err;
      });
    case 'removeEntry':
      return removeEntry(db, op.collection, op.list, op.entry, owner);
  }
}

/** For tests: one prepared op, as `applySchema` runs it. */
export const runApplyOp = run;
/** For tests: the checks `applySchema` runs on one op before its first change. */
export const prepareApplyOp = prepare;

/**
 * The plan for an extension's declared collections (`collections/<name>.json`
 * only, ADR 0012), made against what it owns: the instance's other collections
 * are out of scope, so their absence from the files is not a drop, and its
 * roles are the instance's, so no grant changes. A declared collection the
 * extension no longer declares is a drop, which has no op here.
 */
export async function planExtensionSchema(
  db: Database,
  owner: string,
  files: Record<string, unknown>,
): Promise<PlanStep[]> {
  const stray = Object.keys(files).filter((p) => !p.startsWith('collections/'));
  if (stray.length) {
    throw new SchemaFileError(`${owner}: an extension declares collections only, not ${stray[0]}`);
  }
  const current = await exportSchema(db, { owner });
  const own = await exportSchema(db, { owner, ownEntries: true });
  // Of its rules, permissions and validation, those its loads wrote; the others
  // are an operator's, out of its plan (amendment 1, point 5).
  const wanted: Record<string, unknown> = { ...files };
  const declared = await db
    .selectFrom('zvd_collections')
    .select(['name', 'declared_file'])
    .where('owner_extension', '=', owner)
    .execute();
  for (const { name, declared_file } of declared) {
    const path = `collections/${name}.json`;
    if (!current[path]) continue;
    const split = extensionEntriesOnly(
      current[path],
      own[path],
      typeof declared_file === 'string' ? JSON.parse(declared_file) : declared_file,
      wanted[path],
    );
    current[path] = split.current;
    if (path in wanted) wanted[path] = split.wanted;
  }
  const steps = planSchema(
    current,
    {
      ...wanted,
      'zveltio-schema.json': current['zveltio-schema.json'],
      'roles.json': current['roles.json'],
    },
    new Map(),
    { intoSecret: true },
  );
  // Read by the plan, so each file is a JSON object. An o2m puts its key on the
  // target: on a collection this extension does not declare, that is a column
  // in somebody else's table.
  for (const [path, content] of Object.entries(files)) {
    const { fields, relations, rowRules, fieldPermits } = withFieldLinks(
      undefined,
      JSON.parse(String(content)),
    ) as {
      fields?: Entry[];
      relations?: Entry[];
      rowRules?: Entry[];
      fieldPermits?: unknown;
    };
    // ADR 0102 d8: an extension declares its fields and grants itself nothing on them.
    if (fieldPermits !== undefined) {
      throw new SchemaFileError(
        `${path}: fieldPermits is the instance administrator's, through ` +
          '/api/admin/field-permits; an extension declares none (ADR 0102)',
      );
    }
    // ADR 0058 amendment (amends ADR 0016 point 2): an extension declares one
    // row rule, the owner-only one, which only narrows. `created_by` is engine
    // written (`RESERVED` in db/dynamic.ts), so no caller forges it. Any other
    // rule — `neq`, another column, a `static:` value — is business separation,
    // the operator's.
    for (const r of rowRules ?? []) {
      if (r.field !== 'created_by' || r.op !== 'eq' || r.value !== 'user_id') {
        throw new SchemaFileError(
          `${path}: row rule ${r.role}: ${r.field} ${r.op} ${r.value} — an extension declares ` +
            'only the owner-only row rule created_by eq user_id (a role may be named; ADR 0058 ' +
            "amendment, ADR 0016); any other row rule is the operator's, through /api/admin/rls",
        );
      }
    }
    // The operator's names (amendment 2): the two sets never collide.
    const named = [
      ...(fields ?? []).map((f) => f.name),
      ...(relations ?? []).flatMap((r) => [r.field, r.targetField]),
    ];
    const theirs = named.find((n) => typeof n === 'string' && isOperatorField(n));
    if (theirs) {
      throw new SchemaFileError(
        `${path}: ${theirs} starts with "${OPERATOR_FIELD_PREFIX}", which names an operator's field; an extension may not declare one`,
      );
    }
    for (const r of relations ?? []) {
      if (r.type === 'o2m' && !(`collections/${r.target}.json` in files)) {
        throw new SchemaFileError(
          `${path}: relation ${r.name} would add a column to ${r.target}, which ${owner} does not declare`,
        );
      }
    }
  }
  return steps;
}

/**
 * The plan `applySchema` would run, every op checked, changing nothing. Throws
 * what `applySchema` throws before its first change. The route answers these
 * itself before it queues the apply (DR-36); the job checks again under the lock.
 */
export async function checkSchemaApply(
  db: Database,
  files: Record<string, unknown>,
  opts: { allowDestructive?: boolean } = {},
): Promise<PlanStep[]> {
  return (await checkedPlan(db, files, opts)).steps;
}

async function checkedPlan(
  db: Database,
  files: Record<string, unknown>,
  opts: { allowDestructive?: boolean; owner?: string },
): Promise<{ steps: PlanStep[]; ops: Prepared[] }> {
  const { owner } = opts;
  const steps = owner
    ? await planExtensionSchema(db, owner, files)
    : await planInstanceSchema(db, files);
  const refused = steps.filter((s) => !s.op);
  if (refused.length) throw new SchemaApplyRefused(refused);
  // Every destructive step left has an op, so it comes from a migration
  // (RFC §6): a drop in the state diff alone has none and was refused above.
  const destructive = steps.filter((s) => s.destructive);
  if (destructive.length && !opts.allowDestructive) {
    throw new SchemaApplyRefused(destructive, 'destructive steps need --allow-destructive');
  }
  const ops: Prepared[] = [];
  for (const step of steps) {
    ops.push(await prepare(db, step, step.op as ApplyOp, owner));
  }
  return { steps, ops };
}

/**
 * Makes the instance match `files` and returns the steps it ran. Throws
 * `SchemaFileError` for a malformed or invalid file and `SchemaApplyRefused`
 * for a plan with a step it cannot run; in either case nothing is changed.
 */
export async function applySchema(
  db: Database,
  files: Record<string, unknown>,
  userId: string | undefined,
  opts: { allowDestructive?: boolean; owner?: string } = {},
): Promise<PlanStep[]> {
  const { owner } = opts;
  return withAdvisoryLock(db, 'zveltio:schema-apply', async () => {
    const { steps, ops } = await checkedPlan(db, files, opts);
    // Not one transaction: CREATE INDEX CONCURRENTLY refuses a transaction
    // block. A step that fails leaves the ones before it applied; the next
    // apply plans from what is there and carries on from that step.
    const policies = ops.some(
      (op) => op.kind === 'grant' || op.kind === 'revoke' || op.kind === 'revokeDefault',
    );
    // The plan is read from the table, and casbin skips — without touching
    // the table — a revoke its model lacks or a grant it already holds. Bring
    // the model to the table first, as the orphan prune route does.
    if (policies) await reconcilePolicies();
    try {
      for (const op of ops) await run(db, op, userId, owner);
    } catch (err) {
      // The collection routes' own refusals (a relation over an existing one,
      // a field that cannot be required) are a file problem, not a crash.
      if (err instanceof FieldChangeError) throw new SchemaFileError(err.message);
      throw err;
    } finally {
      if (policies) await invalidateAllPermissionCaches();
    }
    // What this extension's next load counts as its own entries (planExtensionSchema).
    for (const content of owner ? Object.values(files) : []) {
      const file = JSON.parse(String(content)) as { name: string };
      await db
        .updateTable('zvd_collections')
        .set({ declared_file: toJsonb(file) })
        .where('name', '=', file.name)
        .where('owner_extension', '=', String(owner))
        .execute();
    }
    if (steps.length) {
      await auditLog(db, {
        type: 'schema.applied',
        userId,
        resourceType: 'schema',
        metadata: {
          steps: steps.map((s) => `${s.change} ${s.target} ${s.action}`),
          ...(owner ? { extension: owner } : {}),
        },
      });
    }
    return steps;
  });
}
