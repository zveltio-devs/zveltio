/**
 * Request-parameter parsing for the CRUD list endpoint (H-05 split of
 * `routes/data.ts`).
 *
 * Turns raw query params into a typed, validated `ParsedQuery` plus the
 * filter/sort/cursor primitives the list handler feeds to `dynamicSelect`.
 * Pure functions — no DB, no Hono — so they are unit-testable and the route
 * handler stays thin. Every operator alias, coercion rule, precedence order
 * and error string is byte-identical to the pre-split inline code.
 */

import { createCipheriv, createDecipheriv, createHmac, hkdfSync } from 'node:crypto';
import { z } from 'zod';
import { type FilterCondition, toBox, toNear } from '../../db/dynamic.js';
import { parseVectorNear, type VectorNear } from './vector-near.js';
import { fieldTypeRegistry } from './field-type-registry.js';
import { normalizeFields } from './shape.js';
import { anyLinkCond } from './m2a.js';
import type { CollectionDef, JsonValue } from './types.js';
import { currentAuthSecret } from '../security/index.js';

/** Zod schema for the list endpoint's query string. */
export const QuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(500).default(20),
  sort: z.string().optional(),
  order: z.enum(['asc', 'desc']).default('desc'),
  filter: z.string().optional(),
  search: z.string().optional(),
  as_of: z.string().optional(),
  cursor: z.string().optional(), // opaque: sealed by sealCursor (ADR 0021)
  /**
   * `exact` (default) keeps `pagination.total`; `none` drops it.
   *
   * The count is a `count(*)` over the caller's whole tenant, and on a 100 000-row
   * tenant it measured 10,06 ms next to a 1,63 ms page — so a client that renders
   * "page 3 of 40" pays for it and one that renders "load more" pays for it too.
   * `none` answers "is there more" from one extra row instead, which is what the
   * cursor path has always done. Default unchanged, so no existing caller moves.
   */
  count: z.enum(['exact', 'none']).default('exact'),
  /** The columns the answer carries (`parseProjection`); all of them without it. */
  fields: z.string().optional(),
});

/** The parsed, validated list query. */
export type ParsedQuery = z.infer<typeof QuerySchema>;

/** System columns always allowed for sort/filter, regardless of schema. */
const SYSTEM_COLS = new Set(['id', 'created_at', 'updated_at', 'created_by', 'updated_by']);

/** Map client-facing filter operator names to the canonical `FilterCondition` op. */
const OP_ALIAS: Record<string, FilterCondition['op']> = {
  eq: 'eq',
  neq: 'neq',
  lt: 'lt',
  lte: 'lte',
  gt: 'gt',
  gte: 'gte',
  like: 'ilike',
  contains: 'ilike',
  ilike: 'ilike',
  not_contains: 'not_contains',
  starts_with: 'starts_with',
  ends_with: 'ends_with',
  in: 'in',
  not_in: 'not_in',
  null: 'null',
  is_null: 'null',
  not_null: 'not_null',
  is_not_null: 'not_null',
  near: 'near',
  within: 'within',
};

/** The canonical op for a client-facing name, or undefined. Own keys only: a
 * plain lookup also answered `constructor`, `toString` or `__proto__` with what
 * the object inherits, and that function became the filter's operator — a 500
 * from `buildCondition` on `?title[constructor]=x` instead of a skipped filter. */
function mapOp(op: string): FilterCondition['op'] | undefined {
  return Object.hasOwn(OP_ALIAS, op) ? OP_ALIAS[op] : undefined;
}

const MALFORMED_FILTER = "Malformed filter: 'filter' must be a JSON object";
const unknownOp = (field: string, op: string) => `Unknown filter operator: '${op}' on '${field}'`;

/**
 * A value the operator cannot compare with: the error, else null. SQL finds
 * nothing equal to NULL, nor different from it, so `{"parent":null}` answered an
 * empty list as if no row had an empty parent, and `{"parent":{"null":false}}`
 * the rows whose parent IS empty.
 */
