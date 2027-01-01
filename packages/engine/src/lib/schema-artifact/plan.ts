/**
 * Schema as code, step 2 (docs/engine/rfc-schema-as-code.md §6): the plan.
 *
 * `planSchema(current, desired)` compares two file sets — the live schema as
 * `exportSchema` writes it, and the files a caller sends — and returns the
 * steps that would make the instance match the files. It is pure: the route
 * passes `exportSchema(db)` as `current`, so "what the instance has" has one
 * definition, and the comparison is of the same canonical form on both sides.
 *
 * `destructive` marks a step that loses data or access no file can bring back:
 * a dropped collection or field, a field type change, a removed role. Step 3
 * makes `apply` refuse those without a migration.
 */

import { createHash } from 'node:crypto';
import {
  type Reach,
  computedRefusal,
  computedResult,
  FileReachSchema,
  FileTranslationsSchema,
  followRename,
  isOperatorField,
  keepsColumn,
  relationKey,
  requiredSetNull,
  vectorDimensions,
  fieldPermitRefusal,
} from '../data/index.js';
import {
  ENGINE_SEEDED_ROLES,
  FULL_ROLES,
  exportField,
  isDefaultGrant,
  isDefaultGrantRole,
  memberKey,
  SCHEMA_FORMAT,
  serialize,
} from './export.js';
import { withoutAuthValue } from '../virtual-collection-adapter.js';

export interface PlanStep {
  /** `+` adds, `-` removes, `~` changes. */
  change: '+' | '-' | '~';
  /** Collection name, or `role <name>` for a role. */
  target: string;
  /** What happens, in words: `add field summary (text)`. */
  action: string;
  destructive?: true;
  /**
   * What `apply` runs for this step. Absent while `apply` cannot run it yet
   * (RFC step 3b: removals, alterations, rules, migrations); `apply` then
   * refuses the whole plan before changing anything.
   */
  op?: ApplyOp;
}

export type ApplyOp =
  /**
   * `bare`: every field of the file belongs to a relation, so the create has
   * none and the relations steps add them.
   */
  | { kind: 'createCollection'; definition: Obj; bare?: true }
  | { kind: 'addField'; collection: string; field: Obj }
  | { kind: 'setCollection'; collection: string; key: string; value: unknown }
  /** ADR 0074: both reach settings at once, so no step holds write `tree` without read. */
  | { kind: 'setReach'; collection: string; readReach: Reach; writeReach: Reach }
  | { kind: 'reorderFields'; collection: string; order: string[] }
  /** Changes `required` (DDL) and the field's descriptive keys (metadata only). */
  | { kind: 'alterField'; collection: string; field: Obj; keys: string[] }
  /**
   * An extension's text field turned `secret` (ADR 0024 §6): `alterField`'s
   * retype, which keeps every value — plaintext encrypted, the field key's
   * ciphertext kept — and drops what a secret cannot carry (default, unique key,
   * index, the `encrypted` flag). Any other type change has no op.
   */
  | { kind: 'intoSecret'; collection: string; field: string }
  /**
   * An extension's field retyped within a group that stores the same thing in
   * the same column (`keepsColumn`: `textarea` → `richtext`, `json` → `file`):
   * the column and every value stay. Any other type change has no op.
   */
  | { kind: 'retype'; collection: string; field: string; to: string }
  /**
   * Creates a relation the way `POST /api/relations` does — its foreign key or
   * junction and the fields that stand for it — or, when one already holds the
   * field, sets its name, actions and metadata the way `PATCH` does. `fields`
   * are the file's own definitions of those fields.
   */
  | { kind: 'putRelation'; collection: string; entry: Obj; fields: { source?: Obj; target?: Obj } }
  /** Adds an entry of a collection list, or changes the one with the same natural key. */
  | { kind: 'putEntry'; collection: string; list: EntryList; entry: Obj }
  | { kind: 'removeEntry'; collection: string; list: EntryList; entry: Obj }
  | { kind: 'createRole'; name: string; description?: string }
  | { kind: 'setRole'; name: string; description: string | null }
  | { kind: 'grant'; role: string; resource: string; action: string }
  | { kind: 'revoke'; role: string; resource: string; action: string }
  /** Revokes a default grant and records it, even before this instance holds it. */
  | { kind: 'revokeDefault'; role: string; resource: string; action: string }
  /**
   * One op of `migrations/<id>.json`; the last one records the migration as
   * applied. `noop`: the instance has nothing the op acts on (it never had the
   * state before it, RFC §2), so `apply` only records it.
   */
  | {
      kind: 'migration';
      id: string;
      checksum: string;
      last: boolean;
      change: MigrationOp;
      noop?: true;
    };

/**
 * What a migration file may say (RFC §4.4): what a diff of two states cannot
 * express without guessing. A field's new type is converted the way Studio
 * converts it (`resolveConversion`), so the cast is the engine's closed table,
 * not a free `USING` expression.
 */
export type MigrationOp =
  | { op: 'renameField'; collection: string; from: string; to: string }
  | { op: 'changeFieldType'; collection: string; field: string; to: string }
  | { op: 'dropField'; collection: string; field: string }
  | { op: 'dropCollection'; collection: string }
  | { op: 'dropRole'; role: string };

/** The keys each migration op takes, every one a non-empty string. */
export const MIGRATION_OPS: Record<string, string[]> = {
  renameField: ['collection', 'from', 'to'],
  changeFieldType: ['collection', 'field', 'to'],
  dropField: ['collection', 'field'],
  dropCollection: ['collection'],
  dropRole: ['role'],
};

/** Field keys an `alterField` op can change; any other change has no op yet. */
const ALTERABLE = new Set([
  'required',
  'label',
  'description',
  'options',
  'translations',
  'unique',
  'indexed',
  'defaultValue',
  // Metadata the data API reads; set only by an extension's apply.
  'writtenBy',
  // Not `ownsFile` (ADR 0061): turned on over stored values, a row would own
  // files nobody checked were its writer's. It is set when a field is created.
]);
/** The types whose column holds text: the ones an extension may retype into `secret`. */
const INTO_SECRET_FROM = new Set(['text', 'textarea', 'longtext', 'richtext', 'email', 'url']);
/** What a field becomes through an `intoSecret` op, as `exportField` writes it. */
function afterIntoSecret(f: Obj): Obj {
  const { defaultValue: _d, unique: _u, indexed: _i, encrypted: _e, ...rest } = f;
  return { ...rest, type: 'secret' };
}
/** The alterable keys a relation field cannot change (its column is the relation's). */
const NOT_ON_RELATION = ['options', 'unique', 'indexed', 'defaultValue'];
/** Relation keys `PATCH /api/relations` changes. */
const RELATION_PATCHABLE = new Set(['onDelete', 'onUpdate', 'metadata']);
const RELATION_TYPES = new Set(['m2o', 'reference', 'o2m', 'm2m']);

