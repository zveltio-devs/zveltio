/**
 * Reading an extension's `view/2` page, for any front end: what `@zveltio/react`
 * and `@zveltio/vue` share, so that they only draw.
 *
 * `loadView` reads what a view shows (plain async TypeScript, so a server
 * renders the same HTML a browser does). `ViewPage` is a page open in a
 * browser: it reads again after a selection or an action, and answers the
 * renderer's `ViewHost`. Every call goes to the engine as the client's caller
 * (the data API, `POST /ext/<extension>/actions/<name>`); nothing an extension
 * wrote runs here and no URL comes from the view.
 *
 * Kinds read: list, detail, form, stat, chart, report, split, tabs. Any other
 * goes through `fallbackFor` (its own `fallback`, else its collection's list),
 * as ADR 0042 decision 6 asks of a front end that does not know it. Not drawn
 * yet: a collection form's `lines`, `recalc` and `autosave`.
 */
import type { ZveltioClient } from '../client.js';
import { uploadFile } from '../core.js';
import {
  actionPath,
  type Button,
  type ChartData,
  type ChartView,
  chartData,
  chartQuery,
  type DetailView,
  type Fields,
  type Filter,
  type FormView,
  fallbackFor,
  type FacetValue,
  facetOptions,
  fieldChoices,
  fieldLabel,
  fieldName,
  isViewDocument,
  type ListView,
  matches,
  readActionResult,
  readReport,
  type ReportAnswer,
  type ReportField,
  type ReportView,
  reportNumber,
  relatedOf,
  recordLabel,
  resolveFiles,
  promptAnswers,
  promptStart,
  resolveInput,
  resolveValue,
  type SchemaField,
  type StatView,
  toFilter,
  toSort,
  type View,
  type ViewScope,
  type ViewValidation,
  validateView,
  valueType,
  viewFields,
  withFacets,
} from './index.js';

export type Row = Record<string, unknown>;

/** The kinds a front end built on this reader draws itself. */
export const DRAWN: ReadonlySet<string> = new Set([
  'list',
  'detail',
  'form',
  'stat',
  'chart',
  'report',
  'split',
  'tabs',
]);

export interface ExtensionPage {
  extension: string;
  path: string;
  label?: string;
  /** The page's view, checked against the specification; an invalid one is reported, not drawn. */
  view: ViewValidation;
}

interface ExtensionsAnswer {
  extensions?: string[];
  meta?: {
    name: string;
    studio?: {
      pages?: {
        path: string;
        label?: string;
        render?: string;
        surface?: string;
        schema?: unknown;
      }[];
    };
  }[];
}

/** The active extensions' `view/2` pages (`GET /api/extensions`), as Studio lists them. */
export async function extensionPages(client: ZveltioClient): Promise<ExtensionPage[]> {
  const r = await client.get<ExtensionsAnswer>('/api/extensions');
  const active = new Set(r.extensions ?? []);
  const out: ExtensionPage[] = [];
  for (const m of r.meta ?? []) {
    if (!active.has(m.name)) continue;
    for (const p of m.studio?.pages ?? []) {
      if (p.surface === 'app' || !isViewDocument(p.schema)) continue;
      out.push({ extension: m.name, path: p.path, label: p.label, view: validateView(p.schema) });
    }
  }
  return out;
}

export interface Column {
  name: string;
  label: string;
  type?: string;
  /** The choices of a field that has some, by the words the reader sees. */
  options?: Choice[];
  /** The field holds a list of them. */
  multiple?: boolean;
}