function valueError(field: string, op: string, mapped: FilterCondition['op'], value: unknown) {
  if (mapped === 'null' || mapped === 'not_null') {
    if (value !== false && value !== 'false' && value !== 0 && value !== '0') return null;
    const other = mapped === 'null' ? 'not_null' : 'null';
    return `Filter '${op}' on '${field}' takes true; for the opposite use {"${other}": true}`;
  }
  if (mapped === 'in' || mapped === 'not_in') {
    return (Array.isArray(value) ? value : [value]).includes(null)
      ? `Filter '${op}' on '${field}' holds null; for empty values use {"null": true}`
      : null;
  }
  if (value !== null || GEO_OPS.has(mapped)) return null;
  return `Filter '${op}' on '${field}' is null; use {"null": true} for empty, {"not_null": true} for set`;
}

/** The operators a `location` column answers, and the only place `near` and
 * `within` apply: comparing a point with `=` or `LIKE` is a 500. */
const GEO_OPS = new Set<FilterCondition['op']>(['near', 'within']);
const LOCATION_OPS = new Set<FilterCondition['op']>(['near', 'within', 'null', 'not_null']);

/** `near`/`within` from the bracket string (`lat,lng,radius`,
 * `minLat,minLng,maxLat,maxLng`) or the JSON object, checked; null if bad. */
function geoValue(op: FilterCondition['op'], raw: unknown): unknown {
  if (typeof raw === 'string') {
    const n = raw.split(',').map((p) => (p.trim() === '' ? Number.NaN : Number(p)));
    raw =
      op === 'near'
        ? n.length === 3 && { lat: n[0], lng: n[1], radius: n[2] }
        : n.length === 4 && { minLat: n[0], minLng: n[1], maxLat: n[2], maxLng: n[3] };
  }
  return op === 'near' ? toNear(raw) : toBox(raw);
}

const GEO_FORMAT: Record<string, string> = {
  near: '{"lat","lng","radius"} (metres) or lat,lng,radius',
  within:
    '{"minLat","minLng","maxLat","maxLng"} or minLat,minLng,maxLat,maxLng, not crossing the antimeridian',
};

/** The `location` columns of a collection: the ones `near`/`within` apply to. */
export function buildLocationCols(collectionDef: CollectionDef | null | undefined): Set<string> {
  return new Set(
    normalizeFields(collectionDef)
      .filter((f) => f.name && f.type === 'location')
      .map((f) => f.name),
  );
}

/** A query string's value as the operator takes it. It has no arrays, so
 * `tag[in]=a,b` is the list a,b; a comparison reads a number as one. */
function bracketValue(op: FilterCondition['op'], raw: string): string | string[] | number {
  if (op === 'in' || op === 'not_in') return raw.split(',');
  return NUMERIC_OPS.has(op) && raw !== '' && !Number.isNaN(Number(raw)) ? Number(raw) : raw;
}

const BRACKET_RE = /^([a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)?)\[([a-zA-Z_]+)\]$/;
const NUMERIC_OPS = new Set<FilterCondition['op']>(['gt', 'gte', 'lt', 'lte']);

/** Build the set of columns clients are allowed to sort/filter by. Hitting
 * Postgres with an unknown column surfaces as a 500 ("column X does not
 * exist") — the caller uses this to return a clean 400 at the edge instead.
 * A field type declaring no filter operators (`password`, `computed`) is left
 * out: a predicate or an order on it reads it back through the row count.
 * An `encrypted` field is left out too: its column holds ciphertext, so `eq`
 * never matched and `neq` matched every row. */
