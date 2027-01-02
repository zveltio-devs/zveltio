/**
 * FieldTypeRegistry (lib/data/field-type-registry.ts) — the pure DDL/serialize/
 * validate engine behind every dynamic collection column. All methods are
 * deterministic, so a fresh registry + fixture types covers them exactly.
 */

import { describe, it, expect } from 'bun:test';
import { CORE_FIELD_TS_TYPES, emitCollectionTypes } from '@zveltio/sdk/codegen';
import { registerCoreFieldTypes } from '../../field-types/index.js';
import { FieldTypeRegistry, type FieldTypeDefinition } from '../../lib/data/field-type-registry.js';
type Any = any;

function makeRegistry(): FieldTypeRegistry {
  const r = new FieldTypeRegistry();
  const text: FieldTypeDefinition = {
    type: 'text',
    label: 'Text',
    db: { columnType: 'TEXT' },
    api: {
      serialize: (v) => String(v),
      deserialize: (v) => (v == null ? v : String(v).trim()),
      validate: (v) => (typeof v === 'string' ? null : 'must be a string'),
    },
    typescript: { inputType: 'string', outputType: 'string' },
  };
  const geo: FieldTypeDefinition = {
    type: 'geo',
    label: 'Geometry',
    db: { columnType: 'geometry', indexType: 'gist', requiresExtensions: ['postgis'] },
    api: {},
    typescript: { inputType: 'GeoJSON', outputType: 'GeoJSON' },
  };
  const elsewhere: FieldTypeDefinition = {
    type: 'elsewhere',
    label: 'Elsewhere',
    db: { columnType: 'TEXT', virtual: true },
    api: {},
    typescript: { inputType: 'never', outputType: 'string' },
  };
  const counter: FieldTypeDefinition = {
    type: 'counter',
    label: 'Counter',
    db: { columnType: 'INTEGER', defaultValue: '0' }, // string default → quoted as '0'
    api: {},
    typescript: { inputType: 'number', outputType: 'number' },
  };
  const uuid: FieldTypeDefinition = {
    type: 'uuid',
    label: 'UUID',
    db: { columnType: 'UUID', defaultValue: 'gen_random_uuid()' }, // SQL fn — unquoted
    api: {},
    typescript: { inputType: 'string', outputType: 'string' },
  };
  for (const d of [text, geo, elsewhere, counter, uuid]) r.register(d);
  return r;
}

describe('FieldTypeRegistry — registration', () => {
  it('register / get / has / list / getAll', () => {
    const r = makeRegistry();
    expect(r.has('text')).toBe(true);
    expect(r.has('nope')).toBe(false);
    expect(r.get('text')?.label).toBe('Text');
    expect(r.list().sort()).toEqual(['counter', 'elsewhere', 'geo', 'text', 'uuid']);
    expect(r.getAll()).toHaveLength(5);
  });
});

describe('FieldTypeRegistry — getColumnDDL', () => {
  const r = makeRegistry();

  it('builds a column with NOT NULL and leaves `unique` to the per-tenant key', () => {
    const field = { name: 'title', type: 'text', required: true, unique: true } as Any;
    // A column-level UNIQUE is `UNIQUE (title)` across every tenant's rows.
    expect(r.getColumnDDL(field)).toBe('"title" TEXT NOT NULL');
    expect(r.getUniqueKeyDDL(field)).toBe('UNIQUE (tenant_id, "title")');
    expect(r.getUniqueKeyDDL({ ...field, unique: false })).toBeNull();
  });

  it('returns null for a virtual field', () => {
    expect(r.getColumnDDL({ name: 'c', type: 'elsewhere' } as Any)).toBeNull();
  });

  it('throws on an unknown type', () => {
    expect(() => r.getColumnDDL({ name: 'x', type: 'ghost' } as Any)).toThrow('Unknown field type');
  });

  it('quotes a string default but not a gen_/NOW SQL function', () => {
    // gen_*/NOW* are emitted as raw SQL; every other string default is quoted
    // (Postgres implicitly casts `'0'` for an INTEGER column).
    expect(r.getColumnDDL({ name: 'u', type: 'uuid' } as Any)).toBe(
      '"u" UUID DEFAULT gen_random_uuid()',
    );
    expect(r.getColumnDDL({ name: 'n', type: 'counter' } as Any)).toBe(`"n" INTEGER DEFAULT '0'`);
    expect(r.getColumnDDL({ name: 't', type: 'text', defaultValue: 'hi' } as Any)).toBe(
      `"t" TEXT DEFAULT 'hi'`,
    );
  });

  it('a field defaultValue overrides the type default', () => {
    expect(r.getColumnDDL({ name: 'u', type: 'uuid', defaultValue: 'NOW()' } as Any)).toBe(
      '"u" UUID DEFAULT NOW()',
    );
  });
});

