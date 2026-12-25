import type { FieldType } from '#lib/components/collections/types.js';

/** One field of a virtual collection as its form shows it. */
export interface SourceField {
  name: string;
  type: string;
  /** The source's name for it. */
  source: string;
}

// Kept in a column, a file store or another table, which a source's JSON has
// none of; `enum` needs its values, and the form does not ask for them.
const NOT_HERE = new Set(
  'm2o reference o2m m2m m2a computed file image password secret vector enum'.split(' '),
);
export const sourceTypes = (all: FieldType[]): FieldType[] =>
  all.filter((t) => !NOT_HERE.has(t.type));

// The engine keeps these names for its own columns.
const RESERVED = new Set(
  'id created_at updated_at created_by updated_by tenant_id search_vector search_text'.split(' '),
);

function typeOf(value: unknown): string {
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (value !== null && typeof value === 'object') return 'json';
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(value)) return 'datetime';
  return 'text';
}

/** `firstName` → `first_name`; a name the engine keeps for itself gets `source_` in front. */
function nameOf(key: string): string {
  const name = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return RESERVED.has(name) || !/^[a-z]/.test(name) ? `source_${name}` : name;
}

/** The fields of a source's record; its id is the record's own and is no field. */
export function fieldsOf(sample: Record<string, unknown>, idField: string): SourceField[] {
  const seen = new Set<string>();
  return Object.entries(sample)
    .filter(([key]) => key !== idField && key !== 'id')
    .map(([key, value]) => ({ name: nameOf(key), type: typeOf(value), source: key }))
    .filter((f) => !seen.has(f.name) && seen.add(f.name));
}
