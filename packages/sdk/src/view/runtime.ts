/**
 * What every `view/2` renderer does the same way, in plain TypeScript, so a
 * Svelte, React or Vue front end draws a view and only draws it (ADR 0042
 * decision 8): fill in references, turn conditions into a data API filter,
 * check a `when`, generate the default list, form and detail of a collection,
 * and read an action's result.
 *
 * Nothing here evaluates an expression or reaches a URL a view carries: a view
 * carries none. The data API and action paths below are the engine's, named by
 * the front end; the engine's rules decide every call.
 */

import type {
  Button,
  AnyOf,
  ChatView,
  Condition,
  Conditions,
  Field,
  Fields,
  FileHandoff,
  Input,
  Literal,
  Ref,
  ReportField,
  Sort,
  Value,
  View,
} from './types.generated.js';

/** What references read. Anything missing leaves the reference unresolved. */
export interface ViewScope {
  /** The current record (`$record`). */
  record?: Record<string, unknown>;
  /** Pane id → the id of the record selected in it (`$selected`). */
  selected?: Record<string, unknown>;
  /** The selected rows of a list (`$selection`). */
  selection?: Record<string, unknown>[];
  /** The parameters the view was opened with (`$param`). */
  params?: Record<string, unknown>;
  /** The signed-in user's id (`$user`). */
  user?: string;
  /** `YYYY-MM-DD` (`$today`); defaults to the local date. */
  today?: string;
  /** The stored folder on screen: a file a button asks for (`files.prompt`) is stored in it. */
  folder?: string;
}

const isRef = (v: unknown): v is Ref =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v)[0]?.startsWith('$');

/** An own property only: `constructor` on a plain record is no field. */
const own = (o: Record<string, unknown> | undefined, k: string): unknown =>
  o && Object.hasOwn(o, k) ? o[k] : undefined;

function localToday(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** A value with its references filled in; `undefined` when one cannot be. */
export function resolveValue(v: Value, s: ViewScope): unknown {
  if (Array.isArray(v)) {
    const out = v.map((x) => resolveValue(x as Literal | Ref, s));
    return out.some((x) => x === undefined) ? undefined : out;
  }
  if (!isRef(v)) return v;
  if ('$record' in v) return own(s.record, v.$record);
  if ('$selected' in v) return own(s.selected, v.$selected);
  if ('$selection' in v) return s.selection?.map((r) => own(r, v.$selection));
  if ('$param' in v) return own(s.params, v.$param);
  if ('$user' in v) return s.user;
  return s.today ?? localToday();
}

/** An action's input or a view's parameters, resolved; `null` when a reference is not. */
export function resolveInput(
  input: Input | undefined,
  s: ViewScope,
): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input ?? {})) {
    const r = resolveValue(v, s);
    if (r === undefined) return null;
    out[k] = r;
  }
  return out;
}

/**
 * What a button's `prompt` starts from (`prefill`). A reference with no value,
 * or an empty one, leaves its input empty: it never stops the button.
 *
 * `inputs` are the asked inputs as fields. One of `format` `date` starts from the
 * day, also where the reference is a `datetime` field, whose value it would refuse.
 */
export function promptStart(
  prefill: Input | undefined,
  s: ViewScope,
  inputs: readonly { name: string; type: string }[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(prefill ?? {})) {
    const r = resolveValue(v, s);
    if (r === undefined || r === null || r === '') continue;
    const day = typeof r === 'string' && inputs.some((f) => f.name === k && f.type === 'date');
    out[k] = day ? r.slice(0, 10) : r;
  }
  return out;
}

/**
 * The answers of a prompt that started from `start`: an input the user emptied
 * is sent as `null`. Left out, the action would keep the old value and the user
 * would be told it was done.
 */
export function promptAnswers(
  start: Readonly<Record<string, unknown>>,
  asked: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...asked };
  for (const k of Object.keys(start)) if (!Object.hasOwn(out, k)) out[k] = null;
  return out;
}

/**
 * The ids of stored files in a value: an id, a `file` field's value
 * (`{ id, name, size, type }`), or a list of either.
 */
export function fileIds(v: unknown): string[] {
  const one = (x: unknown): string[] =>
    typeof x === 'string' && x
      ? [x]
      : typeof x === 'object' && x !== null && typeof (x as { id?: unknown }).id === 'string'
        ? [(x as { id: string }).id]
        : [];
  return [...new Set(Array.isArray(v) ? v.flatMap(one) : one(v))];
}

/**
 * A button's `files` as the action request's `$files` (ADR 0032): `undefined`
 * when it hands nothing (no button `files`, or a `read` with no file),
 * `null` while a reference has no value yet.
 */