/** What a view shows, read; the tree follows the view's. `from`: the kind it stands in for. */
export type Loaded = { from?: string } & (
  | {
      kind: 'list';
      view: ListView;
      columns: Column[];
      rows: Row[];
      total?: number;
      /** The quick filters of `facets`, with the value picked in each. */
      facets: Facet[];
    }
  | {
      kind: 'detail';
      view: DetailView;
      columns: Column[];
      record: Row | null;
      panels: Loaded[];
      /** Why `onOpen` failed: reported, the record still shown. */
      error?: string;
    }
  | {
      kind: 'form';
      view: FormView;
      columns: Column[];
      record: Row | null;
      /** The records a relation (or `pick`) column offers, by column name. */
      picks: Record<string, Choice[]>;
    }
  | { kind: 'stat'; view: StatView; value: unknown }
  | {
      kind: 'chart';
      view: ChartView;
      /** `null` while a reference of its filter has no value. */
      data: ChartData | null;
      /** The `groupBy` field, then one column per value. */
      columns: Column[];
      /** The records a relation's ids stand for, by id. */
      names: Record<string, string>;
      locale?: string;
    }
  | {
      kind: 'report';
      view: ReportView;
      columns: Column[];
      summary: Column[];
      /** The inputs of its `prompt`, with what was asked for and what a `pick` offers. */
      inputs: Column[];
      asked: Row;
      picks: Record<string, Choice[]>;
      /** `null` until every required input has a value. */
      answer: ReportAnswer | null;
      locale?: string;
      /** Why the action failed: reported, the inputs still shown. */
      error?: string;
    }
  | { kind: 'split' | 'tabs'; view: View; children: Loaded[] }
  | { kind: 'notice'; view: View; text: string }
);

/** A record offered by a picker: its id is the value. */
export interface Choice {
  id: string;
  label: string;
}

export interface Facet {
  field: string;
  label: string;
  options: { value: FacetValue; label: string }[];
  /** The value picked; absent is "all". */
  picked?: FacetValue;
}

/** The value each facet of a list has picked (field → value); absent is "all". */
export type Picked = Readonly<Record<string, FacetValue | undefined>>;

/** What a report was asked for, by input name. */
export type Asked = Readonly<Row>;

/**
 * The records of `collection` a picker offers, read as the caller (the first
 * 100; Studio searches). The chosen `current` id stays offered, labelled when
 * the caller can read it and by its id when not. `among` narrows what is offered.
 */
export async function pickChoices(
  client: ZveltioClient,
  collection: string,
  current?: unknown,
  among?: Filter,
  scope: ViewScope = {},
): Promise<Choice[]> {
  const ref = client.collection(collection);
  // `null`: a reference has no value yet, so there is nothing to choose among.
  const filter = among && toFilter(among, scope);
  const read = filter === null ? null : ref.list({ limit: 100, ...(filter ? { filter } : {}) });
  const out = await (read ?? Promise.resolve({ records: [] as Row[] })).then(
    (r) => r.records.map((x: Row) => ({ id: String(x.id), label: recordLabel(x) })),
    () => [] as Choice[],
  );
  if (current == null || current === '' || out.some((c) => c.id === String(current))) return out;
  const id = String(current);
  const found = await ref.get(id).then(
    (x: Row | undefined) => x,
    () => undefined,
  );
  return [{ id, label: found ? recordLabel(found) : id }, ...out];
}

/** What records are called, by id; one the caller may not read is left out. */
async function recordNames(
  client: ZveltioClient,
  collection: string,
  ids: string[],
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (let i = 0; i < ids.length; i += 100) {
    const part = ids.slice(i, i + 100);
    const { records } = await client
      .collection(collection)
      .list({ limit: part.length, filter: { id: { in: part } } })
      .catch(() => ({ records: [] as Row[] }));
    for (const x of records) out[String(x.id)] = recordLabel(x);
  }
  return out;
}

/** The columns of a view: called by the view's own label, else by the field's in `locale`. */
export function columns(fields: Fields, schema: readonly SchemaField[], locale?: string): Column[] {
  return fields.map((f) => {
    const name = fieldName(f);
    const field = schema.find((s) => s.name === name);
    const label = (typeof f === 'object' && f.label) || (field ? fieldLabel(field, locale) : name);
    const options = fieldChoices(field, locale).map((c) => ({
      id: String(c.value),
      label: c.label,
    }));
    if (options.length === 0) return { name, label, type: field && valueType(field) };
    const multiple = (field?.options as { multiple?: unknown } | null)?.multiple === true;
    return { name, label, type: field && valueType(field), options, multiple };
  });
}

