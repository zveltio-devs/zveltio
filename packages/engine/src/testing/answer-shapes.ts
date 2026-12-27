/**
 * What the API answers, written down from what it did answer (ADR 0097). The
 * harness sees every success answer of a contract route. It must fit the shape kept in
 * `routes/api-answers.json`, so a field that goes, changes type or becomes null
 * fails the test that saw it; a new one is asked to be written down:
 *
 *     ANSWERS=record bun test src/tests/harness/<file>     (then `bun run answers:merge`)
 *
 * A shape is a JSON Schema, the one the OpenAPI document shows.
 */

export interface Shape {
  type?: string | string[];
  format?: 'date-time';
  properties?: Record<string, Shape>;
  required?: string[];
  items?: Shape;
  /** Keys that are data (a collection's fields, a map by name): not described. */
  additionalProperties?: true;
}
/** `GET /api/me` → status → its shape. */
export type Answers = Record<string, Record<string, Shape>>;

/**
 * Places whose keys are the caller's own data. A pointer names them from the
 * operation: `records[]`, `revision.data`; an empty one is the whole answer.
 */
export const OPEN: ReadonlyArray<[operation: RegExp, pointer: RegExp]> = [
  // A record, whole or in part, wherever one is answered.
  [/^(GET|PUT|PATCH) \/api\/data\/:\w+\/:id$/, /^$/],
  [/^POST \/api\/data\/:\w+$/, /^$/],
  [/^POST \/api\/data$/, /^results\[\]\.record$/],
  [/ \/api\/data\//, /(^|\.)(records?|data|rows|group|values|deleted|previous|current)(\[\])?$/],
  [/ \/api\/(admin\/)?revisions/, /(^|\.)(data|delta|record|previous|changes)$/],
  [/ \/api\/webhooks\/dlq/, /(^|\.)data$/],
  [/^POST \/api\/rpc\/:fn$/, /^data(\[\])?$/],
  [/ \/api\/validation/, /(^|\.)(data|errors|record|rule_config)$/],
  [/ \/api\/collections/, /(^|\.)(sample|defaultValue)$/],
  // A setting's value belongs to its key; the list is a map by key.
  [/^GET \/api\/settings$/, /^$/],
  [/^(GET|PUT) \/api\/settings\/:key$/, /^value$/],
  // Written by whoever makes them, or named by the caller's own data.
  [
    /./,
    /(^|\.)(options|metadata|headers|config|virtual_config|translations|colors|input|payload|op|by_collection)$/,
  ],
  [/^DELETE \/api\/tenants\/:id$/, /^deleted$/],
  [/^(GET|POST) \/api\/admin\/schema/, /^files$/],
  [/ \/api\/admin\/advisor/, /(^|\.)detail$/],
  // Each health check's own words, and Postgres's own plan.
  [/ \/api\/health/, /(^|\.)(detail|checks)$/],
  [/^POST \/api\/admin\/explain$/, /^plan$/],
  // What a request asked for, and a theme, which sets only what it changes.
  [/ \/api\/admin\/slow-queries/, /(^|\.)query_params$/],
  [/ \/api\/(settings\/public|tenants\/current\/theme)$/, /^(theme|effective)$/],
];

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/;
const types = (s: Shape): string[] =>
  s.type === undefined ? [] : Array.isArray(s.type) ? s.type : [s.type];
const typed = (list: Iterable<string>): string | string[] => {
  const all = [...new Set(list)].sort(
    (a, b) => Number(a === 'null') - Number(b === 'null') || a.localeCompare(b),
  );
  return all.length === 1 ? all[0]! : all;
};
const isOpen = (op: string, at: string) => OPEN.some(([o, p]) => o.test(op) && p.test(at));

export function shapeOf(value: unknown, op: string, at = ''): Shape {
  if (value === null) return { type: 'null' };
  if (Array.isArray(value)) {
    const items = value.reduce<Shape>((s, v) => mergeShapes(s, shapeOf(v, op, `${at}[]`)), {});
    return { type: 'array', items };
  }
  if (typeof value === 'object') {
    if (isOpen(op, at)) return { type: 'object', additionalProperties: true };
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    return {
      type: 'object',
      properties: Object.fromEntries(
        entries.map(([k, v]) => [k, shapeOf(v, op, at ? `${at}.${k}` : k)]),
      ),
      required: entries.map(([k]) => k).sort(),
    };
  }
  if (typeof value === 'string' && ISO.test(value)) return { type: 'string', format: 'date-time' };
  return { type: typeof value };
}

/** `shape` with the caller's own places left open, for one recorded before `OPEN` named them. */
export function openPlaces(shape: Shape, op: string, at = ''): Shape {
  const { properties, required, ...rest } = shape;
  const items = shape.items && { items: openPlaces(shape.items, op, `${at}[]`) };
  if (!properties) return { ...shape, ...items };
  if (isOpen(op, at)) return { ...rest, ...items, additionalProperties: true };
  const within = Object.entries(properties).map(([k, s]) => [
    k,
    openPlaces(s, op, at ? `${at}.${k}` : k),
  ]);
  return { ...rest, ...items, properties: Object.fromEntries(within), required };
}

/** Both: what either says may be there, may be; what one lacks is not required. */
export function mergeShapes(a: Shape, b: Shape): Shape {
  if (a.type === undefined) return b;
  if (b.type === undefined) return a;
  const [ta, tb] = [types(a), types(b)];
  const out: Shape = { type: typed([...ta, ...tb]) };
  const [sa, sb] = [ta.includes('string'), tb.includes('string')];
  if ((!sa || a.format) && (!sb || b.format) && (a.format || b.format)) out.format = 'date-time';
  const [oa, ob] = [ta.includes('object'), tb.includes('object')];
  if (oa || ob) {
    if (a.additionalProperties || b.additionalProperties) out.additionalProperties = true;
    else {
      const pa = a.properties ?? {};
      const pb = b.properties ?? {};
      out.properties = Object.fromEntries(
        [...new Set([...Object.keys(pa), ...Object.keys(pb)])]
          .sort()
          .map((k) => [k, mergeShapes(pa[k] ?? {}, pb[k] ?? {})]),
      );
      const ra = oa ? new Set(a.required) : null;
      const rb = ob ? new Set(b.required) : null;
      out.required = Object.keys(out.properties).filter(
        (k) => (!ra || ra.has(k)) && (!rb || rb.has(k)),
      );
    }
  }
  if (ta.includes('array') || tb.includes('array'))
    out.items = mergeShapes(a.items ?? {}, b.items ?? {});
  return out;
}

/** Only ever seen as null: it says that the place is there, not what it holds. */
const unseen = (s: Shape) => types(s).join() === 'null';

/** Why an answer of shape `seen` is not one of `known`; empty when it is. */
export function misfits(known: Shape, seen: Shape, at = ''): string[] {
  const here = at || 'the answer';
  if (seen.type === undefined) return [];
  if (known.type === undefined) return [`${here} is not described`];
  if (unseen(known)) return [];
  const extra = types(seen).filter((t) => !types(known).includes(t));
  if (extra.length)
    return [`${here} is ${extra.join(' or ')}, described as ${types(known).join(' or ')}`];
  if (known.additionalProperties) return [];
  const out: string[] = [];
  if (known.format && types(seen).includes('string') && !seen.format)
    out.push(`${here} is not a date-time`);
  if (types(seen).includes('object')) {
    for (const k of known.required ?? [])
      if (!seen.required?.includes(k)) out.push(`${at ? `${at}.` : ''}${k} is missing`);
    for (const [k, s] of Object.entries(seen.properties ?? {})) {
      const p = at ? `${at}.${k}` : k;
      const kept = known.properties?.[k];
      // A list shows what other tests left behind, so what is new in one may be old.
      if (kept) out.push(...misfits(kept, s, p));
      else if (!p.includes('[]')) out.push(`${p} is not described`);
    }
  }
  // A list no recording saw filled says nothing about its items, so none can differ.
  if (seen.items && known.items?.type !== undefined)
    out.push(...misfits(known.items, seen.items, `${at}[]`));
  return out;
}

/** Changes from `before` to `after` a client may not survive (docs/platform/api-compatibility.md). */
export function breaks(before: Shape, after: Shape, at = ''): string[] {
  const here = at || 'the answer';
  if (before.type === undefined || unseen(before)) return [];
  const added = types(after).filter((t) => !types(before).includes(t));
  const out = added.length ? [`${here} may now be ${added.join(' or ')}`] : [];
  if (before.format && !after.format) out.push(`${here} is no longer a date-time`);
  if (before.properties && !after.additionalProperties) {
    for (const [k, s] of Object.entries(before.properties)) {
      const p = at ? `${at}.${k}` : k;
      const kept = after.properties?.[k];
      if (!kept) out.push(`${p} is gone`);
      else {
        if (before.required?.includes(k) && !after.required?.includes(k))
          out.push(`${p} may now be missing`);
        out.push(...breaks(s, kept, p));
      }
    }
  } else if (before.properties) out.push(`${here} is no longer described`);
  if (before.items) out.push(...breaks(before.items, after.items ?? {}, `${at}[]`));
  return out;
}

export function mergeAnswers(into: Answers, more: Answers): Answers {
  for (const [op, byStatus] of Object.entries(more)) {
    into[op] ??= {};
    const kept = into[op];
    for (const [status, shape] of Object.entries(byStatus))
      kept[status] = mergeShapes(kept[status] ?? {}, shape);
  }
  return Object.fromEntries(Object.entries(into).sort(([a], [b]) => a.localeCompare(b)));
}

/** Table → column → what Postgres says of it. */
export type Tables = Record<string, Record<string, { type: string; nullable: boolean }>>;

/** How a column of that type is answered; the rest was seen, or stays as it is. */
function columnShape(type: string): Shape | undefined {
  if (/^timestamp/.test(type)) return { type: 'string', format: 'date-time' };
  if (/^(text|uuid|character|date|inet)/.test(type)) return { type: 'string' };
  if (/^(integer|smallint|real|double)/.test(type)) return { type: 'number' };
  if (type === 'boolean') return { type: 'boolean' };
}

/**
 * Widens the rows in `shape` by the table they come from: a column that may be
 * null is described so, and one seen only as null gets the type it has. A row is
 * known by its keys: four or more, three quarters of them columns of one table.
 */
export function fillFromTables(shape: Shape, tables: Tables): void {
  if (shape.items) fillFromTables(shape.items, tables);
  const keys = Object.keys(shape.properties ?? {});
  for (const k of keys) fillFromTables(shape.properties![k]!, tables);
  if (keys.length < 4) return;
  const [best] = Object.values(tables)
    .map((columns) => ({ columns, held: keys.filter((k) => columns[k]).length }))
    .filter(({ held }) => held >= keys.length * 0.75)
    .sort(
      (a, b) => b.held - a.held || Object.keys(a.columns).length - Object.keys(b.columns).length,
    );
  if (!best) return;
  for (const k of keys) {
    const column = best.columns[k];
    if (!column?.nullable) continue;
    const kept = shape.properties![k]!;
    const real = types(kept).every((t) => t === 'null') ? columnShape(column.type) : undefined;
    shape.properties![k] = mergeShapes(mergeShapes(kept, real ?? {}), { type: 'null' });
  }
}
