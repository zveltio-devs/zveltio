/**
 * Schema → TypeScript: the types of an installation's collections.
 */

// ── Collection types (RFC schema-as-code §8) ─────────────────────────────────
//
// One generator for both `zveltio generate-types` paths: the engine's
// `/api/admin/types` (which knows every registered field type, extensions'
// included) and `--from schema/` (no engine; core types only). Same fields in,
// same text out.

/**
 * TypeScript input type of each core field type. The engine registers the same
 * types in `field-types/index.ts`; a unit test there keeps the two equal.
 */
export const CORE_FIELD_TS_TYPES: Readonly<Record<string, string>> = {
  text: 'string',
  number: 'number | string',
  boolean: 'boolean',
  date: 'string',
  datetime: 'string',
  email: 'string',
  url: 'string',
  uuid: 'string',
  json: 'any',
  richtext: 'string',
  file: '{ id: string; name: string; size?: number; type?: string }',
  enum: 'string',
  reference: 'string',
  m2o: 'string',
  location: '{ lat: number; lng: number }',
  computed: 'never',
  integer: 'number | string',
  float: 'number',
  textarea: 'string',
  password: 'string',
  secret: 'string',
  slug: 'string',
  color: 'string',
  phone: 'string',
  tags: 'string[]',
  image:
    '{ url: string; name: string; size: number; width?: number; height?: number; alt?: string }',
  o2m: 'string[]',
  // ADR 0079 d3: a set replaces the links, `{ add, remove }` changes them, null clears.
  m2m: 'string[] | { add?: string[]; remove?: string[] } | null',
  m2a: '{ collection: string; id: string }[]',
  geometry: '{ type: string; coordinates: any }',
  vector: 'number[]',
  smallint: 'number',
  real: 'number',
  decimal: 'number | string',
  money: 'number | string',
  varchar: 'string',
  char: 'string',
  time: 'string',
  timetz: 'string',
  interval: 'string',
  bytea: 'string',
  tsvector: 'string',
  inet: 'string',
  cidr: 'string',
  macaddr: 'string',
  xml: 'string',
  bit: 'string',
  varbit: 'string',
  int4range: 'string',
  int8range: 'string',
  numrange: 'string',
  daterange: 'string',
  tsrange: 'string',
  tstzrange: 'string',
};

/** The core types the engine marks `virtual`: no column on the record's table. */
const NO_COLUMN_TYPES = new Set(['o2m', 'm2m']);

/** The core types the API stores and never answers (`outputType: 'undefined'`). */
const UNSERVED_TYPES = new Set(['password', 'secret']);

export interface CollectionShape {
  name: string;
  fields: {
    name: string;
    type: string;
    required?: boolean;
    defaultValue?: unknown;
    description?: string | null;
    options?: {
      multiple?: boolean;
      values?: unknown;
      result?: unknown;
      related_collections?: unknown;
    };
  }[];
}

/**
 * An `enum` field's `options.values` as a union of string literals (the column
 * is text, and the engine checks a value against that list); `undefined` when
 * the field is not an enum or lists no values, so the type's own TS type stays.
 */
export function enumUnion(field: {
  type: string;
  options?: { values?: unknown };
}): string | undefined {
  const values = field.options?.values;
  if (field.type !== 'enum' || !Array.isArray(values) || values.length === 0) return undefined;
  return [...new Set(values.map((v) => JSON.stringify(String(v))))].join(' | ');
}

/** An `m2a` field that names its collections takes only those. */
function m2aType(f: CollectionShape['fields'][number]): string | undefined {
  const named = f.options?.related_collections;
  if (f.type !== 'm2a' || !Array.isArray(named) || named.length === 0) return undefined;
  const union = [...new Set(named.map((n) => JSON.stringify(String(n))))].join(' | ');
  return `{ collection: ${union}; id: string }[]`;
}

/** What the field's author said of it, where an editor shows it. */
function fieldDoc(f: CollectionShape['fields'][number]): string {
  const text = f.description?.replace(/\s+/g, ' ').replaceAll('*/', '* /').trim();
  return text ? `  /** ${text} */\n` : '';
}

