/**
 * How Studio's `view/2` renderer reaches the engine (ADR 0042 slice 2). A view
 * names collections and actions; this module turns a name into the engine's
 * data API or action route, always as the signed-in user, so the engine's
 * rules decide every call. Plain TypeScript: the Svelte components only draw.
 */
import {
  actionPath,
  type Button,
  type Change,
  type Condition,
  type Conditions,
  declaredChoices,
  type Field,
  isEditable,
  recordLabel,
  relatedOf,
  type SchemaField,
  toFilter,
  toSort,
  viewFields,
  type ViewScope,
  valueType,
} from '@zveltio/sdk/view';
import type { FormField } from '@zveltio/sdk/studio';
import { api, dataApi, formatSettings, i18n, instantOf, localToday, m } from './host.js';
import { toWallClock } from '../dates.js';
import { fromInput, inputKind } from '../fields.js';
import { choiceLabel, fieldDescription, fieldLabel } from './labels.js';
import type { CollectionField } from './labels.js';

export interface ReadableCollection {
  name: string;
  display_name?: string | null;
  singular_name?: string | null;
  /** ADR 0073: labels per locale, as the engine returns them. */
  translations?: Record<string, Record<string, unknown>>;
  fields: SchemaField[];
  /** Fields the caller may fill in and no one is shown (`secret`, `password`): a form's alone. */
  write_only_fields?: SchemaField[];
}

/**
 * The collections the caller may read, with the fields it may read
 * (`GET /api/data`): the same answer the data API gives a list, so a
 * generated view never shows a column the caller cannot see. Not cached: a
 * sign-out, a role change or a schema change must not leave an old answer.
 */
export async function readableCollections(): Promise<Map<string, ReadableCollection>> {
  const r = await api.get<{ collections: ReadableCollection[] }>('/api/data');
  return new Map(r.collections.map((c) => [c.name, c]));
}

export async function schemaOf(collection: string): Promise<SchemaField[]> {
  return (await readableCollections()).get(collection)?.fields ?? [];
}

/** The fields a form of the collection may ask for: also those no one is shown. */
export async function formSchemaOf(collection: string): Promise<SchemaField[]> {
  const c = (await readableCollections()).get(collection);
  return c ? [...c.fields, ...(c.write_only_fields ?? [])] : [];
}

/** A field whose stored value no answer carries, so a form cannot say whether there is one. */
export const isWriteOnly = (type: unknown) => type === 'secret' || type === 'password';

export interface RunnableAction {
  extension: string;
  name: string;
  input: { properties?: Record<string, Record<string, unknown>>; required?: string[] };
}

/** The actions the caller may run (`GET /api/actions`, ADR 0029). Not cached, as above. */
export async function runnableActions(): Promise<RunnableAction[]> {
  return (await api.get<{ actions: RunnableAction[] }>('/api/actions')).actions;
}

/** `pay` of `billing`, or `mail.send`: the entry `GET /api/actions` lists for it. */
export function findAction(
  list: readonly RunnableAction[],
  extension: string,
  action: string,
): RunnableAction | undefined {
  const dot = action.indexOf('.');
  const [ext, name] = dot < 0 ? [extension, action] : [action.slice(0, dot), action.slice(dot + 1)];
  return list.find((a) => a.extension === ext && a.name === name);
}

/** `$files`: the stored files the caller hands the action's job (ADR 0032). */
export type FileHandoff = { read?: string[]; write?: { name: string; maxBytes?: number } };

export async function runAction(
  extension: string,
  action: string,
  input: Record<string, unknown>,
  files?: FileHandoff,
): Promise<unknown> {
  const res = await api.post<{ result: unknown }>(
    actionPath(extension, action),
    files ? { ...input, $files: files } : input,
  );
  return res?.result ?? null;
}

/** Opens a stored file through a signed URL, as the user (`/api/storage/:id`). */
export async function openFile(id: string): Promise<void> {
  const { url } = await api.get<{ url: string }>(
    `/api/storage/${encodeURIComponent(id)}/signed-url`,
  );
  window.open(url, '_blank', 'noopener');
}

/** The two instants every record carries; no collection's schema lists them. */
const RECORD_INSTANTS = new Set(['created_at', 'updated_at']);