export function buildAllowedCols(collectionDef: CollectionDef | null | undefined): Set<string> {
  const rawFields = normalizeFields(collectionDef).filter(
    (f) =>
      f.name &&
      !f.encrypted &&
      !fieldTypeRegistry.get(f.type)?.db.virtual &&
      fieldTypeRegistry.get(f.type)?.api.filterOperators?.length !== 0,
  );
  return new Set<string>([...SYSTEM_COLS, ...rawFields.map((f) => f.name)]);
}

/** The m2m fields of a collection: filterable through their junction only
 * (ADR 0079 d7), never sorted, grouped or aggregated — they have no column. */
export function buildM2mCols(collectionDef: CollectionDef | null | undefined): Set<string> {
  return new Set(
    normalizeFields(collectionDef)
      .filter((f) => f.name && f.type === 'm2m')
      .map((f) => f.name),
  );
}

/** The m2a fields of a collection: filtered by the link they hold (ADR 0090). */
export function buildM2aCols(collectionDef: CollectionDef | null | undefined): Set<string> {
  return new Set(
    normalizeFields(collectionDef)
      .filter((f) => f.name && f.type === 'm2a')
      .map((f) => f.name),
  );
}

/** The fields a condition can go through to another record, `customer.city`
 * (ADR 0085 d2): one that names a collection, or an m2m. */
export function buildRelationCols(collectionDef: CollectionDef | null | undefined): Set<string> {
  return new Set(
    normalizeFields(collectionDef)
      .filter(
        (f) =>
          f.type === 'm2m' ||
          ((f.type === 'm2o' || f.type === 'reference') && !!f.options?.related_collection),
      )
      .map((f) => f.name),
  );
}

/** What an m2m filter answers: linked to it (`eq`), to any (`in`), no link
 * (`null`), some link (`not_null`). */
const LINK_OPS = new Set<FilterCondition['op']>(['eq', 'in', 'null', 'not_null']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An m2m condition, checked: the error, else the condition. A target id that
 * is not a uuid could never match; it is refused rather than cast into a 500. */
function linkCond(field: string, op: string, mapped: FilterCondition['op'], value: unknown) {
  if (!LINK_OPS.has(mapped)) return `Filter operator '${op}' does not apply to '${field}'`;
  const bad = valueError(field, op, mapped, value);
  if (bad) return bad;
  if (mapped === 'null' || mapped === 'not_null') return { op: mapped };
  const ids = mapped === 'in' ? value : [value];
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.some((v) => typeof v !== 'string' || !UUID_RE.test(v))
  ) {
    return `Filter '${op}' on '${field}' takes ${mapped === 'in' ? 'a list of ids' : 'an id'}`;
  }
  return { op: mapped, value: ids };
}

/** One filter object, checked: everything in it holds at once (ADR 0085).
 * `compileFilter` turns it into SQL whole; a reader that cannot apply `any` or
 * `all` must refuse them. */
export interface FilterNode {
  filters: Record<string, FilterCondition | FilterCondition[]>;
  /** Conditions on m2m fields (`m2mCols`), ANDed per field; `eq` and `in`
   * carry the id list. Applied on the junction, never as a column. */
  links: Record<string, FilterCondition[]>;
  /** Conditions on related records, by relation field, all of one relation on
   * the same record (ADR 0085 d3). As the client wrote them, under their dotted
   * names: only `compileFilter` knows the target, and checks them there. */
  related?: Record<string, Record<string, JsonValue>>;
  /** `_or`: at least one of these holds. */
  any?: FilterNode[];
  /** `_and`: each of these holds. */
  all?: FilterNode[];
}

/** Result of `parseFilters`: either the parsed filter, or a 400 error to
 * surface (unknown filter field). */
export type ParseFiltersResult =
  | (FilterNode & {
      ok: true;
      /** `near` on a `vector` field (`vectors`): it orders the rows (ADR 0082). */
      near?: VectorNear;
    })
  | { ok: false; error: string };

/** How much one filter may ask (ADR 0085 d9). */
const MAX_CONDITIONS = 50;
const MAX_GROUP_DEPTH = 3;
const MAX_RELATED = 4;

