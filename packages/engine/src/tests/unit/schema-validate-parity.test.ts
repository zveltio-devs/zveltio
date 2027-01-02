/**
 * `zveltio schema validate` runs the SDK's `validateSchemaFiles` with no engine
 * (ADR 0071); `POST /api/admin/schema/plan` and `/apply` run `planSchema` and
 * apply's `prepare`. A file set the first accepts and the second refuses is a
 * surprise at apply. Same files through both: each must accept or refuse alike,
 * and every constant and shape the SDK copies must equal the engine's.
 *
 * The engine side here is what a fresh instance does: the plan against an empty
 * export, every op's `prepare` (a database that holds nothing), and a row
 * rule's own check (`describeRuleProblem`, which apply runs when the rule is
 * written). A migration on a fresh instance has nothing to act on: it is
 * refused only when the files never name what it acts on (RFC §2).
 */

import { describe, expect, it } from 'bun:test';
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import { z } from 'zod';
import { SCHEMA_FILE_RULES, validateSchemaFiles } from '@zveltio/sdk/validate';
import type { Database } from '../../db/index.js';
import { registerCoreFieldTypes } from '../../field-types/index.js';
import {
  BareCollectionSchema,
  CollectionSchema,
  FieldSchema,
  FileReachSchema,
  FileTranslationsSchema,
  RESERVED_FIELD_NAMES,
} from '../../lib/data/ddl-manager.js';
import { FIELD_PERMITS } from '../../lib/data/field-permits.js';
import { fieldTypeRegistry } from '../../lib/data/field-type-registry.js';
import { RelationSchema } from '../../lib/data/relations.js';
import { prepareApplyOp } from '../../lib/schema-artifact/apply.js';
import { SCHEMA_FORMAT, serialize } from '../../lib/schema-artifact/export.js';
import {
  COLLECTION_KEYS,
  LIST_ENTRY_KEYS,
  MIGRATION_OPS,
  planSchema,
  SchemaFileError,
} from '../../lib/schema-artifact/plan.js';
import {
  DEFAULT_ROLE_GRANTS,
  ENGINE_SEEDED_ROLES,
  EXTENSION_RESOURCE_GRANTS,
} from '../../lib/tenancy/permissions.js';
import { describeRuleProblem } from '../../lib/tenancy/row-rule-policy.js';
import { RULE_OPERATORS } from '../../lib/tenancy/rule-operators.js';
import { VALIDATION_RULE_TYPES } from '../../lib/validation-engine.js';

registerCoreFieldTypes(fieldTypeRegistry);

type Obj = Record<string, any>;
type Files = Record<string, string>;

/** A database that holds nothing: every lookup finds no row. */
const empty = new Kysely<unknown>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (k) => new PostgresIntrospector(k),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
}) as unknown as Database;

const author = (): Obj => ({
  name: 'author',
  displayName: 'Authors',
  fields: [
    { name: 'name', type: 'text', required: true },
    { name: 'posts', type: 'o2m', options: { related_collection: 'post' } },
  ],
  relations: [
    {
      name: 'author_posts',
      type: 'o2m',
      field: 'posts',
      target: 'post',
      targetField: 'writer',
      onDelete: 'CASCADE',
    },
  ],
});
const post = (): Obj => ({
  name: 'post',
  routeGroup: 'private',
  fields: [
    { name: 'title', type: 'text', indexed: true },
    { name: 'slug', type: 'text' },
    { name: 'writer', type: 'm2o', options: { related_collection: 'author' } },
    { name: 'tags', type: 'm2m', options: { related_collection: 'tag' } },
  ],
  indexes: [{ fields: ['title', 'slug'], unique: true }],
  relations: [{ name: 'post_tags', type: 'm2m', field: 'tags', target: 'tag' }],
  rowRules: [{ role: 'editor', field: 'title', op: 'eq', value: 'static:x' }],
  columnPermissions: [{ role: 'editor', column: 'title', read: true, write: false }],
  fieldPermits: [{ field: 'tags', permit: 'link_unreadable' }],
  validation: [{ field: 'title', rule: 'maxLength', config: { value: 80 }, message: 'Too long' }],
  validationGroups: [
    { name: 'short', field: 'title', rules: [{ rule: 'maxLength', config: { value: 80 } }] },
  ],
});
const tag = (): Obj => ({ name: 'tag', fields: [{ name: 'label', type: 'text' }] });
const roles = (): Obj[] => [
  {
    name: 'editor',
    description: 'Edits',
    permissions: [{ resource: 'post', actions: ['read', 'delete'] }],
  },
  { name: 'tenant_viewer', revokedDefaults: [{ resource: 'tag', actions: ['read'] }] },
];