/** What a view shows for a field of a row: its value, or its `fallback` field's while it is empty. */
export function shownValue(
  row: Record<string, unknown>,
  name: string,
  hint: { fallback?: string } | null,
  types: ReadonlyMap<string, { type?: unknown; options?: unknown }>,
): { value: unknown; type: string | undefined; field: { translations?: unknown } | undefined } {
  const empty = (v: unknown) => v === null || v === undefined || v === '';
  const use = hint?.fallback && empty(row[name]) ? hint.fallback : name;
  const known = types.get(use);
  const t =
    typeof known?.type === 'string'
      ? valueType({ type: known.type, options: known.options })
      : RECORD_INSTANTS.has(use)
        ? 'datetime'
        : undefined;
  return {
    value: row[use],
    type: t,
    field: known as { translations?: unknown } | undefined,
  };
}

export interface ListQuery {
  page: number;
  limit: number;
  search?: string;
  filter: Record<string, Record<string, unknown>>;
  sort?: string;
}

/** The data API query of a list: `null` while a reference has no value yet. */
export function listParams(
  view: { filter?: Parameters<typeof toFilter>[0]; sort?: Parameters<typeof toSort>[0] },
  scope: ViewScope,
  q: { page: number; limit: number; search?: string },
): Record<string, string | number> | null {
  const filter = toFilter(view.filter, scope);
  if (!filter) return null;
  const out: Record<string, string | number> = { page: q.page, limit: q.limit };
  if (Object.keys(filter).length) out.filter = JSON.stringify(filter);
  const sort = toSort(view.sort);
  if (sort) Object.assign(out, sort);
  if (q.search?.trim()) out.search = q.search.trim();
  return out;
}

export const listRecords = (collection: string, params: Record<string, string | number>) =>
  dataApi.list(collection, params);

/** The input a field type is drawn as, where it is not the kit's own (`inputKind`). */
const INPUT_TYPES: Record<string, string> = {
  password: 'password',
  secret: 'password',
  richtext: 'textarea',
  select: 'select',
  enum: 'select',
  tags: 'text',
  location: 'text',
  color: 'text',
};
const inputType = (type: string) => {
  const kind = INPUT_TYPES[type] ?? inputKind(type);
  return ['json', 'vector', 'file', 'links'].includes(kind) ? 'textarea' : kind;
};

/**
 * A collection field as `SchemaForm` draws it. A `richtext` value is edited as
 * text and never rendered as HTML here (ADR 0042 decision 10).
 */
export function toFormField(f: SchemaField, label?: string, pick?: string | null): FormField {
  const type = inputType(f.type);
  const choices = choicesOf(f);
  const help = fieldDescription(f as CollectionField, i18n.locale);
  return {
    name: f.name,
    // The engine's type, for `formPayload`: a `json` field is edited as text.
    fieldType: f.type,
    type: type === 'select' && !choices.length ? 'text' : type,
    label: label ?? fieldLabel(f as CollectionField, i18n.locale),
    required: f.required === true,
    // The field's own explanation, drawn under its input.
    ...(help ? { help } : {}),
    // Drawn as a picker of this collection's records (`ViewPicker`), not by `SchemaForm`.
    ...(pick ? { pick } : {}),
    ...(type === 'select' && choices.length ? { options: choices } : {}),
  };
}

/**
 * What a new record's form starts from: the collection's own default values, so
 * the form shows what a save that leaves them alone stores. A JSON default is
 * left to the engine.
 */
export function startingValues(fields: readonly SchemaField[]): Record<string, unknown> {
  return Object.fromEntries(
    fields
      .filter(
        (f) => isEditable(f) && ['boolean', 'number', 'string'].includes(typeof f.defaultValue),
      )
      .map((f) => [f.name, f.defaultValue]),
  );
}

/** A select or enum field's declared choices, in order; none for any other field. */
export function choicesOf(
  f: SchemaField | undefined,
  locale: string = i18n.locale,
): { value: string; label: string }[] {
  return declaredChoices(f).map((c) => {
    const { value, label } =
      typeof c === 'object' && c !== null
        ? (c as { value: unknown; label?: unknown })
        : { value: c, label: undefined };
    // ADR 0073: the UI locale's label, else the choice's own, else its value.
    return { value: String(value), label: choiceLabel(f, value, locale, String(label ?? value)) };
  });
}

