/**
 * `zveltio schema validate`: a schema directory (schema as code, format 3,
 * docs/engine/rfc-schema-as-code.md) checked with no engine and no database.
 *
 * It refuses what `POST /api/admin/schema/plan` and `/apply` refuse on a fresh
 * instance for a reason no instance changes: the file checks of the engine's
 * `planSchema` (lib/schema-artifact/plan.ts), the checks `applySchema` runs on
 * each op before its first change (apply.ts `prepare`), and a row rule's own
 * field, operator and value source (tenancy/row-rule-policy.ts). It is a second
 * implementation by decision (ADR 0071): the engine stays the authority, and
 * packages/engine/src/tests/unit/schema-validate-parity.test.ts runs the same
 * files through both and compares every constant and shape copied here.
 *
 * What only an instance can answer is a warning, never a refusal: a field type
 * that is not a core type (an extension may register it), a validation
 * expression (the engine compiles it with CEL), a grant on an object the files
 * do not declare, a virtual collection (apply cannot create one). Not checked:
 * what needs the catalog (a name already taken, rows that repeat a new unique
 * key, a custom role to drop, a resource an operator withheld from default
 * grants), a row rule's column type, and each migration op against an
 * instance's state (a fresh one has none: an op is refused only when the files
 * never name what it acts on).
 */

import { z } from 'zod';
import { CORE_FIELD_TS_TYPES } from '../schema-codegen.js';

export interface SchemaProblem {
  /** The file's path in the schema directory, `collections/posts.json`. */
  file: string;
  message: string;
}

export interface SchemaValidation {
  /** What the engine refuses: `plan`/`apply` would answer 422. */
  errors: SchemaProblem[];
  /** What depends on the instance the files are applied to. */
  warnings: SchemaProblem[];
}

type Obj = Record<string, unknown>;

const NAME = /^[a-z][a-z0-9_]*$/;
const ROLE_NAME = /^[a-z][a-z0-9_-]*$/;
const MIGRATION_ID = /^\d{8}T\d{6}(-[a-z0-9-]+)?$/;
const RELATION_ACTIONS = ['CASCADE', 'SET NULL', 'RESTRICT', 'NO ACTION'] as const;
const LIST_KEYS = [
  'indexes',
  'relations',
  'rowRules',
  'columnPermissions',
  'fieldPermits',
  'validation',
  'validationGroups',
];
/** Collection keys a create carries (plan.ts `CREATE_KEYS`). */
const CREATE_KEYS = [
  'name',
  'displayName',
  'singularName',
  'description',
  'icon',
  'routeGroup',
  'isPermissioned',
  'sort',
  'schemaLocked',
  'defaultGrants',
  'writtenBy',
  'translations',
  'readReach',
  'writeReach',
  'fields',
];

/** data/ddl-manager.ts `CollectionTranslationsSchema`, `FieldTranslationsSchema` (ADR 0073). */
const LOCALE = /^[a-z]{2,3}(-([A-Z]{2}|[0-9]{3}))?$/;
const TEXT = z.string().max(200);
const byLocale = <T extends z.ZodType>(entry: T) =>
  z.record(z.string().regex(LOCALE), entry, {
    error: (issue) =>
      issue.code === 'invalid_key'
        ? `"${String(issue.path?.at(-1))}" is not a locale: a BCP 47 language and optional region, like ro, en or pt-BR`
        : undefined,
  });
const collectionTranslations = byLocale(
  z.strictObject({
    displayName: TEXT.optional(),
    singularName: TEXT.optional(),
    description: z.string().max(2_000).optional(),
  }),
);
const fieldTranslations = byLocale(
  z.strictObject({
    label: TEXT.optional(),
    // As the field's own description (FieldSchema).
    description: z.string().max(1_000).optional(),
    values: z.record(z.string(), TEXT).optional(),
  }),
);
/** data/ddl-manager.ts `refineChoiceLabels`. */
function refineChoiceLabels(
  f: { options?: unknown; translations?: z.infer<typeof fieldTranslations> },
  ctx: z.RefinementCtx,
): void {
  const stored = (f.options as { values?: unknown } | null | undefined)?.values;
  const choices = Array.isArray(stored) ? stored.map(String) : undefined;
  for (const [locale, t] of Object.entries(f.translations ?? {})) {
    for (const value of Object.keys(t.values ?? {})) {
      if (choices?.includes(value)) continue;
      ctx.addIssue({
        code: 'custom',
        path: ['translations', locale, 'values', value],
        message: choices
          ? `"${value}" is not one of this field's options.values`
          : 'values labels the choices of a field with options.values; this field has none',
      });
    }
  }
}
/** data/ddl-manager.ts `FileTranslationsSchema`: what plan.ts `read` checks. */
const fileTranslations = z.object({
  translations: collectionTranslations.optional(),
  fields: z
    .array(
      z
        .object({ options: z.unknown().optional(), translations: fieldTranslations.optional() })
        .superRefine(refineChoiceLabels),
    )
    .optional(),
});

/** data/ddl-manager.ts `ReachSchema`, `reachHolds`, `FileReachSchema` (ADR 0074). */
const reach = z.enum(['member', 'tree']);
const reachHolds = (c: { readReach?: string; writeReach?: string }) =>
  c.writeReach !== 'tree' || c.readReach === 'tree';