/** Ids sort by time: `20261004T120000-rename-title`. */
const MIGRATION_ID = /^\d{8}T\d{6}(-[a-z0-9-]+)?$/;
const NAME = /^[a-z][a-z0-9_]*$/;

/** The collection lists `apply` writes entry by entry. */
export type EntryList =
  'indexes' | 'rowRules' | 'columnPermissions' | 'fieldPermits' | 'validation' | 'validationGroups';

export class SchemaFileError extends Error {}

type Obj = Record<string, unknown>;

/** Collection keys `CollectionSchema` takes, so a create can carry them. */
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

/** Settings `DDLManager.updateCollectionMetadata` writes (it skips an empty name or icon). */
const canSet = (key: string, value: unknown) =>
  key === 'description' ||
  key === 'writtenBy' ||
  key === 'translations' ||
  ((key === 'displayName' || key === 'icon') && typeof value === 'string' && value !== '');

/**
 * The top-level keys `exportSchema` writes in a collection file; anything else
 * is refused. A field's own keys are the collection API's to validate (step 3).
 */
export const COLLECTION_KEYS = new Set([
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
  'indexes',
  'relations',
  'rowRules',
  'columnPermissions',
  'fieldPermits',
  'validation',
  'validationGroups',
]);

/** Collection keys that are lists of entries, each diffed by its natural key. */
const LISTS: {
  key: string;
  /** Absent while `apply` cannot write this list's entries. */
  entries?: EntryList;
  noun: string;
  id: (e: Obj) => string;
  canon?: (e: Obj) => Obj;
}[] = [
  // A unique key over several fields, per tenant like a field's own `unique`.
  // Structure, not an entry an operator adds: an extension's load plans all of them.
  {
    key: 'indexes',
    entries: 'indexes',
    noun: 'unique index',
    id: (e) => `(${(e.fields as string[]).join(', ')})`,
  },
  { key: 'relations', noun: 'relation', id: (e) => String(e.name) },
  {
    key: 'rowRules',
    entries: 'rowRules',
    noun: 'row rule',
    id: (e) => `${e.role}: ${e.field} ${e.op} ${e.value}`,
    canon: (e) => ({ ...e, enabled: e.enabled === true ? null : e.enabled }),
  },
  {
    key: 'columnPermissions',
    entries: 'columnPermissions',
    noun: 'column permission',
    id: (e) => `${e.role}: ${e.column}`,
  },
  {
    // ADR 0102: an administrator's, so never in an extension's files.
    key: 'fieldPermits',
    entries: 'fieldPermits',
    noun: 'field permit',
    id: (e) => `${e.field}: ${e.permit}`,
  },
  {
    key: 'validation',
    entries: 'validation',
    noun: 'validation',
    id: (e) => `${e.field} ${e.rule} ${serialize(e.config ?? null).trim()}`,
    canon: (e) => ({ ...e, active: e.active === true ? null : e.active }),
  },
  {
    // After `validation`: a group's members are resolved to the rules it puts.
    key: 'validationGroups',
    entries: 'validationGroups',
    noun: 'validation group',
    id: (e) => String(e.name),
    canon: (e) => ({
      ...e,
      logic: e.logic ?? 'AND',
      active: e.active === true ? null : e.active,
      // Members are a set: their order in the file is not a change.
      rules: ((e.rules as Obj[] | undefined) ?? []).map(memberKey).sort(),
    }),
  },
];

/**
 * The keys an entry of each list has, as `exportSchema` writes them. Any other is
 * refused: nothing reads it, and the diff would find it new again at every load.
 */
export const LIST_ENTRY_KEYS: Readonly<Record<string, readonly string[]>> = {
  indexes: ['fields', 'unique'],
  relations: ['name', 'type', 'field', 'target', 'targetField', 'onDelete', 'onUpdate', 'metadata'],
  rowRules: ['role', 'field', 'op', 'value', 'enabled', 'description'],
  columnPermissions: ['role', 'column', 'read', 'write'],
  fieldPermits: ['field', 'permit'],
  validation: ['field', 'rule', 'config', 'message', 'description', 'active'],
  validationGroups: ['name', 'field', 'logic', 'description', 'active', 'rules'],
};
/** A member of a validation group's `rules`. */
const GROUP_MEMBER_KEYS = ['rule', 'config'];

function refuseUnknownKeys(where: string, e: Obj, keys: readonly string[]) {
  const unknown = Object.keys(e).filter((k) => !keys.includes(k));
  if (unknown.length) throw new SchemaFileError(`${where} has unknown key ${unknown.join(', ')}`);
}

/** The lists an extension declares entries in and an administrator adds entries to. */
const SHARED_LISTS = LISTS.filter(
  (l) => l.entries && l.key !== 'indexes' && l.key !== 'fieldPermits',
);

/**
 * An extension's collection as its load plans it (ADR 0012): `current` and the
 * new version's file `wanted`, without what is an administrator's. In the lists
 * both write (row rules, column permissions, validation and its groups) the
 * extension's entries are those its loads wrote and nobody changed since
 * (`own`: the same export, of those rows alone). Out of its plan, so a load
 * neither changes, removes nor makes them:
 *
 * - an entry an administrator wrote or changed, also where the file declares it;
 * - an entry `declared` (its file as its last apply wrote it) holds and the
 *   collection no longer has: an administrator removed it.
 *
 * So are the fields named with the operator prefix and their relations
 * (amendment 2).
 */
