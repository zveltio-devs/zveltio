/**
 * FieldTypeDefinition — a field type knows everything about itself:
 * - how it exists in PostgreSQL (column, index)
 * - how it behaves in the API (serialization, filters, validation)
 * - what TypeScript type it generates
 *
 * Studio UI and display are in packages/studio/src/field-types/
 * and link through the same `type` key.
 */
import { indexName } from '../pg-identifier.js';
import { compileFormula, computedResult } from './computed.js';

export interface FieldTypeDefinition {
  // Unique identifier
  type: string;

  // Metadata
  label: string;
  description?: string;
  icon?: string;
  category?:
    | 'text'
    | 'number'
    | 'date'
    | 'media'
    | 'relation'
    | 'location'
    | 'special'
    | 'advanced';

  // ── DB Layer ──────────────────────────────────────────────
  db: {
    // PostgreSQL column type
    columnType: string;
    /** The column type of one field, where its options decide it (`vector`). */
    columnTypeOf?: (field: { options?: unknown }) => string;
    // Nullable by default?
    nullable?: boolean;
    // Index type if needed
    indexType?: 'btree' | 'gin' | 'gist' | 'hash';
    // Required PostgreSQL extensions
    requiresExtensions?: string[];
    // Default value SQL
    defaultValue?: string;
    // No column on the collection's table (the relation types that live elsewhere)
    virtual?: boolean;
  };

  // ── API Layer ─────────────────────────────────────────────
  api: {
    // Serialization: DB value → JSON response
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    serialize?: (value: any) => any;
    // Deserialization: JSON input → SQL value.
    // May be async — `password` hashes here. Always awaited by the registry.
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    deserialize?: (value: any) => any | Promise<any>;
    // Available filter operators
    filterOperators?: FilterOperator[];
    // API-level validation (before write to DB)
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    validate?: (value: any, field: FieldConfig) => string | null;
  };

  // ── TypeScript Layer ──────────────────────────────────────
  typescript: {
    // Type for input (create/update)
    inputType: string;
    // Type for output (read)
    outputType: string;
  };
}

export type FilterOperator =
  | 'eq'
  | 'neq'
  | 'lt'
  | 'lte'
  | 'gt'
  | 'gte'
  | 'in'
  | 'not_in'
  | 'contains'
  | 'not_contains'
  | 'starts_with'
  | 'ends_with'
  | 'is_null'
  | 'is_not_null'
  | 'near'
  | 'within'
  | 'intersects'; // geospatial

export interface FieldConfig {
  name: string;
  type: string;
  required?: boolean;
  unique?: boolean;
  indexed?: boolean;
  label?: string;
  description?: string;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  defaultValue?: any;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  options?: Record<string, any>;
  encrypted?: boolean;
}

/**
 * The bare SQL expressions a column DEFAULT may contain. Anything not on this
 * list is emitted as a quoted literal, never as SQL.
 */
const SQL_DEFAULT_EXPRESSIONS: ReadonlySet<string> = new Set([
  'now()',
  'current_timestamp',
  'current_date',
  'current_time',
  'gen_random_uuid()',
  'uuid_generate_v4()',
  'null',
  'true',
  'false',
]);

/**
 * Render a column default for inclusion in DDL.
 *
 * A DEFAULT clause cannot be parameterised, so the value is interpolated — which
 * makes this the one place a caller-supplied string reaches raw SQL. It used to
 * be wrapped in `'${value}'` with no escaping, and any string beginning `gen_`
 * or `NOW` skipped quoting entirely, so both a quote and a crafted prefix
 * injected arbitrary SQL. That matters more than a normal DDL path: the route
 * that creates fields is reachable by a tenant admin, who is deliberately NOT
 * given the SQL editor, and Bun's simple-query protocol accepts multiple
 * statements per command.
 *
 * Numbers and booleans render as themselves; a known SQL expression renders
 * verbatim; an object or array (a json field's default) is its JSON text, which
 * `String()` turned into `''` or `[object Object]`; everything else becomes a
 * string literal with quotes doubled.
 */
export function renderSqlDefault(value: unknown): string {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);

  const raw = value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (SQL_DEFAULT_EXPRESSIONS.has(raw.trim().toLowerCase())) return raw;

  return `'${raw.replace(/'/g, "''")}'`;
}

/**
 * A field's own default as DDL, written as a record's value of its type is: a
 * list for `tags`, `{ lat, lng }` for `location`, base64 for `bytea`. Rendered
 * as it came, the first two were refused by Postgres and the third was stored as
 * the bytes of its base64 text. A `password` takes none: Postgres would write it
 * past the hash.
 */