/** Parse filters from the two supported formats (both can be used together):
 *
 *  1. JSON:    ?filter={"price":{"gt":50},"title":{"like":"pro"}}
 *  2. Bracket: ?price[gt]=50&title[like]=pro  (simpler for curl/browser)
 *
 * Several operators on one field (`?price[gt]=1&price[lt]=9`,
 * `{"price":{"gt":1,"lt":9}}`) are ANDed; the field then maps to an array.
 *
 * When both are provided for the same field, JSON takes precedence. A filter
 * this function cannot apply — an unknown field or operator in either format,
 * or a `filter` that is not a JSON object — is a 400 (returned via `error`),
 * never skipped: a skipped filter answered with every row the caller may read,
 * as if it had matched (ADR 0019 decision 6). An empty operator object
 * (`{field: {}}`) asks for no condition and adds none.
 *
 * In JSON, `_or` and `_and` take a list of filter objects, nested at most
 * `MAX_GROUP_DEPTH` deep (ADR 0085): `{"_or":[{"a":1},{"b":2}]}`. A field name
 * starts with a letter, so neither can be one.
 *
 * `customer.city`, for a field in `relationCols`, is a condition on the related
 * record. It is counted here and checked by `compileFilter`; a reader that passes
 * no `relationCols` refuses it as an unknown field. */