/** A report's columns: called by the view's label, else as the collection's field, else by name in words. */
async function reportColumns(
  fields: readonly ReportField[],
  schemaOf: (collection: string) => Promise<SchemaField[]>,
  locale?: string,
): Promise<Column[]> {
  return Promise.all(
    fields.map(async (f) => {
      const schema = f.collection ? await schemaOf(f.collection) : [];
      const [c] = columns([f.field], schema, locale) as [Column];
      const named =
        f.label || (schema.some((s) => s.name === f.field) ? c.label : inWords(f.field));
      return { ...c, label: named };
    }),
  );
}

/** JSON Schema `type` of an action input property, as a field type. */
const INPUT_TYPE: Record<string, string> = {
  number: 'number',
  integer: 'number',
  boolean: 'boolean',
};

/** `as_of` or `asOf` as words. */
function inWords(name: string): string {
  const words = name.replace(/_/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The scalar inputs of an action, as the fields of a form. Each is called by
 * its schema's `title` (a message key or text, as a view's `label` is), else by
 * its name in words.
 */
export async function actionInputs(
  client: ZveltioClient,
  extension: string,
  action: string,
): Promise<SchemaField[]> {
  const { actions } = await client.actions.list();
  const dot = action.indexOf('.');
  const [ext, name] = dot < 0 ? [extension, action] : [action.slice(0, dot), action.slice(dot + 1)];
  const input = actions.find((a) => a.extension === ext && a.name === name)?.input;
  const required = new Set((input?.required as string[] | undefined) ?? []);
  const props = (input?.properties ?? {}) as Record<
    string,
    { type?: string | string[]; format?: string; title?: string }
  >;
  return Object.entries(props).flatMap(([n, p]) => {
    const type = Array.isArray(p.type) ? p.type.find((x) => x !== 'null') : p.type;
    if (type === 'array' || type === 'object') return [];
    return [
      {
        name: n,
        type: p.format === 'date' ? 'date' : (INPUT_TYPE[type ?? ''] ?? 'text'),
        label: p.title || inWords(n),
        required: required.has(n),
      },
    ];
  });
}

/** Field types written as a JSON number. `decimal` and `money` keep their text: a number rounds them. */
export const NUMBERS: ReadonlySet<string | undefined> = new Set([
  'number',
  'integer',
  'smallint',
  'float',
  'real',
]);

/**
 * What a submitted form holds, typed by its columns. A new record leaves empty
 * fields out. An edit (`record`) holds only what changed, and clears an emptied
 * field: a value shown as text, such as a `json` one, is not written back as
 * that text.
 */
export function formValues(
  columns: readonly Column[],
  data: FormData,
  record?: Readonly<Row> | null,
): Row {
  const values: Row = {};
  for (const c of columns) {
    const raw = data.get(c.name);
    const before = record?.[c.name];
    if (c.type === 'boolean') {
      if (!record || (raw !== null) !== (before === true)) values[c.name] = raw !== null;
    } else if (raw === null || raw === '') {
      if (record && shown(before) !== '') values[c.name] = null;
    } else if (record && raw === shown(before)) continue;
    else if (NUMBERS.has(c.type)) values[c.name] = Number(raw);
    else if (c.type === 'json' || (typeof before === 'object' && before !== null)) {
      values[c.name] = parsed(String(raw));
    } else values[c.name] = raw;
  }
  return values;
}

/** Text typed for a structured value: what it says as JSON, else the text, which the engine judges. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Reads what `view` shows, as the client's caller. A reference with no value
 * yet (no row selected in the pane it names) reads nothing; an engine refusal
 * throws `ZveltioApiError`.
 *
 * `opened`: the record each detail's `onOpen` last ran for. Pass the same map
 * to every read of a page so `onOpen` runs once per record, not once per read.
 *
 * `locale`: the reader's language (`ro`, `de-AT`). Fields and choices are called
 * by their translation in it (ADR 0073), else as their author named them.
 *
 * `reports`: what each report was asked for. One runs once every required input
 * has a value.
 */
export async function loadView(
  client: ZveltioClient,
  extension: string,
  view: View,
  scope: ViewScope = {},
  opened: WeakMap<View, unknown> = new WeakMap(),
  facets: ReadonlyMap<View, Picked> = new Map(),
  locale?: string,
  reports: ReadonlyMap<View, Asked> = new Map(),
): Promise<Loaded> {
  let readable: Promise<Map<string, SchemaField[]>> | undefined;
  const schemaOf = async (c: string) => {
    readable ??= client
      .get<{ collections: { name: string; fields: SchemaField[] }[] }>('/api/data')
      .then((r) => new Map(r.collections.map((x) => [x.name, x.fields])));
    return (await readable).get(c) ?? [];
  };
  const run = async (action: string, input: Row) =>
    (await client.post<{ result?: unknown }>(actionPath(extension, action), input))?.result ?? null;

  const load = async (v: View, s: ViewScope): Promise<Loaded> => {
    if (!DRAWN.has(v.type)) {
      const f = fallbackFor(v, DRAWN);
      if (!f) return { kind: 'notice', view: v, text: `"${v.type}" is not drawn here` };
      return { ...(await load(f, s)), from: v.type };
    }
    switch (v.type) {
      case 'split':
        return {
          kind: 'split',
          view: v,
          children: await Promise.all(v.panes.map((p) => load(p, s))),
        };
      case 'tabs':
        return {
          kind: 'tabs',
          view: v,
          children: await Promise.all(v.items.map((p) => load(p, s))),
        };
      case 'list': {
        const schema = await schemaOf(v.collection);
        const cols = columns(viewFields(v.fields, schema, 'list'), schema, locale);
        const picked = facets.get(v) ?? {};
        const facetList: Facet[] = (v.facets ?? []).map((field) => ({
          field,
          label: columns([field], schema, locale)[0]?.label ?? field,
          options: facetOptions(
            schema.find((f) => f.name === field),
            locale,
          ),
          picked: picked[field],
        }));
        const filter = toFilter(withFacets(v.filter, picked), s);
        if (!filter) return { kind: 'list', view: v, columns: cols, rows: [], facets: facetList };
        const r = await client
          .collection(v.collection)
          .list({ limit: v.pageSize ?? 25, filter, ...toSort(v.sort) });
        return {
          kind: 'list',
          view: v,
          columns: cols,
          rows: r.records,
          total: r.pagination?.total,
          facets: facetList,
        };
      }
      case 'detail': {
        const schema = await schemaOf(v.collection);
        const cols = columns(viewFields(v.fields, schema, 'detail'), schema, locale);
        const id = resolveValue(v.record, s);
        const record = id == null ? null : await client.collection(v.collection).get(String(id));
        let error: string | undefined;
        if (record && v.onOpen && opened.get(v) !== record.id) {
          opened.set(v, record.id);
          const input = matches(v.onOpen.when, record, s)
            ? resolveInput(v.onOpen.input, { ...s, record })
            : null;
          if (input)
            await run(v.onOpen.action, input).catch((e: unknown) => {
              error = e instanceof Error ? e.message : String(e);
            });
        }
        const inner = { ...s, record: record ?? undefined };
        const panels = await Promise.all((v.panels ?? []).map((p) => load(p, inner)));
        return { kind: 'detail', view: v, columns: cols, record, panels, error };
      }
      case 'form': {
        if ('action' in v) {
          const schema = await actionInputs(client, extension, v.action);
          const fields =
            v.fields ?? v.sections?.flatMap((x) => x.fields) ?? schema.map((f) => f.name);
          const picks: Record<string, Choice[]> = {};
          for (const [name, c] of Object.entries(v.pick ?? {})) {
            if (fields.some((f) => fieldName(f) === name))
              picks[name] = await pickChoices(client, c, undefined, v.among?.[name], s);
          }
          return { kind: 'form', view: v, columns: columns(fields, schema), record: null, picks };
        }
        const schema = await schemaOf(v.collection);
        const fields = v.fields ?? v.sections?.flatMap((x) => x.fields);
        const cols = columns(viewFields(fields, schema, 'form'), schema, locale);
        let record: Row | null = null;
        if (v.record === 'singleton') {
          record = (await client.collection(v.collection).list({ limit: 1 })).records[0] ?? null;
        } else if (v.record) {
          const id = resolveValue(v.record, s);
          if (id != null) record = await client.collection(v.collection).get(String(id));
        }
        const picks: Record<string, Choice[]> = {};
        for (const c of cols) {
          const target = relatedOf(schema.find((f) => f.name === c.name));
          if (!target) continue;
          const hint = (fields ?? []).find((f) => fieldName(f) === c.name);
          const among = typeof hint === 'object' ? hint.among : undefined;
          const edited = { ...s, record: record ?? undefined };
          picks[c.name] = await pickChoices(client, target, record?.[c.name], among, edited);
        }
        return { kind: 'form', view: v, columns: cols, record, picks };
      }
      case 'stat': {
        const src = v.source;
        if ('action' in src) {
          const input = resolveInput(src.input, s);
          return { kind: 'stat', view: v, value: input ? await run(src.action, input) : null };
        }
        const filter = toFilter(src.filter, s);
        if (!filter) return { kind: 'stat', view: v, value: null };
        if (src.aggregate !== 'count' || src.field) {
          if (!src.field)
            return { kind: 'notice', view: v, text: `"${src.aggregate}" needs a field` };
          const fn = `${src.aggregate}:${src.field}`;
          const r = await client.collection(src.collection).aggregate({ fn: [fn], filter });
          return { kind: 'stat', view: v, value: r.data[0]?.values[fn] ?? null };
        }
        const r = await client.collection(src.collection).list({ limit: 1, filter });
        return { kind: 'stat', view: v, value: r.pagination?.total ?? null };
      }
      case 'chart': {
        const schema = await schemaOf(v.collection);
        const by = schema.find((f) => f.name === v.groupBy);
        const cols = [
          ...columns([v.groupBy], schema, locale),
          ...v.values.map((x): Column => {
            const name = x.field ? columns([x.field], schema, locale)[0]?.label : undefined;
            const label = !name
              ? x.aggregate
              : x.aggregate === 'sum'
                ? name
                : `${name} (${x.aggregate})`;
            return { name: x.field ?? x.aggregate, label: x.label ?? label };
          }),
        ];
        const out = { kind: 'chart' as const, view: v, columns: cols, names: {}, locale };
        const filter = toFilter(v.filter, s);
        if (!filter) return { ...out, data: null };
        const { bucket, ...q } = chartQuery(v);
        const answer = await client
          .collection(v.collection)
          .aggregate({ ...q, ...(bucket ? { bucket } : {}), filter });
        const target = relatedOf(by);
        const ids = target
          ? answer.data.map((d) => d.group[v.groupBy]).filter((id) => id != null)
          : [];
        return {
          ...out,
          names: target ? await recordNames(client, target, ids.map(String)) : {},
          data: chartData(v, answer, {
            type: by?.type,
            choices: fieldChoices(by).map((c) => c.value),
            // Periods of an instant are cut in the organization's zone.
            timezone:
              v.bucket && by?.type !== 'date'
                ? await client.get<{ timezone?: string }>('/api/settings/public').then(
                    (x) => x?.timezone,
                    () => undefined,
                  )
                : undefined,
          }),
        };
      }
      case 'report': {
        const asked = reports.get(v) ?? {};
        const inputs = (await actionInputs(client, extension, v.action)).filter((f) =>
          v.prompt?.includes(f.name),
        );
        const picks: Record<string, Choice[]> = {};
        for (const [name, c] of Object.entries(v.pick ?? {})) {
          picks[name] = await pickChoices(client, c, asked[name], v.among?.[name], s);
        }
        const out = {
          kind: 'report' as const,
          view: v,
          columns: await reportColumns(v.columns, schemaOf, locale),
          summary: await reportColumns(v.summary ?? [], schemaOf, locale),
          inputs: columns(v.prompt ?? [], inputs),
          asked,
          picks,
          answer: null,
          locale,
        };
        const bound = resolveInput(v.input, s);
        if (!bound || inputs.some((f) => f.required && shown(asked[f.name]) === '')) return out;
        try {
          const answer = readReport(await run(v.action, { ...bound, ...asked }));
          return answer
            ? { ...out, answer }
            : { ...out, error: `"${v.action}" did not answer { rows }` };
        } catch (e) {
          return { ...out, error: e instanceof Error ? e.message : String(e) };
        }
      }
      default:
        return { kind: 'notice', view: v, text: `"${v.type}" is not drawn here` };
    }
  };
  return load(view, scope);
}

/** What a renderer asks of the page it draws in; `ViewPage` is one. */
export interface ViewHost {
  /** A message key of the extension, or literal text. */
  t: (s?: string) => string;
  /** The scope references read (`$param`, `$selected`, `$user`). */
  scope: ViewScope;
  /** Runs a button with this scope (`$record`, `$selection` filled in). */
  press: (b: Button, scope: ViewScope) => void;
  /** A row was chosen in the pane `pane` (a split's `$selected`). */
  select: (pane: string, row: Row) => void;
  /** A facet of a list picked `value` (`undefined`: all); the list is read again. */
  facet: (view: ListView, field: string, value: FacetValue | undefined) => void;
  /** A report was asked for with these inputs; it is read again. */
  report: (view: ReportView, values: Asked) => void;
  /**
   * A form was sent: the values typed in, and the `submit` button that sent it
   * (a collection form saves first, then runs the button's action).
   */
  save: (node: Extract<Loaded, { kind: 'form' }>, values: Row, button?: Button) => void;
  /**
   * Keeps the page reading its records again, every few seconds, until the
   * returned release is called: a button's `busyWhen` holds while the work it
   * started is under way. Without it a busy button is still drawn busy, and the
   * page is read again only after the next selection or action.
   */
  hold?: () => () => void;
}

/** How often a held page reads again, and for how long at most (one busy spell). */
const POLL_MS = 3000;
const POLL_CEILING_MS = 10 * 60_000;

/**
 * A `ViewHost.hold` that calls `read` every `ms` while at least one hold is
 * taken, and stops after `ceiling` ms of one busy spell (a job that never
 * settles); a new spell starts it again. `stop` ends it when the page goes.
 */
export function holdPoller(
  read: () => void,
  { ms = POLL_MS, ceiling = POLL_CEILING_MS }: { ms?: number; ceiling?: number } = {},
): { hold: () => () => void; stop: () => void } {
  let holds = 0;
  let poll: ReturnType<typeof setInterval> | undefined;
  const stop = () => clearInterval(poll);
  const hold = () => {
    if (holds++ === 0) {
      const since = Date.now();
      poll = setInterval(() => {
        if (Date.now() - since > ceiling) return stop();
        read();
      }, ms);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--holds === 0) stop();
    };
  };
  return { hold, stop };
}