const WRITE_REACH_NEEDS_READ = {
  message: 'writeReach "tree" needs readReach "tree": one cannot update what one cannot read',
  path: ['writeReach'],
};
const fileReach = z
  .object({ readReach: reach.optional(), writeReach: reach.optional() })
  .refine(reachHolds, WRITE_REACH_NEEDS_READ);

/** data/computed.ts `COMPUTED_RESULTS` (ADR 0089): what a formula may give. */
const COMPUTED_RESULTS = ['number', 'text', 'boolean', 'date', 'datetime'] as const;

const fieldShape = z
  .object({
    name: z
      .string()
      .regex(
        NAME,
        'Field name must start with a lowercase letter and contain only lowercase letters, numbers, and underscores',
      )
      .max(63, 'Field name must be at most 63 characters (PostgreSQL identifier limit)'),
    type: z.string().max(50),
    required: z.boolean().default(false),
    unique: z.boolean().default(false),
    indexed: z.boolean().default(false),
    defaultValue: z.any().optional(),
    options: z
      .record(
        z.string().max(100),
        z.union([z.string().max(10_000), z.number(), z.boolean(), z.null(), z.array(z.any())]),
      )
      .superRefine((o, ctx) => {
        for (const k of ['on_delete', 'on_update']) {
          const v = o[k];
          if (
            v != null &&
            !(RELATION_ACTIONS as readonly string[]).includes(String(v).toUpperCase())
          ) {
            ctx.addIssue({
              code: 'custom',
              path: [k],
              message: `${k} must be one of ${RELATION_ACTIONS.join(', ')}`,
            });
          }
        }
      })
      .optional(),
    label: z.string().max(200).optional(),
    description: z.string().max(1_000).optional(),
    encrypted: z.boolean().default(false).optional(),
    writtenBy: z.literal('actions').optional(),
    ownsFile: z.literal(true).optional(),
    translations: fieldTranslations.optional(),
  })
  .refine((f) => f.ownsFile === undefined || f.type === 'file', {
    message: 'ownsFile is a setting of a field of type "file"',
    path: ['ownsFile'],
  })
  .superRefine(refineChoiceLabels)
  .superRefine((f, ctx) => {
    // data/vector-near.ts `dimensionsRefusal` (ADR 0082).
    const d = f.type === 'vector' ? f.options?.dimensions : undefined;
    if (d == null || (Number.isInteger(d) && (d as number) >= 1 && (d as number) <= 16_000)) return;
    ctx.addIssue({
      code: 'custom',
      path: ['options', 'dimensions'],
      message: 'dimensions of a vector field must be a whole number, 1 to 16000',
    });
  })
  .superRefine((f, ctx) => {
    // data/computed.ts `computedShapeRefusal` (ADR 0089). What the formula says
    // is checked by `schema plan`: reading it takes the engine's parser.
    if (f.type !== 'computed') return;
    const { expression, result } = f.options ?? {};
    const refuse = (path: string[], message: string) =>
      ctx.addIssue({ code: 'custom', path, message });
    if (typeof expression !== 'string' || expression.trim() === '') {
      return refuse(
        ['options', 'expression'],
        'a computed field needs its formula in options.expression',
      );
    }
    if (expression.length > 1024) {
      return refuse(['options', 'expression'], 'a formula has at most 1024 characters');
    }
    if (result != null && !(COMPUTED_RESULTS as readonly unknown[]).includes(result)) {
      return refuse(['options', 'result'], `result must be one of ${COMPUTED_RESULTS.join(', ')}`);
    }
    for (const key of ['required', 'encrypted'] as const) {
      if (f[key]) return refuse([key], `a computed field cannot be ${key}`);
    }
    if (f.defaultValue != null) {
      return refuse(['defaultValue'], 'a computed field takes no default');
    }
  })
  .superRefine((f, ctx) => {
    // data/m2a.ts `m2aShapeRefusal` (ADR 0090).
    if (f.type !== 'm2a') return;
    const refuse = (path: string[], message: string) =>
      ctx.addIssue({ code: 'custom', path, message });
    const list = f.options?.related_collections;
    if (
      list != null &&
      (!Array.isArray(list) ||
        list.length === 0 ||
        list.some((n) => typeof n !== 'string' || !NAME.test(n)))
    ) {
      return refuse(
        ['options', 'related_collections'],
        'related_collections is a list of collection names; leave it out to allow any collection',
      );
    }
    if (f.unique) return refuse(['unique'], 'an m2a field cannot be unique');
    if (f.defaultValue != null) return refuse(['defaultValue'], 'an m2a field takes no default');
  });

const collectionShape = z.object({
  name: z
    .string()
    .max(59, 'Collection name must be at most 59 characters (PostgreSQL identifier limit)')
    .regex(
      NAME,
      'Collection name must start with a lowercase letter and contain only lowercase letters, numbers, and underscores',
    ),
  displayName: z.string().optional(),
  icon: z.string().optional(),
  routeGroup: z.enum(['public', 'partners', 'private', 'admin']).optional(),
  isPermissioned: z.boolean().optional(),
  sort: z.number().int().min(0).optional(),
  fields: z.array(fieldShape).min(1).max(1400),
  description: z.string().optional(),
  singularName: z.string().optional(),
  isManaged: z
    .literal(true, {
      error:
        'Unmanaged collections are gone (ADR 0054): every collection is managed. Copy an existing database in with `zveltio adopt`.',
    })
    .optional(),
  isSystem: z.boolean().optional(),
  schemaLocked: z.boolean().optional(),
  writtenBy: z.literal('actions').optional(),
  translations: collectionTranslations.optional(),
  readReach: reach.optional(),
  writeReach: reach.optional(),
});