export function parseFilters(
  queryParams: Record<string, string>,
  filterJson: string | undefined,
  allowedCols: Set<string>,
  locationCols: Set<string> = new Set(),
  m2mCols: Set<string> = new Set(),
  vectors: Map<string, number> = new Map(),
  m2aCols: Set<string> = new Set(),
  relationCols: Set<string> = new Set(),
): ParseFiltersResult {
  const { filters, links }: FilterNode = { filters: {}, links: {} };
  const related: NonNullable<FilterNode['related']> = {};
  /** The relation a dotted name goes through, or undefined when it is no such name. */
  const relationOf = (name: string) => {
    const dot = name.indexOf('.');
    const field = name.slice(0, dot);
    return dot > 0 && relationCols.has(field) ? field : undefined;
  };
  const add = (filters: FilterNode['filters'], field: string, cond: FilterCondition) => {
    // Own keys only, as `mapOp`: a field named `constructor` read the inherited
    // function, and it became a condition — a 500 from `buildCondition`.
    const prev = Object.hasOwn(filters, field) ? filters[field] : undefined;
    filters[field] = prev ? [prev, cond].flat() : cond;
  };
  let near: VectorNear | undefined;
  /** A condition on a `vector` field: the error, else null and applied. */
  const vectorCond = (
    node: FilterNode,
    field: string,
    op: string,
    mapped: FilterCondition['op'],
    value: unknown,
    inGroup = false,
  ) => {
    if (mapped === 'null' || mapped === 'not_null') {
      const bad = valueError(field, op, mapped, value);
      if (bad) return bad;
      add(node.filters, field, { op: mapped });
      return null;
    }
    if (mapped !== 'near') return `Filter operator '${op}' does not apply to '${field}'`;
    if (inGroup)
      return `'near' on '${field}' orders the rows, so it stands outside '_or' and '_and'`;
    if (near) return "Only one 'near' on a vector field per request";
    const parsed = parseVectorNear(field, vectors.get(field)!, value);
    if (typeof parsed === 'string') return parsed;
    near = parsed;
    return null;
  };
  /** Whether `op` on `field` is an m2a field's own, not `null` or `not_null`. */
  const isAnyLink = (field: string, mapped: FilterCondition['op']) =>
    m2aCols.has(field) && mapped !== 'null' && mapped !== 'not_null';
  /** A geo operator on a non-`location` field, a non-geo one on a `location`
   * field, or a malformed geo value: the error, else null. */
  const geoError = (field: string, op: string, mapped: FilterCondition['op'], value: unknown) => {
    if (locationCols.has(field) ? !LOCATION_OPS.has(mapped) : GEO_OPS.has(mapped)) {
      return `Filter operator '${op}' does not apply to '${field}'`;
    }
    if (GEO_OPS.has(mapped) && value === null) {
      return `Malformed '${op}' on '${field}': ${GEO_FORMAT[mapped]}`;
    }
    return null;
  };

  // Format 2: bracket syntax — parse before JSON so JSON can override
  for (const [paramKey, paramVal] of Object.entries(queryParams)) {
    const m = BRACKET_RE.exec(paramKey);
    if (!m) {
      // `my-field[near]`, `a[b][c]`: shaped like a filter but unparseable.
      if (paramKey.includes('['))
        return { ok: false, error: `Malformed filter key: '${paramKey}'` };
      continue;
    }
    const [, field, op] = m;
    const relation = relationOf(field);
    if (relation) {
      const mapped = mapOp(op);
      if (!mapped) return { ok: false, error: unknownOp(field, op) };
      const group = related[relation] ?? {};
      const ops = group[field] as Record<string, JsonValue> | undefined;
      related[relation] = {
        ...group,
        [field]: { ...ops, [op]: bracketValue(mapped, paramVal) },
      };
      continue;
    }
    const isLink = m2mCols.has(field);
    if (!allowedCols.has(field) && !isLink) {
      return { ok: false, error: `Unknown filter field: '${field}'` };
    }
    const mappedOp = mapOp(op);
    if (!mappedOp) return { ok: false, error: unknownOp(field, op) };
    if (isLink) {
      const cond = linkCond(
        field,
        op,
        mappedOp,
        mappedOp === 'in' ? paramVal.split(',') : paramVal,
      );
      if (typeof cond === 'string') return { ok: false, error: cond };
      links[field] = [...(Object.hasOwn(links, field) ? links[field]! : []), cond];
      continue;
    }
    if (vectors.has(field)) {
      const bad = vectorCond({ filters, links }, field, op, mappedOp, paramVal);
      if (bad) return { ok: false, error: bad };
      continue;
    }
    if (isAnyLink(field, mappedOp)) {
      const cond = anyLinkCond(field, op, paramVal);
      if (typeof cond === 'string') return { ok: false, error: cond };
      add(filters, field, cond);
      continue;
    }
    const value = GEO_OPS.has(mappedOp)
      ? geoValue(mappedOp, paramVal)
      : bracketValue(mappedOp, paramVal);
    const bad = geoError(field, op, mappedOp, value) ?? valueError(field, op, mappedOp, value);
    if (bad) return { ok: false, error: bad };
    add(filters, field, { op: mappedOp, value });
  }

  /** One filter object into `node`; the error, else null. */
  const readObject = (raw: unknown, node: FilterNode, depth: number): string | null => {
    for (const [key, value] of Object.entries(raw as Record<string, JsonValue>)) {
      if (key === '_or' || key === '_and') {
        if (depth === MAX_GROUP_DEPTH) {
          return `'_or' and '_and' nest at most ${MAX_GROUP_DEPTH} deep`;
        }
        if (!Array.isArray(value) || value.length === 0) {
          return `'${key}' takes a list of filter objects`;
        }
        const members: FilterNode[] = [];
        for (const item of value) {
          if (typeof item !== 'object' || item === null || Array.isArray(item)) {
            return `'${key}' takes a list of filter objects`;
          }
          const member: FilterNode = { filters: {}, links: {} };
          const bad = readObject(item, member, depth + 1);
          if (bad) return bad;
          // One with no condition matches every row, and so would its `_or`.
          if (conditionCount(member) === 0) {
            return `'${key}' holds an object with no condition`;
          }
          members.push(member);
        }
        node[key === '_or' ? 'any' : 'all'] = members;
        continue;
      }
      const relation = relationOf(key);
      if (relation) {
        node.related = {
          ...node.related,
          [relation]: { ...node.related?.[relation], [key]: value },
        };
        continue;
      }
      if (m2mCols.has(key)) {
        const ops =
          typeof value === 'object' && value !== null && !Array.isArray(value)
            ? Object.entries(value)
            : [['eq', value] as const];
        const conds: FilterCondition[] = [];
        for (const [op, val] of ops) {
          const mappedOp = mapOp(op);
          if (!mappedOp) return unknownOp(key, op);
          const cond = linkCond(key, op, mappedOp, val);
          if (typeof cond === 'string') return cond;
          conds.push(cond);
        }
        if (conds.length) node.links[key] = conds;
        continue;
      }
      if (!allowedCols.has(key)) return `Unknown filter field: '${key}'`;
      if (typeof value === 'object' && value !== null) {
        // `{field: {op: val, ...}}` — every operator applies, as in the
        // bracket form; keeping only the first silently widened the result.
        // No operator (`{field: {}}`) leaves the field as it was.
        if (Array.isArray(value)) return `Filter on '${key}' is a list; use {"in": [...]}`;
        const conds: FilterCondition[] = [];
        for (const [op, val] of Object.entries(value) as [string, JsonValue][]) {
          const mappedOp = mapOp(op);
          if (!mappedOp) return unknownOp(key, op);
          if (vectors.has(key)) {
            const bad = vectorCond(node, key, op, mappedOp, val, depth > 0);
            if (bad) return bad;
            continue;
          }
          if (isAnyLink(key, mappedOp)) {
            const cond = anyLinkCond(key, op, val);
            if (typeof cond === 'string') return cond;
            conds.push(cond);
            continue;
          }
          const value = GEO_OPS.has(mappedOp) ? geoValue(mappedOp, val) : val;
          const bad = geoError(key, op, mappedOp, value) ?? valueError(key, op, mappedOp, value);
          if (bad) return bad;
          conds.push({ op: mappedOp, value });
        }
        if (conds.length) node.filters[key] = conds.length === 1 ? conds[0] : conds;
      } else {
        if (isAnyLink(key, 'eq')) return `Filter operator 'eq' does not apply to '${key}'`;
        const bad = vectors.has(key)
          ? vectorCond(node, key, 'eq', 'eq', value, depth > 0)
          : (geoError(key, 'eq', 'eq', value) ?? valueError(key, 'eq', 'eq', value));
        if (bad) return bad;
        node.filters[key] = { op: 'eq', value };
      }
    }
    return null;
  };

  // Format 1: JSON (overrides bracket for same field)
  const root: FilterNode = {
    filters,
    links,
    ...(Object.keys(related).length > 0 && { related }),
  };
  if (filterJson) {
    let raw: unknown;
    try {
      raw = JSON.parse(filterJson);
    } catch {
      return { ok: false, error: MALFORMED_FILTER };
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return { ok: false, error: MALFORMED_FILTER };
    }
    const bad = readObject(raw, root, 0);
    if (bad) return { ok: false, error: bad };
  }
  if (conditionCount(root) > MAX_CONDITIONS) {
    return { ok: false, error: `A filter holds at most ${MAX_CONDITIONS} conditions` };
  }
  if (relatedCount(root) > MAX_RELATED) {
    return { ok: false, error: `A filter asks about at most ${MAX_RELATED} related records` };
  }

  return { ok: true, ...root, ...(near ? { near } : {}) };
}