/** A value as text. */
export const shown = (v: unknown) =>
  v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);

/** A value as its column shows it: a choice by its label. */
export function cell(c: Column, v: unknown): string {
  if (!c.options || v === null || v === undefined) return shown(v);
  const label = (x: unknown) => c.options?.find((o) => o.id === String(x))?.label ?? shown(x);
  return Array.isArray(v) ? v.map(label).join(', ') : label(v);
}

/** A report's value: a number in the reader's format, else as its column shows it. */
export function reportCell(
  c: Column,
  f: ReportField | undefined,
  v: unknown,
  locale?: string,
): string {
  return reportNumber(v, f?.format, locale) ?? cell(c, v);
}

/** What a field's input offers: its choices, with a stored value that is no longer one of them. */
export function offered(c: Column, value: unknown): Choice[] | undefined {
  if (!c.options || c.multiple) return undefined;
  const current = shown(value);
  if (current === '' || c.options.some((o) => o.id === current)) return c.options;
  return [{ id: current, label: current }, ...c.options];
}

/** What a `ViewPage` shows. A new object each time something changes. */
export interface ViewPageState {
  scope: ViewScope;
  /** `null` until the first read answers. */
  node: Loaded | null;
  /** What went wrong, or what an action has to say. */
  note: string | null;
  /** What a button's `prompt` asks for, until `answer` or `cancel`. */
  asking: {
    columns: Column[];
    choices: Record<string, Choice[]>;
    /** What the inputs start from (`prefill`). */
    start: Row;
  } | null;
}