export function extensionEntriesOnly(
  current: string,
  own: string,
  declared: unknown,
  wanted: unknown,
): { current: string; wanted: unknown } {
  const file = JSON.parse(current) as Obj;
  const ours = JSON.parse(own) as Obj;
  const had = (declared ?? {}) as Obj;
  let want: Obj | undefined;
  try {
    want = JSON.parse(String(wanted)) as Obj;
  } catch {
    // The plan refuses it, naming the file.
  }
  if (typeof want !== 'object' || want === null || Array.isArray(want)) want = undefined;
  const theirs = (name: unknown) => !isOperatorField(String(name));
  const where = String(file.name);
  file.fields = list(where, file.fields, 'fields').filter((f) => theirs(f.name));
  file.relations = list(where, file.relations, 'relations').filter((r) => theirs(r.field));
  delete file.fieldPermits;
  // Validation rules the plan leaves out: a group cannot name them as members.
  const dropped = new Set<string>();
  const ruleKey = (field: unknown, m: Obj) => `${field} ${memberKey(m)}`;
  const withoutDropped = (g: Obj): Obj => ({
    ...g,
    rules: list(where, g.rules, 'rules').filter((m) => !dropped.has(ruleKey(g.field, m))),
  });
  for (const { key, id } of SHARED_LISTS) {
    const keyed = (from: Obj) => new Map(list(where, from[key], key).map((e) => [id(e), e]));
    const present = keyed(file);
    const mine = keyed(ours);
    const before = keyed(had);
    const isGroups = key === 'validationGroups';
    file[key] = [...mine.values()].map((e) => (isGroups ? withoutDropped(e) : e));
    if (key === 'validation') {
      for (const [k, e] of present) if (!mine.has(k)) dropped.add(ruleKey(e.field, e));
    }
    if (!want || want[key] === undefined) continue;
    want[key] = list(where, want[key], key).flatMap((e) => {
      const k = id(e);
      if (mine.has(k) || (!present.has(k) && !before.has(k))) {
        return [isGroups ? withoutDropped(e) : e];
      }
      if (key === 'validation') dropped.add(ruleKey(e.field, e));
      return [];
    });
  }
  return { current: serialize(file), wanted: want ? JSON.stringify(want) : wanted };
}

/**
 * A group names each member by the key of a rule in the same file, on the
 * group's field: an id would not exist on the instance the file is applied to.
 * A name twice, or a member no rule answers, is refused here — before apply.
 */
function checkGroups(path: string, file: Obj) {
  const rules = new Set(
    list(path, file.validation, 'validation').map((v) => `${v.field} ${memberKey(v)}`),
  );
  const names = new Set<string>();
  for (const g of list(path, file.validationGroups, 'validationGroups')) {
    const where = `${path}: validation group ${show(g.name)}`;
    if (typeof g.name !== 'string' || !g.name || typeof g.field !== 'string' || !g.field) {
      throw new SchemaFileError(`${path}: every validation group needs a name and a field`);
    }
    if (names.has(g.name)) throw new SchemaFileError(`${path}: validation group ${g.name} twice`);
    names.add(g.name);
    if (g.logic !== undefined && g.logic !== null && g.logic !== 'AND' && g.logic !== 'OR') {
      throw new SchemaFileError(`${where}: logic must be AND or OR`);
    }
    for (const m of list(path, g.rules, `${g.name}.rules`)) {
      refuseUnknownKeys(`${where}: a rule`, m, GROUP_MEMBER_KEYS);
      if (!rules.has(`${g.field} ${memberKey(m)}`)) {
        throw new SchemaFileError(
          `${where} names rule ${memberKey(m)} on ${g.field}, which no validation entry in this file is`,
        );
      }
    }
  }
}

/**
 * An entry of `indexes` is a unique key over two or more of the file's fields;
 * one field's key is its own `unique` flag. A non-unique index has no op.
 */
function checkIndexes(path: string, file: Obj, fields: Set<string>) {
  const keys = new Set<string>();
  for (const ix of list(path, file.indexes, 'indexes')) {
    const names = ix.fields;
    const extra = Object.keys(ix).filter((k) => k !== 'fields' && k !== 'unique');
    if (extra.length)
      throw new SchemaFileError(`${path}: index has unknown key ${extra.join(', ')}`);
    if (
      !Array.isArray(names) ||
      names.length < 2 ||
      new Set(names).size !== names.length ||
      names.some((n) => typeof n !== 'string' || !fields.has(n))
    ) {
      throw new SchemaFileError(
        `${path}: an index names two or more distinct fields of this file (one field's key is its \`unique\` flag)`,
      );
    }
    const key = names.join(', ');
    if (ix.unique !== true) {
      throw new SchemaFileError(
        `${path}: index (${key}) must be unique; only unique indexes are supported`,
      );
    }
    if (keys.has(key)) throw new SchemaFileError(`${path}: index (${key}) twice`);
    keys.add(key);
  }
}

/**
 * A required key column whose relation sets it NULL when the parent goes: every
 * such delete (or key update) fails with 23502, so the file contradicts itself.
 * `onDelete` left out is `SET NULL` (`relationDefaults`).
 */
function checkRequiredSetNull(collections: Map<string, Obj>) {
  const fieldOf = (collection: string, name: string) =>
    list(collection, collections.get(collection)?.fields, 'fields').find((f) => f.name === name);
  for (const [name, file] of collections) {
    for (const r of list(name, file.relations, 'relations')) {
      const e = relationDefaults(name, r);
      const rel = {
        name: r.name,
        type: String(r.type),
        source_collection: name,
        source_field: String(r.field),
        target_collection: String(r.target),
        target_field: r.type === 'o2m' ? String(e.targetField) : undefined,
        on_delete: String(e.onDelete),
        on_update: String(e.onUpdate),
      };
      const k = relationKey(rel);
      const refusal = k && requiredSetNull(rel, fieldOf(k.holder, k.column)?.required === true);
      if (refusal) throw new SchemaFileError(`collections/${name}.json: ${refusal}`);
    }
  }
}

/** A permit is one the engine knows, on a field it applies to. */
function checkFieldPermits(collections: Map<string, Obj>) {
  const relations = [...collections].flatMap(([name, file]) =>
    list(name, file.relations, 'relations').map((r) => ({
      type: String(r.type),
      source_collection: name,
      source_field: String(r.field),
      target_collection: String(r.target),
      target_field: r.type === 'o2m' ? String(relationDefaults(name, r).targetField) : undefined,
    })),
  );
  for (const [name, file] of collections) {
    for (const p of list(name, file.fieldPermits, 'fieldPermits')) {
      // A key left out is named by `apply`'s own check of the entry.
      if (typeof p.field !== 'string' || typeof p.permit !== 'string') continue;
      const why = fieldPermitRefusal(
        name,
        { field: p.field, permit: p.permit },
        list(name, file.fields, 'fields'),
        relations,
      );
      if (why) throw new SchemaFileError(`collections/${name}.json: field permit: ${why}`);
    }
  }
}

const same = (a: unknown, b: unknown) => serialize(a ?? null) === serialize(b ?? null);
const show = (v: unknown) => (v === undefined || v === null ? '(unset)' : JSON.stringify(v));