const files = (cols: Obj[] = [author(), post(), tag()], rs: Obj[] = roles()): Files => ({
  'zveltio-schema.json': serialize({ format: SCHEMA_FORMAT }),
  'roles.json': serialize({ roles: rs }),
  ...Object.fromEntries(cols.map((c) => [`collections/${c.name}.json`, serialize(c)])),
});
const NOTHING = files([], []);

/** The engine's first refusal of `desired` applied over `current`, or null. */
async function engineRefusal(desired: Files, current: Files = NOTHING): Promise<string | null> {
  try {
    const steps = planSchema(current, desired);
    // A step with no op is a refusal that depends on what the instance holds
    // (a virtual collection to create, a drop): out of an offline check.
    for (const s of steps) if (s.op) await prepareApplyOp(empty, s, s.op, undefined);
    for (const s of steps) {
      if (s.op?.kind !== 'putEntry' || s.op.list !== 'rowRules') continue;
      const e = s.op.entry as Obj;
      const problem = describeRuleProblem(
        {
          role: e.role,
          filter_field: e.field,
          filter_op: e.op,
          filter_value_source: e.value,
        } as never,
        { [String(e.field)]: 'text' },
      );
      if (problem) return problem;
    }
    return null;
  } catch (err) {
    if (err instanceof SchemaFileError) return err.message;
    throw err;
  }
}

const sdkRefusal = (desired: Files) => validateSchemaFiles(desired).errors[0]?.message ?? null;

type Edit = (c: { author: Obj; post: Obj; tag: Obj; roles: Obj[] }) => Files | undefined;
const edited = (edit: Edit): Files => {
  const c = { author: author(), post: post(), tag: tag(), roles: roles() };
  return edit(c) ?? files([c.author, c.post, c.tag], c.roles);
};
const withFile = (path: string, content: string) => ({ ...files(), [path]: content });
const migration = (ops: Obj[], id = '20261207T120000-x', fileId = id) =>
  withFile(`migrations/${id}.json`, serialize({ id: fileId, ops }));