export function resolveFiles(
  files: FileHandoff | undefined,
  s: ViewScope,
): { read?: string[]; write?: { name: string; maxBytes?: number } } | null | undefined {
  if (!files) return undefined;
  const out: { read?: string[]; write?: { name: string; maxBytes?: number } } = {};
  if (files.read !== undefined) {
    const v = resolveValue(files.read, s);
    if (v === undefined) return null;
    const ids = fileIds(v);
    if (ids.length) out.read = ids;
  }
  if (files.write) {
    const name = resolveValue(files.write.name, s);
    const max =
      files.write.maxBytes === undefined ? undefined : resolveValue(files.write.maxBytes, s);
    if (name === undefined || (files.write.maxBytes !== undefined && max === undefined))
      return null;
    // A bigint column reads as a string through the data API.
    const bytes = typeof max === 'string' && max.trim() !== '' ? Number(max) : max;
    out.write = {
      name: String(name),
      ...(typeof bytes === 'number' && Number.isFinite(bytes) ? { maxBytes: bytes } : {}),
    };
  }
  return out.read || out.write ? out : undefined;
}

/**
 * Every reference a button carries (`input`, `params`, `files`) has a value in
 * `s`. A button that is not bound is drawn disabled and never sent (no row
 * selected in the pane it names). What it `prompt`s for is no reference.
 */
export function isBound(b: Button, s: ViewScope): boolean {
  if ('navigate' in b) return resolveInput(b.params, s) !== null;
  if ('action' in b) return resolveInput(b.input, s) !== null && resolveFiles(b.files, s) !== null;
  return true;
}

/**
 * Conditions as the data API's JSON `filter` (`{"field":{"op":value}}`, an `any`
 * as `_or`); `null`
 * while a reference has no value yet (no row selected in the pane it names).
 */
export function toFilter(
  conds: Conditions | undefined,
  s: ViewScope,
): Record<string, unknown> | null {
  const out: Record<string, Record<string, unknown>> = {};
  const groups: { _or: unknown[] }[] = [];
  for (const c of conds ?? []) {
    if ('any' in c) {
      const members = c.any.map((m) => toFilter([m], s));
      if (members.includes(null)) return null;
      groups.push({ _or: members });
      continue;
    }
    let value: unknown = true;
    if ('value' in c) {
      value = resolveValue(c.value as Value, s);
      // The data API refuses to compare with null: an empty reference matches nothing.
      if (value == null) return null;
    }
    // The data API takes one value per field and operator; `validateView` refuses the pair twice.
    if (Object.hasOwn(out, c.field) && c.op in out[c.field]) {
      throw new Error(`view/2: "${c.field}" ${c.op} is given twice in one condition list`);
    }
    out[c.field] = { ...out[c.field], [c.op]: value };
  }
  // A filter object holds one `_or`: several stand in an `_and`.
  return { ...out, ...(groups.length > 1 ? { _and: groups } : groups[0]) };
}

/**
 * What a record added from a list starts with: the value of each `eq` condition
 * of the list, so that the record belongs to it (a task added on a project's
 * page is that project's). A reference with no value yet gives none.
 */
export function filterValues(conds: Conditions | undefined, s: ViewScope): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const c of conds ?? []) {
    // A related record's field is not the new record's to set.
    if (!('field' in c) || c.op !== 'eq' || c.field.includes('.')) continue;
    const value = resolveValue(c.value as Value, s);
    if (value != null) out[c.field] = value;
  }
  return out;
}

const cmp = (a: unknown, b: unknown) =>
  typeof a === 'number' && typeof b === 'number'
    ? a - b
    : String(a ?? '').localeCompare(String(b ?? ''));

function holds(c: Condition | AnyOf, row: Record<string, unknown>, s: ViewScope): boolean {
  if ('any' in c) return c.any.some((m) => holds(m, row, s));
  const have = own(row, c.field);
  if (!('value' in c)) return c.op === 'null' ? have == null : have != null;
  const want = resolveValue(c.value, s);
  if (want === undefined) return false;
  const text = String(have ?? '').toLowerCase();
  const w = String(want).toLowerCase();
  switch (c.op) {
    case 'eq':
      return have === want || String(have) === String(want);
    case 'neq':
      return !(have === want || String(have) === String(want));
    case 'in':
    case 'not_in': {
      const list = (Array.isArray(want) ? want : [want]).map(String);
      return list.includes(String(have)) === (c.op === 'in');
    }
    case 'lt':
      return cmp(have, want) < 0;
    case 'lte':
      return cmp(have, want) <= 0;
    case 'gt':
      return cmp(have, want) > 0;
    case 'gte':
      return cmp(have, want) >= 0;
    case 'like':
    case 'ilike':
      return text.includes(w);
    case 'not_contains':
      return !text.includes(w);
    case 'starts_with':
      return text.startsWith(w);
    case 'ends_with':
      return text.endsWith(w);
    default:
      // `near`, `within`: the engine answers them; a row on screen cannot.
      return false;
  }
}