/**
 * data/ddl-manager.ts `BareCollectionSchema`: the create of a collection whose
 * every field belongs to a relation carries none; its relations add them.
 */
const bareCollectionShape = collectionShape.extend({ fields: z.array(fieldShape).max(0) });

const relationShape = z
  .object({
    name: z.string().min(1).max(64),
    type: z.enum(['m2o', 'o2m', 'm2m']),
    source_collection: z.string().min(1),
    source_field: z.string().regex(NAME, 'must be lowercase snake_case'),
    target_collection: z.string().min(1),
    target_field: z.string().regex(NAME).optional(),
    junction_table: z.string().optional(),
    on_delete: z.enum(RELATION_ACTIONS).optional(),
    on_update: z.enum(RELATION_ACTIONS).default('CASCADE'),
    metadata: z.record(z.string(), z.any()).default({}),
  })
  .transform((r) => ({
    ...r,
    on_delete: r.type === 'm2m' ? 'CASCADE' : (r.on_delete ?? 'SET NULL'),
  }));

/**
 * What this file copies from the engine, in one place, for the parity test:
 * each must equal the engine's own.
 */
export const SCHEMA_FILE_RULES = {
  /** export.ts `SCHEMA_FORMAT`. */
  format: 3,
  /** plan.ts `COLLECTION_KEYS`. */
  collectionKeys: [
    '$schema',
    'name',
    'displayName',
    'singularName',
    'description',
    'icon',
    'routeGroup',
    'isPermissioned',
    'sort',
    'sourceType',
    'virtualConfig',
    'schemaLocked',
    'defaultGrants',
    'writtenBy',
    'translations',
    'readReach',
    'writeReach',
    'fields',
    ...LIST_KEYS,
  ],
  /** plan.ts `LIST_ENTRY_KEYS`. */
  listEntryKeys: {
    indexes: ['fields', 'unique'],
    relations: [
      'name',
      'type',
      'field',
      'target',
      'targetField',
      'onDelete',
      'onUpdate',
      'metadata',
    ],
    rowRules: ['role', 'field', 'op', 'value', 'enabled', 'description'],
    columnPermissions: ['role', 'column', 'read', 'write'],
    fieldPermits: ['field', 'permit'],
    validation: ['field', 'rule', 'config', 'message', 'description', 'active'],
    validationGroups: ['name', 'field', 'logic', 'description', 'active', 'rules'],
  } as Readonly<Record<string, readonly string[]>>,
  /** plan.ts `MIGRATION_OPS`. */
  migrationOps: {
    renameField: ['collection', 'from', 'to'],
    changeFieldType: ['collection', 'field', 'to'],
    dropField: ['collection', 'field'],
    dropCollection: ['collection'],
    dropRole: ['role'],
  } as Record<string, string[]>,
  /** validation-engine.ts `VALIDATION_RULE_TYPES`. */
  ruleTypes: [
    'required',
    'min',
    'max',
    'range',
    'minLength',
    'maxLength',
    'pattern',
    'email',
    'url',
    'custom',
    'nlp',
    'transition',
  ],
  /** data/field-permits.ts `FIELD_PERMITS`. */
  fieldPermits: ['link_unreadable', 'open_file'],
  /** data/ddl-manager.ts `RESERVED_FIELD_NAMES`. */
  systemColumns: [
    'id',
    'created_at',
    'updated_at',
    'created_by',
    'updated_by',
    'tenant_id',
    'search_vector',
    'search_text',
    'tableoid',
    'ctid',
    'xmin',
    'xmax',
    'cmin',
    'cmax',
  ],
  /** tenancy/permissions.ts `ENGINE_SEEDED_ROLES`. */
  engineSeededRoles: [
    'admin',
    'client',
    'employee',
    'manager',
    'member',
    'tenant_owner',
    'tenant_admin',
    'tenant_manager',
    'tenant_member',
    'tenant_viewer',
  ],
  /** tenancy/permissions.ts `DEFAULT_ROLE_GRANTS` + `EXTENSION_RESOURCE_GRANTS`, role → actions. */
  defaultGrants: {
    tenant_member: ['read', 'create', 'update', 'execute'],
    tenant_viewer: ['read'],
  } as Record<string, string[]>,
  /** Migration 116 `zveltio_rule_object_exists`: the objects every instance has. */
  engineObjects: ['*', 'admin', 'data', '$edge'],
  /** tenancy/rule-operators.ts `RULE_OPERATORS`. */
  ruleOperators: ['eq', 'neq', 'in', 'not_in'],
  /**
   * The zod shapes of data/ddl-manager.ts `FieldSchema`, `CollectionSchema`,
   * `FileTranslationsSchema` and data/relations.ts `RelationSchema`.
   */
  shapes: {
    field: fieldShape,
    collection: collectionShape,
    bareCollection: bareCollectionShape,
    relation: relationShape,
    translations: fileTranslations,
    reach: fileReach,
  },
};

