/**
 * How the kit's generic collection screens (`CollectionList`, `CollectionForm`;
 * ADR 0007 item 3) draw and read a field, from nothing but its type. A
 * collection with screens of its own never comes here; these are what every
 * other collection gets.
 */

import { recordLabel, valueType } from '@zveltio/sdk/view';
import type { CollectionField, CollectionMeta, RelationOption } from './collection.js';
import { type DateStyle, dateTimeText, dayText, fromWallClock, toWallClock } from './dates.js';

export type InputKind =
  | 'checkbox'
  | 'number'
  | 'date'
  | 'datetime-local'
  | 'time'
  | 'email'
  | 'url'
  | 'color'
  | 'textarea'
  | 'json'
  | 'tags'
  | 'location'
  | 'vector'
  | 'file'
  | 'links'
  | 'text';

/** Relations that are not a column of the record's table. */
const NOT_A_COLUMN = new Set(['o2m', 'm2m']);

const KIND: Record<string, InputKind> = {
  boolean: 'checkbox',
  integer: 'number',
  smallint: 'number',
  number: 'number',
  float: 'number',
  real: 'number',
  decimal: 'number',
  money: 'number',
  date: 'date',
  datetime: 'datetime-local',
  time: 'time',
  email: 'email',
  url: 'url',
  color: 'color',
  textarea: 'textarea',
  richtext: 'textarea',
  json: 'json',
  tags: 'tags',
  location: 'location',
  geometry: 'json',
  vector: 'vector',
  m2a: 'links',
  file: 'file',
  image: 'file',
};

export function isWritable(field: { type: string; readonly?: boolean }): boolean {
  // The engine works a computed field out, and refuses a value for it (ADR 0089).
  return !field.readonly && field.type !== 'computed' && !NOT_A_COLUMN.has(field.type);
}

/** A column the list can order by; a relation kept elsewhere is none. */
export function isSortable(field: { type?: string }): boolean {
  return field.type !== 'm2a' && !NOT_A_COLUMN.has(field.type ?? '');
}

export function inputKind(type: string): InputKind {
  return KIND[type] ?? 'text';
}

/** A list of words or numbers as a reader reads and types it: separated by commas. */
export const tagsText = (value: unknown): string =>
  Array.isArray(value) ? value.join(', ') : String(value);

/** How many numbers a `vector` field holds: the engine's default is 1536. */
export const vectorSize = (field: Pick<CollectionField, 'options'>): number =>
  Number(own(field.options, 'dimensions') ?? 1536);

/** Numbers with commas, spaces or new lines between them, in the brackets of a pasted list or not. */
function readVector(text: string): number[] | null {
  const parts = text
    .trim()
    .replace(/^\[|\]$/g, '')
    .split(/[\s,;]+/)
    .filter(Boolean);
  const numbers = parts.map(Number);
  return numbers.length && numbers.every(Number.isFinite) ? numbers : null;
}

/** A place as a map writes it, `44.4268, 26.1025`; anything else as it is stored. */
export function locationText(value: unknown): string {
  const lat = own(value, 'lat');
  const lng = own(value, 'lng');
  return typeof lat === 'number' && typeof lng === 'number' ? `${lat}, ${lng}` : cell(value);
}

function readLocation(text: string): { lat: number; lng: number } | null {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(text);
  const [lat, lng] = [Number(m?.[1]), Number(m?.[2])];
  return m && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}

/** A stored file as a `file` or `image` field keeps it. */
export interface FileValue {
  id: string;
  name: string;
  size?: number;
  type?: string;
}

/** The files in such a field: one, or a list with `options.multiple`. */
export function filesOf(value: unknown): FileValue[] {
  return (Array.isArray(value) ? value : [value]).filter(
    (f): f is FileValue => typeof own(f, 'id') === 'string',
  );
}

/** The names of the files in such a field. */
export const filesText = (value: unknown): string =>
  filesOf(value)
    .map((f) => f.name || f.id)
    .join(', ');

/** What the host does with files, as the signed-in user. */
export interface FileHost {
  upload: (file: File) => Promise<FileValue>;
  open: (id: string) => Promise<void>;
  /** Tells the person that storing or opening one failed. */
  failed: (error: unknown) => void;
  /** The files stored before, to choose from; without it a file can only be uploaded. */
  stored?: StoredFiles;
}

export interface StoredFiles {
  /** Every folder the person sees, named with the folders above it. */
  folders: () => Promise<{ id: string; name: string }[]>;
  /** One page of a folder's files, the newest first; `''` is the files in no folder. */
  files: (folder: string, page: number) => Promise<{ files: FileValue[]; more: boolean }>;
}