export function fieldDefaultSql(
  value: unknown,
  field: Pick<FieldConfig, 'name' | 'type'> & { options?: unknown },
  typeDef: FieldTypeDefinition | undefined,
): string {
  if (field.type === 'password') {
    throw new Error(`Password field "${field.name}" takes no default: it would be stored as text.`);
  }
  const { deserialize, validate } = typeDef?.api ?? {};
  if (!deserialize || (typeof value !== 'object' && field.type !== 'bytea')) {
    return renderSqlDefault(value);
  }
  const refusal = validate?.(value, field as FieldConfig);
  if (refusal) throw new Error(`Default of field "${field.name}": ${refusal}`);
  const stored: unknown = deserialize(value);
  if (stored instanceof Uint8Array) return `'\\x${Buffer.from(stored).toString('hex')}'`;
  if (!Array.isArray(stored)) return renderSqlDefault(stored);
  const items = stored.map((v) => `"${String(v).replace(/[\\"]/g, '\\$&')}"`);
  return renderSqlDefault(`{${items.join(',')}}`);
}

/**
 * What a `secret` field (ADR 0024) may not carry, or null. A column DEFAULT is
 * written by Postgres, past the encryption; `unique` and `indexed` work on
 * ciphertext under a random IV, which no two writes share, so they mean nothing.
 */
export function secretFieldRefusal(
  field: Pick<FieldConfig, 'name' | 'defaultValue' | 'unique' | 'indexed'>,
): string | null {
  if (field.defaultValue != null) {
    return `Secret field "${field.name}" takes no default: it would be stored unencrypted.`;
  }
  if (field.unique || field.indexed) {
    return `Secret field "${field.name}" cannot be unique or indexed: it holds ciphertext.`;
  }
  return null;
}

/**
 * Why an `encrypted: true` field of this column type is refused, or null. The
 * engine seals only strings, into a text column: a number, a date or a JSON
 * value kept its type and was stored in plaintext under a flag that said
 * otherwise (A14). A `secret` is sealed by its own type and takes no flag.
 */
export function encryptedFieldRefusal(
  field: Pick<FieldConfig, 'name' | 'type' | 'encrypted'>,
  columnType: string | undefined,
): string | null {
  if (!field.encrypted || field.type === 'secret') return null;
  if (columnType?.toLowerCase() === 'text') return null;
  return `Field "${field.name}" of type "${field.type}" cannot be encrypted: only a text column holds ciphertext.`;
}

/** Why a `password` field is not `unique` or `indexed`: no two hashes of one password are alike. */
export const passwordKeyRefusal = (name: string): string =>
  `Password field "${name}" cannot be unique or indexed: it holds a hash, another one at every write.`;

/** The CHECK that keeps a `secret` column ciphertext or NULL (either field envelope; migration 131). */
export function secretCheckSql(column: string): string {
  const col = `"${column.replace(/"/g, '""')}"`;
  return `CHECK (${col} IS NULL OR ${col} ~ '^enc:v[12]:')`;
}

/** Columns any scalar is stored in as its text. */
const TEXT_COLUMNS = new Set(['text', 'character varying', 'character']);

export class FieldTypeRegistry {
  private types = new Map<string, FieldTypeDefinition>();

  register(definition: FieldTypeDefinition): void {
    this.types.set(definition.type, definition);
  }

  get(type: string): FieldTypeDefinition | undefined {
    return this.types.get(type);
  }

  has(type: string): boolean {
    return this.types.has(type);
  }

  list(): string[] {
    return [...this.types.keys()];
  }

  getAll(): FieldTypeDefinition[] {
    return [...this.types.values()];
  }

  // Generate DDL for a column. `siblings`: the collection's fields, which a
  // computed field's formula reads (ADR 0089).
  getColumnDDL(field: FieldConfig, siblings: ReadonlyArray<FieldConfig> = []): string | null {
    const typeDef = this.get(field.type);
    if (!typeDef) throw new Error(`Unknown field type: ${field.type}`);
    if (typeDef.db.virtual) return null; // no real column

    const columnType = typeDef.db.columnTypeOf?.(field) ?? typeDef.db.columnType;
    const parts = [`"${field.name}"`, columnType];
    if (field.type === 'computed') {
      parts.push(`GENERATED ALWAYS AS (${compileFormula(field, siblings)}) STORED`);
      return parts.join(' ');
    }
    const encRefusal = encryptedFieldRefusal(field, typeDef.db.columnType);
    if (encRefusal) throw new Error(encRefusal);
    if (field.type === 'password' && (field.unique || field.indexed)) {
      throw new Error(passwordKeyRefusal(field.name));
    }

    if (field.required) parts.push('NOT NULL');
    // No column-level UNIQUE: that is `UNIQUE (<col>)` across every tenant of
    // the table. `field.unique` is the table constraint `getUniqueKeyDDL` builds.

    // Default value — field-specific overrides type default
    if (field.type === 'secret') {
      const refusal = secretFieldRefusal(field);
      if (refusal) throw new Error(refusal);
      // The database refuses plaintext too: a write that skips the engine
      // (`ctx.db`, an operator's SQL) cannot store a readable secret.
      parts.push(secretCheckSql(field.name));
    }
    if (field.defaultValue != null) {
      parts.push(`DEFAULT ${fieldDefaultSql(field.defaultValue, field, typeDef)}`);
    } else if (typeDef.db.defaultValue != null) {
      parts.push(`DEFAULT ${renderSqlDefault(typeDef.db.defaultValue)}`);
    }

    return parts.join(' ');
  }