/** A string input that takes this many characters is prose, written on several lines. */
const LONG_TEXT = 1000;

/** An action's input JSON Schema as the fields of a form. */
export function actionInputFields(input: RunnableAction['input'] | undefined): SchemaField[] {
  const required = new Set(input?.required ?? []);
  return Object.entries(input?.properties ?? {})
    .filter(([, p]) => !isLines(p) && !isComposite(p))
    .map(([name, p]) => {
      const t = Array.isArray(p.type) ? p.type.find((x) => x !== 'null') : p.type;
      return {
        name,
        type: Array.isArray(p.enum)
          ? 'select'
          : t === 'boolean'
            ? 'boolean'
            : t === 'number' || t === 'integer'
              ? 'number'
              : p.format === 'date' || p.format === 'time'
                ? p.format
                : p.format === 'date-time'
                  ? 'datetime'
                  : !p.format && Number(p.maxLength) >= LONG_TEXT
                    ? 'textarea'
                    : 'text',
        required: required.has(name),
        ...(Array.isArray(p.enum) ? { options: { choices: p.enum } } : {}),
        ...(typeof p.title === 'string' ? { label: p.title } : {}),
      };
    });
}

/**
 * An action's inputs, their choices named as the collections name them: an
 * input schema holds only the stored values ("part_time"), while the field the
 * action writes has a label for each (ADR 0073). The field is found by name and
 * choices: one that offers just these, else one that offers them among others.
 * An input no readable field matches keeps its values.
 */
export async function withChoiceLabels(inputs: SchemaField[]): Promise<SchemaField[]> {
  const values = (f: SchemaField) =>
    declaredChoices(f).map((c) =>
      String(typeof c === 'object' && c !== null ? (c as { value: unknown }).value : c),
    );
  if (!inputs.some((f) => values(f).length)) return inputs;
  const known = [...(await readableCollections()).values()]
    .flatMap((c) => c.fields)
    .filter((f) => f.translations);
  return inputs.map((input) => {
    const asked = values(input);
    if (!asked.length) return input;
    const fits = known
      .filter((f) => f.name === input.name)
      .map((f) => ({ f, offered: values(f) }))
      .filter(({ offered }) => asked.every((v) => offered.includes(v)))
      .sort((a, b) => a.offered.length - b.offered.length)[0];
    return fits ? { ...input, translations: fits.f.translations } : input;
  });
}

/**
 * What an action's input is called on screen: its schema's `title`, a message
 * key or text as a view's own `label` is, else its name in words.
 */
export function actionInputLabel(
  f: { name: string; label?: unknown },
  t: (s?: string) => string,
): string {
  return (
    (typeof f.label === 'string' && t(f.label)) || fieldLabel({ name: f.name } as CollectionField)
  );
}

type InputSchema = RunnableAction['input'];
const typeOf = (p: Record<string, unknown>) =>
  Array.isArray(p.type) ? p.type.find((x) => x !== 'null') : p.type;
/** An input property that is a list of objects: drawn as a table of lines. */
const isLines = (p: Record<string, unknown>) => {
  const item = (p.items ?? {}) as Record<string, unknown>;
  return typeOf(p) === 'array' && (typeOf(item) === 'object' || (!item.type && !!item.properties));
};
/** An object, or a list of anything but objects: no input draws it. */
const isComposite = (p: Record<string, unknown>) => typeOf(p) === 'object' || typeOf(p) === 'array';

/** A table of lines: an action input property that is a list of objects. */
export interface InputLines {
  name: string;
  label?: string;
  /** The fewest lines the action takes (`minItems`). */
  min: number;
  /** One per scalar property of a line; an object or list in a line is not drawn. */
  columns: SchemaField[];
  /** Columns that take whole numbers (`integer`). */
  integers: string[];
}

/** The lines of an action's input (ADR 0042 slice 4: a form's line items). */
export function actionInputLines(input: InputSchema | undefined): InputLines[] {
  return Object.entries(input?.properties ?? {})
    .filter(([, p]) => isLines(p))
    .map(([name, p]) => ({
      name,
      ...(typeof p.title === 'string' ? { label: p.title } : {}),
      min: typeof p.minItems === 'number' ? p.minItems : 0,
      columns: actionInputFields(p.items as InputSchema),
      integers: Object.entries((p.items as InputSchema).properties ?? {})
        .filter(([, c]) => typeOf(c) === 'integer')
        .map(([n]) => n),
    }));
}