/** The conditions of a filter object, groups included. */
function conditionCount(node: FilterNode): number {
  return (
    Object.values(node.filters).flat().length +
    Object.values(node.links).flat().length +
    Object.values(node.related ?? {})
      .flatMap((conds) => Object.values(conds))
      .reduce<number>((n, c) => n + operatorCount(c), 0) +
    [...(node.any ?? []), ...(node.all ?? [])].reduce((n, m) => n + conditionCount(m), 0)
  );
}

/** The conditions a field's JSON value holds: one per operator, or an `eq`. */
const operatorCount = (value: JsonValue): number =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.keys(value).length
    : 1;

/** How many related records a filter asks about: one per relation and filter object. */
export function relatedCount(node: FilterNode): number {
  return (
    Object.keys(node.related ?? {}).length +
    [...(node.any ?? []), ...(node.all ?? [])].reduce((n, m) => n + relatedCount(m), 0)
  );
}

/** A keyset position: the id and sort-column value of a row the walk read. */
export interface DecodedCursor {
  id: string;
  val: JsonValue;
}

/**
 * The cursor of a first page on which entity access left no row: the walk
 * resumes from the start. It names no row, so it is not sealed.
 */
export const START_CURSOR = Buffer.from('{"start":true}').toString('base64url');

/** What a cursor is bound to: a cursor opens only for the walk it was issued in. */
export interface CursorBinding {
  collection: string;
  sort: string;
  desc: boolean;
}