  /**
   * The key of a `unique` field: `UNIQUE (tenant_id, "<field>")`, or null.
   *
   * Per tenant, because every collection table holds every tenant's rows. The
   * column-level `UNIQUE` this replaced refused tenant B a value tenant A held
   * — over a row B's RLS hides — and so told B that another company has it.
   * A table constraint, valid both inside `CREATE TABLE (…)` and after
   * `ALTER TABLE … ADD`; Postgres names it, which never collides.
   */
  getUniqueKeyDDL(
    field: Pick<FieldConfig, 'name' | 'type' | 'unique'>,
    /** False on a `readReach: "tree"` collection: its key is instance-wide (ADR 0074 §6). */
    scoped = true,
  ): string | null {
    if (!field.unique) return null;
    const typeDef = this.get(field.type);
    if (!typeDef || typeDef.db.virtual) return null;
    return scoped ? `UNIQUE (tenant_id, "${field.name}")` : `UNIQUE ("${field.name}")`;
  }

  // Generate index DDL for a field
  getIndexDDL(tableName: string, field: FieldConfig): string | null {
    const typeDef = this.get(field.type);
    if (!typeDef || typeDef.db.virtual) return null;
    if (!field.indexed && !typeDef.db.indexType) return null;

    const indexType = typeDef.db.indexType || 'btree';
    const method = indexType === 'btree' ? '' : `USING ${indexType.toUpperCase()} `;
    return `CREATE INDEX IF NOT EXISTS ${indexName(tableName, field.name)} ON ${tableName} ${method}("${field.name}")`;
  }

  /**
   * The tenant-first index for a field, or null when it does not apply.
   *
   * `getIndexDDL` above emits `(<field>)`, which a tenant-scoped read cannot
   * use: a filtered listing is `WHERE <field> = x ORDER BY created_at DESC
   * LIMIT n`, and to satisfy the ordering the planner walks `created_at`
   * instead, discarding whatever the RLS policy excludes. Measured on 300 000
   * rows with the policy applied — 39,6 ms at ten tenants and at a hundred
   * alike, every row in the table thrown away to return twenty-five.
   *
   * The composite pays ONLY together with the explicit `tenant_id =` that
   * `getSingleTenantId()` supplies; with the policy alone it changes nothing
   * (41 ms either way), because `= ANY` over a runtime array is not an index
   * condition. Measured at ten tenants: 12,5 ms with the equality alone,
   * 0,065 ms with both. At one tenant it costs nothing measurable, which is the
   * other half of the requirement — the market has both shapes.
   *
   * btree only. A GIN or GiST index has no leading column to put a tenant in,
   * and a tenant-scoped search is a different question from this one.
   *
   * Not done for `status`, which the collection path indexes separately:
   * measured at 0,293 → 0,138 ms across a hundred tenants, both sub-millisecond.
   * An index saving a seventh of a millisecond is write cost on every insert.
   */
  getTenantIndexDDL(tableName: string, field: FieldConfig): string | null {
    const typeDef = this.get(field.type);
    if (!typeDef || typeDef.db.virtual) return null;
    if (!field.indexed) return null;
    if (typeDef.db.indexType && typeDef.db.indexType !== 'btree') return null;
    return (
      `CREATE INDEX IF NOT EXISTS ${indexName(tableName, `tenant_${field.name}`)} ` +
      `ON ${tableName} (tenant_id, "${field.name}", created_at DESC)`
    );
  }

  // Get required PostgreSQL extensions for a set of fields
  getRequiredExtensions(fields: FieldConfig[]): string[] {
    const extensions = new Set<string>();
    for (const field of fields) {
      const typeDef = this.get(field.type);
      typeDef?.db.requiresExtensions?.forEach((ext) => extensions.add(ext));
    }
    return [...extensions];
  }

  // Serialize a value for API output
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  serialize(type: string, value: any): any {
    const typeDef = this.get(type);
    return typeDef?.api.serialize ? typeDef.api.serialize(value) : value;
  }