function parse(path: string, content: unknown): Obj {
  if (typeof content !== 'string') throw new SchemaFileError(`${path}: content must be a string`);
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch (err) {
    throw new SchemaFileError(`${path}: ${(err as Error).message}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SchemaFileError(`${path}: must be a JSON object`);
  }
  return value as Obj;
}

function list(path: string, value: unknown, key: string): Obj[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((e) => !e || typeof e !== 'object')) {
    throw new SchemaFileError(`${path}: ${key} must be an array of objects`);
  }
  return value as Obj[];
}

interface Parsed {
  collections: Map<string, Obj>;
  roles: Map<string, Obj>;
  migrations: Map<string, { checksum: string; ops: MigrationOp[] }>;
}

function readMigration(path: string, id: string, file: Obj) {
  if (!MIGRATION_ID.test(id)) {
    throw new SchemaFileError(`${path}: a migration id is a timestamp, like 20261004T120000-name`);
  }
  if (file.id !== id)
    throw new SchemaFileError(`${path}: id ${show(file.id)} does not match the file name`);
  const ops = list(path, file.ops, 'ops');
  if (!ops.length) throw new SchemaFileError(`${path}: ops is empty`);
  for (const op of ops) {
    if (op.op === 'renameCollection') {
      throw new SchemaFileError(`${path}: renameCollection is not supported yet`);
    }
    const keys = MIGRATION_OPS[String(op.op)];
    if (!keys) throw new SchemaFileError(`${path}: unknown op ${show(op.op)}`);
    const extra = Object.keys(op).filter((k) => k !== 'op' && !keys.includes(k));
    if (extra.length)
      throw new SchemaFileError(`${path}: ${op.op} has unknown key ${extra.join(', ')}`);
    for (const k of keys) {
      if (typeof op[k] !== 'string' || !op[k]) {
        throw new SchemaFileError(`${path}: ${op.op} needs ${k}`);
      }
    }
  }
  return { checksum: migrationChecksum(file), ops: ops as MigrationOp[] };
}

/** Over the canonical form: reformatting a file is not a change to it. */
export function migrationChecksum(file: unknown): string {
  return createHash('sha256').update(serialize(file)).digest('hex');
}

/** Reads a file set. Unknown paths and keys are refused, not ignored. */
function read(files: Record<string, unknown>): Parsed {
  const out: Parsed = { collections: new Map(), roles: new Map(), migrations: new Map() };
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    throw new SchemaFileError('files must be an object of path → content');
  }
  for (const required of ['zveltio-schema.json', 'roles.json']) {
    if (!(required in files)) throw new SchemaFileError(`${required} is missing`);
  }
  for (const [path, content] of Object.entries(files)) {
    const file = parse(path, content);
    if (path === 'zveltio-schema.json') {
      if (file.format !== SCHEMA_FORMAT) {
        throw new SchemaFileError(
          `${path}: format ${show(file.format)} is not supported (this engine reads ${SCHEMA_FORMAT})`,
        );
      }
    } else if (path === 'roles.json') {
      for (const role of list(path, file.roles, 'roles')) {
        if (typeof role.name !== 'string' || !role.name) {
          throw new SchemaFileError(`${path}: every role needs a name`);
        }
        if (out.roles.has(role.name)) throw new SchemaFileError(`${path}: role ${role.name} twice`);
        for (const p of list(path, role.permissions, `${role.name}.permissions`)) {
          // A string would be walked letter by letter: "read" granted r, e, a, d.
          if (
            typeof p.resource !== 'string' ||
            !Array.isArray(p.actions) ||
            !p.actions.every((a) => typeof a === 'string')
          ) {
            throw new SchemaFileError(
              `${path}: ${role.name}.permissions needs a resource and an array of actions`,
            );
          }
        }
        for (const p of list(path, role.revokedDefaults, `${role.name}.revokedDefaults`)) {
          const actions = Array.isArray(p.actions) ? p.actions : [];
          if (typeof p.resource !== 'string' || !p.resource || !actions.length) {
            throw new SchemaFileError(
              `${path}: ${role.name}.revokedDefaults needs a resource and its actions`,
            );
          }
          for (const a of actions) {
            if (typeof a !== 'string' || !isDefaultGrant(role.name, p.resource, a)) {
              throw new SchemaFileError(
                `${path}: ${role.name} ${p.resource} ${show(a)} is not a default grant`,
              );
            }
          }
        }
        out.roles.set(role.name, role);
      }
    } else if (path.startsWith('migrations/')) {
      const id = /^migrations\/([^/]+)\.json$/.exec(path)?.[1];
      if (!id) throw new SchemaFileError(`${path}: not a schema file`);
      out.migrations.set(id, readMigration(path, id, file));
    } else {
      const name = /^collections\/([^/]+)\.json$/.exec(path)?.[1];
      if (!name) throw new SchemaFileError(`${path}: not a schema file`);
      if (file.name !== name) {
        throw new SchemaFileError(`${path}: name ${show(file.name)} does not match the file name`);
      }
      const unknown = Object.keys(file).filter((k) => !COLLECTION_KEYS.has(k));
      if (unknown.length) throw new SchemaFileError(`${path}: unknown key ${unknown.join(', ')}`);
      const fields = list(path, file.fields, 'fields');
      const seen = new Set<string>();
      for (const f of fields) {
        if (typeof f.name !== 'string' || !f.name || typeof f.type !== 'string') {
          throw new SchemaFileError(`${path}: every field needs a name and a type`);
        }
        if (seen.has(f.name)) throw new SchemaFileError(`${path}: field ${f.name} twice`);
        seen.add(f.name);
      }
      for (const { key } of LISTS) {
        for (const e of list(path, file[key], key)) {
          refuseUnknownKeys(`${path}: ${key}`, e, LIST_ENTRY_KEYS[key]);
        }
      }
      // ADR 0073 decision 2: refused at plan, not first at apply.
      const translations = FileTranslationsSchema.safeParse(file);
      if (!translations.success) {
        const issue = translations.error.issues[0];
        throw new SchemaFileError(`${path}: ${issue.path.join('.')}: ${issue.message}`);
      }
      const reach = FileReachSchema.safeParse(file);
      if (!reach.success) {
        const issue = reach.error.issues[0];
        throw new SchemaFileError(`${path}: ${issue.path.join('.')}: ${issue.message}`);
      }
      const formula = computedRefusal(list(path, file.fields, 'fields') as never);
      if (formula) throw new SchemaFileError(`${path}: field ${formula.field}: ${formula.message}`);
      for (const e of list(path, file.validation, 'validation')) {
        const on = list(path, file.fields, 'fields').find((f) => f.name === e.field);
        if (on?.type === 'computed') {
          throw new SchemaFileError(
            `${path}: a validation rule on ${e.field}: it is computed, and a rule checks a value that is written`,
          );
        }
      }
      checkIndexes(path, file, seen);
      checkGroups(path, file);
      out.collections.set(name, file);
    }
  }
  return out;
}

/**
 * Where `diffCollection` puts its steps. Relations run once every collection
 * and plain field exists, and what can name a relation's field — order, rules,
 * permissions, validation — runs after them.
 */
interface Sink {
  steps: PlanStep[];
  relations: PlanStep[];
  tail: PlanStep[];
  /** Per collection, the fields a new relation creates (so no `addField`). */
  owned: Map<string, Set<string>>;
  /** A field as the desired files define it. */
  fieldOf: (collection: string, field: string) => Obj | undefined;
  /**
   * An extension's plan: a text field may turn `secret` (ADR 0024 §6), and a
   * field may take a type with the same column (`retype`).
   */
  intoSecret: boolean;
}

/**
 * A relation entry with what `createRelation` stores for a key it leaves out: a
 * default left out of one side and written on the other is not a change.
 */
const M2M_IGNORED = new Set(['CASCADE', 'SET NULL', 'RESTRICT', 'NO ACTION']);
const relationDefaults = (collection: string, e: Obj): Obj => ({
  ...e,
  targetField: e.targetField ?? (e.type === 'o2m' ? `${collection}_id` : 'id'),
  // An m2m stores CASCADE whatever action its file names (ADR 0079 d8): a value
  // pulled before, SET NULL, is no change. A value that is no action stays, and
  // is refused as for any relation.
  onDelete:
    e.type === 'm2m' && M2M_IGNORED.has(String(e.onDelete ?? 'CASCADE'))
      ? 'CASCADE'
      : (e.onDelete ?? 'SET NULL'),
  onUpdate: e.onUpdate ?? 'CASCADE',
  metadata: e.metadata ?? {},
});

const LINK_TYPES = new Set(['m2o', 'reference', 'o2m', 'm2m']);

/**
 * The collection file with a `relations` entry for each link written on its field
 * alone (`options.related_collection`): creating the collection registers that
 * relation, so left out it read as one to remove, and a target created later or
 * missing left the field without its column, unsaid. `heldOnly`: only for a
 * relation the instance has already.
 */
export function withFieldLinks(cur: Obj | undefined, file: Obj, heldOnly = false): Obj {
  if (!Array.isArray(file.fields)) return file;
  const name = String(file.name);
  const written = list(name, file.relations, 'relations');
  const held = list(name, cur?.relations, 'relations');
  const added = list(name, file.fields, 'fields').flatMap((f): Obj[] => {
    const o = (f.options ?? {}) as Obj;
    if (!LINK_TYPES.has(String(f.type)) || typeof o.related_collection !== 'string') return [];
    if (written.some((r) => r.field === f.name)) return [];
    const was = held.find((r) => r.field === f.name);
    if (heldOnly && !was) return [];
    const action = (v: unknown) => (typeof v === 'string' ? v.toUpperCase() : undefined);
    return [
      {
        name: was?.name ?? `${name}_${f.name}`,
        type: f.type === 'reference' ? 'm2o' : f.type,
        field: f.name,
        target: o.related_collection,
        ...(f.type === 'o2m' ? { targetField: o.related_field ?? `${name}_id` } : {}),
        ...(o.on_delete ? { onDelete: action(o.on_delete) } : {}),
        ...(o.on_update ? { onUpdate: action(o.on_update) } : {}),
      },
    ];
  });
  return added.length ? { ...file, relations: [...written, ...added] } : file;
}

function diffCollection(name: string, cur: Obj, des: Obj, sink: Sink) {
  const owned = sink.owned.get(name) ?? new Set<string>();
  const step = (
    change: PlanStep['change'],
    action: string,
    destructive?: boolean,
    op?: ApplyOp,
    into: PlanStep[] = sink.steps,
  ) =>
    into.push({
      change,
      target: name,
      action,
      ...(destructive ? { destructive: true } : {}),
      ...(op ? { op } : {}),
    });

  for (const key of [...COLLECTION_KEYS].sort()) {
    if (key === '$schema' || key === 'name' || key === 'fields') continue;
    if (key === 'readReach' || key === 'writeReach') continue;
    if (LISTS.some((l) => l.key === key)) continue;
    // A setting the file leaves out keeps the instance's value: creating a
    // collection fills defaults (icon, routeGroup, sort…), and a hand-written
    // file without them must not show drift forever. `pull` writes every one.
    // The export leaves the upstream credential out; a file pulled before it did
    // still holds it, which must neither show as drift nor print in the plan.
    const want = key === 'virtualConfig' ? withoutAuthValue(des[key]) : des[key];
    // `defaultGrants` true is the default, which the export leaves out.
    const have = key === 'defaultGrants' ? (cur[key] ?? true) : cur[key];
    // Left out of the file, `writtenBy` is off and `translations` is none (the
    // export leaves `{}` out): removing either is a change, not a gap.
    if (key === 'translations') {
      if (same(have ?? {}, want ?? {})) continue;
    } else if (
      key === 'writtenBy' ? same(have ?? null, want ?? null) : want == null || same(have, want)
    ) {
      continue;
    }
    // An extension may withhold the default grants later; giving them is not its to do.
    const op: ApplyOp | undefined =
      canSet(key, want) || (key === 'defaultGrants' && want === false)
        ? {
            kind: 'setCollection',
            collection: name,
            key,
            value: want ?? (key === 'translations' ? {} : null),
          }
        : undefined;
    step('~', `set ${key} ${show(cur[key])} → ${show(want)}`, false, op);
  }

  // ADR 0074 §8: a reach change says what it widens or narrows. Left out of the
  // file, a reach is `member`: removing it is a change, not a gap.
  const reachOf = (o: Obj) => {
    const readReach: Reach = o.readReach === 'tree' ? 'tree' : 'member';
    return { readReach, writeReach: (o.writeReach === 'tree' ? 'tree' : 'member') as Reach };
  };
  const [hasReach, wantReach] = [reachOf(cur), reachOf(des)];
  const reachWords: string[] = [];
  for (const [key, verb, own] of [
    ['readReach', 'reading', "each reader's own reach"],
    ['writeReach', 'updating', 'the own unit'],
  ] as const) {
    if (hasReach[key] === wantReach[key]) continue;
    const widens = wantReach[key] === 'tree';
    reachWords.push(
      `set ${key} ${hasReach[key]} → ${wantReach[key]}: ${widens ? 'widens' : 'narrows'} ${verb} ` +
        `to ${widens ? 'every unit of the tree' : own}`,
    );
  }
  // A file field without `ownsFile` keeps its files to the uploading unit even on
  // a tree collection (§5: only an owned reference is safe to widen); said where
  // the widening is planned, so the modeler is not left guessing why the tree
  // sees the row and not its file.
  const unownedFiles = list(name, des.fields, 'fields')
    .filter((f) => f.type === 'file' && f.ownsFile !== true)
    .map((f) => f.name as string);
  if (wantReach.readReach === 'tree' && hasReach.readReach !== 'tree' && unownedFiles.length) {
    reachWords.push(
      `files of ${unownedFiles.join(', ')} stay readable by the uploading unit only (no ownsFile)`,
    );
  }
  if (reachWords.length) {
    step('~', reachWords.join('; '), false, { kind: 'setReach', collection: name, ...wantReach });
  }

  const curFields = list(name, cur.fields, 'fields');
  const desFields = list(name, des.fields, 'fields').map(exportField);
  const curByName = new Map(curFields.map((f) => [f.name as string, f]));
  const desNames = new Set(desFields.map((f) => f.name as string));
  for (const f of curFields) {
    if (!desNames.has(f.name as string)) step('-', `drop field ${f.name}`, true);
  }
  // A formula reads columns, so computed fields are added after the ones they read.
  const computedLast = (a: Obj, b: Obj) =>
    Number(a.type === 'computed') - Number(b.type === 'computed');
  for (const f of [...desFields].sort(computedLast)) {
    let old = curByName.get(f.name as string);
    if (!old && owned.has(f.name as string)) continue; // its relation creates it
    if (!old) {
      step('+', `add field ${f.name} (${f.type})`, false, {
        kind: 'addField',
        collection: name,
        field: f,
      });
      continue;
    }
    if (old.type !== f.type) {
      const action = `change field ${f.name} type ${old.type} → ${f.type}`;
      const field = f.name as string;
      const op: ApplyOp | undefined = !sink.intoSecret
        ? undefined
        : f.type === 'secret'
          ? INTO_SECRET_FROM.has(String(old.type))
            ? { kind: 'intoSecret', collection: name, field }
            : undefined
          : keepsColumn(old.type, f.type)
            ? { kind: 'retype', collection: name, field, to: String(f.type) }
            : undefined;
      if (!op) {
        step('~', action, true);
        continue;
      }
      // Keeps every value, so not destructive; what else the file changes on
      // the field is planned against the field the retype leaves.
      step('~', action, false, op);
      old = op.kind === 'intoSecret' ? afterIntoSecret(old) : { ...old, type: f.type };
    }
    if (!same(old, f)) {
      const keys = [...new Set([...Object.keys(old), ...Object.keys(f)])]
        .filter((k) => !same(old[k], f[k]))
        .sort();
      const relation = RELATION_TYPES.has(String(f.type));
      // A vector's dimensions are its column's type: fixed when it is created.
      // So is a computed field's result.
      const resized =
        (f.type === 'vector' && vectorDimensions(old) !== vectorDimensions(f)) ||
        (f.type === 'computed' && computedResult(old) !== computedResult(f));
      const runnable =
        !resized &&
        keys.every((k) => ALTERABLE.has(k)) &&
        !(relation && keys.some((k) => NOT_ON_RELATION.includes(k))) &&
        !(relation && keys.includes('required') && f.type !== 'm2o' && f.type !== 'reference');
      step(
        '~',
        `alter field ${f.name} (${keys.join(', ')})`,
        false,
        runnable ? { kind: 'alterField', collection: name, field: f, keys } : undefined,
      );
    }
  }
  // New fields are appended, so the order after the adds is the kept fields
  // in their current order, then the new ones, then the ones relations create;
  // anything else needs a reorder. Two relations append in their own order.
  const order = desFields.map((f) => f.name as string);
  const added = [...desFields]
    .sort(computedLast)
    .map((f) => f.name as string)
    .filter((n) => !curByName.has(n));
  const byRelation = added.filter((n) => owned.has(n));
  const after = [
    ...curFields.map((f) => f.name as string).filter((n) => desNames.has(n)),
    ...added.filter((n) => !owned.has(n)),
    ...byRelation,
  ];
  if (!same(after, order) || byRelation.length > 1) {
    step(
      '~',
      `reorder fields (${order.join(', ')})`,
      false,
      { kind: 'reorderFields', collection: name, order },
      sink.tail,
    );
  }

  for (const { key, entries, noun, id, canon = (e: Obj) => e } of LISTS) {
    const isRelation = key === 'relations';
    const byId = (from: Obj) =>
      new Map(
        list(name, from[key], key).map((e) => [id(e), isRelation ? relationDefaults(name, e) : e]),
      );
    const raw = byId(des);
    const curList = byId(cur);
    const into = isRelation ? sink.relations : sink.tail;
    // A relation is removed with its field, by a migration's dropField, so a
    // removal left here has no op.
    const op = (kind: 'putEntry' | 'removeEntry', e: Obj): ApplyOp | undefined =>
      isRelation
        ? kind === 'putEntry'
          ? {
              kind: 'putRelation',
              collection: name,
              entry: e,
              fields: {
                source: sink.fieldOf(name, String(e.field)),
                target:
                  e.type === 'o2m'
                    ? sink.fieldOf(String(e.target), String(e.targetField ?? `${name}_id`))
                    : undefined,
              },
            }
          : undefined
        : entries && { kind, collection: name, list: entries, entry: e };
    for (const [k, e] of curList) {
      if (!raw.has(k)) step('-', `remove ${noun} ${k}`, false, op('removeEntry', e), into);
    }
    for (const [k, e] of raw) {
      const old = curList.get(k);
      if (!old) step('+', `add ${noun} ${k}`, false, op('putEntry', e), into);
      else if (!same(canon(old), canon(e))) {
        // An existing relation can only take what PATCH sets; a new type,
        // target or field is a different relation and has no op.
        const changed = Object.keys({ ...old, ...e }).filter((x) => !same(old[x], e[x]));
        const patchable = !isRelation || changed.every((x) => RELATION_PATCHABLE.has(x));
        step('~', `alter ${noun} ${k}`, false, patchable ? op('putEntry', e) : undefined, into);
      }
    }
  }
}

/**
 * `"<resource> <action>"` → `[resource, action]`, for every grant of a role
 * (`permissions`, the defaults left out) or every default it lost (`revokedDefaults`).
 */
function grants(
  role: Obj | undefined,
  key: 'permissions' | 'revokedDefaults' = 'permissions',
): Map<string, [string, string]> {
  const out = new Map<string, [string, string]>();
  for (const p of (role?.[key] as Obj[] | undefined) ?? []) {
    for (const a of (p.actions as unknown[] | undefined) ?? []) {
      const isDefault = isDefaultGrant(String(role?.name), String(p.resource), String(a));
      if (isDefault === (key === 'permissions')) continue;
      out.set(`${p.resource} ${a}`, [String(p.resource), String(a)]);
    }
  }
  return out;
}

/** Sorted by key, so the plan's order is stable. */
const sorted = (m: Map<string, [string, string]>) => [...m].sort(([a], [b]) => (a < b ? -1 : 1));

/**
 * One migration op as a plan step, after making `state` what it will be once
 * the op ran, so the state diff that follows is planned against that. An op
 * whose effect is already there (a rerun after a failure part-way) is kept as
 * a step that changes nothing, so the migration still gets recorded.
 *
 * An op whose collection, field or role `state` does not hold has nothing to
 * act on: the instance never had the state before it — a fresh database
 * applying a directory with its history (RFC §2) — or already lost it. It is
 * recorded, loses no data so is not destructive, and `apply` does not run it.
 * It is refused only when the files never name what it acts on: neither
 * `desired` has it nor a `later` op (one `apply` would run after it) names it.
 */
function migrate(
  state: Parsed,
  desired: Parsed,
  later: MigrationOp[],
  id: string,
  checksum: string,
  op: MigrationOp,
  last: boolean,
) {
  const where = `migration ${id}`;
  const fail = (why: string) => new SchemaFileError(`${where}: ${op.op} ${why}`);
  const result = (target: string, action: string, destructive: boolean, noop = false) => {
    const step: PlanStep = {
      change: op.op === 'renameField' ? '~' : op.op === 'changeFieldType' ? '~' : '-',
      target,
      action: `${action} (${where}${noop ? '; nothing here to act on' : ''})`,
      op: { kind: 'migration', id, checksum, last, change: op, ...(noop ? { noop } : {}) },
    };
    if (destructive && !noop) step.destructive = true;
    return step;
  };
  /** Whether the files name `collection` (and its `field`) after this op. */
  const known = (collection: string, field?: string) => {
    const d = desired.collections.get(collection);
    if (d && (field === undefined || list(where, d.fields, 'fields').some((f) => f.name === field)))
      return true;
    return later.some(
      (o) =>
        o.op !== 'dropRole' &&
        o.collection === collection &&
        (field === undefined ||
          o.op === 'dropCollection' ||
          (o.op === 'renameField' ? o.from : o.field) === field),
    );
  };

  if (op.op === 'dropRole') {
    const implied = isDefaultGrantRole(op.role) || ENGINE_SEEDED_ROLES.includes(op.role);
    const noop = !implied && !state.roles.has(op.role);
    state.roles.delete(op.role);
    return result(`role ${op.role}`, 'remove role', true, noop);
  }
  const col = state.collections.get(op.collection);
  if (op.op === 'dropCollection') {
    state.collections.delete(op.collection);
    // Dropping a collection takes the relations that point at it too.
    for (const other of state.collections.values()) {
      other.relations = list(where, other.relations, 'relations').filter(
        (r) => r.target !== op.collection,
      );
    }
    return result(op.collection, 'drop collection', true, !col);
  }
  if (op.op === 'renameField' && !NAME.test(op.to)) {
    throw fail(`to ${show(op.to)} is not a field name`);
  }
  if (!col && !known(op.collection)) {
    throw fail(`names collection ${op.collection}, which does not exist`);
  }
  const fields = list(where, col?.fields, 'fields');
  const find = (n: string) => fields.find((f) => f.name === n);
  const kind = op.op;
  switch (kind) {
    case 'renameField': {
      const action = `rename field ${op.from} → ${op.to}`;
      const from = find(op.from);
      if (from && find(op.to)) throw fail(`${op.to} exists already`);
      if (!from && !find(op.to)) {
        if (!known(op.collection, op.to))
          throw fail(`names field ${op.from}, which does not exist`);
        return result(op.collection, action, false, true);
      }
      if (from && col) {
        from.name = op.to;
        for (const f of fields) Object.assign(f, followRename(f as never, op.from, op.to));
        for (const r of list(where, col.relations, 'relations')) {
          if (r.field === op.from) r.field = op.to;
        }
        for (const ix of list(where, col.indexes, 'indexes')) {
          ix.fields = (ix.fields as string[]).map((n) => (n === op.from ? op.to : n));
        }
        for (const other of state.collections.values()) {
          for (const r of list(where, other.relations, 'relations')) {
            if (r.target === op.collection && r.targetField === op.from) r.targetField = op.to;
          }
        }
      }
      return result(op.collection, action, false);
    }
    case 'changeFieldType': {
      const f = find(op.field);
      if (!f) {
        if (!known(op.collection, op.field)) {
          throw fail(`names field ${op.field}, which does not exist`);
        }
        return result(op.collection, `change field ${op.field} type → ${op.to}`, true, true);
      }
      const was = f.type;
      f.type = op.to;
      return result(op.collection, `change field ${op.field} type ${was} → ${op.to}`, true);
    }
    case 'dropField':
      if (!col || !find(op.field)) {
        return result(op.collection, `drop field ${op.field}`, true, true);
      }
      col.fields = fields.filter((f) => f.name !== op.field);
      col.relations = list(where, col.relations, 'relations').filter((r) => r.field !== op.field);
      // Postgres drops an index with any of its columns.
      col.indexes = list(where, col.indexes, 'indexes').filter(
        (ix) => !(ix.fields as string[]).includes(op.field),
      );
      return result(op.collection, `drop field ${op.field}`, true);
  }
}

/**
 * The steps that turn `current` into `desired`, both `{ path: content }` as
 * `exportSchema` returns them; `applied` maps each migration id the instance
 * ran (`zv_schema_migrations`) to its checksum. Throws `SchemaFileError` on a malformed file.
 * The order is stable: collections by name, then roles by name.
 */
export function planSchema(
  current: Record<string, string>,
  desired: Record<string, unknown>,
  applied: ReadonlyMap<string, string> = new Map(),
  /**
   * `intoSecret`: an extension's plan, where a text field may turn `secret`
   * (ADR 0024 §6) and a field may take a type with the same column.
   */
  opts: { intoSecret?: boolean } = {},
): PlanStep[] {
  const cur = read(current);
  const des = read(desired);
  for (const [name, file] of des.collections) {
    des.collections.set(
      name,
      withFieldLinks(cur.collections.get(name), file, opts.intoSecret !== true),
    );
  }
  checkRequiredSetNull(des.collections);
  checkFieldPermits(des.collections);
  const steps: PlanStep[] = [];

  // Pending migrations first, in id order; the state diff is planned against
  // what they leave. An applied migration whose file changed is refused, the
  // rule the engine's own migrations follow.
  const ordered = [...des.migrations].sort(([a], [b]) => (a < b ? -1 : 1));
  // Every op of the files in id order: what one after an op names, the files know.
  const history = ordered.flatMap(([, m]) => m.ops);
  let at = 0;
  for (const [id, m] of ordered) {
    const was = applied.get(id);
    at += m.ops.length;
    if (was !== undefined) {
      if (was !== m.checksum) {
        throw new SchemaFileError(`migrations/${id}.json changed after it was applied`);
      }
      continue;
    }
    const after = history.slice(at);
    m.ops.forEach((op, i) => {
      const later = [...m.ops.slice(i + 1), ...after];
      steps.push(migrate(cur, des, later, id, m.checksum, op, i === m.ops.length - 1));
    });
  }

  // The fields each new relation creates: its own, and an o2m's foreign key
  // on the target.
  const owned = new Map<string, Set<string>>();
  const own = (collection: string, field: string) =>
    owned.set(collection, (owned.get(collection) ?? new Set()).add(field));
  for (const [name, d] of des.collections) {
    const had = new Set(
      list(name, cur.collections.get(name)?.relations, 'relations').map((r) => r.name),
    );
    for (const r of list(name, d.relations, 'relations')) {
      if (had.has(r.name)) continue;
      own(name, String(r.field));
      if (r.type === 'o2m') own(String(r.target), String(r.targetField ?? `${name}_id`));
    }
  }
  const sink: Sink = {
    steps,
    relations: [],
    tail: [],
    owned,
    fieldOf: (collection, field) =>
      list(collection, des.collections.get(collection)?.fields, 'fields')
        .map(exportField)
        .find((f) => f.name === field),
    intoSecret: opts.intoSecret === true,
  };

  const names = [...new Set([...cur.collections.keys(), ...des.collections.keys()])].sort();
  for (const name of names) {
    const c = cur.collections.get(name);
    const d = des.collections.get(name);
    if (!d) {
      steps.push({ change: '-', target: name, action: 'drop collection', destructive: true });
    } else if (!c) {
      const n = list(name, d.fields, 'fields').length;
      const unsupported = Object.keys(d).some(
        (k) => k !== '$schema' && !CREATE_KEYS.includes(k) && !LISTS.some((l) => l.key === k),
      );
      const mine = owned.get(name) ?? new Set();
      const plain = list(name, d.fields, 'fields').filter((f) => !mine.has(f.name as string));
      const definition = Object.fromEntries(
        CREATE_KEYS.filter((k) => k in d).map((k) => [k, k === 'fields' ? plain : d[k]]),
      );
      steps.push({
        change: '+',
        target: name,
        action: `create collection (${n} fields)`,
        ...(unsupported
          ? {}
          : {
              op: {
                kind: 'createCollection',
                definition,
                ...(n > 0 && plain.length === 0 ? { bare: true as const } : {}),
              },
            }),
      });
      // Its settings and fields are the creation; its lists show as additions.
      const created: Obj = { ...d, fields: plain.map(exportField) };
      for (const { key } of LISTS) created[key] = [];
      diffCollection(name, created, d, sink);
    } else {
      diffCollection(name, c, d, sink);
    }
  }
  steps.push(...sink.relations, ...sink.tail);

  const roles = [...new Set([...cur.roles.keys(), ...des.roles.keys()])].sort();
  for (const name of roles) {
    // Written by hand, a file names the roles it is about; taken as "no grants",
    // a missing `admin` locked every administrator out of the data.
    if (FULL_ROLES.includes(name) && !des.roles.has(name)) continue;
    const c = cur.roles.get(name);
    // A role the defaults go to, or one the engine seeds, is implied: absent
    // from a file it has no grants and no revokes, and a plan never creates or
    // removes it — only a description needs its zv_roles row.
    const implied = isDefaultGrantRole(name) || ENGINE_SEEDED_ROLES.includes(name);
    const d = des.roles.get(name) ?? (implied ? { name, description: c?.description } : undefined);
    const target = `role ${name}`;
    if (!d) {
      steps.push({ change: '-', target, action: 'remove role', destructive: true });
      continue;
    }
    if (!c && (!implied || typeof d.description === 'string')) {
      const description = typeof d.description === 'string' ? d.description : undefined;
      steps.push({
        change: '+',
        target,
        action: 'create role',
        op: { kind: 'createRole', name, description },
      });
    } else if (c && !same(c.description, d.description)) {
      steps.push({
        change: '~',
        target,
        action: `set description ${show(d.description)}`,
        op: {
          kind: 'setRole',
          name,
          description: typeof d.description === 'string' ? d.description : null,
        },
      });
    }
    const had = grants(c);
    const has = grants(d);
    for (const [g, [resource, action]] of sorted(had)) {
      if (has.has(g)) continue;
      steps.push({
        change: '-',
        target,
        action: `revoke ${g}`,
        op: { kind: 'revoke', role: name, resource, action },
      });
    }
    for (const [g, [resource, action]] of sorted(has)) {
      if (had.has(g)) continue;
      steps.push({
        change: '+',
        target,
        action: `grant ${g}`,
        op: { kind: 'grant', role: name, resource, action },
      });
    }
    // A revoked default: revoking it records it, and restoring it is granting
    // it again, which takes back the revocation in the same statement.
    const lost = grants(c, 'revokedDefaults');
    const loses = grants(d, 'revokedDefaults');
    for (const [g, [resource, action]] of sorted(loses)) {
      if (lost.has(g)) continue;
      steps.push({
        change: '-',
        target,
        action: `revoke default ${g}`,
        op: { kind: 'revokeDefault', role: name, resource, action },
      });
    }
    for (const [g, [resource, action]] of sorted(lost)) {
      if (loses.has(g)) continue;
      steps.push({
        change: '+',
        target,
        action: `restore default ${g}`,
        op: { kind: 'grant', role: name, resource, action },
      });
    }
  }

  return steps;
}