export interface ViewPageOptions {
  client: ZveltioClient;
  extension: string;
  view: View;
  /** `$param`. */
  params?: Row;
  /** `$user`. */
  user?: string;
  t?: (s?: string) => string;
  /** The reader's language, for the names of fields and choices (`ro`, `de-AT`). */
  locale?: string;
  /** A `navigate` button or a `{ view: "<id>" }` result: the page that owns `id` opens it. */
  onNavigate?: (view: string, params: Row) => void;
}

const STALE = 'A value this action needs is not chosen yet.';
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A view open in a browser: read, and read again after a selection or an action. */
export class ViewPage {
  state: ViewPageState;
  /** What the renderer calls. The same object for the page's life, but for `scope`. */
  host: ViewHost;
  private options: ViewPageOptions;
  private shownView: View;
  private picked: ReadonlyMap<View, Picked> = new Map();
  private reports: ReadonlyMap<View, Asked> = new Map();
  private readonly opened = new WeakMap<View, unknown>();
  private readonly poller = holdPoller(() => this.read());
  private readonly listeners = new Set<() => void>();
  private send: ((extra: Row) => void) | null = null;
  /** Only the last read may answer. */
  private reading = 0;

  constructor(options: ViewPageOptions) {
    this.options = options;
    this.shownView = options.view;
    const scope = { params: options.params ?? {}, selected: {}, user: options.user };
    this.state = { scope, node: null, note: null, asking: null };
    this.host = {
      t: (s) => (this.options.t ? this.options.t(s) : (s ?? '')),
      scope,
      hold: this.poller.hold,
      select: (pane, row) => {
        const { scope: s } = this.state;
        this.set({ scope: { ...s, selected: { ...s.selected, [pane]: row.id } } });
        this.read();
      },
      facet: (v, field, value) => {
        this.picked = new Map(this.picked).set(v, { ...this.picked.get(v), [field]: value });
        this.read();
      },
      report: (v, values) => {
        this.reports = new Map(this.reports).set(v, values);
        this.read();
      },
      press: (b, s) => this.press(b, s),
      save: (n, values, button) => this.save(n, values, button),
    };
  }

