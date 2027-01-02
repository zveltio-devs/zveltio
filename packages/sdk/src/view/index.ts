/**
 * `@zveltio/sdk/view` — the `zveltio.view/2` specification (ADR 0042).
 *
 * - `VIEW_SCHEMA`: the JSON Schema (also published as
 *   `@zveltio/sdk/view/schema.json`), the single source of the types below.
 * - `validateView`: what `zveltio extension validate` and `pack` run; the
 *   engine checks the same schema when it loads an extension.
 * - `viewNameIssues`: a view names its extension's collections and actions, a
 *   dependency's action, and a required dependency's collection to show.
 * - `view`, `$`: a typed builder that emits the JSON.
 * - `readActionResult`: an action's result, checked against `ActionResult`.
 * - `resolveValue`, `toFilter`, `matches`, `defaultView`, ...: what every
 *   renderer does the same way (`runtime.ts`).
 *
 * Dependency-free: the validator interprets the subset of JSON Schema that
 * `VIEW_SCHEMA` uses, so a front end can validate in the browser.
 */

import { VIEW_SCHEMA, VIEW_SPEC } from './schema.js';
import type {
  ActionResult,
  AnyOf,
  Condition,
  Ref,
  Value,
  View,
  ViewId,
} from './types.generated.js';

export { VIEW_SCHEMA, VIEW_SPEC } from './schema.js';
export * from './chart.js';
export * from './runtime.js';
export type * from './types.generated.js';

/** A view file: a view with `spec` set at its top, and its `id` a `ViewId`. */
export type ViewDocument = View & { spec: typeof VIEW_SPEC; id?: ViewId };

export interface ViewIssue {
  /** JSON Pointer to the offending value, `''` for the document. */
  path: string;
  message: string;
}

export type ViewValidation = { ok: true; view: ViewDocument } | { ok: false; issues: ViewIssue[] };

/** A `view/2` file declares itself; anything else is not one. */
export function isViewDocument(input: unknown): boolean {
  return isObj(input) && input.spec === VIEW_SPEC;
}

export function validateView(input: unknown): ViewValidation {
  if (!isViewDocument(input)) {
    return { ok: false, issues: [{ path: '/spec', message: `must be "${VIEW_SPEC}"` }] };
  }
  const issues: ViewIssue[] = [];
  check(VIEW_SCHEMA, input, '', issues);
  if (issues.length === 0) crossChecks(input, '', issues);
  return issues.length === 0 ? { ok: true, view: input as ViewDocument } : { ok: false, issues };
}

const CONDITION_LISTS = new Set(['filter', 'among', 'when', 'emphasisWhen', 'busyWhen', 'mine']);

/**
 * What the schema cannot say, checked across keys:
 * - the data API takes one value per field and operator (`{"f":{"gt":1,"lt":9}}`),
 *   so a condition list that gives the same pair twice cannot be sent whole: one
 *   of the two would be dropped and the list would answer wider than written;
 * - a report's `groupBy` is one of its columns;
 * - a chart's values are at most the eight the aggregate route takes, each once,
 *   each with a field unless it counts records, and a pie has one;
 * - a button's `prompt` (and its `files.prompt`) never names an input its
 *   `input` already binds, and its `prefill` names only inputs it asks for;
 * - what a chat writes goes in an input its `send.input` does not set.
 */