/** The words of `FileInput`. */
export interface FileLabels {
  upload: string;
  uploading: string;
  remove: string;
  /** Opens the stored files. */
  choose: string;
  folder: string;
  /** The files that are in no folder. */
  noFolder: string;
  none: string;
  more: string;
}

const FILE_PAGE = 50;

/** The stored files as the storage API lists them for the caller of `get`. */
export function storedFiles(get: (path: string) => Promise<unknown>): StoredFiles {
  return {
    async folders() {
      type Folder = { id: string; name: string; parent_id?: string | null };
      const { folders } = (await get('/api/storage/folders')) as { folders: Folder[] };
      const byId = new Map(folders.map((f) => [f.id, f]));
      const path = (f: Folder) => {
        const names: string[] = [];
        const seen = new Set<string>();
        for (let at: Folder | undefined = f; at && !seen.has(at.id); ) {
          seen.add(at.id);
          names.unshift(at.name);
          at = at.parent_id ? byId.get(at.parent_id) : undefined;
        }
        return names.join(' / ');
      };
      return folders
        .map((f) => ({ id: f.id, name: path(f) }))
        .sort((a, b) => a.name.localeCompare(b.name));
    },
    async files(folder, page) {
      const query = new URLSearchParams({ limit: String(FILE_PAGE), page: String(page) });
      if (folder) query.set('folder_id', folder);
      const { files } = (await get(`/api/storage?${query}`)) as {
        files: { id: string; original_name: string; size: number | string; mimetype: string }[];
      };
      return {
        files: files.map((f) => ({
          id: f.id,
          name: f.original_name,
          size: Number(f.size),
          type: f.mimetype,
        })),
        more: files.length === FILE_PAGE,
      };
    },
  };
}

/** One link of an `m2a` field (ADR 0090): a record of any collection. */
export interface AnyLink {
  collection: string;
  id: string;
}

export const linkKey = (l: AnyLink): string => `${l.collection}:${l.id}`;

/** What a record that `?expand=` brought is called, as the pickers call it. */
const expandedLabel = (record: unknown): string | undefined =>
  record && typeof record === 'object' ? recordLabel(record as Record<string, unknown>) : undefined;

/** The links an `m2a` field holds. */
export const linksOf = (value: unknown): AnyLink[] => (Array.isArray(value) ? value : []);

/** Those of the field's links the reader may read, each with its record's label. */
export const namedLinks = (
  field: string,
  record: Record<string, unknown> | null,
): (AnyLink & { label: string })[] =>
  linksOf(record?.[`${field}_expanded`]).flatMap((l) => {
    const label = expandedLabel(own(l, 'record'));
    return label ? [{ collection: l.collection, id: l.id, label }] : [];
  });

/** The collections an `m2a` field may link to, of `all`: those it names, else every one. */
export function linkTargets(
  field: Pick<CollectionField, 'options'>,
  all: readonly CollectionMeta[],
): { name: string; label: string }[] {
  const named = own(field.options, 'related_collections');
  return all
    .filter((c) => !Array.isArray(named) || named.includes(c.name))
    .map((c) => ({ name: c.name, label: c.display_name || c.name }));
}

/** What the host does for a field of links, as the signed-in user. */
export interface LinkHost {
  /** The collections the person may read, named in their language. */
  collections: readonly CollectionMeta[];
  /** The records of one that match a text; the first of them for `''`. */
  search: (collection: string, text: string) => Promise<RelationOption[]>;
}

/** The words of `LinksInput`. */
export interface LinkLabels {
  collection: string;
  search: string;
  remove: string;
  none: string;
  /** A link whose record the person may not see, or that is gone. */
  unnamed: string;
}

/** A stored value as the input holds it; an instant on the wall clock of `timezone`, else the browser's. */
export function toInput(kind: InputKind, value: unknown, timezone?: string): string | boolean {
  if (kind === 'checkbox') return value === true;
  if (value === null || value === undefined) return '';
  // Files and links are picked, not typed (`FileInput`, `LinksInput`); as text they are JSON.
  if (kind === 'json' || kind === 'file' || kind === 'links') return JSON.stringify(value, null, 2);
  if (kind === 'location') return locationText(value);
  if (kind === 'tags' || kind === 'vector') return tagsText(value);
  // `datetime-local` takes `YYYY-MM-DDTHH:mm:ss` (with `step="1"`). To the
  // minute only, saving any edit dropped the stored seconds.
  if (kind === 'datetime-local') return toWallClock(value, timezone);
  if (kind === 'date') return String(value).slice(0, 10);
  return String(value);
}

/**
 * An input that cannot become the value its column takes. The kit has no
 * catalogue: the host words it from `field` and `reason`.
 */