/** Required input properties no form input draws: an object, a list of scalars. */
export function actionInputUndrawn(input: InputSchema | undefined): string[] {
  const required = new Set(input?.required ?? []);
  return Object.entries(input?.properties ?? {})
    .filter(([n, p]) => required.has(n) && !isLines(p) && isComposite(p))
    .map(([n]) => n);
}

/** A collection form's `lines`: records of another collection pointing at the form's record. */
export interface LinesSpec {
  collection: string;
  fk: string;
  fields?: readonly Field[];
  order?: string;
}

/** A column of lines as `ViewLines` draws it, from a field of the lines' collection. */
const LINE_TYPES: Record<string, string> = {
  boolean: 'boolean',
  number: 'number',
  integer: 'number',
  decimal: 'number',
  float: 'number',
  smallint: 'number',
  real: 'number',
  date: 'date',
  datetime: 'datetime',
  time: 'time',
  select: 'select',
  enum: 'select',
};

/**
 * The table a collection form's `lines` draws: one column per editable field
 * the view names (else the generated form's fields), never `fk` or `order`,
 * which the form sets. A relation column is a picker of its records.
 */
export function collectionLines(
  spec: LinesSpec,
  schema: readonly SchemaField[],
  label: (f: SchemaField, hint: Exclude<Field, string> | null) => string,
): InputLines {
  const byName = new Map(schema.map((f) => [f.name, f]));
  const columns = fieldHints(viewFields(spec.fields as Field[] | undefined, schema, 'form'))
    .filter(({ name }) => name !== spec.fk && name !== spec.order)
    .filter(
      ({ name, hint }) => byName.has(name) && isEditable(byName.get(name)!) && !hint?.readOnly,
    )
    .map(({ name, hint }) => {
      const f = byName.get(name)!;
      const pick = relatedOf(f);
      const choices = declaredChoices(f);
      const type = LINE_TYPES[f.type] === 'select' && !choices.length ? 'text' : LINE_TYPES[f.type];
      return {
        name,
        type: pick ? 'text' : (type ?? 'text'),
        label: label(f, hint),
        required: f.required === true,
        ...(type === 'select' ? { options: { choices }, translations: f.translations } : {}),
        ...(pick ? { pick } : {}),
      } as SchemaField;
    });
  return {
    name: spec.collection,
    min: 0,
    columns,
    integers: columns.filter((c) => byName.get(c.name)?.type === 'integer').map((c) => c.name),
  };
}

/** A line as read or drawn: a read one carries its `id`. */
export type LineRow = Record<string, unknown> & { id?: string };

/**
 * What saving a form's lines writes, after its record saved as `parent`: new
 * lines created pointing at it (after the last `order`), changed ones patched
 * (an emptied cell cleared), removed ones deleted. A new line with nothing
 * filled in is not a line.
 */
export function lineWrites(
  spec: LinesSpec,
  parent: string,
  loaded: readonly LineRow[],
  rows: readonly LineRow[],
  columns: readonly string[],
): {
  create: Record<string, unknown>[];
  update: ({ id: string } & Record<string, unknown>)[];
  remove: string[];
} {
  const kept = new Set(rows.filter((r) => r.id).map((r) => r.id));
  const before = new Map(loaded.filter((r) => r.id).map((r) => [r.id as string, r]));
  const orders = loaded.map((r) => Number(r[spec.order ?? ''])).filter(Number.isFinite);
  let next = orders.length ? Math.max(...orders) + 1 : 0;
  const create: Record<string, unknown>[] = [];
  const update: ({ id: string } & Record<string, unknown>)[] = [];
  for (const r of rows) {
    if (!r.id || !before.has(r.id)) {
      const body = Object.fromEntries(
        columns.filter((c) => r[c] !== undefined).map((c) => [c, r[c]]),
      );
      if (!Object.keys(body).length) continue;
      create.push({ ...body, [spec.fk]: parent, ...(spec.order ? { [spec.order]: next++ } : {}) });
      continue;
    }
    const was = before.get(r.id)!;
    const patch: Record<string, unknown> = {};
    for (const c of columns) {
      const now = r[c] === undefined ? null : r[c];
      if (JSON.stringify(now) !== JSON.stringify(was[c] ?? null)) patch[c] = now;
    }
    if (Object.keys(patch).length) update.push({ id: r.id, ...patch });
  }
  return { create, update, remove: [...before.keys()].filter((id) => !kept.has(id)) };
}