  /** Calls `fn` after each change of `state`, until the function it returns is called. */
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  /** What the page is drawn with now; it is read again when that changes what it reads. */
  update(options: Partial<Omit<ViewPageOptions, 'view' | 'params' | 'user'>>): void {
    const before = this.options;
    this.options = { ...before, ...options };
    const now = this.options;
    if (
      now.client !== before.client ||
      now.extension !== before.extension ||
      now.locale !== before.locale
    )
      this.read();
  }

  /** Reads the page. ponytail: whole on any change; per-pane reads if pages grow large. */
  read(): void {
    const mine = ++this.reading;
    const { client, extension, locale } = this.options;
    loadView(
      client,
      extension,
      this.shownView,
      this.state.scope,
      this.opened,
      this.picked,
      locale,
      this.reports,
    ).then(
      (node) => mine === this.reading && this.set({ node }),
      (e: unknown) => mine === this.reading && this.set({ note: reason(e) }),
    );
  }

  /** The page is gone: no read answers any more, and none is started again by itself. */
  stop(): void {
    this.reading++;
    this.poller.stop();
  }

  /** Sends what `state.asking` asked for. */
  answer(values: Row): void {
    const { asking } = this.state;
    const send = this.send;
    this.cancel();
    if (asking && send) send(promptAnswers(asking.start, values));
  }