// [refused, the edit]
const fresh: Record<string, [boolean, Edit]> = {
  'the baseline': [false, () => {}],
  'format 2': [true, () => ({ ...files(), 'zveltio-schema.json': '{"format":2}' })],
  'no roles.json': [
    true,
    () => {
      const { 'roles.json': _, ...rest } = files();
      return rest;
    },
  ],
  'a file that is not JSON': [true, () => withFile('collections/tag.json', '{')],
  'a name that is not the file name': [
    true,
    () => withFile('collections/tag.json', serialize({ ...tag(), name: 'tags' })),
  ],
  'an unknown collection key': [
    true,
    ({ tag }) => {
      tag.colour = 'red';
    },
  ],
  'a field without a type': [true, ({ tag }) => void tag.fields.push({ name: 'x' })],
  'a field twice': [true, ({ tag }) => void tag.fields.push({ name: 'label', type: 'text' })],
  'fields not an array': [
    true,
    ({ tag }) => {
      tag.fields = { label: 'text' };
    },
  ],
  'an index of one field': [
    true,
    ({ post }) => {
      post.indexes = [{ fields: ['title'], unique: true }];
    },
  ],
  'a non-unique index': [
    true,
    ({ post }) => {
      post.indexes[0].unique = false;
    },
  ],
  'an index twice': [
    true,
    ({ post }) => void post.indexes.push({ fields: ['title', 'slug'], unique: true }),
  ],
  'a group naming no rule': [
    true,
    ({ post }) => {
      post.validationGroups[0].rules[0].config.value = 9;
    },
  ],
  'a group with logic XOR': [
    true,
    ({ post }) => {
      post.validationGroups[0].logic = 'XOR';
    },
  ],
  'a required key set null': [
    true,
    ({ post }) => {
      post.fields.push({ name: 'editor', type: 'm2o', required: true });
      post.relations.push({ name: 'post_editor', type: 'm2o', field: 'editor', target: 'author' });
    },
  ],
  'a required key that cascades': [
    false,
    ({ post }) => {
      post.fields.push({ name: 'editor', type: 'm2o', required: true });
      post.relations.push({
        name: 'post_editor',
        type: 'm2o',
        field: 'editor',
        target: 'author',
        onDelete: 'CASCADE',
      });
    },
  ],
  'a revoked default that is none': [
    true,
    ({ roles }) => {
      roles[1].revokedDefaults[0].actions = ['delete'];
    },
  ],
  'a role twice': [true, ({ roles }) => void roles.push({ name: 'editor' })],
  'a grant with no action': [true, ({ roles }) => void roles[0].permissions[0].actions.push('')],
  'actions as a string': [
    true,
    ({ roles }) => {
      roles[0].permissions[0].actions = 'read';
    },
  ],
  'a grant with no resource': [true, ({ roles }) => void delete roles[0].permissions[0].resource],
  'a field name in capitals': [
    true,
    ({ tag }) => {
      tag.fields[0].name = 'Label';
    },
  ],
  'a system column': [true, ({ tag }) => void tag.fields.push({ name: 'tenant_id', type: 'uuid' })],
  'a collection name in capitals': [
    true,
    ({ tag }) => files([author(), post(), { ...tag, name: 'Tag' }]),
  ],
  'a route group that is none': [
    true,
    ({ tag }) => {
      tag.routeGroup = 'secret';
    },
  ],
  'ownsFile on text': [
    true,
    ({ tag }) => {
      tag.fields[0].ownsFile = true;
    },
  ],
  'a vector of 768 dimensions': [
    false,
    ({ tag }) => {
      tag.fields.push({ name: 'embedding', type: 'vector', options: { dimensions: 768 } });
    },
  ],
  'a vector of 16001 dimensions': [
    true,
    ({ tag }) => {
      tag.fields.push({ name: 'embedding', type: 'vector', options: { dimensions: 16_001 } });
    },
  ],
  'a vector whose dimensions are text': [
    true,
    ({ tag }) => {
      tag.fields.push({ name: 'embedding', type: 'vector', options: { dimensions: '768' } });
    },
  ],
  'an option on_delete SET DEFAULT': [
    true,
    ({ tag }) => {
      tag.fields[0].options = { on_delete: 'SET DEFAULT' };
    },
  ],
  'a relation on a system column': [
    true,
    ({ post }) => {
      post.relations.push({ name: 'post_self', type: 'm2o', field: 'tenant_id', target: 'author' });
    },
  ],
  'a relation whose key on the target is a system column': [
    true,
    ({ post }) => {
      const kids = { type: 'o2m', field: 'kids', target: 'author', targetField: 'id' };
      post.relations.push({ name: 'post_kids', ...kids });
    },
  ],
  'a field Postgres keeps for itself': [
    true,
    ({ tag }) => void tag.fields.push({ name: 'ctid', type: 'text' }),
  ],
  'a relation of type reference': [
    true,
    ({ post }) => {
      post.relations[0].type = 'reference';
    },
  ],
  'a relation onDelete SET DEFAULT': [
    true,
    ({ post }) => {
      post.relations[0].onDelete = 'SET DEFAULT';
    },
  ],
  // ADR 0079 d8: an m2m stores CASCADE whatever its file says; a pulled SET NULL is accepted.
  'an m2m relation onDelete SET NULL': [
    false,
    ({ post }) => {
      post.relations[0].onDelete = 'SET NULL';
    },
  ],
  'writtenBy on a field': [
    true,
    ({ tag }) => {
      tag.fields[0].writtenBy = 'actions';
    },
  ],
  'writtenBy on a collection': [
    true,
    ({ tag }) => {
      tag.writtenBy = 'actions';
    },
  ],
  'defaultGrants on a collection': [
    true,
    ({ tag }) => {
      tag.defaultGrants = false;
    },
  ],
  'a row rule with no value': [true, ({ post }) => void delete post.rowRules[0].value],
  'a row rule on $user.id': [
    true,
    ({ post }) => {
      post.rowRules[0].value = '$user.id';
    },
  ],
  'a row rule on user_id': [
    false,
    ({ post }) => {
      post.rowRules[0].value = 'user_id';
    },
  ],
  'a row rule with operator gt': [
    true,
    ({ post }) => {
      post.rowRules[0].op = 'gt';
    },
  ],
  'a row rule in an empty list': [
    true,
    ({ post }) => void Object.assign(post.rowRules[0], { op: 'in', value: 'static: , ' }),
  ],
  'a column permission read "yes"': [
    true,
    ({ post }) => {
      post.columnPermissions[0].read = 'yes';
    },
  ],
  'a field permit nobody knows': [
    true,
    ({ post }) => {
      post.fieldPermits[0].permit = 'everything';
    },
  ],
  'a field permit on a field that is not there': [
    true,
    ({ post }) => {
      post.fieldPermits[0].field = 'gone';
    },
  ],
  'a field permit on a field that is no relation': [
    true,
    ({ post }) => {
      post.fieldPermits[0].field = 'title';
    },
  ],
  'open_file on a file the record owns': [
    false,
    ({ post }) => {
      post.fields.push({ name: 'doc', type: 'file', ownsFile: true });
      post.fieldPermits.push({ field: 'doc', permit: 'open_file' });
    },
  ],
  'open_file on a file the record does not own': [
    true,
    ({ post }) => {
      post.fields.push({ name: 'doc', type: 'file' });
      post.fieldPermits.push({ field: 'doc', permit: 'open_file' });
    },
  ],
  'open_file on a relation': [
    true,
    ({ post }) => {
      post.fieldPermits[0].permit = 'open_file';
    },
  ],
  'a field permit on a uuid field a relation is keyed on': [
    false,
    ({ post, tag }) => {
      tag.fields.push({ name: 'posts', type: 'o2m' });
      tag.relations = [
        { name: 'tag_posts', type: 'o2m', field: 'posts', target: 'post', targetField: 'main_tag' },
      ];
      post.fields.push({ name: 'main_tag', type: 'uuid' });
      post.fieldPermits.push({ field: 'main_tag', permit: 'link_unreadable' });
    },
  ],
  'a validation message that is a number': [
    true,
    ({ post }) => {
      post.validation[0].message = 1;
    },
  ],
  'an unknown key in a validation rule': [
    true,
    ({ post }) => {
      post.validation[0].mesage = 'No';
    },
  ],
  'an unknown key in a row rule': [
    true,
    ({ post }) => {
      post.rowRules[0].enable = false;
    },
  ],
  'an unknown key in a relation': [
    true,
    ({ post }) => {
      post.relations[0].ondelete = 'CASCADE';
    },
  ],
  'an unknown key in an index': [
    true,
    ({ post }) => {
      post.indexes[0].name = 'title_slug';
    },
  ],
  'an unknown key in a validation group': [
    true,
    ({ post }) => {
      post.validationGroups[0].message = 'No';
    },
  ],
  "an unknown key in a group's rule": [
    true,
    ({ post }) => {
      post.validationGroups[0].rules[0].message = 'No';
    },
  ],
  'a validation rule without a message': [
    true,
    ({ post }) =>
      void post.validation.push({ field: 'title', rule: 'maxLength', config: { value: 9 } }),
  ],
  'a validation rule of a type nobody knows': [
    true,
    ({ post }) =>
      void post.validation.push({ field: 'title', message: 'No', rule: 'regex', config: {} }),
  ],
  'a pattern rule without its pattern': [
    true,
    ({ post }) =>
      void post.validation.push({ field: 'title', message: 'No', rule: 'pattern', config: {} }),
  ],
  'a pattern that cannot be read': [
    true,
    ({ post }) =>
      void post.validation.push({
        field: 'title',
        message: 'No',
        rule: 'pattern',
        config: { pattern: '(' },
      }),
  ],
  'a min rule whose number is a text': [
    true,
    ({ post }) =>
      void post.validation.push({
        field: 'title',
        message: 'No',
        rule: 'min',
        config: { value: '1' },
      }),
  ],
  'a maxLength below zero': [
    true,
    ({ post }) =>
      void post.validation.push({
        field: 'title',
        message: 'No',
        rule: 'maxLength',
        config: { value: -1 },
      }),
  ],
  'a range upside down': [
    true,
    ({ post }) =>
      void post.validation.push({
        field: 'title',
        message: 'No',
        rule: 'range',
        config: { min: 2, max: 1 },
      }),
  ],
  'a transition without an expression': [
    true,
    ({ post }) =>
      void post.validation.push({ field: 'title', message: 'No', rule: 'transition', config: {} }),
  ],
  // Created bare; its relation adds the field (an m2o closing a cycle, say).
  'a collection whose only field a relation creates': [
    false,
    ({ author }) => {
      author.fields = author.fields.filter((f: Obj) => f.name === 'posts');
    },
  ],
  'a collection with no field at all': [
    true,
    ({ tag }) => {
      tag.fields = [];
    },
  ],
  // ADR 0073 decision 2.
  'translations on a collection and a field': [
    false,
    ({ tag }) => {
      tag.translations = { ro: { displayName: 'Etichete' }, 'pt-BR': { singularName: 'Etiqueta' } };
      tag.fields.push({
        name: 'state',
        type: 'enum',
        options: { values: ['open', 'done'] },
        translations: { ro: { label: 'Stare', values: { open: 'Deschis', done: 'Gata' } } },
      });
    },
  ],
  'a locale that is not BCP 47': [
    true,
    ({ tag }) => {
      tag.translations = { romanian: { displayName: 'Etichete' } };
    },
  ],
  'a locale in the wrong case': [
    true,
    ({ tag }) => {
      tag.fields[0].translations = { 'pt-br': { label: 'Rótulo' } };
    },
  ],
  'a translated key that is none': [
    true,
    ({ tag }) => {
      tag.translations = { ro: { title: 'Etichete' } };
    },
  ],
  'a translated label over 200 characters': [
    true,
    ({ tag }) => {
      tag.fields[0].translations = { ro: { label: 'x'.repeat(201) } };
    },
  ],
  'a choice label for a value the field does not have': [
    true,
    ({ tag }) =>
      void tag.fields.push({
        name: 'state',
        type: 'enum',
        options: { values: ['open', 'done'] },
        translations: { ro: { values: { closed: 'Închis' } } },
      }),
  ],
  'choice labels on a field without options.values': [
    true,
    ({ tag }) => {
      tag.fields[0].translations = { ro: { values: { a: 'A' } } };
    },
  ],
  // ADR 0074: the reach a collection reads and updates in.
  'a collection read and updated across the tree': [
    false,
    ({ tag }) => void Object.assign(tag, { readReach: 'tree', writeReach: 'tree' }),
  ],
  'writeReach tree without readReach tree': [
    true,
    ({ tag }) => void Object.assign(tag, { writeReach: 'tree' }),
  ],
  'a reach that is not member or tree': [
    true,
    ({ tag }) => void Object.assign(tag, { readReach: 'org' }),
  ],
  // What only an instance answers: a warning offline, never a refusal.
  'a virtual collection': [
    false,
    ({ tag }) => void Object.assign(tag, { sourceType: 'virtual', virtualConfig: { url: 'x' } }),
  ],
  'a grant on a collection the files leave out': [
    false,
    ({ roles }) => void roles[0].permissions.push({ resource: 'crm_deals', actions: ['read'] }),
  ],
};