/** The lines of a record, in `order`, at most the data API's largest page. */
export async function readLines(spec: LinesSpec, parent: string): Promise<LineRow[]> {
  const res = await dataApi.list(spec.collection, {
    limit: WHOLE,
    filter: JSON.stringify({ [spec.fk]: { eq: parent } }),
    ...(spec.order ? { sort: spec.order, order: 'asc' } : {}),
  } as never);
  return res.records as LineRow[];
}

/**
 * Form values as the engine takes them: numbers as numbers. An empty input says
 * nothing on create (the default applies) and clears the field on edit.
 */
export function formPayload(
  values: Record<string, unknown>,
  fields: readonly FormField[],
  edit = false,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const v = values[f.name];
    if (v === undefined) continue;
    if (v === '') {
      // Typed and taken back: what is stored was never here to be cleared.
      if (edit && !isWriteOnly(f.fieldType)) out[f.name] = null;
      continue;
    }
    if (typeof v !== 'string') {
      out[f.name] = v;
      continue;
    }
    const type = String(f.fieldType ?? '');
    if (type === 'tags') {
      out[f.name] = fromInput('tags', v, f.name);
    } else if (type === 'location' || type === 'vector') {
      try {
        out[f.name] = fromInput(type, v, f.name);
      } catch {
        const why = type === 'vector' ? 'val.invalidVector' : 'val.invalidLocation';
        throw new Error(`${f.label ?? f.name}: ${m[why]()}`);
      }
    } else if (inputKind(type) === 'json' || inputKind(type) === 'links') {
      // `SchemaForm` shows such a value as JSON text (`textValue`); edited, it is
      // text again and goes back as the value it spells. Bad JSON fails the save.
      try {
        out[f.name] = JSON.parse(v);
      } catch {
        throw new Error(`${f.label ?? f.name}: not valid JSON`);
      }
    } else {
      out[f.name] = f.type === 'number' ? Number(v) : v;
    }
  }
  return out;
}

/**
 * A new record's body. A default the user left as it was is not sent: the engine
 * fills it in, and a field a rule lets nobody set (a status that starts at its
 * first value) refuses even that value. A default the user emptied is sent as empty.
 */
export function newRecordPayload(
  values: Record<string, unknown>,
  fields: readonly FormField[],
  schema: readonly SchemaField[],
): Record<string, unknown> {
  const body = formPayload(values, fields);
  for (const [name, value] of Object.entries(startingValues(schema))) {
    if (values[name] === '') body[name] = null;
    else if (body[name] === value) delete body[name];
  }
  return body;
}

/** The view fields as `{ name, hint }`: a field object adds only presentation. */
export function fieldHints(
  fields: readonly Field[],
): { name: string; hint: Exclude<Field, string> | null }[] {
  return fields.map((f) =>
    typeof f === 'string' ? { name: f, hint: null } : { name: f.field, hint: f },
  );
}

type Hint = Exclude<Field, string>;
/** A `richtext` field's `remote`: whose remote images are shown without asking. */
export type RemoteHint = NonNullable<Hint['remote']>;
/** A text field's `suggest`. */
export type SuggestHint = NonNullable<Hint['suggest']>;