describe('FieldTypeRegistry — getIndexDDL', () => {
  const r = makeRegistry();

  it('emits a btree index (no USING) for an indexed field', () => {
    const ddl = r.getIndexDDL('zvd_x', { name: 'title', type: 'text', indexed: true } as Any);
    expect(ddl).toContain('CREATE INDEX IF NOT EXISTS idx_zvd_x_title ON zvd_x ("title")');
    expect(ddl).not.toContain('USING');
  });

  it('emits USING GIST for a type with a gist index', () => {
    const ddl = r.getIndexDDL('zvd_x', { name: 'shape', type: 'geo' } as Any);
    expect(ddl).toContain('USING GIST');
  });

  it('returns null when not indexed and the type has no index', () => {
    expect(r.getIndexDDL('zvd_x', { name: 'title', type: 'text' } as Any)).toBeNull();
  });

  it('returns null for a virtual field', () => {
    expect(
      r.getIndexDDL('zvd_x', { name: 'c', type: 'elsewhere', indexed: true } as Any),
    ).toBeNull();
  });
});

describe('FieldTypeRegistry — getRequiredExtensions', () => {
  it('collects + dedupes extensions across fields', () => {
    const r = makeRegistry();
    const exts = r.getRequiredExtensions([
      { name: 'a', type: 'geo' },
      { name: 'b', type: 'geo' },
      { name: 'c', type: 'text' },
    ] as Any);
    expect(exts).toEqual(['postgis']);
  });
});

describe('FieldTypeRegistry — serialize / deserialize / validate', () => {
  const r = makeRegistry();

  it('delegates to the type functions', async () => {
    expect(r.serialize('text', 42)).toBe('42');
    expect(await r.deserialize('text', '  hi ')).toBe('hi');
    expect(r.validate('text', 5, {} as Any)).toBe('must be a string');
    expect(r.validate('text', 'ok', {} as Any)).toBeNull();
  });

  it('passes through when the type has no function or is unknown', async () => {
    expect(r.serialize('geo', { x: 1 })).toEqual({ x: 1 }); // no serialize fn
    expect(await r.deserialize('unknown', 'v')).toBe('v');
    expect(r.validate('unknown', 'v', {} as Any)).toBeNull();
  });

  it('awaits an async deserialize instead of returning the Promise', async () => {
    // The `password` type hashes with Bun.password.hash. Before this was
    // awaited, `processInput` put the pending Promise in `processed` and the
    // driver wrote that to the column — the password was never hashed.
    const reg = makeRegistry();
    reg.register({
      type: 'secret',
      label: 'Secret',
      category: 'text',
      db: { columnType: 'text' },
      api: { deserialize: async (v: string) => `hashed:${v}` },
      typescript: { inputType: 'string', outputType: 'string' },
    } as Any);
    const out = await reg.deserialize('secret', 'hunter2');
    expect(out).toBe('hashed:hunter2');
    expect(out).not.toBeInstanceOf(Promise);
  });
});

describe('FieldTypeRegistry — generateTypeScript', () => {
  it('capitalizes the name, marks optional fields, uses inputType (unknown → any)', () => {
    const r = makeRegistry();
    const ts = r.generateTypeScript('contact', [
      { name: 'name', type: 'text', required: true },
      { name: 'note', type: 'text' },
      { name: 'weird', type: 'ghost' },
    ] as Any);
    expect(ts).toContain('export interface ContactInput {');
    expect(ts).toContain('name: string;'); // required → no ?
    expect(ts).toContain('note?: string | null;'); // optional
    expect(ts).toContain('weird?: any | null;'); // unknown type falls back to any
    expect(ts).toContain('export interface Contact extends ContactInput {');
  });

  // `status` stopped being a system column (ddl-manager SYSTEM_COLUMNS). A record
  // typed `status: string` on top of a declared integer `status` did not compile:
  // the interface no longer extended its input.
  it('adds the system columns to the record, and no `status` the collection did not declare', () => {
    const r = makeRegistry();
    const plain = r.generateTypeScript('note', [{ name: 'title', type: 'text' }] as Any);
    expect(plain).not.toContain('status');
    for (const line of [
      'id: string;',
      'created_at: string;',
      'updated_at: string;',
      'created_by: string | null;',
      'updated_by: string | null;',
      'tenant_id: string;',
    ]) {
      expect(plain).toContain(`  ${line}`);
    }
    const declared = r.generateTypeScript('ticket', [
      { name: 'status', type: 'integer', required: true },
    ] as Any);
    expect(declared.match(/status/g)).toHaveLength(1);
  });
});

