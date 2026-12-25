/**
 * A record's values as the inputs of the record drawer hold them, and back as
 * the data API takes them. The kit's own field rules (`@zveltio/ui/fields`) do
 * the work; a relation, a choice and a list of tags are the drawer's.
 */
import { fromInput, inputKind, toInput } from '@zveltio/ui/fields';
import { formatSettings } from '#lib/stores/format.svelte.js';
import type { CollectionField, CollectionRecord } from './types.js';

type FormField = Pick<CollectionField, 'name' | 'type'>;

const isTags = (f: FormField) => f.type === 'tags';
/** Stored files, which the drawer uploads and removes rather than types. */
export const isFile = (f: Pick<CollectionField, 'type'>) => f.type === 'file' || f.type === 'image';

/** The stored values, as inputs hold them; an empty field has no entry. */
export function seed(
  fields: readonly FormField[],
  record: CollectionRecord,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const v = record[f.name];
    if (v === undefined || v === null) continue;
    if (f.type === 'm2m') out[f.name] = Array.isArray(v) ? [...v] : v;
    else if (isFile(f)) out[f.name] = v;
    else if (isTags(f) && Array.isArray(v)) out[f.name] = v.join(', ');
    else out[f.name] = toInput(inputKind(f.type), v, formatSettings().timezone);
  }
  return out;
}

/** Whether an input holds something else than when the edit opened. */
export function changed(now: unknown, before: unknown): boolean {
  const key = (v: unknown) => {
    if (v === undefined || v === '') return '';
    if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return [...v].sort().join(',');
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  };
  return key(now) !== key(before);
}

/** What a filled input says, as the data API takes it. Throws a `FieldValueError`. */
export function asWritten(f: FormField, v: unknown): unknown {
  if (f.type === 'm2m' || isFile(f) || typeof v === 'boolean' || v === null) return v;
  if (isTags(f))
    return String(v)
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
  const value = fromInput(inputKind(f.type), String(v), f.name, formatSettings().timezone);
  // A `money` column takes no number, only its text.
  return f.type === 'money' ? String(value) : value;
}