function crossChecks(v: unknown, path: string, out: ViewIssue[]): void {
  if (Array.isArray(v)) {
    v.forEach((x, i) => crossChecks(x, `${path}/${i}`, out));
    return;
  }
  if (!isObj(v)) return;
  // A button's `prompt` asks for what its `input` left open: never a bound key.
  if (Array.isArray(v.prompt) && isObj(v.input)) {
    v.prompt.forEach((name, i) => {
      if (typeof name === 'string' && Object.hasOwn(v.input as object, name)) {
        out.push({
          path: `${path}/prompt/${i}`,
          message: 'names an input the button already sets',
        });
      }
    });
  }
  // `prefill` gives a starting value to an input the button asks for: nothing else has one.
  if (isObj(v.prefill)) {
    for (const name of Object.keys(v.prefill)) {
      if (!(Array.isArray(v.prompt) && v.prompt.includes(name))) {
        out.push({
          path: `${path}/prefill/${name}`,
          message: 'names an input the button does not ask for (`prompt`)',
        });
      }
    }
  }
  // `pick` draws an input as a picker: on a button only an input it asks for, on neither one it sets.
  if (isObj(v.pick)) {
    const button = v.type !== 'form';
    for (const name of Object.keys(v.pick)) {
      if (isObj(v.input) && Object.hasOwn(v.input, name)) {
        out.push({
          path: `${path}/pick/${name}`,
          message: 'names an input the button already sets',
        });
      } else if (button && !(Array.isArray(v.prompt) && v.prompt.includes(name))) {
        out.push({
          path: `${path}/pick/${name}`,
          message: 'names an input the button does not ask for (`prompt`)',
        });
      }
    }
  }
  // `among` narrows a picker: an input (a form field's is a list, its own filter) needs its `pick`.
  if (isObj(v.among)) {
    for (const name of Object.keys(v.among)) {
      if (!(isObj(v.pick) && Object.hasOwn(v.pick, name))) {
        out.push({ path: `${path}/among/${name}`, message: 'names an input that is not a `pick`' });
      }
    }
  }
  if (v.type === 'report' && typeof v.groupBy === 'string' && Array.isArray(v.columns)) {
    if (!v.columns.some((c) => isObj(c) && c.field === v.groupBy)) {
      out.push({ path: `${path}/groupBy`, message: 'is not one of the columns' });
    }
  }
  if (v.type === 'chat' && isObj(v.send) && isObj(v.send.input)) {
    if (typeof v.send.text === 'string' && Object.hasOwn(v.send.input, v.send.text)) {
      out.push({ path: `${path}/send/text`, message: 'names an input `input` already sets' });
    }
  }
  if (v.type === 'chart' && Array.isArray(v.values)) {
    const at = (i: number, message: string) => out.push({ path: `${path}/values/${i}`, message });
    if (v.present === 'pie' && v.bucket !== undefined) {
      out.push({ path: `${path}/bucket`, message: 'is a time axis, which a pie does not have' });
    }
    const seen = new Set<string>();
    v.values.forEach((x, i) => {
      if (!isObj(x)) return;
      const key = `${String(x.aggregate)}:${String(x.field ?? '')}`;
      if (x.aggregate !== 'count' && !x.field) at(i, `"${String(x.aggregate)}" needs a field`);
      if (seen.has(key)) at(i, 'repeats a value');
      if (i === 8) at(i, 'is more than the eight values a chart takes');
      if (i === 1 && v.present === 'pie') at(i, 'is a second value: a pie shows one');
      seen.add(key);
    });
  }
  if (Array.isArray(v.facets)) {
    const all: unknown[] = v.facets;
    all.forEach((f, i) => {
      if (all.indexOf(f) !== i)
        out.push({ path: `${path}/facets/${i}`, message: 'repeats a field' });
    });
  }
  // A facet adds `field eq value`: on a field the view's `filter` already constrains it would contradict it.
  if (Array.isArray(v.facets) && Array.isArray(v.filter)) {
    const fixed = new Set(v.filter.map((c) => (isObj(c) ? c.field : undefined)));
    v.facets.forEach((f, i) => {
      if (fixed.has(f)) {
        out.push({
          path: `${path}/facets/${i}`,
          message: "is a field the view's filter already constrains",
        });
      }
    });
  }
  const filePrompt = isObj(v.files) && isObj(v.files.prompt) ? v.files.prompt.input : undefined;
  if (typeof filePrompt === 'string' && isObj(v.input) && Object.hasOwn(v.input, filePrompt)) {
    out.push({
      path: `${path}/files/prompt/input`,
      message: 'names an input the button already sets',
    });
  }
  for (const [k, x] of Object.entries(v)) {
    if (k === 'among' && isObj(x)) {
      for (const [name, f] of Object.entries(x))
        crossChecks({ filter: f }, `${path}/among/${name}`, out);
      continue;
    }
    if (CONDITION_LISTS.has(k) && Array.isArray(x)) {
      const seen = new Set<string>();
      x.forEach((c, i) => {
        // One field with several values is what an `any` is for.
        if (isObj(c) && 'any' in c) return;
        const key = isObj(c) ? `${String(c.field)}\0${String(c.op)}` : '';
        if (seen.has(key)) {
          out.push({ path: `${path}/${k}/${i}`, message: 'repeats a field and operator' });
        }
        seen.add(key);
      });
    }
    crossChecks(x, `${path}/${k}`, out);
  }
}