export class FieldValueError extends Error {
  constructor(
    readonly field: string,
    readonly reason: 'number' | 'json' | 'location' | 'vector',
  ) {
    super(`${field}: not a valid ${reason}`);
  }
}

/**
 * What the input holds, as the API takes it. An empty input is `null`, not `''`:
 * an empty string in a number or date column is a 400, and in a text column it
 * is a value the user did not type. An instant is read on the wall clock of
 * `timezone`, else the browser's. Malformed JSON, a
 * non-number, a list that is not all numbers or a place that is none throws a `FieldValueError` naming the field.
 */
export function fromInput(
  kind: InputKind,
  raw: string | boolean,
  name: string,
  timezone?: string,
): unknown {
  if (kind === 'checkbox') return raw === true;
  const s = String(raw);
  if (s.trim() === '') return null;
  if (kind === 'number') {
    const n = Number(s);
    if (Number.isNaN(n)) throw new FieldValueError(name, 'number');
    return n;
  }
  if (kind === 'location') {
    const place = readLocation(s);
    if (!place) throw new FieldValueError(name, 'location');
    return place;
  }
  if (kind === 'vector') {
    const numbers = readVector(s);
    if (!numbers) throw new FieldValueError(name, 'vector');
    return numbers;
  }
  if (kind === 'json' || kind === 'file' || kind === 'links') {
    try {
      return JSON.parse(s);
    } catch {
      throw new FieldValueError(name, 'json');
    }
  }
  if (kind === 'tags') {
    return s
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
  }
  if (kind === 'datetime-local') return fromWallClock(s, timezone)?.toISOString() ?? null;
  return s;
}

const own = (o: unknown, key: string): unknown =>
  o && typeof o === 'object' && Object.hasOwn(o, key)
    ? (o as Record<string, unknown>)[key]
    : undefined;

/** The entry of `translations` for a locale (`de-AT`, then `de`): the engine never picks one. */
function worded(translations: unknown, locale: string, key: string): unknown {
  return (
    own(own(translations, locale), key) ??
    own(own(translations, locale.split(/[-_]/)[0] ?? ''), key)
  );
}

const sentence = (name: string) => {
  const s = name.replace(/_/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
};
/** A relation is named for the record it links, not for its id (`customer_id` → `Customer`). */
const ownName = (f: CollectionField) =>
  sentence(relatedCollection(f) ? f.name.replace(/_id$/, '') : f.name);
const text = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

/**
 * The collection with its names in the reader's language: the translation, else
 * the label its author gave, else its name as words (`first_name` → `First name`).
 */
export function localized<T extends CollectionMeta>(collection: T, locale: string): T {
  const { name, display_name, translations } = collection;
  const named = (f: CollectionField) => ({
    ...f,
    label: text(worded(f.translations, locale, 'label')) ?? (f.label || ownName(f)),
    description: text(worded(f.translations, locale, 'description')) ?? f.description,
  });
  return {
    ...collection,
    display_name:
      text(worded(translations, locale, 'displayName')) ??
      (display_name && display_name !== name ? display_name : sentence(name)),
    fields: collection.fields.map(named),
    ...(collection.write_only_fields
      ? { write_only_fields: collection.write_only_fields.map(named) }
      : {}),
  };
}

/** The values a choice field takes, each with its label; none for any other field. */
export function choices(
  field: Pick<CollectionField, 'type' | 'options' | 'translations'>,
  locale: string,
): Array<{ value: string; label: string }> {
  if (field.type !== 'enum' && field.type !== 'select') return [];
  const o = field.options;
  const list = own(o, 'values') ?? own(o, 'choices') ?? o;
  if (!Array.isArray(list)) return [];
  const labels = worded(field.translations, locale, 'values');
  return list.map((c: unknown) => {
    const value = String(own(c, 'value') ?? c);
    return { value, label: text(own(labels, value)) ?? text(own(c, 'label')) ?? value };
  });
}

/** The collection a field links one record of; `null` for any other field. */
export function relatedCollection(field: Pick<CollectionField, 'type' | 'options'>): string | null {
  if (field.type !== 'm2o' && field.type !== 'reference') return null;
  return text(own(field.options, 'related_collection')) ?? null;
}

/** The words, the locale and the organization's date style a value is shown in. */
export interface ValueWords extends DateStyle {
  locale: string;
  yes: string;
  no: string;
}

/**
 * A record's field as a reader reads it: a linked record by its label (from
 * `?expand=`), a choice by its label, a date in the reader's format, a boolean
 * as yes or no.
 */
export function fieldText(
  field: CollectionField,
  record: Record<string, unknown>,
  words: ValueWords,
): string {
  const value = record[field.name];
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'boolean') return value ? words.yes : words.no;
  if (relatedCollection(field)) {
    return expandedLabel(record[`${field.name}_expanded`]) ?? cell(value);
  }
  if (field.type === 'm2a') {
    // Those the reader may read, by their labels; the others are not named.
    return cell(
      namedLinks(field.name, record)
        .map((l) => l.label)
        .join(', '),
    );
  }
  const choice = choices(field, words.locale).find((c) => c.value === value);
  if (choice) return choice.label;
  const kind = inputKind(valueType(field));
  if (kind === 'tags' || kind === 'vector') return cell(tagsText(value));
  if (kind === 'location') return locationText(value);
  if (kind === 'file') return cell(filesText(value));
  if (kind === 'date' || kind === 'datetime-local') {
    const shown =
      kind === 'date' ? dayText(String(value).slice(0, 10), words) : dateTimeText(value, words);
    return shown || cell(value);
  }
  return cell(value);
}