const migrations: Record<string, [boolean, () => Files]> = {
  'a field renamed': [
    false,
    () => {
      const t = tag();
      t.fields[0].name = 'title';
      return {
        ...files([author(), post(), t]),
        'migrations/20261207T120000-x.json': serialize({
          id: '20261207T120000-x',
          ops: [{ op: 'renameField', collection: 'tag', from: 'label', to: 'title' }],
        }),
      };
    },
  ],
  'an id that is no timestamp': [
    true,
    () => migration([{ op: 'dropField', collection: 'tag', field: 'label' }], 'x'),
  ],
  'an id that is not the file name': [
    true,
    () =>
      migration(
        [{ op: 'dropField', collection: 'tag', field: 'label' }],
        '20261207T120000-x',
        '20261207T120000-y',
      ),
  ],
  'no ops': [true, () => migration([])],
  'an unknown op': [true, () => migration([{ op: 'truncate', collection: 'tag' }])],
  renameCollection: [
    true,
    () => migration([{ op: 'renameCollection', collection: 'tag', to: 'tags' }]),
  ],
  'an unknown key': [true, () => migration([{ op: 'dropRole', role: 'editor', cascade: true }])],
  'a missing key': [true, () => migration([{ op: 'dropField', collection: 'tag' }])],
  'a rename to a system column': [
    true,
    () => migration([{ op: 'renameField', collection: 'tag', from: 'label', to: 'tenant_id' }]),
  ],
  'a rename to a name in capitals': [
    true,
    () => migration([{ op: 'renameField', collection: 'tag', from: 'label', to: 'Label' }]),
  ],
  'dropping a role the engine seeds': [true, () => migration([{ op: 'dropRole', role: 'admin' }])],
  'dropping a custom role': [false, () => migration([{ op: 'dropRole', role: 'editor' }])],
  'the history of a dropped collection': [
    false,
    () => ({
      ...migration([{ op: 'renameField', collection: 'gone', from: 'a', to: 'b' }]),
      ...migration([{ op: 'dropCollection', collection: 'gone' }], '20261207T120001-y'),
    }),
  ],
  'a chain of renames': [
    false,
    () => ({
      ...migration([{ op: 'renameField', collection: 'tag', from: 'name', to: 'title' }]),
      ...migration(
        [{ op: 'renameField', collection: 'tag', from: 'title', to: 'label' }],
        '20261207T120001-y',
      ),
    }),
  ],
  'a collection the files never name': [
    true,
    () => migration([{ op: 'dropField', collection: 'tga', field: 'label' }]),
  ],
  'a rename to a field the files never name': [
    true,
    () => migration([{ op: 'renameField', collection: 'tag', from: 'label', to: 'title' }]),
  ],
  'a type change of a field the files never name': [
    true,
    () => migration([{ op: 'changeFieldType', collection: 'tag', field: 'name', to: 'int' }]),
  ],
};