/** What the components of one drawn view share: set up by `ViewPage.svelte`. */
export interface ViewHost {
  /** The extension whose view this is: its actions are run under its name. */
  ext: string;
  /** `$param`, `$user`, and `$selected` (pane id → selected record id), reactive. */
  scope: Required<Pick<ViewScope, 'params' | 'selected'>> & Pick<ViewScope, 'user'>;
  /** A message key of the extension, or literal text. */
  t: (s?: string) => string;
  /**
   * Runs a button: an action, a navigation (a form handles `save` itself).
   * `before` runs once the prompt and confirm went through, just before the
   * action (a form saves there), and gives the scope it runs on, or `null`.
   */
  press: (
    b: Button,
    scope: ViewScope,
    before?: (s: ViewScope) => Promise<ViewScope | null>,
  ) => Promise<void>;
  /**
   * Runs an action with this input and acts on its result; `files` goes as the
   * request's `$files`. `quiet`: no success message and the result is not
   * acted on (`onOpen`).
   */
  run: (
    action: string,
    input: Record<string, unknown>,
    opts?: { files?: FileHandoff; quiet?: boolean },
  ) => Promise<boolean>;
  /**
   * Keeps the page reading its records again, every few seconds, until the
   * returned release is called: a button's `busyWhen` holds while the work it
   * started is under way.
   */
  hold: () => () => void;
  /** Deletes a record through the data API, after a confirm. */
  remove: (collection: string, id: string) => Promise<void>;
  /** Whether the caller may run an action (`GET /api/actions`); a hint, the engine decides. */
  canRun: (action: string) => boolean;
  /** Whether the caller may read a collection (`GET /api/data`); a hint, the engine decides. */
  canRead: (collection: string) => boolean;
  /**
   * Writes a change a view made (a board or timeline `move`, a matrix `edit`):
   * `patch` through the data API (a record with no `id` is created), or the
   * action with `$record` as the record after the change. Reads again after;
   * `true` when the write went through.
   */
  change: (
    change: Change,
    collection: string,
    record: Record<string, unknown>,
    patch: Record<string, unknown>,
  ) => Promise<boolean>;
  /**
   * Several such writes as one: `patch` is one bulk update of the data API
   * (one transaction, at most 500 records); an action runs once per record and
   * stops at the first refusal. `true` when every write went through.
   */
  changeMany: (
    change: Change,
    collection: string,
    writes: { record: Record<string, unknown>; patch: Record<string, unknown> }[],
  ) => Promise<boolean>;
  /** Bumped after an action ran: lists and records read again. */
  version: number;
}

/**
 * The page a board, timeline, tree, matrix or map reads: the data API's
 * largest. More than that shows a note and "Load more" (`readRows`).
 */
export const WHOLE = 500;

const isDay = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

/**
 * A date or timestamp as its day, `YYYY-MM-DD`, in the tenant's zone; `null`
 * when it is neither. A `date` field is its own day in every zone, though the
 * API may answer it as midnight UTC.
 */
export function dayKey(value: unknown, type?: string): string | null {
  if (isDay(value)) return value;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return type === 'date' ? d.toISOString().slice(0, 10) : localToday(d);
}

/** The calendar day a `dayDate` stands for. */
export function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** A `YYYY-MM-DD` day as a `Date` to count and name days with; it is no instant of the tenant's. */
export const dayDate = (key: string) => new Date(`${key}T00:00:00`);

/**
 * A day's midnight in the tenant's zone as a filter value, with its UTC offset
 * (`2026-12-01T00:00:00+02:00`). Postgres reads a bare day against a timestamp
 * column in the session's zone (UTC), not the tenant's; with the offset a
 * timestamp column gets the tenant's midnight and a date column the same day.
 */
export function midnightOf(day: string): string {
  const wall = `${day}T00:00:00`;
  const off = Math.round((Date.parse(`${wall}Z`) - Date.parse(instantOf(wall) ?? '')) / 60_000);
  const p = (n: number) => String(n).padStart(2, '0');
  const a = Math.abs(off);
  return `${wall}${off < 0 ? '-' : '+'}${p(Math.floor(a / 60))}:${p(a % 60)}`;
}

/**
 * A date or timestamp moved by whole days, in its own form: a date stays a
 * date, a timestamp keeps its time of day on the tenant's clock.
 */
export function shiftDays(value: unknown, days: number, type?: string): unknown {
  if (value === null || value === undefined) return value;
  const day = type === 'date' ? dayKey(value, type) : value;
  if (isDay(day)) {
    const d = dayDate(day);
    d.setDate(d.getDate() + days);
    return localDay(d);
  }
  const wall = toWallClock(value, formatSettings().timezone);
  if (!wall) return value;
  const ms = new Date(value as string).toISOString().slice(19, 23);
  return instantOf(`${shiftDays(wall.slice(0, 10), days)}${wall.slice(10)}${ms}`) ?? value;
}

/** Whole days from `a` to `b`, both `YYYY-MM-DD`. */
export const daysBetween = (a: string, b: string) =>
  Math.round((dayDate(b).getTime() - dayDate(a).getTime()) / 86_400_000);