/**
 * The interface name of a collection: `order_lines` becomes `Order_lines`. The
 * engine's `fieldTypeRegistry.generateTypeScript` names it the same way.
 */
export function collectionTypeName(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * A type `tsTypeOf` does not know is `any`. The record adds the system columns
 * the data API answers with (`SYSTEM_COLUMNS` in the engine's ddl-manager, less
 * the search ones it strips). `status` is not one: a collection that wants a
 * status declares it as a field, and an extra `status: string` here broke a
 * declared non-string `status` (the interface no longer extended its input).
 */
export function emitCollectionTypes(
  collection: CollectionShape,
  tsTypeOf: (type: string) => string | undefined = (t) => CORE_FIELD_TS_TYPES[t],
): string {
  const typeName = collectionTypeName(collection.name);
  const typed = collection.fields.map((f) => {
    // A computed field is never written, and read as its result (ADR 0089).
    if (f.type === 'computed') {
      const one = tsTypeOf(String(f.options?.result ?? 'number')) || 'any';
      return { f, ts: `${one} | null`, optional: true, alwaysSet: true };
    }
    const one = enumUnion(f) ?? m2aType(f) ?? (tsTypeOf(f.type) || 'any');
    // `options.multiple` stores a list of the type (a `file` field's files).
    const set = f.options?.multiple ? `Array<${one}>` : one;
    // The API answers `null` for an optional field with no value, and a write
    // empties it with `null`. A type with no column has none to hold it.
    const ts = !f.required && !NO_COLUMN_TYPES.has(f.type) ? `${set} | null` : set;
    // A create that leaves out a field with a default stores the default
    // (write-pipeline), so the input may omit it; the record always has it.
    const defaulted = f.defaultValue != null;
    return { f, ts, optional: !f.required || defaulted, alwaysSet: !!f.required && defaulted };
  });
  const inputFields = typed
    .filter(({ f }) => f.type !== 'computed')
    .map(({ f, ts, optional }) => `${fieldDoc(f)}  ${f.name}${optional ? '?' : ''}: ${ts};`)
    .join('\n');
  // An m2m field is written as a set or a change, and always read as the set.
  const recordFields = typed
    .filter(({ f, alwaysSet }) => !UNSERVED_TYPES.has(f.type) && (alwaysSet || f.type === 'm2m'))
    .map(({ f, ts }) => `  ${f.name}: ${f.type === 'm2m' ? 'string[]' : ts};\n`)
    .join('');
  const unserved = collection.fields.filter((f) => UNSERVED_TYPES.has(f.type)).map((f) => f.name);
  const served = unserved.length
    ? `Omit<${typeName}Input, ${unserved.map((n) => `'${n}'`).join(' | ')}>`
    : `${typeName}Input`;
  return `export interface ${typeName}Input {
${inputFields}
}

export interface ${typeName} extends ${served} {
${recordFields}  id: string;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  updated_by: string | null;
  tenant_id: string;
}`;
}

/** The whole `zveltio.d.ts`. */
export function emitCollectionTypesFile(
  collections: CollectionShape[],
  tsTypeOf?: (type: string) => string | undefined,
): string {
  const types = collections.map((c) => emitCollectionTypes(c, tsTypeOf)).join('\n\n');
  return `// Auto-generated by Zveltio\n// Do not edit manually\n\n${types}`;
}

/**
 * The collections of a schema directory, as `{ path: content }` (the shape
 * `zveltio schema pull` writes), in name order.
 */
export function collectionsFromSchemaFiles(files: Record<string, string>): CollectionShape[] {
  return Object.keys(files)
    .filter((p) => /^collections\/[^/]+\.json$/.test(p))
    .sort()
    .map((p) => {
      const file = JSON.parse(files[p]!) as { name: string; fields?: CollectionShape['fields'] };
      return { name: file.name, fields: file.fields ?? [] };
    });
}