const R = SCHEMA_FILE_RULES;
const show = (v: unknown) => (v === undefined || v === null ? '(unset)' : JSON.stringify(v));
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

/** validation-engine.ts `ruleConfigRefusal`, without compiling the expression. */
function ruleProblem(rule: string, config: unknown): string | null {
  const cfg = (config ?? {}) as Obj;
  const needs = (what: string) => `A ${rule} rule needs ${what}.`;
  if (!R.ruleTypes.includes(rule)) {
    return `There is no rule "${rule}"; it is one of ${R.ruleTypes.join(', ')}.`;
  }
  if (rule === 'min' || rule === 'max') {
    return Number.isFinite(cfg.value) ? null : needs('a number in `value`');
  }
  if (rule === 'minLength' || rule === 'maxLength') {
    return Number.isInteger(cfg.value) && (cfg.value as number) >= 0
      ? null
      : needs('a whole number, 0 or more, in `value`');
  }
  if (rule === 'range') {
    if (!Number.isFinite(cfg.min) || !Number.isFinite(cfg.max)) {
      return needs('a number in `min` and in `max`');
    }
    return (cfg.min as number) <= (cfg.max as number)
      ? null
      : needs('a `min` that is not above its `max`');
  }
  if (rule === 'pattern') {
    if (!str(cfg.pattern)) return needs('a `pattern`');
    try {
      new RegExp(cfg.pattern as string);
    } catch (err) {
      return `The pattern cannot be read: ${(err as Error).message}.`;
    }
  }
  if (['custom', 'nlp', 'transition'].includes(rule) && !str(cfg.expression)) {
    return needs('an `expression`');
  }
  return null;
}

/** export.ts `serialize` for comparing values: sorted keys, `null` and `undefined` dropped. */
function canon(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v === null || typeof v !== 'object') return v;
    const o = v as Obj;
    return Object.fromEntries(
      Object.keys(o)
        .filter((k) => o[k] !== null && o[k] !== undefined)
        .sort()
        .map((k) => [k, norm(o[k])]),
    );
  };
  return JSON.stringify(norm(value) ?? null);
}
const memberKey = (m: Obj) => `${m.rule} ${canon(m.config ?? null)}`;

/** export.ts `exportField`: a `false` flag is the default. */
function exportField(f: Obj): Obj {
  const out = { ...f };
  for (const k of ['required', 'unique', 'indexed', 'encrypted'])
    if (out[k] === false) delete out[k];
  const t = out.translations;
  if (t === undefined || t === null || (typeof t === 'object' && !Object.keys(t).length)) {
    delete out.translations;
  }
  return out;
}

/** plan.ts `relationDefaults`. */
const relationDefaults = (collection: string, e: Obj): Obj => ({
  ...e,
  targetField: e.targetField ?? (e.type === 'o2m' ? `${collection}_id` : 'id'),
  onDelete:
    e.type === 'm2m' &&
    (RELATION_ACTIONS as readonly string[]).includes(String(e.onDelete ?? 'CASCADE'))
      ? 'CASCADE'
      : (e.onDelete ?? 'SET NULL'),
  onUpdate: e.onUpdate ?? 'CASCADE',
  metadata: e.metadata ?? {},
});

/**
 * Validates a schema directory's files, `{ path: content }` as `zveltio schema diff` sends them.
 * `expressionRefusal` says why a `custom`, `nlp` or `transition` rule's CEL expression cannot be
 * stored, or null (the CLI has one); without it such a rule is a warning.
 */