/** A cell in the list: short, and never an object dumped as `[object Object]`. */
export function cell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  const s = String(value);
  return s.length > 80 ? `${s.slice(0, 79)}…` : s;
}

/** The engine's filter operators the kit offers (`?field[op]=value`). */
export type FilterOp =
  | 'contains'
  | 'eq'
  | 'neq'
  | 'starts_with'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'is_null'
  | 'is_not_null';

export interface CollectionFilter {
  field: string;
  op: FilterOp;
  /** As typed; `''` for `is_null` and `is_not_null`. */
  value: string;
}

const EMPTY_OPS: FilterOp[] = ['is_null', 'is_not_null'];
const ORDERED_OPS: FilterOp[] = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', ...EMPTY_OPS];
const OPS: Partial<Record<InputKind, FilterOp[]>> = {
  number: ORDERED_OPS,
  date: ORDERED_OPS,
  'datetime-local': ORDERED_OPS,
  time: ORDERED_OPS,
  checkbox: ['eq', ...EMPTY_OPS],
  color: ['eq', 'neq', ...EMPTY_OPS],
  json: EMPTY_OPS,
  tags: EMPTY_OPS,
  location: EMPTY_OPS,
  vector: EMPTY_OPS,
  file: EMPTY_OPS,
  links: EMPTY_OPS,
};

/** The operators a field can be filtered by; none for a relation kept elsewhere. */
export function filterOps(field: { type: string; options?: unknown }): FilterOp[] {
  if (NOT_A_COLUMN.has(field.type)) return [];
  // A linked record is stored as its id, which nobody types; a choice is whole.
  if (field.type === 'm2o' || field.type === 'reference') return EMPTY_OPS;
  if (field.type === 'enum' || field.type === 'select') return ['eq', 'neq', ...EMPTY_OPS];
  return OPS[inputKind(valueType(field))] ?? ['contains', 'eq', 'neq', 'starts_with', ...EMPTY_OPS];
}

export function needsValue(op: FilterOp): boolean {
  return !EMPTY_OPS.includes(op);
}

const BRACKET = /^([a-zA-Z_][a-zA-Z0-9_]*)\[([a-z_]+)\]$/;

/**
 * The filters a URL names (`?title[contains]=x`), only on a field the user sees
 * and with an operator that field takes; anything else is dropped, as the
 * engine would answer it with a 400 or a 500.
 */
export function readFilters(
  params: URLSearchParams,
  fields: Array<{ name: string; type: string; options?: unknown }>,
): CollectionFilter[] {
  const out: CollectionFilter[] = [];
  for (const [key, value] of params) {
    const m = BRACKET.exec(key);
    const field = m && fields.find((f) => f.name === m[1]);
    const op = m?.[2] as FilterOp | undefined;
    if (field && op && filterOps(field).includes(op))
      out.push({ field: field.name, op, value: needsValue(op) ? value : '' });
  }
  return out;
}

/** The words a filter UI needs; the kit has no catalogue. */
export interface FilterLabels {
  add: string;
  remove: string;
  field: string;
  op: string;
  value: string;
  yes: string;
  no: string;
  ops: Record<FilterOp, string>;
}

export const filterParam = (f: CollectionFilter): string => `${f.field}[${f.op}]`;

/** A filter's value as the engine compares it: a date-time typed in `timezone` becomes an instant. */
export function filterValue(
  f: CollectionFilter,
  field: { type: string; options?: unknown },
  timezone?: string,
): string {
  if (inputKind(valueType(field)) !== 'datetime-local' || !f.value) return f.value;
  return fromWallClock(f.value, timezone)?.toISOString() ?? f.value;
}