/** Whether a row meets every condition (`when`, `emphasisWhen`). No conditions: true. */
export function matches(
  conds: Conditions | undefined,
  row: Record<string, unknown>,
  s: ViewScope,
): boolean {
  return (conds ?? []).every((c) => holds(c, row, s));
}

/** The data API's `sort` and `order` for a view's `sort` (its first field). */
export function toSort(sort: Sort | undefined): { sort: string; order: 'asc' | 'desc' } | null {
  const first = Array.isArray(sort) ? sort[0] : sort;
  if (!first) return null;
  return first.startsWith('-')
    ? { sort: first.slice(1), order: 'desc' }
    : { sort: first, order: 'asc' };
}

export const fieldName = (f: Field): string => (typeof f === 'string' ? f : f.field);

/** A field as the data API describes it (`GET /api/data`, `GET /api/collections/:name`). */
export interface SchemaField {
  name: string;
  type: string;
  is_system?: boolean;
  [key: string]: unknown;
}

/** Field types a generated form does not offer: the engine computes them. */
const NOT_EDITABLE = new Set(['computed']);

/** The type a field's values have: for a computed field, what its formula gives (ADR 0089). */
export function valueType(f: { type: string; options?: unknown }): string {
  if (f.type !== 'computed') return f.type;
  const result = (f.options as { result?: unknown } | null | undefined)?.result;
  return typeof result === 'string' ? result : 'number';
}

/** Whether a form may write the field: not a system, computed or read-only one. */
export function isEditable(f: SchemaField): boolean {
  return !f.is_system && !NOT_EDITABLE.has(f.type) && f.readonly !== true;
}

/**
 * The fields a generated view shows: no system field, and in a form no computed
 * one; a list stops at eight columns so a wide collection stays readable.
 */
export function defaultFields<F extends SchemaField>(
  fields: readonly F[],
  kind: 'list' | 'form' | 'detail',
): F[] {
  const own = fields.filter((f) => !f.is_system);
  if (kind === 'list') return own.slice(0, 8);
  if (kind === 'form') return own.filter(isEditable);
  return own;
}

/** The generated default of a collection: a view writes only what differs from it. */
export function defaultView(
  kind: 'list' | 'form' | 'detail',
  collection: string,
  fields: readonly SchemaField[],
): View {
  const names = defaultFields(fields, kind).map((f) => f.name);
  if (kind === 'list') return { type: 'list', collection, fields: names, search: true };
  if (kind === 'form') return { type: 'form', collection, fields: names };
  return { type: 'detail', collection, record: { $param: 'id' }, fields: names };
}

/** A view's fields, or the collection's default ones when it names none. */
export function viewFields(
  fields: Fields | undefined,
  schema: readonly SchemaField[],
  kind: 'list' | 'form' | 'detail',
): Fields {
  return fields?.length ? fields : defaultFields(schema, kind).map((f) => f.name);
}

/**
 * What a front end that does not draw `view.type` draws instead: the view's own
 * `fallback`, else the generated list of its collection (ADR 0042 decision 6).
 * `null` when there is neither (a container it does not know).
 */
export function fallbackFor(view: View, drawn: ReadonlySet<string>): View | null {
  let v: View | undefined = view;
  while (v && !drawn.has(v.type)) v = v.fallback;
  if (v) return v;
  return 'collection' in view ? { type: 'list', collection: view.collection } : null;
}

/** What a `report`'s action answers. */
export interface ReportAnswer {
  rows: Record<string, unknown>[];
  totals: Record<string, unknown>;
}

/** An action's result as a `report` reads it, or `null` when it is not `{ rows, totals? }`. */
export function readReport(result: unknown): ReportAnswer | null {
  const isRow = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isRow(result) || !Array.isArray(result.rows) || !result.rows.every(isRow)) return null;
  const { rows, totals = {} } = result;
  return isRow(totals) ? { rows, totals } : null;
}