export function validateSchemaFiles(
  files: Record<string, string>,
  {
    expressionRefusal,
  }: { expressionRefusal?: (expression: string, rule: string) => string | null } = {},
): SchemaValidation {
  const errors: SchemaProblem[] = [];
  const warnings: SchemaProblem[] = [];
  const fail = (file: string, message: string) => errors.push({ file, message });
  const warn = (file: string, message: string) => warnings.push({ file, message });

  /** plan.ts `list`: absent is empty; anything but an array of objects is refused. */
  const list = (file: string, value: unknown, key: string): Obj[] => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.some((e) => !e || typeof e !== 'object')) {
      fail(file, `${key} must be an array of objects`);
      return [];
    }
    return value as Obj[];
  };
  const zodIssues = (
    file: string,
    where: string,
    r: { success: boolean; error?: { issues: { path: PropertyKey[]; message: string }[] } },
  ) => {
    for (const i of r.error?.issues ?? []) {
      fail(file, `${where}: ${i.path.map(String).join('.') || 'value'}: ${i.message}`);
    }
  };

  for (const required of ['zveltio-schema.json', 'roles.json']) {
    if (!(required in files)) fail(required, 'is missing');
  }

  const collections = new Map<string, { file: string; c: Obj }>();
  let roles: Obj[] = [];
  const history: { path: string; id: string; op: Obj }[] = [];
  for (const [path, content] of Object.entries(files)) {
    let file: Obj;
    try {
      const value: unknown = JSON.parse(content);
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        fail(path, 'must be a JSON object');
        continue;
      }
      file = value as Obj;
    } catch (err) {
      fail(path, (err as Error).message);
      continue;
    }
    if (path === 'zveltio-schema.json') {
      if (file.format !== R.format) {
        fail(path, `format ${show(file.format)} is not supported (this engine reads ${R.format})`);
      }
    } else if (path === 'roles.json') {
      roles = readRoles(path, file);
    } else if (path.startsWith('migrations/')) {
      const id = /^migrations\/([^/]+)\.json$/.exec(path)?.[1];
      if (!id) fail(path, 'not a schema file');
      else readMigration(path, id, file);
    } else {
      const name = /^collections\/([^/]+)\.json$/.exec(path)?.[1];
      if (!name) {
        fail(path, 'not a schema file');
        continue;
      }
      if (readCollection(path, name, file)) collections.set(name, { file: path, c: file });
    }
  }
  checkRequiredSetNull();
  checkMigrationNames();
  checkAsApplied();
  checkRoles();
  return { errors, warnings };

  function readRoles(path: string, file: Obj): Obj[] {
    const seen = new Set<string>();
    const out: Obj[] = [];
    for (const role of list(path, file.roles, 'roles')) {
      if (!str(role.name)) {
        fail(path, 'every role needs a name');
        continue;
      }
      const name = role.name as string;
      if (seen.has(name)) fail(path, `role ${name} twice`);
      seen.add(name);
      for (const p of list(path, role.permissions, `${name}.permissions`)) {
        // A string would be walked letter by letter: "read" granted r, e, a, d.
        if (
          typeof p.resource !== 'string' ||
          !Array.isArray(p.actions) ||
          !p.actions.every((a) => typeof a === 'string')
        ) {
          fail(path, `${name}.permissions needs a resource and an array of actions`);
        }
      }
      for (const p of list(path, role.revokedDefaults, `${name}.revokedDefaults`)) {
        const actions = Array.isArray(p.actions) ? p.actions : [];
        if (!str(p.resource) || !actions.length) {
          fail(path, `${name}.revokedDefaults needs a resource and its actions`);
          continue;
        }
        for (const a of actions) {
          // The engine also says no for a resource an operator withheld from
          // the defaults: that is the instance's to know.
          if (typeof a !== 'string' || !R.defaultGrants[name]?.includes(a)) {
            fail(path, `${name} ${p.resource} ${show(a)} is not a default grant`);
          }
        }
      }
      out.push(role);
    }
    return out;
  }

  function readMigration(path: string, id: string, file: Obj) {
    if (!MIGRATION_ID.test(id)) {
      fail(path, 'a migration id is a timestamp, like 20261004T120000-name');
    }
    if (file.id !== id) fail(path, `id ${show(file.id)} does not match the file name`);
    const before = errors.length;
    const ops = list(path, file.ops, 'ops');
    if (errors.length === before && !ops.length) fail(path, 'ops is empty');
    for (const op of ops) {
      if (op.op === 'renameCollection') {
        fail(path, 'renameCollection is not supported yet');
        continue;
      }
      const keys = R.migrationOps[String(op.op)];
      if (!keys) {
        fail(path, `unknown op ${show(op.op)}`);
        continue;
      }
      const extra = Object.keys(op).filter((k) => k !== 'op' && !keys.includes(k));
      if (extra.length) fail(path, `${op.op} has unknown key ${extra.join(', ')}`);
      const missing = keys.filter((k) => !str(op[k]));
      for (const k of missing) fail(path, `${op.op} needs ${k}`);
      if (missing.length) continue;
      history.push({ path, id, op });
      // What apply refuses of the op itself, whatever the instance holds.
      const where = `migration ${id}: ${op.op}`;
      if (op.op === 'renameField') {
        if (!NAME.test(op.to as string))
          fail(path, `${where} to ${show(op.to)} is not a field name`);
        if (R.systemColumns.includes(op.to as string)) {
          fail(path, `${where}: "${op.to}" is a system column`);
        }
      } else if (op.op === 'changeFieldType' && !(String(op.to) in CORE_FIELD_TS_TYPES)) {
        warn(
          path,
          `${where}: "${op.to}" is not a core field type; apply refuses it unless an extension on the instance registers it`,
        );
      } else if (op.op === 'dropRole' && R.engineSeededRoles.includes(op.role as string)) {
        fail(path, `${where}: ${op.role} is not a custom role`);
      }
    }
  }

  /**
   * plan.ts `migrate` on a fresh instance: it holds nothing an op acts on, so
   * each op is only recorded, unless the files never name what it acts on —
   * no collection file has it and no later op (in id order) names it.
   */
  function checkMigrationNames() {
    const ops = [...history].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    ops.forEach(({ path, id, op }, i) => {
      if (op.op === 'dropRole' || op.op === 'dropCollection') return;
      const known = (field?: unknown) => {
        const c = collections.get(op.collection as string)?.c;
        if (c && (field === undefined || (c.fields as Obj[]).some((f) => f.name === field))) {
          return true;
        }
        return ops
          .slice(i + 1)
          .some(
            ({ op: o }) =>
              o.op !== 'dropRole' &&
              o.collection === op.collection &&
              (field === undefined ||
                o.op === 'dropCollection' ||
                (o.op === 'renameField' ? o.from : o.field) === field),
          );
      };
      const where = `migration ${id}: ${op.op}`;
      if (!known()) fail(path, `${where} names collection ${op.collection}, which does not exist`);
      else if (op.op === 'renameField' && !known(op.to)) {
        fail(path, `${where} names field ${op.from}, which does not exist`);
      } else if (op.op === 'changeFieldType' && !known(op.field)) {
        fail(path, `${where} names field ${op.field}, which does not exist`);
      }
    });
  }

  /** plan.ts `refuseUnknownKeys`. */
  function noUnknownKeys(path: string, what: string, e: Obj, keys: readonly string[]) {
    const unknown = Object.keys(e).filter((k) => !keys.includes(k));
    if (unknown.length) fail(path, `${what} has unknown key ${unknown.join(', ')}`);
  }

  /**
   * plan.ts `read` for one collection file. False when its fields or lists are
   * malformed: the checks after it need them; any other problem is listed and
   * the file is checked on.
   */
  function readCollection(path: string, name: string, file: Obj): boolean {
    if (file.name !== name) fail(path, `name ${show(file.name)} does not match the file name`);
    const unknown = Object.keys(file).filter((k) => !R.collectionKeys.includes(k));
    if (unknown.length) fail(path, `unknown key ${unknown.join(', ')}`);
    const before = errors.length;
    const seen = new Set<string>();
    for (const f of list(path, file.fields, 'fields')) {
      if (!str(f.name) || typeof f.type !== 'string') {
        fail(path, 'every field needs a name and a type');
        continue;
      }
      if (seen.has(f.name as string)) fail(path, `field ${f.name} twice`);
      seen.add(f.name as string);
    }
    for (const key of LIST_KEYS) {
      for (const e of list(path, file[key], key)) {
        noUnknownKeys(path, key, e, R.listEntryKeys[key] ?? []);
      }
    }
    if (errors.length > before) return false;
    // plan.ts `read` refuses a translation before the create's own checks.
    const translations = fileTranslations.safeParse(file);
    if (!translations.success) {
      zodIssues(path, `${name} translations`, translations);
      return false;
    }
    const reachIssues = fileReach.safeParse(file);
    if (!reachIssues.success) {
      zodIssues(path, `${name} reach`, reachIssues);
      return false;
    }
    // ADR 0074 §5: on a tree collection only an `ownsFile` field's files follow
    // the row; any other file field's stay with the uploading unit. A warning:
    // the instance accepts it, the modeler may not expect it.
    if (file.readReach === 'tree') {
      for (const f of list(path, file.fields, 'fields')) {
        if (f.type === 'file' && f.ownsFile !== true) {
          warn(
            path,
            `${name}.${String(f.name)}: readReach "tree" without ownsFile: its files stay readable by the uploading unit only`,
          );
        }
      }
    }
    checkIndexes(path, file, seen);
    checkGroups(path, file);
    return true;
  }

  function checkIndexes(path: string, file: Obj, fields: Set<string>) {
    const keys = new Set<string>();
    for (const ix of list(path, file.indexes, 'indexes')) {
      const names = ix.fields;
      const extra = Object.keys(ix).filter((k) => k !== 'fields' && k !== 'unique');
      if (extra.length) {
        fail(path, `index has unknown key ${extra.join(', ')}`);
        continue;
      }
      if (
        !Array.isArray(names) ||
        names.length < 2 ||
        new Set(names).size !== names.length ||
        names.some((n) => typeof n !== 'string' || !fields.has(n))
      ) {
        fail(
          path,
          "an index names two or more distinct fields of this file (one field's key is its `unique` flag)",
        );
        continue;
      }
      const key = names.join(', ');
      if (ix.unique !== true) {
        fail(path, `index (${key}) must be unique; only unique indexes are supported`);
      } else if (keys.has(key)) fail(path, `index (${key}) twice`);
      keys.add(key);
    }
  }

  function checkGroups(path: string, file: Obj) {
    const rules = new Set(
      list(path, file.validation, 'validation').map((v) => `${v.field} ${memberKey(v)}`),
    );
    const names = new Set<string>();
    for (const g of list(path, file.validationGroups, 'validationGroups')) {
      if (!str(g.name) || !str(g.field)) {
        fail(path, 'every validation group needs a name and a field');
        continue;
      }
      const where = `validation group ${show(g.name)}`;
      if (names.has(g.name as string)) fail(path, `validation group ${g.name} twice`);
      names.add(g.name as string);
      if (g.logic !== undefined && g.logic !== null && g.logic !== 'AND' && g.logic !== 'OR') {
        fail(path, `${where}: logic must be AND or OR`);
      }
      for (const m of list(path, g.rules, `${g.name}.rules`)) {
        noUnknownKeys(path, `${where}: a rule`, m, ['rule', 'config']);
        if (!rules.has(`${g.field} ${memberKey(m)}`))
          fail(
            path,
            `${where} names rule ${memberKey(m)} on ${g.field}, which no validation entry in this file is`,
          );
      }
    }
  }

  /** plan.ts `checkRequiredSetNull` (data/relations.ts `requiredSetNull`). */
  function checkRequiredSetNull() {
    const required = (collection: string, field: string) =>
      (collections.get(collection)?.c.fields as Obj[] | undefined)?.find((f) => f.name === field)
        ?.required === true;
    for (const [name, { file, c }] of collections) {
      for (const r of (c.relations as Obj[] | undefined) ?? []) {
        const e = relationDefaults(name, r);
        const key =
          r.type === 'm2o'
            ? { holder: name, column: String(r.field), parent: String(r.target) }
            : r.type === 'o2m'
              ? { holder: String(r.target), column: String(e.targetField), parent: name }
              : undefined;
        if (!key || !required(key.holder, key.column)) continue;
        for (const [action, k, verb] of [
          [e.onDelete, 'onDelete', 'deleting'],
          [e.onUpdate, 'onUpdate', 'changing the key of'],
        ] as const) {
          if (String(action).toUpperCase() !== 'SET NULL') continue;
          fail(
            file,
            `relation ${show(r.name)}: ${key.holder}.${key.column} is required, so ${k} cannot be SET NULL ` +
              `(${verb} a ${key.parent} row would fail); use CASCADE, RESTRICT or NO ACTION`,
          );
          break;
        }
      }
    }
  }

  /** apply.ts `prepare` on every op a fresh instance's plan holds, and a row rule's own check. */
  function checkAsApplied() {
    // The fields each relation creates, so the collection's create leaves them out.
    const owned = new Map<string, Set<string>>();
    const own = (collection: string, field: string) =>
      owned.set(collection, (owned.get(collection) ?? new Set()).add(field));
    for (const [name, { c }] of collections) {
      for (const r of (c.relations as Obj[] | undefined) ?? []) {
        own(name, String(r.field));
        if (r.type === 'o2m') own(String(r.target), String(r.targetField ?? `${name}_id`));
      }
    }
    const fieldOf = (collection: string, field: string) => {
      const f = (collections.get(collection)?.c.fields as Obj[] | undefined)?.find(
        (x) => x.name === field,
      );
      return f && exportField(f);
    };
    const parseField = (file: string, where: string, f: Obj | undefined) =>
      f && zodIssues(file, where, fieldShape.safeParse(f));

    for (const [name, { file, c }] of collections) {
      const fields = (c.fields as Obj[] | undefined) ?? [];
      if (c.writtenBy !== undefined || fields.some((f) => f.writtenBy !== undefined)) {
        fail(
          file,
          `${name}: writtenBy is a setting of a collection an extension declares, in its ` +
            'collection file; an operator neither adds nor removes it.',
        );
      }
      for (const f of fields) {
        const unknown = Object.keys(f).filter((k) => !(k in fieldShape.shape));
        if (unknown.length) {
          warn(file, `${name}.${f.name}: the engine does not read ${unknown.join(', ')}`);
        }
      }
      if (c.defaultGrants !== undefined) {
        fail(
          file,
          `${name}: defaultGrants is an extension collection's setting; withhold a default with roles.json revokedDefaults`,
        );
      }
      // The keys a create cannot carry (the others were refused as unknown).
      const virtual = 'sourceType' in c || 'virtualConfig' in c;
      if (virtual) {
        warn(
          file,
          `apply cannot create a virtual collection: these files apply only to an instance that already has ${name}`,
        );
      } else {
        const mine = owned.get(name) ?? new Set();
        const plain = fields.filter((f) => !mine.has(f.name as string));
        const definition = Object.fromEntries(
          CREATE_KEYS.filter((k) => k in c).map((k) => [k, k === 'fields' ? plain : c[k]]),
        );
        // Every field a relation's: apply creates it bare (`BareCollectionSchema`).
        const shape =
          fields.length > 0 && plain.length === 0 ? bareCollectionShape : collectionShape;
        zodIssues(file, `${name} create collection`, shape.safeParse(definition));
        for (const f of plain) {
          if (R.systemColumns.includes(f.name as string)) {
            fail(file, `${name}: "${f.name}" is a system column`);
          }
          if (!(String(f.type) in CORE_FIELD_TS_TYPES)) {
            warn(
              file,
              `${name}: field ${f.name} has type "${f.type}", which is not a core type; apply refuses it unless an extension on the instance registers it`,
            );
          }
        }
      }

      for (const raw of (c.relations as Obj[] | undefined) ?? []) {
        const e = relationDefaults(name, raw);
        const where = `${name} relation ${String(e.name)}`;
        zodIssues(
          file,
          where,
          relationShape.safeParse({
            name: e.name,
            type: e.type,
            source_collection: name,
            source_field: e.field,
            target_collection: e.target,
            target_field: e.type === 'o2m' ? e.targetField : undefined,
            on_delete: e.onDelete ?? undefined,
            on_update: e.onUpdate ?? undefined,
            metadata: e.metadata ?? undefined,
          }),
        );
        for (const f of [e.field, e.type === 'o2m' ? e.targetField : undefined]) {
          if (R.systemColumns.includes(f as string))
            fail(file, `${where}: "${f}" is a system column`);
        }
        parseField(file, where, fieldOf(name, String(e.field)));
        if (e.type === 'o2m') {
          parseField(file, where, fieldOf(String(e.target), String(e.targetField)));
        }
      }

      for (const r of (c.rowRules as Obj[] | undefined) ?? []) checkRowRule(file, name, r);
      for (const p of (c.columnPermissions as Obj[] | undefined) ?? []) {
        const problem = entryProblem('columnPermissions', p);
        if (problem) fail(file, `${name} column permission: ${problem}`);
      }
      for (const p of (c.fieldPermits as Obj[] | undefined) ?? []) {
        const problem = entryProblem('fieldPermits', p) ?? permitProblem(name, p);
        if (problem) fail(file, `${name} field permit: ${problem}`);
      }
      for (const v of (c.validation as Obj[] | undefined) ?? []) {
        const problem = entryProblem('validation', v) ?? ruleProblem(String(v.rule), v.config);
        if (problem) {
          fail(file, `${name} validation: ${problem}`);
        } else if (v.rule === 'nlp' || v.rule === 'custom' || v.rule === 'transition') {
          const at = `${name} validation ${v.field} ${v.rule}: the expression`;
          const refused = expressionRefusal?.(String((v.config as Obj).expression), v.rule);
          if (refused) fail(file, `${at} ${refused}`);
          else if (!expressionRefusal) {
            warn(file, `${at} is compiled by the engine (CEL) at apply, not here`);
          }
        }
      }
    }
  }

  /** data/field-permits.ts `fieldPermitRefusal`: a known permit, on a field it applies to. */
  function permitProblem(name: string, p: Obj): string | null {
    if (!R.fieldPermits.includes(p.permit as string)) {
      return `there is no permit "${p.permit}"; it is one of ${R.fieldPermits.join(', ')}`;
    }
    const f = (collections.get(name)?.c.fields as Obj[] | undefined)?.find(
      (x) => x.name === p.field,
    );
    const type = f?.type;
    if (type === undefined) return `"${name}" has no field "${p.field}"`;
    if (p.permit === 'open_file') {
      return type === 'file' && f?.ownsFile === true
        ? null
        : `"${p.field}" does not own its files (ownsFile), so its records cannot open them`;
    }
    const keyed = () =>
      [...collections].some(([source, { c }]) =>
        ((c.relations as Obj[] | undefined) ?? []).some((r) =>
          r.type === 'm2o'
            ? source === name && r.field === p.field
            : r.type === 'o2m' &&
              r.target === name &&
              relationDefaults(source, r).targetField === p.field,
        ),
      );
    if (['m2o', 'reference', 'm2m', 'm2a'].includes(String(type))) return null;
    return type === 'uuid' && keyed()
      ? null
      : `"${p.field}" is no relation, so it makes no links to permit`;
  }

  /** apply.ts `checkEntry` for a row rule, then what row-rule-policy.ts refuses of the rule itself. */
  function checkRowRule(file: string, name: string, r: Obj) {
    const where = `${name} row rule ${r.role}: ${r.field} ${r.op} ${r.value}`;
    const problem = entryProblem('rowRules', r);
    if (problem) {
      fail(file, `${where}: ${problem}`);
      return;
    }
    const source = r.value as string;
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(r.field as string)) {
      fail(file, `${where}: field ${show(r.field)} is not an identifier`);
    } else if (!R.ruleOperators.includes(r.op as string)) {
      fail(file, `${where}: operator ${show(r.op)} is not one of eq/neq/in/not_in`);
    } else if (
      !['user_id', 'user_email', 'user_role'].includes(source) &&
      !source.startsWith('static:')
    ) {
      fail(file, `${where}: value source ${show(source)} is not known`);
    } else if (
      (r.op === 'in' || r.op === 'not_in') &&
      source.startsWith('static:') &&
      !source
        .slice('static:'.length)
        .split(',')
        .some((v) => v.trim())
    ) {
      fail(
        file,
        `${where}: the list is empty: \`in\` would hide every row and \`not_in\` would exclude nothing`,
      );
    }
  }

  function checkRoles() {
    const file = 'roles.json';
    const declared = new Set(collections.keys());
    const unknownObjects = new Set<string>();
    const object = (resource: unknown) => {
      const o = String(resource);
      if (!declared.has(o) && !R.engineObjects.includes(o)) unknownObjects.add(o);
    };
    for (const role of roles) {
      const name = role.name as string;
      if (!ROLE_NAME.test(name)) {
        // Apply refuses this name only for a role it creates. POST /api/admin/roles
        // refuses it too, but /api/permissions/roles and /policies take any role
        // name, so an instance's pull may hold one (a user's own grants it never
        // holds: the export leaves them out).
        warn(
          file,
          `role ${name}: apply refuses to create a role whose name is not lowercase letters, digits, _ or -; it passes only if the instance has it`,
        );
      }
      for (const p of (role.permissions as Obj[] | undefined) ?? []) {
        for (const a of Array.isArray(p.actions) ? p.actions : []) {
          // A default grant is implied, never planned (the engine also counts
          // it out when an operator withheld the resource: the instance's).
          if (R.defaultGrants[name]?.includes(String(a))) continue;
          if (String(p.resource) === '' || String(a) === '') {
            fail(file, `role ${name}: a grant needs a valid role, a resource and an action`);
            continue;
          }
          object(p.resource);
        }
      }
      for (const p of (role.revokedDefaults as Obj[] | undefined) ?? []) object(p.resource);
    }
    for (const o of unknownObjects) {
      warn(
        file,
        `${o} is no collection these files declare: apply refuses a rule on it unless the instance has it (an extension's collection, $ext:<name>)`,
      );
    }
  }
}