  /**
   * Deserialize a value for DB write.
   *
   * `async` on purpose, even though most implementations are synchronous: the
   * `password` type hashes with `Bun.password.hash`, which is not. When this
   * returned `any`, a caller that forgot to await got a Promise and TypeScript
   * had nothing to say about it — the `any` swallowed the mismatch — so the
   * pending Promise was written to the column and the password was never
   * hashed. Returning `Promise<any>` makes the await the only thing that
   * compiles into a usable value.
   */
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  async deserialize(type: string, value: any): Promise<any> {
    const typeDef = this.get(type);
    return typeDef?.api.deserialize ? await typeDef.api.deserialize(value) : value;
  }

  // Validate a value
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  validate(type: string, value: any, field: FieldConfig): string | null {
    const typeDef = this.get(type);
    const refused = typeDef?.api.validate?.(value, field) ?? null;
    // The driver sends a number or a boolean with its own type, and Postgres has
    // no cast from it to a date, a uuid or an address: 42804, a 500.
    if (
      !refused &&
      typeDef?.typescript.inputType === 'string' &&
      !TEXT_COLUMNS.has(typeDef.db.columnType) &&
      (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean')
    ) {
      return 'Must be text';
    }
    return refused;
  }

  // Generate TypeScript type for a collection. `emitCollectionTypes` in
  // `@zveltio/sdk/codegen` is the same generator for `generate-types --from`
  // (no engine); the engine does not import the SDK at runtime, so
  // field-type-registry.test.ts keeps the two outputs equal.
  generateTypeScript(collectionName: string, fields: FieldConfig[]): string {
    const typeName = collectionName.charAt(0).toUpperCase() + collectionName.slice(1);

    const typed = fields.map((f) => {
      // A computed field is never written, and read as its result (ADR 0089).
      if (f.type === 'computed') {
        const one = this.get(computedResult(f))?.typescript.inputType || 'any';
        return { f, tsType: `${one} | null`, optional: true, alwaysSet: true };
      }
      // An `enum` field's `options.values`, as a union of string literals.
      const values = f.options?.values;
      const one =
        f.type === 'enum' && Array.isArray(values) && values.length > 0
          ? [...new Set(values.map((v) => JSON.stringify(String(v))))].join(' | ')
          : (m2aType(f) ?? (this.get(f.type)?.typescript.inputType || 'any'));
      // `options.multiple` stores a list of the type (a `file` field's files).
      const set = f.options?.multiple ? `Array<${one}>` : one;
      // The API answers `null` for an optional field with no value, and a write
      // empties it with `null`. A virtual type has no column to hold one.
      const nullable = !f.required && !this.get(f.type)?.db.virtual;
      const tsType = nullable ? `${set} | null` : set;
      // A create that leaves out a field with a default stores the default
      // (write-pipeline), so the input may omit it; the record always has it.
      const defaulted = f.defaultValue != null;
      return {
        f,
        tsType,
        optional: !f.required || defaulted,
        alwaysSet: !!f.required && defaulted,
      };
    });
    const inputFields = typed
      .filter(({ f }) => f.type !== 'computed')
      .map(
        ({ f, tsType, optional }) => `${fieldDoc(f)}  ${f.name}${optional ? '?' : ''}: ${tsType};`,
      )
      .join('\n');
    // Stored and never answered (`password`, `secret`): written, not read.
    const unserved = fields
      .filter((f) => this.get(f.type)?.typescript.outputType === 'undefined')
      .map((f) => f.name);
    const served = unserved.length
      ? `Omit<${typeName}Input, ${unserved.map((n) => `'${n}'`).join(' | ')}>`
      : `${typeName}Input`;
    // An m2m field is written as a set or a change, and always read as the set.
    const recordFields = typed
      .filter(({ f, alwaysSet }) => !unserved.includes(f.name) && (alwaysSet || f.type === 'm2m'))
      .map(({ f, tsType }) => `  ${f.name}: ${f.type === 'm2m' ? 'string[]' : tsType};\n`)
      .join('');

    return `
export interface ${typeName}Input {
${inputFields}
}

export interface ${typeName} extends ${served} {
${recordFields}  id: string;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  updated_by: string | null;
  tenant_id: string;
}
`.trim();
  }
}

/** An `m2a` field that names its collections takes only those. */
function m2aType(f: FieldConfig): string | undefined {
  const named = f.options?.related_collections;
  if (f.type !== 'm2a' || !Array.isArray(named) || named.length === 0) return undefined;
  const union = [...new Set(named.map((n) => JSON.stringify(String(n))))].join(' | ');
  return `{ collection: ${union}; id: string }[]`;
}

/** What the field's author said of it, where an editor shows it. */
function fieldDoc(f: FieldConfig): string {
  const text = f.description?.replace(/\s+/g, ' ').replaceAll('*/', '* /').trim();
  return text ? `  /** ${text} */\n` : '';
}

export const fieldTypeRegistry = new FieldTypeRegistry();