/** The days a timeline shows around `anchor`: a day, a week from Monday, or a month. */
export function period(anchor: string, scale: 'day' | 'week' | 'month' | 'gantt'): string[] {
  const d = dayDate(anchor);
  let n = 1;
  if (scale === 'week') {
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    n = 7;
  } else if (scale === 'month' || scale === 'gantt') {
    d.setDate(1);
    n = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  }
  return Array.from({ length: n }, (_, i) => {
    const x = new Date(d);
    x.setDate(d.getDate() + i);
    return localDay(x);
  });
}

/** Whether `id` is `under` or one of its descendants: a tree must not take a node into itself. */
export function isWithin(
  id: string,
  under: string,
  parentOf: ReadonlyMap<string, string | null>,
): boolean {
  const seen = new Set<string>();
  for (let at: string | null | undefined = under; at != null; at = parentOf.get(at)) {
    if (at === id) return true;
    if (seen.has(at)) return false; // a cycle already in the data: stop
    seen.add(at);
  }
  return false;
}

/**
 * Where `navigate: <view id>` goes: the extension's page whose view file has
 * that `id`, its `:name` segments filled from the parameters and the rest as
 * the query (`$param` reads both). `null` when no page shows that view.
 */
export function viewHref(
  pages: readonly { path: string; schema?: unknown }[],
  viewId: string,
  params: Record<string, unknown>,
): string | null {
  const page = pages.find(
    (p) =>
      typeof p.schema === 'object' &&
      p.schema !== null &&
      (p.schema as { id?: unknown }).id === viewId,
  );
  if (!page) return null;
  const rest = new URLSearchParams();
  const used = new Set<string>();
  const path = page.path
    .replace(/^\/admin(?=\/|$)/, '')
    .replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_, k: string) => {
      used.add(k);
      return encodeURIComponent(String(params[k] ?? ''));
    });
  for (const [k, v] of Object.entries(params)) {
    if (!used.has(k) && v !== undefined && v !== null) rest.set(k, String(v));
  }
  const qs = rest.toString();
  return qs ? `${path}?${qs}` : path;
}

/** "3 hours ago" for a timestamp; the value itself when it is not one. */
export function elapsed(value: unknown, now = Date.now(), locale?: string): string {
  const t =
    typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(t)) return String(value);
  const s = Math.round((t - now) / 1000);
  const fmt = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  for (const [unit, size] of [
    ['year', 31_536_000],
    ['month', 2_592_000],
    ['day', 86_400],
    ['hour', 3600],
    ['minute', 60],
  ] as const) {
    if (Math.abs(s) >= size) return fmt.format(Math.round(s / size), unit);
  }
  return fmt.format(s, 'second');
}

/**
 * The data API queries of a timeline's period `[from, until)`, the view's own
 * conditions kept (a field and operator the view sets stay the view's). With
 * an `end`: what overlaps the period, and, asked apart, what starts in it with an
 * empty `end` (a point at its start).
 */
export function periodQueries(
  own: Conditions,
  start: string,
  end: string | undefined,
  from: string,
  until: string,
): Conditions[] {
  const keep = (add: Condition[]): Conditions => [
    ...own,
    ...add.filter((c) => !own.some((o) => 'field' in o && o.field === c.field && o.op === c.op)),
  ];
  const before: Condition = { field: start, op: 'lt', value: until };
  const after: Condition = { field: start, op: 'gte', value: from };
  if (!end) return [keep([before, after])];
  return [
    keep([before, { field: end, op: 'gte', value: from }]),
    keep([before, after, { field: end, op: 'null' }]),
  ];
}

/**
 * Whether `id` is `under` or one of its ancestors, reading each parent with
 * `parentOf` (a record's raw parent id; `undefined` when it cannot be read).
 *
 * `isWithin` walks the loaded rows only, which is the whole tree until a tree
 * has more records than one read returns: then a target's ancestor may be a
 * record not loaded, the walk stops there, and a node could be moved under its
 * own descendant. This one asks for what is not loaded. A record the caller
 * cannot read ends the walk, as it ends the tree the caller sees.
 */