/**
 * How a front end reads an action's `result` (`ActionResult`, ADR 0042
 * decision 4): `{ view: "<id>", params? }` opens that view, `{ view: {...} }`
 * draws it, `{ file }` hands over a stored file, `{ reveal }` shows a value
 * once, anything else is values. An object with `view`, `file` or `reveal` that
 * is none of those forms is `invalid`: a front end shows an error, never guesses.
 */
export type ActionOutcome =
  | { kind: 'navigate'; view: ViewId; params: Record<string, unknown> }
  | { kind: 'view'; view: View }
  | { kind: 'file'; file: string }
  | { kind: 'reveal'; value: string }
  | { kind: 'redirect'; url: string }
  | { kind: 'values'; values: unknown }
  | { kind: 'invalid'; issues: ViewIssue[] };

const ACTION_RESULT = { $ref: '#/$defs/ActionResult' };

export function readActionResult(result: unknown): ActionOutcome {
  const issues: ViewIssue[] = [];
  check(ACTION_RESULT, result, '', issues);
  if (issues.length === 0 && isObj(result) && isObj(result.view)) {
    crossChecks(result.view, '/view', issues);
  }
  if (issues.length > 0) return { kind: 'invalid', issues };
  const r = result as ActionResult;
  if (isObj(r) && 'view' in r) {
    return typeof r.view === 'string'
      ? { kind: 'navigate', view: r.view, params: ('params' in r && r.params) || {} }
      : { kind: 'view', view: r.view as View };
  }
  if (isObj(r) && 'file' in r && typeof r.file === 'string') return { kind: 'file', file: r.file };
  if (isObj(r) && 'reveal' in r && typeof r.reveal === 'string') {
    return { kind: 'reveal', value: r.reveal };
  }
  if (isObj(r) && 'redirect' in r && typeof r.redirect === 'string') {
    return { kind: 'redirect', url: r.redirect };
  }
  return { kind: 'values', values: result };
}

export interface ViewNames {
  /** The collections the extension declares (manifest `collections`). */
  collections: Iterable<string>;
  /** The extension's own action names (manifest `actions[].name`). */
  actions: Iterable<string>;
  /** Its `dependencies` and `optionalDependencies`: their actions are `<dep>.<action>`. */
  dependencies?: Iterable<string>;
  /**
   * The collections its required `dependencies` declare: a view may show one, and
   * a `pick` offer its records (both read through the data API as the user).
   * Nothing in a view writes one: a form, `create`, `edit`, `delete` or a `patch`
   * of it is refused, and its extension's action is the way.
   */
  dependencyCollections?: Iterable<string>;
  /** The `id`s of the extension's view files; `navigate` and `open` name one. Omit to skip. */
  views?: Iterable<string>;
  /** The message keys a `Text` may name (its own `en.json` and the shared ones). Omit to skip. */
  messageKeys?: Iterable<string>;
  /**
   * Each declared collection's field names, system columns included: a view
   * bound to one of them may name only these. A collection absent here is not
   * checked. Omit to skip.
   */
  fields?: ReadonlyMap<string, Iterable<string>>;
  /**
   * Each declared collection's fields a list may use as a `facets` entry: a
   * boolean, or one with declared choices. A collection absent here is not
   * checked. Omit to skip.
   */
  facetFields?: ReadonlyMap<string, Iterable<string>>;
}

/** Keys that name one field of the bound collection, by view kind (`*`: any). */
const ONE_FIELD: Record<string, readonly string[]> = {
  board: ['groupBy'],
  timeline: ['start', 'end', 'groupBy', 'label'],
  tree: ['parent', 'label', 'order'],
  matrix: ['row', 'column', 'value'],
  map: ['location', 'label'],
  chart: ['groupBy'],
  chat: ['text', 'error'],
  // `lines` of a form, a `stat` source and the `mark` of files carry no `type`.
  '': ['fk', 'order', 'field'],
};