// `zveltio generate-types --from schema/` has no engine, so it types core field
// types from the SDK's table. Kept equal here, or the two paths disagree.
describe('CORE_FIELD_TS_TYPES', () => {
  it('is the core registry, type for type', () => {
    const r = new FieldTypeRegistry();
    registerCoreFieldTypes(r);
    const registry = Object.fromEntries(r.getAll().map((t) => [t.type, t.typescript.inputType]));
    expect({ ...CORE_FIELD_TS_TYPES }).toEqual(registry);
  });

  it('the SDK generator writes what the engine writes, for every core type', () => {
    const r = new FieldTypeRegistry();
    registerCoreFieldTypes(r);
    const fields = Object.keys(CORE_FIELD_TS_TYPES).map((type, i) => ({
      name: `f_${type}`,
      type,
      required: i % 2 === 0,
    }));
    fields.push({ name: 'f_ext', type: 'not_a_core_type', required: false });
    expect(emitCollectionTypes({ name: 'probe', fields })).toBe(
      r.generateTypeScript('probe', fields as Any),
    );
  });

  it('types a field with options.multiple as a list, in both generators', () => {
    const r = new FieldTypeRegistry();
    registerCoreFieldTypes(r);
    const fields = [{ name: 'attachments', type: 'file', options: { multiple: true } }];
    const sdk = emitCollectionTypes({ name: 'probe', fields });
    expect(sdk).toContain(`attachments?: Array<${CORE_FIELD_TS_TYPES.file}> | null;`);
    expect(sdk).toBe(r.generateTypeScript('probe', fields as Any));
  });

  it('names the collections an m2a field takes and keeps the description, in both generators', () => {
    const r = new FieldTypeRegistry();
    registerCoreFieldTypes(r);
    const fields = [
      {
        name: 'about',
        type: 'm2a',
        description: 'What it is about: /* an invoice */\n or a client',
        options: { related_collections: ['invoices', 'clients'] },
      },
      { name: 'any', type: 'm2a' },
    ];
    const sdk = emitCollectionTypes({ name: 'probe', fields });
    expect(sdk).toContain(
      '  /** What it is about: /* an invoice * / or a client */\n' +
        '  about?: { collection: "invoices" | "clients"; id: string }[] | null;',
    );
    expect(sdk).toContain('  any?: { collection: string; id: string }[] | null;');
    expect(sdk).toBe(r.generateTypeScript('probe', fields as Any));
  });

  // ADR 0079 d3: an m2m field is written as a set or `{ add, remove }` and read as the set.
  it('types an m2m input as a set or a change, and the record as the set, in both generators', () => {
    const r = new FieldTypeRegistry();
    registerCoreFieldTypes(r);
    const fields = [{ name: 'tags', type: 'm2m' }];
    const sdk = emitCollectionTypes({ name: 'probe', fields });
    expect(sdk).toContain('tags?: string[] | { add?: string[]; remove?: string[] } | null;');
    expect(sdk).toMatch(/interface Probe extends ProbeInput \{\n {2}tags: string\[\];/);
    expect(sdk).toBe(r.generateTypeScript('probe', fields as Any));
  });

  it('leaves a field the API never answers out of the record, in both generators', () => {
    const r = new FieldTypeRegistry();
    registerCoreFieldTypes(r);
    const fields = [
      { name: 'login', type: 'text', required: true },
      { name: 'pin', type: 'password', required: true },
      { name: 'token', type: 'secret' },
      { name: 'meta', type: 'json', required: true },
    ];
    const sdk = emitCollectionTypes({ name: 'account', fields });
    expect(sdk).toContain('  pin: string;\n  token?: string | null;\n  meta: any;\n}');
    expect(sdk).toContain(
      "interface Account extends Omit<AccountInput, 'pin' | 'token'> {\n  id: string;",
    );
    expect(sdk).toBe(r.generateTypeScript('account', fields as Any));
  });

  // DR-TASKS (from #2040): both generators typed an enum as `string` and a
  // required field with a default as required on create, although the engine
  // refuses any other value and stores the default when the field is left out.
  it('types an enum as its values and a required field with a default as optional input, in both generators', () => {
    const r = new FieldTypeRegistry();
    registerCoreFieldTypes(r);
    const fields = [
      { name: 'status', type: 'enum', required: true, options: { values: ['draft', 'done'] } },
      { name: 'tags', type: 'enum', options: { values: ['a', "it's"], multiple: true } },
      { name: 'open', type: 'enum', options: { values: [] } },
      { name: 'currency', type: 'text', required: true, defaultValue: 'RON' },
      {
        name: 'stage',
        type: 'enum',
        required: true,
        defaultValue: 'new',
        options: { values: ['new', 'won'] },
      },
      { name: 'note', type: 'text', defaultValue: null },
    ];
    const sdk = emitCollectionTypes({ name: 'deal', fields });
    expect(sdk).toBe(
      [
        'export interface DealInput {',
        '  status: "draft" | "done";',
        `  tags?: Array<"a" | "it's"> | null;`,
        '  open?: string | null;',
        '  currency?: string;',
        '  stage?: "new" | "won";',
        '  note?: string | null;',
        '}',
        '',
        'export interface Deal extends DealInput {',
        '  currency: string;',
        '  stage: "new" | "won";',
        '  id: string;',
        '  created_at: string;',
        '  updated_at: string;',
        '  created_by: string | null;',
        '  updated_by: string | null;',
        '  tenant_id: string;',
        '}',
      ].join('\n'),
    );
    expect(sdk).toBe(r.generateTypeScript('deal', fields as Any));
  });
});