describe('schema validate parity (SDK offline vs engine plan + apply)', () => {
  for (const [name, [refused, edit]] of Object.entries(fresh)) {
    it(`${refused ? 'refuses' : 'accepts'} ${name}`, async () => {
      const desired = edited(edit);
      const engine = await engineRefusal(desired);
      const sdk = sdkRefusal(desired);
      expect({
        engine: engine !== null,
        sdk: sdk !== null,
        engineWhy: engine,
        sdkWhy: sdk,
      }).toMatchObject({
        engine: refused,
        sdk: refused,
      });
    });
  }
  for (const [name, [refused, make]] of Object.entries(migrations)) {
    it(`${refused ? 'refuses' : 'accepts'} a migration: ${name}`, async () => {
      const desired = make();
      const engine = await engineRefusal(desired);
      const sdk = sdkRefusal(desired);
      expect({
        engine: engine !== null,
        sdk: sdk !== null,
        engineWhy: engine,
        sdkWhy: sdk,
      }).toMatchObject({
        engine: refused,
        sdk: refused,
      });
    });
  }

  it('names the key a list entry lacks, on both sides', async () => {
    for (const [edit, why] of [
      [({ post }) => void delete post.rowRules[0].role, 'role is missing'],
      [
        ({ post }) => void Object.assign(post.rowRules[0], { enabled: 'yes' }),
        'enabled must be a boolean',
      ],
      [
        ({ post }) => void post.columnPermissions.push({ role: 'editor', column: '' }),
        'column must be a non-empty string',
      ],
      [({ post }) => void delete post.fieldPermits[0].permit, 'permit is missing'],
      [({ post }) => void post.validation.push({ field: 'title' }), 'rule is missing'],
    ] as [Edit, string][]) {
      const desired = edited(edit);
      expect(await engineRefusal(desired)).toEndWith(why);
      expect(sdkRefusal(desired)).toEndWith(why);
    }
  });

  it('accepts the example of docs/agents.md', async () => {
    const guide = await Bun.file(
      new URL('../../../../../docs/agents.md', import.meta.url).pathname,
    ).text();
    const example = guide
      .split('```json\n')
      .map((part) => part.split('```')[0] ?? '')
      .find((part) => part.includes('"name": "inspections"') && part.includes('rowRules'));
    const { errors } = validateSchemaFiles({
      'zveltio-schema.json': serialize({ format: SCHEMA_FORMAT }),
      'roles.json': serialize({ roles: [{ name: 'inspector' }] }),
      'collections/inspections.json': example ?? '',
      'collections/units.json': serialize({
        name: 'units',
        fields: [{ name: 'name', type: 'text' }],
      }),
    });
    expect(errors).toEqual([]);
  });

  it('lists every problem, not the first', () => {
    const desired = edited(({ tag, roles }) => {
      tag.fields[0].name = 'Label';
      roles.push({ name: 'editor' });
    });
    expect(validateSchemaFiles(desired).errors).toHaveLength(2);
  });

  // By decision a warning: an extension registers field types, and the SDK has no
  // CEL compiler (the CLI hands it one: cel-expression-parity.test.ts). The engine with core types alone refuses both.
  it('warns, and does not refuse, what only the instance can answer', async () => {
    for (const edit of [
      (c: { tag: Obj }) => {
        c.tag.fields[0].type = 'ext_colour';
      },
      // /api/permissions/roles and /policies accept it, so an instance's pull may hold it.
      (c: { roles: Obj[] }) => {
        c.roles[0].name = 'Editor';
      },
      (c: { post: Obj }) =>
        void c.post.validation.push({
          field: 'title',
          rule: 'custom',
          message: 'No',
          config: { expression: 'value >' },
        }),
    ] as Edit[]) {
      const desired = edited(edit);
      expect(await engineRefusal(desired)).not.toBeNull();
      const { errors, warnings } = validateSchemaFiles(desired);
      expect(errors).toEqual([]);
      expect(warnings.length).toBeGreaterThan(0);
    }
  });

  // ADR 0074 §5: accepted by both, but the modeler is told the files stay home.
  it('warns that a tree collection file field without ownsFile keeps its files to the uploader', () => {
    const file = (ownsFile?: true) =>
      validateSchemaFiles(
        edited(({ tag }) => {
          Object.assign(tag, { readReach: 'tree' });
          tag.fields.push({ name: 'scan', type: 'file', ...(ownsFile ? { ownsFile } : {}) });
        }),
      );
    const loose = file();
    expect(loose.errors).toEqual([]);
    expect(loose.warnings.map((w) => w.message).join('\n')).toContain(
      'tag.scan: readReach "tree" without ownsFile',
    );
    expect(file(true).warnings.some((w) => w.message.includes('ownsFile'))).toBe(false);
  });

  it('copies the engine constants', () => {
    const R = SCHEMA_FILE_RULES;
    expect(R.ruleTypes).toEqual(VALIDATION_RULE_TYPES);
    expect(R.fieldPermits).toEqual([...FIELD_PERMITS]);
    expect(R.format).toBe(SCHEMA_FORMAT);
    expect(R.listEntryKeys).toEqual(LIST_ENTRY_KEYS);
    expect([...R.collectionKeys].sort()).toEqual([...COLLECTION_KEYS].sort());
    expect(R.migrationOps).toEqual(MIGRATION_OPS);
    expect([...R.systemColumns].sort()).toEqual([...RESERVED_FIELD_NAMES].sort());
    expect([...R.engineSeededRoles].sort()).toEqual([...ENGINE_SEEDED_ROLES].sort());
    const grants: Record<string, string[]> = {};
    for (const { role, actions } of [...DEFAULT_ROLE_GRANTS, ...EXTENSION_RESOURCE_GRANTS]) {
      grants[role] = [...(grants[role] ?? []), ...actions];
    }
    expect(R.defaultGrants).toEqual(grants);
    expect([...R.ruleOperators].sort()).toEqual(Object.keys(RULE_OPERATORS).sort());
  });

  it('copies the engine zod shapes', () => {
    const json = (s: z.ZodType) => z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' });
    const { shapes } = SCHEMA_FILE_RULES;
    expect(json(shapes.field)).toEqual(json(FieldSchema));
    expect(json(shapes.relation)).toEqual(json(RelationSchema));
    expect(json(shapes.translations)).toEqual(json(FileTranslationsSchema));
    expect(json(shapes.reach)).toEqual(json(FileReachSchema));
    // CollectionSchema is a preprocess (snake_case aliases) over this object.
    const inner = (CollectionSchema as unknown as { def: { out: z.ZodType } }).def.out;
    expect(json(shapes.collection)).toEqual(json(inner));
    const bare = (BareCollectionSchema as unknown as { def: { out: z.ZodType } }).def.out;
    expect(json(shapes.bareCollection)).toEqual(json(bare));
  });
});