/** The field names an object bound to a collection uses, by path. */
function fieldRefs(v: Record<string, unknown>): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const add = (at: string, x: unknown) => typeof x === 'string' && out.push([at, x]);
  const fieldList = (x: unknown, at: string) =>
    Array.isArray(x) &&
    x.forEach((f, i) => {
      if (!isObj(f)) return add(`${at}/${i}`, f);
      add(`${at}/${i}/field`, f.field);
      add(`${at}/${i}/fallback`, f.fallback);
    });
  const conditions = (x: unknown, at: string, own: (f: string) => unknown = (f) => f) => {
    if (!Array.isArray(x)) return;
    x.forEach((c, i) => {
      if (!isObj(c)) return;
      add(`${at}/${i}/field`, typeof c.field === 'string' ? own(c.field) : c.field);
      conditions(c.any, `${at}/${i}/any`, own);
    });
  };
  for (const k of ONE_FIELD[typeof v.type === 'string' ? v.type : ''] ?? []) add(`/${k}`, v[k]);
  fieldList(v.fields, '/fields');
  fieldList(v.card, '/card');
  // Not a form's `values`: only a chart's are a list.
  if (v.type === 'chart') fieldList(v.values, '/values');
  if (Array.isArray(v.facets)) v.facets.forEach((f, i) => add(`/facets/${i}`, f));
  if (Array.isArray(v.sections)) {
    v.sections.forEach((s, i) => isObj(s) && fieldList(s.fields, `/sections/${i}/fields`));
  }
  // A related record's field (`customer.city`): the relation is this collection's.
  conditions(v.filter, '/filter', (f) => f.split('.')[0]);
  conditions(v.emphasisWhen, '/emphasisWhen');
  if (v.type === 'chat') {
    conditions(v.mine, '/mine');
    conditions(v.busyWhen, '/busyWhen');
  }
  if (isObj(v.onOpen)) conditions(v.onOpen.when, '/onOpen/when');
  const sort = typeof v.sort === 'string' ? [v.sort] : v.sort;
  if (Array.isArray(sort)) {
    sort.forEach((x, i) =>
      add(
        typeof v.sort === 'string' ? '/sort' : `/sort/${i}`,
        typeof x === 'string' ? x.replace(/^-/, '') : x,
      ),
    );
  }
  return out;
}

/** Maps of values by name: their keys are the caller's, not references. */
const VALUE_MAPS = new Set(['input', 'params']);
const TEXT_SLOTS = new Set(['title', 'label', 'confirm']);
/** The same rule as `looksLikeMessageKey` in `@zveltio/sdk/validate`. */
const MESSAGE_KEY = /^[a-z][a-z0-9]*(\.[a-z0-9_]+)+$/i;

/**
 * What the schema cannot see in a (valid) view: a collection or action its
 * extension does not own, a `$selected` that names no earlier pane, a pane id
 * used twice, a `navigate`/`open` to no view of the extension, a message key
 * the extension does not ship, a field its collection does not have. (`fallback` is an inline view, not a reference.)
 */