/** A report's rows under the value that heads them: one nameless group with no `groupBy`. */
export function reportGroups(
  rows: readonly Record<string, unknown>[],
  groupBy?: string,
): { value: unknown; rows: Record<string, unknown>[] }[] {
  const out: { value: unknown; rows: Record<string, unknown>[] }[] = [];
  for (const row of rows) {
    const value = groupBy === undefined ? null : (row[groupBy] ?? null);
    const last = out.at(-1);
    if (last && last.value === value) last.rows.push(row);
    else out.push({ value, rows: [row] });
  }
  return out;
}

/** A report's number as text in `locale`; `null` for a value that is not one, or has no number format. */
export function reportNumber(
  value: unknown,
  format: ReportField['format'],
  locale?: string,
): string | null {
  if (format === undefined || format === 'date') return null;
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  const two = { minimumFractionDigits: 2, maximumFractionDigits: 2 };
  return new Intl.NumberFormat(
    locale,
    format === 'money'
      ? two
      : format === 'percent'
        ? { style: 'percent', maximumFractionDigits: 1 }
        : {},
  ).format(n);
}

/** The engine path that runs an action: its own extension's, or `<dependency>.<action>`. */
export function actionPath(extension: string, action: string): string {
  const dot = action.indexOf('.');
  const [ext, name] = dot < 0 ? [extension, action] : [action.slice(0, dot), action.slice(dot + 1)];
  // The manifest's rules (`ActionName`): no `.`/`..` segment, nothing to encode.
  if (!EXTENSION_NAME.test(ext) || !ACTION.test(name)) {
    throw new Error(`view/2: "${action}" is not an action of "${extension}" or a dependency`);
  }
  return `/ext/${ext}/actions/${name}`;
}

/** An extension name (`finance/quotes`): segments that start with a letter. */
const EXTENSION_NAME = /^[a-z][a-z0-9-]*(\/[a-z][a-z0-9-]*)*$/;
/** An action name, as the manifest's `actions[].name`. */
const ACTION = /^[a-z][a-zA-Z0-9]*$/;

/** The collection a relation field points at (`m2o`, `reference`); none for any other field. */
export function relatedOf(f: SchemaField | undefined): string | null {
  const target = (f?.options as { related_collection?: unknown } | null | undefined)
    ?.related_collection;
  return (f?.type === 'm2o' || f?.type === 'reference') && typeof target === 'string'
    ? target
    : null;
}

/**
 * A chat's messages in reading order: oldest first. A question and its answer
 * stored by one action share their instant, so at a tie the reader's goes first.
 */
export function chatOrder<T extends Record<string, unknown>>(
  view: ChatView,
  rows: readonly T[],
  s: ViewScope,
): T[] {
  const at = (r: T) => Date.parse(String(r.created_at ?? '')) || 0;
  const side = (r: T) => (view.mine && matches(view.mine, r, s) ? 0 : 1);
  return [...rows].sort((a, b) => at(a) - at(b) || side(a) - side(b));
}

/** No conversation is chosen and what is written begins one (`send.starts`). */
export const chatStarts = (view: ChatView, s: ViewScope): boolean =>
  !!view.send.starts && !own(s.selected, view.send.starts.pane);

/**
 * The input a chat sends with what was written; `null` while a reference has no
 * value. Beginning a conversation leaves the inputs with no value out.
 */
export function chatInput(
  view: ChatView,
  text: string,
  s: ViewScope,
): Record<string, unknown> | null {
  const { input, text: into } = view.send;
  if (!chatStarts(view, s)) {
    const bound = resolveInput(input, s);
    return bound && { ...bound, [into]: text };
  }
  const known = Object.entries(input ?? {}).flatMap(([k, v]) => {
    const r = resolveValue(v, s);
    return r === undefined || r === null ? [] : [[k, r] as const];
  });
  return { ...Object.fromEntries(known), [into]: text };
}

/** The id of the conversation an answer began, to select in `send.starts.pane`. */
export function chatStarted(view: ChatView, result: unknown): string | null {
  const field = view.send.starts?.field;
  const id = field ? at(result, field) : undefined;
  return id === undefined || id === null || id === '' ? null : String(id);
}

/** A facet value as the choice declares it. */
export type FacetValue = string | number | boolean;

/**
 * A field's declared choices, in order, each as the declaration gives it (a
 * plain value or `{ value, label }`). The engine's `enum` declares them as
 * `options.values`; a list in `options`, or `options.choices`, is read too.
 * Nothing for a field that declares none.
 */
export function declaredChoices(f: SchemaField | undefined): unknown[] {
  const opts = f?.options as { values?: unknown; choices?: unknown } | unknown[] | null | undefined;
  if (Array.isArray(opts)) return opts;
  const list = opts?.values ?? opts?.choices;
  return Array.isArray(list) ? list : [];
}