  cancel(): void {
    this.send = null;
    this.set({ asking: null });
  }

  private set(change: Partial<ViewPageState>): void {
    this.state = { ...this.state, ...change };
    if (change.scope) this.host = { ...this.host, scope: change.scope };
    for (const fn of this.listeners) fn();
  }

  private fail = (e: unknown) => this.set({ note: reason(e) });

  private async act(result: unknown): Promise<void> {
    const { client, onNavigate } = this.options;
    const out = readActionResult(result);
    if (out.kind === 'navigate') onNavigate?.(out.view, out.params);
    else if (out.kind === 'view') this.shownView = out.view;
    else if (out.kind === 'reveal') this.set({ note: out.value });
    else if (out.kind === 'redirect') window.location.assign(out.url);
    else if (out.kind === 'file') {
      const { url } = await client.get<{ url: string }>(
        `/api/storage/${encodeURIComponent(out.file)}/signed-url`,
      );
      window.open(url, '_blank', 'noopener');
    } else if (out.kind === 'invalid')
      this.set({ note: out.issues.map((i) => i.message).join('; ') });
    this.read();
  }

  private post(action: string, input: Row): void {
    const { client, extension } = this.options;
    client
      .post<{ result?: unknown }>(actionPath(extension, action), input)
      .then((r) => this.act(r?.result ?? null))
      .catch(this.fail);
  }