export function viewNameIssues(view: unknown, names: ViewNames): ViewIssue[] {
  const collections = new Set(names.collections);
  const actions = new Set(names.actions);
  const deps = new Set(names.dependencies ?? []);
  const readable = new Set([...collections, ...(names.dependencyCollections ?? [])]);
  const views = names.views && new Set(names.views);
  const keys = names.messageKeys && new Set(names.messageKeys);
  const fields =
    names.fields && new Map([...names.fields].map(([c, f]) => [c, new Set(f)] as const));
  const facetable =
    names.facetFields && new Map([...names.facetFields].map(([c, f]) => [c, new Set(f)] as const));
  const ids = new Set<string>();
  const out: ViewIssue[] = [];
  const issue = (path: string, message: string) => out.push({ path, message });

  // `panes`: the pane ids a `$selected` here may name. `valuesOnly`: inside an
  // input or params map, where only references are references.
  const walk = (
    v: unknown,
    path: string,
    panes: ReadonlySet<string>,
    valuesOnly: boolean,
  ): void => {
    if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${path}/${i}`, panes, valuesOnly));
      return;
    }
    if (!isObj(v)) return;
    let scope = panes;
    if (!valuesOnly && v.type === 'split' && Array.isArray(v.panes)) {
      const earlier = new Set(panes);
      v.panes.forEach((pane, i) => {
        walk(pane, `${path}/panes/${i}`, new Set(earlier), false);
        if (isObj(pane) && typeof pane.id === 'string') earlier.add(pane.id);
      });
      scope = earlier;
    }
    const known = !valuesOnly && typeof v.collection === 'string' && fields?.get(v.collection);
    if (known) {
      for (const [at, f] of fieldRefs(v)) {
        if (!known.has(f))
          issue(`${path}${at}`, `field "${f}" is not a field of "${v.collection}"`);
      }
    }
    const facetOk = !valuesOnly && typeof v.collection === 'string' && facetable?.get(v.collection);
    if (facetOk && Array.isArray(v.facets)) {
      v.facets.forEach((f, i) => {
        // A field the collection lacks is reported above, as every field reference.
        if (typeof f === 'string' && known && known.has(f) && !facetOk.has(f)) {
          issue(
            `${path}/facets/${i}`,
            `field "${f}" is neither a boolean nor a single-value field with declared choices`,
          );
        }
      });
    }
    // What a picker is narrowed by, and what a field suggests, are fields of their own collection.
    if (!valuesOnly && isObj(v.among) && isObj(v.pick)) {
      for (const [name, filter] of Object.entries(v.among)) {
        const c = v.pick[name];
        const has = typeof c === 'string' && fields?.get(c);
        if (!has) continue;
        for (const [at, f] of fieldRefs({ filter })) {
          if (!has.has(f))
            issue(`${path}/among/${name}${at.slice(7)}`, `field "${f}" is not a field of "${c}"`);
        }
      }
    }
    if (!valuesOnly && isObj(v.suggest)) {
      const s = v.suggest;
      const has = typeof s.collection === 'string' && fields?.get(s.collection);
      for (const k of ['value', 'label'] as const) {
        const f = s[k];
        if (has && typeof f === 'string' && !has.has(f))
          issue(`${path}/suggest/${k}`, `field "${f}" is not a field of "${s.collection}"`);
      }
    }
    // A star is a record the front end writes: never one of another extension.
    if (!valuesOnly && v.type === 'files' && isObj(v.mark)) {
      const c = v.mark.collection;
      if (typeof c === 'string' && readable.has(c) && !collections.has(c))
        issue(
          `${path}/mark/collection`,
          `"${c}" is a dependency's collection, which a view shows and does not change`,
        );
    }
    if (!valuesOnly && v.type === 'chat' && isObj(v.send) && isObj(v.send.starts)) {
      const pane = v.send.starts.pane;
      if (typeof pane === 'string' && !panes.has(pane))
        issue(`${path}/send/starts/pane`, `"${pane}" is not an earlier pane of an enclosing split`);
    }
    const shown = valuesOnly ? undefined : v.collection;
    if (typeof shown === 'string' && readable.has(shown) && !collections.has(shown)) {
      const only = `"${shown}" is a dependency's collection, which a view shows and does not change`;
      if (v.type === 'form') issue(`${path}/collection`, only);
      for (const k of ['create', 'edit', 'delete', 'move']) {
        if (v[k] === true || v[k] === 'patch') issue(`${path}/${k}`, only);
      }
    }
    for (const [k, x] of Object.entries(v)) {
      const at = `${path}/${k}`;
      if (k === 'pick' && !valuesOnly && isObj(x)) {
        // Input names are the caller's; each value names a collection.
        for (const [name, c] of Object.entries(x)) {
          if (typeof c === 'string' && !readable.has(c)) {
            issue(
              `${at}/${name}`,
              `collection "${c}" is declared neither by this extension nor by a required dependency`,
            );
          }
        }
        continue;
      }
      if (k === '$selected') {
        if (typeof x === 'string' && !panes.has(x)) {
          issue(at, `"${x}" is not an earlier pane of an enclosing split`);
        }
        continue;
      }
      if (valuesOnly) {
        walk(x, at, panes, true);
        continue;
      }
      if (k === 'panes' && v.type === 'split') continue;
      if (k === 'tones') continue;
      if (VALUE_MAPS.has(k)) {
        walk(x, at, scope, true);
      } else if (typeof x !== 'string') {
        walk(x, at, scope, false);
      } else if (k === 'collection' && !readable.has(x)) {
        issue(
          at,
          `collection "${x}" is declared neither by this extension nor by a required dependency`,
        );
      } else if (k === 'action') {
        const dot = x.lastIndexOf('.');
        if (dot < 0 ? !actions.has(x) : !deps.has(x.slice(0, dot))) {
          issue(
            at,
            dot < 0
              ? `action "${x}" is not declared by this extension`
              : `action "${x}" names "${x.slice(0, dot)}", which is not a dependency`,
          );
        }
      } else if (k === 'id' && path !== '') {
        if (ids.has(x)) issue(at, `pane id "${x}" is used twice`);
        ids.add(x);
      } else if ((k === 'navigate' || k === 'open') && views && !views.has(x)) {
        issue(at, `"${x}" is not the id of a view of this extension`);
      } else if (
        keys &&
        TEXT_SLOTS.has(k) &&
        !(k === 'label' && (v.type === 'map' || v.type === 'tree')) &&
        !keys.has(x) &&
        MESSAGE_KEY.test(x)
      ) {
        issue(at, `"${x}" is not a message key of this extension (studio/messages/en.json)`);
      }
    }
  };
  walk(view, '', new Set(), false);
  return out;
}