const at = (o: unknown, key: string): unknown =>
  typeof o === 'object' && o !== null && Object.hasOwn(o, key)
    ? (o as Record<string, unknown>)[key]
    : undefined;

/** An entry of a field's `translations` (ADR 0073) for a locale: `de-AT`, then `de`. */
function translated(f: SchemaField | undefined, locale: string | undefined, key: string): unknown {
  if (!locale) return undefined;
  return (
    at(at(f?.translations, locale), key) ??
    at(at(f?.translations, locale.split(/[-_]/)[0] ?? ''), key)
  );
}

/** What a field is called in `locale`: its translation, else its label, else its name. */
export function fieldLabel(f: SchemaField, locale?: string): string {
  const own = translated(f, locale, 'label') || f.label;
  return typeof own === 'string' && own ? own : f.name;
}

/** A field's declared choices, each called as in `locale`; none for a field without choices. */
export function fieldChoices(
  f: SchemaField | undefined,
  locale?: string,
): { value: FacetValue; label: string }[] {
  // The choice keeps its type (a number stays a number): the query compares it as declared.
  const typed = (v: unknown): FacetValue =>
    typeof v === 'number' || typeof v === 'boolean' ? v : String(v);
  const words = translated(f, locale, 'values');
  return declaredChoices(f).map((c) => {
    const { value, label } =
      typeof c === 'object' && c !== null
        ? (c as { value: unknown; label?: unknown })
        : { value: c, label: undefined };
    return { value: typed(value), label: String(at(words, String(value)) || (label ?? value)) };
  });
}

/**
 * What a list's `facets` entry offers for a field: its declared choices, or
 * `true` and `false` for a boolean; nothing for any other field.
 */
export function facetOptions(
  f: SchemaField | undefined,
  locale?: string,
): { value: FacetValue; label: string }[] {
  if (f && valueType(f) === 'boolean') {
    return [true, false].map((value) => ({ value, label: String(value) }));
  }
  // A multi-value field holds a list: `eq` on one value cannot select it.
  if ((f?.options as { multiple?: unknown } | null | undefined)?.multiple === true) return [];
  return fieldChoices(f, locale);
}

/**
 * A list's `filter` with the facet values picked (field → value) added as
 * `field eq value`. A facet on a field the filter constrains is refused by
 * `validateView`; one that slips through is dropped, so the view's own
 * condition always stands.
 */
export function withFacets(
  filter: Conditions | undefined,
  picked: Readonly<Record<string, FacetValue | undefined>>,
): Conditions | undefined {
  const own = new Set((filter ?? []).map((c) => ('field' in c ? c.field : null)));
  const added: Condition[] = Object.entries(picked).flatMap(([field, value]) =>
    value === undefined || own.has(field) ? [] : [{ field, op: 'eq', value } as Condition],
  );
  return added.length ? ([...(filter ?? []), ...added] as Conditions) : filter;
}

const NAME_FIELDS = ['name', 'full_name', 'display_name', 'title', 'label'];
const LABEL_FIELDS = [...NAME_FIELDS, 'email', 'slug', 'code', 'number'];
const SYSTEM_FIELDS = /^(id|tenant_id|created_.*|updated_.*)$/;
const ID_VALUE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * What a record is called where only one text fits (a picker's option): its
 * name (a person's `first_name` and `last_name`), after its `code` if it has
 * one (`401 · Suppliers`: who works by codes looks for the code), else its
 * code or number
 * (`order_number`), else its first own value that is not another record's id,
 * else the start of its id.
 */
export function recordLabel(record: Record<string, unknown>): string {
  const person = [record.first_name, record.last_name].filter((v) => typeof v === 'string' && v);
  if (person.length > 0 && !record.name && !record.full_name && !record.display_name) {
    return person.join(' ');
  }
  const own = Object.keys(record).filter((k) => !SYSTEM_FIELDS.test(k));
  const key = [...LABEL_FIELDS, ...own.filter((k) => k.endsWith('_number')), ...own].find(
    (k) =>
      Object.hasOwn(record, k) &&
      ['string', 'number'].includes(typeof record[k]) &&
      record[k] !== '' &&
      !ID_VALUE.test(String(record[k])),
  );
  if (!key) return String(record.id ?? '—').slice(0, 8);
  const { code } = record;
  const coded =
    NAME_FIELDS.includes(key) &&
    (typeof code === 'number' || (typeof code === 'string' && code !== '' && !ID_VALUE.test(code)));
  const label = String(record[key]);
  return coded && String(code) !== label ? `${code} · ${label}` : label;
}
