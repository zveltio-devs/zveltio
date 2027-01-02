/** Field types whose value a client reads as a JSON number. Postgres `numeric`
 * and `bigint` come back as strings via the driver; `asExactNumber` turns them
 * back when that loses nothing. */
export const NUMERIC_FIELD_TYPES = new Set([
  'number',
  'integer',
  'int',
  'bigint',
  'smallint',
  'float',
  'double',
  'real',
  'decimal',
  'money',
]);

/** Whether a field's values are numbers, a formula's by its result. */
export const holdsNumber = (f: { type?: string; result?: string } | null): boolean =>
  NUMERIC_FIELD_TYPES.has(f?.type ?? '') ||
  (f?.type === 'computed' && (f.result ?? 'number') === 'number');