  private press(b: Button, s: ViewScope): void {
    const { client, extension, onNavigate } = this.options;
    this.set({ note: null });
    if ('navigate' in b) {
      const p = resolveInput(b.params, s);
      if (p) onNavigate?.(b.navigate, p);
      return;
    }
    if ('save' in b) return;
    if (b.confirm && !window.confirm(this.host.t(b.confirm))) return;
    const input = resolveInput(b.input, s);
    const files = b.files ? resolveFiles(b.files, s) : undefined;
    if (!input || files === null) {
      this.set({ note: STALE });
      return;
    }
    const send = (f: typeof files) => this.post(b.action, f ? { ...input, $files: f } : input);
    const proceed = () => {
      if (!b.files?.prompt) {
        send(files);
        return;
      }
      // `files.prompt`: the caller picks one file; it is uploaded and its id handed with `read`.
      const pick = document.createElement('input');
      pick.type = 'file';
      const { input: into, label } = b.files.prompt;
      pick.title = label ? this.host.t(label) : into;
      pick.onchange = () => {
        const f = pick.files?.[0];
        if (!f) return;
        uploadFile(client, f).then((up) => {
          input[into] = up.id;
          send({ ...files, read: [...(files?.read ?? []), up.id] });
        }, this.fail);
      };
      pick.click();
    };
    if (!b.prompt?.length) {
      proceed();
      return;
    }
    const names = b.prompt;
    const picks = Object.entries(b.pick ?? {}).filter(([n]) => names.includes(n));
    const open = async () => {
      const schema = await actionInputs(client, extension, b.action);
      const start = promptStart(b.prefill, s, schema);
      const lists = await Promise.all(
        picks.map(
          async ([n, c]) => [n, await pickChoices(client, c, start[n], b.among?.[n], s)] as const,
        ),
      );
      this.send = (extra) => {
        Object.assign(input, extra);
        proceed();
      };
      this.set({
        asking: { columns: columns(names, schema), choices: Object.fromEntries(lists), start },
      });
    };
    open().catch(this.fail);
  }

  private save(n: Extract<Loaded, { kind: 'form' }>, values: Row, button?: Button): void {
    this.set({ note: null });
    const v = n.view;
    // An action form sends its values as the action's input.
    if ('action' in v) {
      this.post(button && 'action' in button ? button.action : v.action, values);
      return;
    }
    const id = n.record?.id;
    const ref = this.options.client.collection(v.collection);
    const write: Promise<Row> =
      id == null
        ? ref.create(values)
        : Object.keys(values).length
          ? ref.update(String(id), values)
          : Promise.resolve({});
    write.then((saved) => {
      this.read();
      if (button && 'action' in button)
        this.press(button, { ...this.state.scope, record: { ...n.record, ...saved } });
    }, this.fail);
  }
}