/**
 * A `pick` names an input the action declares as a plain string (the record's
 * id is a string): not a number, a list, an object or a fixed set of choices.
 * `inputs`: each own action's declared input JSON Schema, by name; an action
 * absent from it (a dependency's, or one with no schema) is not checked.
 */
export function pickIssues(view: unknown, inputs: ReadonlyMap<string, unknown>): ViewIssue[] {
  const out: ViewIssue[] = [];
  const walk = (v: unknown, path: string): void => {
    if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${path}/${i}`));
      return;
    }
    if (!isObj(v)) return;
    if (isObj(v.pick) && typeof v.action === 'string' && inputs.has(v.action)) {
      const props = (inputs.get(v.action) as { properties?: Record<string, unknown> } | null)
        ?.properties;
      for (const name of Object.keys(v.pick)) {
        const p = props && Object.hasOwn(props, name) ? props[name] : undefined;
        const t = isObj(p) ? p.type : undefined;
        const text =
          t === 'string' ||
          (Array.isArray(t) &&
            t.length > 0 &&
            t.every((x) => x === 'string' || x === 'null') &&
            t.includes('string'));
        if (!text || (isObj(p) && Array.isArray(p.enum))) {
          out.push({
            path: `${path}/pick/${name}`,
            message: `is not a string input of action "${v.action}"`,
          });
        }
      }
    }
    for (const [k, x] of Object.entries(v)) walk(x, `${path}/${k}`);
  };
  walk(view, '');
  return out;
}

// ─── Builder ────────────────────────────────────────────────────────────────

type Kind = View['type'];
type Of<K extends Kind> = Extract<View, { type: K }>;
type Props<K extends Kind> =
  Of<K> extends infer T ? (T extends unknown ? Omit<T, 'type'> : never) : never;

/** Drops `undefined` keys (`sort: cond ? 'a' : undefined`) at every depth, as the file would. */
const clean = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const kind =
  <K extends Kind>(type: K) =>
  (props: Props<K>): Of<K> =>
    clean({ type, ...props }) as unknown as Of<K>;

/**
 * Typed constructors: `view.list({ collection: 'invoices', fields: ['number'] })`.
 * `view.document(v)` stamps `spec` on the top-level view; `JSON.stringify` it
 * into the file the manifest names.
 */
export const view = {
  list: kind('list'),
  form: kind('form'),
  detail: kind('detail'),
  board: kind('board'),
  timeline: kind('timeline'),
  tree: kind('tree'),
  matrix: kind('matrix'),
  map: kind('map'),
  stat: kind('stat'),
  chart: kind('chart'),
  report: kind('report'),
  files: kind('files'),
  chat: kind('chat'),
  split: kind('split'),
  tabs: kind('tabs'),
  document: (v: View, id?: ViewId): ViewDocument => clean({ ...v, spec: VIEW_SPEC, id }),
};

/** References and conditions: `$.record('id')`, `$.where('status', 'eq', 'open')`, `$.any(...)`. */
export const $ = {
  record: (field: string): Ref => ({ $record: field }),
  selected: (pane: string): Ref => ({ $selected: pane }),
  selection: (field: string): Ref => ({ $selection: field }),
  param: (name: string): Ref => ({ $param: name }),
  user: (): Ref => ({ $user: 'id' }),
  today: (): Ref => ({ $today: true }),
  where: (field: string, op: Condition['op'], value?: Value): Condition =>
    (value === undefined ? { field, op } : { field, op, value }) as Condition,
  any: (...any: Condition[]): AnyOf => ({ any }),
};

// ─── The JSON Schema subset `VIEW_SCHEMA` uses ──────────────────────────────

type Schema = Record<string, unknown>;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function resolve(s: Schema): Schema {
  let cur = s;
  while (typeof cur.$ref === 'string') {
    const name = cur.$ref.replace('#/$defs/', '');
    cur = (VIEW_SCHEMA.$defs as Record<string, Schema>)[name] as Schema;
  }
  return cur;
}

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number' && Number.isInteger(v)) return 'integer';
  return typeof v;
}

const show = (v: unknown) => JSON.stringify(v);

/** The values a schema (or a union of them) accepts for `key`: a view's `type`, a condition's `op`. */
function accepts(schema: Schema, key: string): unknown[] {
  const s = resolve(schema);
  if (Array.isArray(s.anyOf)) return (s.anyOf as Schema[]).flatMap((b) => accepts(b, key));
  const p = (s.properties as Record<string, Schema> | undefined)?.[key];
  return p ? (Array.isArray(p.enum) ? p.enum : [p.const]) : [];
}

function check(schema: Schema, v: unknown, path: string, out: ViewIssue[]): void {
  const s = resolve(schema);
  const at = (message: string) => out.push({ path, message });
  if (isObj(s.not)) {
    const inner: ViewIssue[] = [];
    check(s.not, v, path, inner);
    if (inner.length === 0) return void at('is not allowed here');
  }
  if ('const' in s && v !== s.const) return void at(`must be ${show(s.const)}`);
  if (Array.isArray(s.enum) && !s.enum.includes(v)) {
    return void at(`must be one of ${s.enum.map(show).join(', ')}`);
  }
  if (s.type !== undefined) {
    const want = Array.isArray(s.type) ? s.type : [s.type];
    const t = typeOf(v);
    if (!want.includes(t) && !(t === 'integer' && want.includes('number'))) {
      return void at(`must be ${want.join(' or ')}`);
    }
  }
  const branches = s.anyOf as Schema[] | undefined;
  if (branches) {
    const results = branches.map((b) => {
      const errs: ViewIssue[] = [];
      check(b, v, path, errs);
      return errs;
    });
    if (results.some((r) => r.length === 0)) return;
    // Report the closest form: among those whose `type` or `op` matches if any, the
    // one whose shape the value has (its issues sit deeper), else the fewest.
    const named = results.filter(
      (_, i) =>
        isObj(v) &&
        (['type', 'op'] as const).some(
          (k) => typeof v[k] === 'string' && accepts(branches[i] as Schema, k).includes(v[k]),
        ),
    );
    const score = (r: ViewIssue[]) => r.filter((i) => i.path === path).length * 1000 + r.length;
    out.push(
      ...(named.length > 0 ? named : results).reduce((a, b) => (score(b) < score(a) ? b : a)),
    );
    return;
  }
  if (typeof v === 'string') {
    if (typeof s.pattern === 'string' && !new RegExp(s.pattern).test(v)) {
      at(`${show(v)} must match ${s.pattern}`);
    }
    if (typeof s.minLength === 'number' && v.length < s.minLength) at('must not be empty');
    if (typeof s.maxLength === 'number' && v.length > s.maxLength) {
      at(`must be at most ${s.maxLength} characters`);
    }
  }
  if (typeof v === 'number') {
    if (typeof s.minimum === 'number' && v < s.minimum) at(`must be at least ${s.minimum}`);
    if (typeof s.maximum === 'number' && v > s.maximum) at(`must be at most ${s.maximum}`);
  }
  if (Array.isArray(v)) {
    if (typeof s.minItems === 'number' && v.length < s.minItems) {
      at(`must have at least ${s.minItems} item(s)`);
    }
    if (isObj(s.items)) v.forEach((x, i) => check(s.items as Schema, x, `${path}/${i}`, out));
  }
  if (isObj(v)) {
    const props = (s.properties ?? {}) as Record<string, Schema>;
    for (const r of (s.required ?? []) as string[]) {
      if (!Object.hasOwn(v, r)) at(`needs "${r}"`);
    }
    for (const [k, x] of Object.entries(v)) {
      const p = `${path}/${k}`;
      if (Object.hasOwn(props, k)) check(props[k] as Schema, x, p, out);
      else if (s.additionalProperties === false)
        out.push({ path: p, message: 'is not part of view/2' });
      else if (isObj(s.additionalProperties)) check(s.additionalProperties, x, p, out);
    }
  }
}