/**
 * Keys for sealed tokens (ADR 0021), derived on every call by HKDF-SHA256 from
 * BETTER_AUTH_SECRET, so a rotated secret refuses what the old one sealed.
 */
function keys(): { enc: Buffer; iv: Buffer } {
  const secret = currentAuthSecret();
  if (!secret) throw new Error('BETTER_AUTH_SECRET is required to seal cursors');
  const derive = (info: string) => Buffer.from(hkdfSync('sha256', secret, '', info, 32));
  return { enc: derive('zveltio:list-cursor:v1'), iv: derive('zveltio:cursor-iv:v1') };
}

/**
 * Seal `value` for `aad` (ADR 0021): AES-256-GCM, `iv | tag | ciphertext`,
 * base64url. The IV is synthetic — an HMAC of the AAD and the plaintext — so
 * one position always seals to one token: a client (and the sync fail-safe)
 * can tell an unchanged cursor, and only identical plaintexts share an IV.
 */
export function sealToken(value: unknown, aad: string): string {
  const { enc, iv: ivKey } = keys();
  const plain = Buffer.from(JSON.stringify(value), 'utf8');
  const iv = createHmac('sha256', ivKey)
    .update(aad)
    .update('\0')
    .update(plain)
    .digest()
    .subarray(0, 12);
  const cipher = createCipheriv('aes-256-gcm', enc, iv);
  cipher.setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

/** What `sealToken` sealed for this `aad`, or undefined for anything else. */
export function openToken(token: string, aad: string): unknown {
  try {
    const raw = Buffer.from(token, 'base64url');
    if (raw.length < 29) return undefined;
    const decipher = createDecipheriv('aes-256-gcm', keys().enc, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(
      Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'),
    );
  } catch {
    return undefined;
  }
}

const aad = (b: CursorBinding) => `${b.collection}\0${b.sort}\0${b.desc ? 'd' : 'a'}`;

/**
 * Seal a list position (ADR 0021). The position may be a row the caller may
 * not see (the walk stopped at its read ceiling), so the caller can neither
 * read it nor write one.
 */
export function sealCursor(pos: DecodedCursor, bind: CursorBinding): string {
  return sealToken(pos, aad(bind));
}

/**
 * Open a cursor: `'start'` for START_CURSOR, the position for one this engine
 * sealed for the same walk, null for anything else — missing, tampered, from
 * before ADR 0021, under a rotated secret, bound to another collection or sort.
 * The caller treats null as a malformed cursor (offset from page 1).
 */
export function openCursor(
  cursor: string | undefined,
  bind: CursorBinding,
): DecodedCursor | 'start' | null {
  if (!cursor) return null;
  if (cursor === START_CURSOR) return 'start';
  const decoded = openToken(cursor, aad(bind));
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) return null;
  const { id, val } = decoded as { id?: unknown; val?: JsonValue };
  if (typeof id === 'string' && id && val !== undefined) return { id, val };
  return null;
}