export async function reachesUp(
  id: string,
  under: string,
  parentOf: (at: string) => Promise<string | null | undefined>,
): Promise<boolean> {
  const seen = new Set<string>();
  for (let at: string | null | undefined = under; at != null; at = await parentOf(at)) {
    if (at === id) return true;
    if (seen.has(at)) return false; // a cycle already in the data: stop
    seen.add(at);
  }
  return false;
}

/**
 * Each record's parent in a tree: the `parent` value when that record is
 * among the rows, else none (a root). A cycle in the data (A under B under A)
 * has no root and would not be drawn: its first record becomes one, so every
 * record is drawn exactly once and the drawing ends.
 */
export function treeParents(
  rows: readonly { id: string; [k: string]: unknown }[],
  parent: string,
): Map<string, string | null> {
  const ids = new Set(rows.map((r) => r.id));
  const out = new Map(
    rows.map((r) => {
      const p = r[parent];
      return [r.id, p != null && ids.has(String(p)) ? String(p) : null] as const;
    }),
  );
  for (;;) {
    const kids = new Map<string | null, string[]>();
    for (const [id, p] of out) kids.set(p, [...(kids.get(p) ?? []), id]);
    const reached = new Set<string>();
    const todo = [...(kids.get(null) ?? [])];
    while (todo.length) {
      const id = todo.pop() as string;
      if (reached.has(id)) continue;
      reached.add(id);
      todo.push(...(kids.get(id) ?? []));
    }
    const lost = rows.find((r) => !reached.has(r.id));
    if (!lost) return out;
    out.set(lost.id, null);
  }
}

/**
 * The `order` writes that move sibling `i` to `j` (a neighbour): the two swap
 * values when both are set and differ; otherwise every sibling is renumbered
 * 0..n-1 in the new order, so no value collides with another sibling's.
 */
export function reorder<R extends Record<string, unknown>>(
  sibs: readonly R[],
  i: number,
  j: number,
  order: string,
): { renumber: boolean; writes: { record: R; patch: Record<string, unknown> }[] } {
  const set = (v: unknown) => v !== null && v !== undefined && v !== '';
  const [a, b] = [sibs[i][order], sibs[j][order]];
  if (set(a) && set(b) && a !== b) {
    return {
      renumber: false,
      writes: [
        { record: sibs[i], patch: { [order]: b } },
        { record: sibs[j], patch: { [order]: a } },
      ],
    };
  }
  const next = [...sibs];
  [next[i], next[j]] = [next[j], next[i]];
  return { renumber: true, writes: next.map((record, k) => ({ record, patch: { [order]: k } })) };
}

export { relatedOf };

/**
 * The labels of records of `collection` by id, read through the data API as
 * the user, 100 ids a query (a short URL). An id the caller may not read, or
 * that is gone, has no label.
 */
export async function recordLabels(
  collection: string,
  ids: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const res = await listRecords(collection, {
      page: 1,
      limit: chunk.length,
      filter: JSON.stringify({ id: { in: chunk } }),
    });
    for (const r of res.records) out.set(String(r.id), recordLabel(r));
  }
  return out;
}

/** The collection a field's records come from: one (`m2o`, `reference`) or several (`m2m`). */
export function linksTo(f: object | undefined): string | null {
  const field = f as SchemaField | undefined;
  if (field?.type !== 'm2m') return relatedOf(field);
  const target = (field.options as { related_collection?: unknown } | null | undefined)
    ?.related_collection;
  return typeof target === 'string' ? target : null;
}

/** The labels asked for since the last tick, per collection. */
const asked = new Map<string, { ids: Set<string>; labels: Promise<Map<string, string>> }>();

/**
 * The label of one linked record, `undefined` when the caller may not read it.
 * The cells of a list ask in the same tick, so they are read in one query per
 * collection. Nothing is kept after that: a renamed record shows its new name
 * the next time it is drawn.
 */
export async function linkedLabel(collection: string, id: string): Promise<string | undefined> {
  let batch = asked.get(collection);
  if (!batch) {
    const ids = new Set<string>();
    const labels = new Promise<void>((r) => setTimeout(r)).then(() => {
      asked.delete(collection);
      return recordLabels(collection, [...ids]);
    });
    batch = { ids, labels };
    asked.set(collection, batch);
  }
  batch.ids.add(id);
  return (await batch.labels).get(id);
}
