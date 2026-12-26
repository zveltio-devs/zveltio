/**
 * A client's filter as SQL, in one place for every reader: the list, the
 * aggregate, and sync, which asks each row whether it matches (ADR 0084).
 */

import { type RawBuilder, sql } from 'kysely';
import { buildCondition, type FilterCondition, textCondition } from '../../db/dynamic.js';
import type { Database } from '../../db/index.js';
import { toJsonb } from '../jsonb.js';
import type { CollectionDef, CollectionField, JsonValue, RequestUser } from './types.js';
import { checkAccess } from './auth.js';
import { DDLManager, SYSTEM_COLUMNS } from './ddl-manager.js';
import { fieldTypeRegistry } from './field-type-registry.js';
import { linkCondition, type M2mField, m2mFields } from './m2m-read.js';
import { normalizeFields } from './shape.js';
import {
  buildAllowedCols,
  buildLocationCols,
  buildM2aCols,
  buildM2mCols,
  buildRelationCols,
  type FilterNode,
  type ParseFiltersResult,
  parseFilters,
} from './query-parse.js';
import { collectionScopeId, type ReadScope, readScope } from './read-scope.js';
import { vectorCols } from './vector-near.js';
import { selectReadable } from './write-pipeline.js';

/** Who asks: a condition on a related record runs under that collection's read
 * gate, for this caller (ADR 0085 d5). */
export interface FilterReader {
  user: RequestUser;
  authType: 'session' | 'api_key' | 'anonymous';
}

/** A filter that cannot be applied: a 400, with a `code` where a client can act on it. */
type Refusal = { ok: false; error: string; code?: string };

const nodesOf = (n: FilterNode): FilterNode[] => [
  n,
  ...[...(n.any ?? []), ...(n.all ?? [])].flatMap(nodesOf),
];

/** Whether an m2m field is named anywhere in the filter, itself or as a way to its target. */
const hasLinks = (n: FilterNode): boolean =>
  nodesOf(n).some((x) => Object.keys(x.links).length > 0 || x.related !== undefined);

/** Columns Postgres compares with a number as it is. A `real` one is not: the
 * number arrives as a `double precision`, and no `real` 0.1 equals that 0.1. */
const NUMBER_COLUMN = /^(smallint|integer|bigint|numeric|double precision)$/;
const WHOLE_COLUMN = /^(smallint|integer|bigint)$/;

/** Column types with no `=` or no order a client could use: they answer the
 * text operators and `null` only. */
const NOT_COMPARED = new Set(['xml', 'tsvector', 'GEOMETRY', 'bytea']);
const COMPARISONS = new Set<FilterCondition['op']>([
  'eq',
  'neq',
  'lt',
  'lte',
  'gt',
  'gte',
  'in',
  'not_in',
]);

const LIST_OPS = new Set<FilterCondition['op']>(['in', 'not_in']);

/** Whether `ORDER BY` this column is refused by Postgres. */
export const hasNoOrder = (columnType: string | undefined): boolean =>
  columnType === 'xml' || columnType === 'point';

/**
 * The condition with its value as this column compares it. The driver sends a
 * number or a boolean with its own type, and `text = 5` or `date > 2024` has no
 * operator: a 500 for `?title[eq]=5` as JSON. Sent as text it is read as the
 * column's type, so it matches or is a 400 like any other malformed value.
 *
 * A fraction beside a whole-number column says it is a `numeric`: `qty < 5.5`
 * has an answer, but read as the column's type (the `pg` driver, or a value from
 * the query string) it is not a bigint.
 */
function asCompared(cond: FilterCondition, columnType: string | undefined): FilterCondition {
  const one = (v: unknown) =>
    typeof v === 'boolean' ||
    (typeof v === 'number' && !(columnType && NUMBER_COLUMN.test(columnType)))
      ? String(v)
      : v;
  if (!COMPARISONS.has(cond.op)) return cond;
  if (Array.isArray(cond.value)) return { ...cond, value: cond.value.map(one) };
  if (columnType && WHOLE_COLUMN.test(columnType) && /^-?\d+\.\d+$/.test(String(cond.value))) {
    return { ...cond, value: sql`${String(cond.value)}::numeric` };
  }
  return { ...cond, value: one(cond.value) };
}

/** The columns every table has that hold a moment; the declared ones say their type. */
const SYSTEM_MOMENTS = ['created_at', 'updated_at'] as const;

/**
 * A comparison with a moment, or null when `cond` is not one. Postgres keeps
 * microseconds and the API answers milliseconds, so the `updated_at` a client
 * read equalled no row, and `lte` left out the row it came from. A value written
 * to the millisecond therefore stands for that whole millisecond, in every
 * operator; one with more digits is the exact moment.
 */
function momentCondition(field: string, cond: FilterCondition): RawBuilder<boolean> | null {
  const is = (op: FilterCondition['op'], value: unknown) => buildCondition(field, { op, value });
  const exact = (v: unknown) => /\.\d{4,}/.test(String(v));
  const next = (v: unknown) => sql`(${v}::timestamptz + interval '1 millisecond')`;
  const during = (v: unknown) =>
    exact(v) ? is('eq', v) : sql<boolean>`(${is('gte', v)} AND ${is('lt', next(v))})`;
  const { op, value } = cond;
  if (op === 'in' || op === 'not_in') {
    const values = [value].flat();
    if (values.length === 0) return null;
    const any = sql<boolean>`(${sql.join(values.map(during), sql` OR `)})`;
    return op === 'in' ? any : sql<boolean>`NOT ${any}`;
  }
  if (op === 'eq') return during(value);
  if (op === 'neq') return sql<boolean>`NOT ${during(value)}`;
  if (exact(value)) return null;
  if (op === 'gt') return is('gte', next(value));
  if (op === 'lte') return is('lt', next(value));
  return null;
}

/** A comparison on a `jsonb` column: the value is the JSON it is, a list or a number too. */
function asJson(cond: FilterCondition): FilterCondition {
  const value = LIST_OPS.has(cond.op)
    ? sql`ARRAY[${sql.join([cond.value].flat().map(toJsonb))}]::jsonb[]`
    : toJsonb(cond.value);
  return { ...cond, value };
}

/**
 * What `parseFilters` read, as conditions to AND onto a query on the source
 * table, groups and m2m links included (ADR 0085): the only way from a parsed
 * filter to SQL, so no reader applies half of one. An m2m field whose relation
 * is not an engine junction answers as an unknown field.
 *
 * `related`: the filter reads another collection, so its answer changes with
 * writes to that one, and its cost is the caller's to choose (ADR 0085 d9, d10):
 * the reader runs it under the ceiling and does not cache it. `prefix` is how the
 * client named this collection's fields, for the refusals.
 */
export async function compileFilter(
  db: Database,
  def: CollectionDef,
  root: FilterNode,
  reader?: FilterReader,
  prefix = '',
): Promise<{ ok: true; where: RawBuilder<boolean>[]; related: boolean } | Refusal> {
  const m2m =
    hasLinks(root) && def.name
      ? await m2mFields(db, def.name, (def.fields ?? []) as CollectionField[])
      : [];
  const columnOf = new Map(
    normalizeFields(def).map((f) => [f.name, fieldTypeRegistry.get(f.type)?.db.columnType]),
  );
  for (const f of SYSTEM_MOMENTS) columnOf.set(f, 'timestamptz');
  const m2a = buildM2aCols(def);
  const related = new Map<object, RawBuilder<boolean> | null>();
  for (const node of nodesOf(root)) {
    for (const [field, conds] of Object.entries(node.related ?? {})) {
      const got = await relatedCondition(db, def, m2m, field, conds, reader);
      if (got && 'ok' in got) return got;
      related.set(conds, got);
    }
  }
  let unknown: string | undefined;
  let refused: string | undefined;
  const conditions = (node: FilterNode): RawBuilder<boolean>[] => {
    const out = Object.entries(node.filters).flatMap(([field, conds]) =>
      [conds].flat().map((cond) => {
        const type = columnOf.get(field);
        if (type && COMPARISONS.has(cond.op)) {
          if (NOT_COMPARED.has(type) || (type.endsWith('[]') && LIST_OPS.has(cond.op))) {
            refused ??= `Filter operator '${cond.op}' does not apply to '${prefix}${field}'`;
          }
        }
        // An emptied one holds JSON's null, which is a value to Postgres.
        if (m2a.has(field) && (cond.op === 'null' || cond.op === 'not_null')) {
          const list = sql<boolean>`coalesce(jsonb_typeof(${sql.id(field)}) = 'array', false)`;
          return cond.op === 'null' ? sql<boolean>`NOT ${list}` : list;
        }
        if (type === 'jsonb' && COMPARISONS.has(cond.op))
          return buildCondition(field, asJson(cond));
        const compared = asCompared(cond, type);
        return (
          textCondition(field, cond) ||
          (type === 'timestamptz' && momentCondition(field, compared)) ||
          buildCondition(field, compared)
        );
      }),
    );
    for (const [field, conds] of Object.entries(node.links)) {
      const link = m2m.find((x) => x.field === field);
      if (!link) unknown ??= field;
      else out.push(...conds.map((cond) => linkCondition(link, cond)));
    }
    for (const conds of Object.values(node.related ?? {})) {
      const cond = related.get(conds);
      if (cond) out.push(cond);
    }
    for (const member of node.all ?? []) out.push(...conditions(member));
    if (node.any) {
      const members = node.any.map((m) => sql`(${sql.join(conditions(m), sql` AND `)})`);
      out.push(sql<boolean>`(${sql.join(members, sql` OR `)})`);
    }
    return out;
  };
  const where = conditions(root);
  if (refused !== undefined) return { ok: false, error: refused };
  return unknown === undefined
    ? { ok: true, where, related: related.size > 0 }
    : unknownField(prefix + unknown);
}

const unknownField = (name: string): Refusal => ({
  ok: false,
  error: `Unknown filter field: '${name}'`,
});

/** `parseFilters` over what this caller may filter `def` by, each field named
 * with `prefix` before it. */
function parseFor(
  def: CollectionDef,
  readable: ReadScope['readable'],
  filter: object,
  { prefix = '', relations = false }: { prefix?: string; relations?: boolean },
): ParseFiltersResult {
  const named = (cols: Iterable<string>) =>
    new Set([...cols].filter(readable).map((f) => prefix + f));
  return parseFilters(
    {},
    JSON.stringify(filter),
    named(buildAllowedCols(def)),
    named(buildLocationCols(def)),
    named(buildM2mCols(def)),
    new Map(
      [...vectorCols(normalizeFields(def))]
        .filter(([f]) => readable(f))
        .map(([f, size]) => [prefix + f, size]),
    ),
    named(buildM2aCols(def)),
    relations ? named(buildRelationCols(def)) : undefined,
  );
}

/**
 * The conditions on one related record (ADR 0085 slice b) as one on the source
 * row: its link is among the target rows the caller may read that meet them. So
 * a record the caller may not read is as if there were none, whatever the
 * operator, and no answer or total tells it from one whose value differs.
 *
 * The target's whole read gate is asked, as a list of the target would. A target
 * the caller may not read, and a column of it they may not, answer as a field
 * that does not exist. Null: no condition was asked.
 *
 * `IN`, never `EXISTS`: inside an `_or`, PostgreSQL asks an `EXISTS` again for
 * each row, 340 ms against 40 over 100 000 orders.
 */
async function relatedCondition(
  db: Database,
  def: CollectionDef,
  m2m: M2mField[],
  field: string,
  conds: Record<string, JsonValue>,
  reader: FilterReader | undefined,
): Promise<RawBuilder<boolean> | Refusal | null> {
  const unknown = () => unknownField(Object.keys(conds)[0]!);
  const link = m2m.find((x) => x.field === field);
  const own = normalizeFields(def).find((f) => f.name === field);
  const target = own?.type === 'm2m' ? link?.targetCollection : own?.options?.related_collection;
  if (!reader || !target) return unknown();
  const targetDef = (await DDLManager.getCollection(db, target)) as CollectionDef | null;
  if (!targetDef || !(await checkAccess(db, reader.user, target, 'read'))) return unknown();
  if (targetDef.source_type === 'virtual') {
    return {
      ok: false,
      error: `related_filter_unavailable: '${field}' points at a virtual collection`,
      code: 'related_filter_unavailable',
    };
  }

  const scope = await readScope(db, target, reader.user, reader.authType);
  const prefix = `${field}.`;
  const parsed = parseFor(targetDef, scope.readable, conds, { prefix });
  if (!parsed.ok) return parsed;
  if (parsed.near) {
    return { ok: false, error: `'near' on '${parsed.near.field}' orders rows, not related ones` };
  }
  // A subquery sees the outer row's columns too: a rule on a field the target no
  // longer has would silently be asked of the source row. A list of it fails.
  const columns = new Set([
    ...SYSTEM_COLUMNS,
    'tenant_id',
    ...normalizeFields(targetDef).map((f) => f.name),
  ]);
  if (scope.entityChecks || scope.rls.some((r) => !columns.has(r.field))) {
    return {
      ok: false,
      error: `related_filter_unavailable: the read rules of '${field}' cannot be asked in a filter`,
      code: 'related_filter_unavailable',
    };
  }
  const short = <T>(node: Record<string, T>) =>
    Object.fromEntries(Object.entries(node).map(([k, v]) => [k.slice(prefix.length), v]));
  const inner = await compileFilter(
    db,
    targetDef,
    { filters: short(parsed.filters), links: short(parsed.links) },
    undefined,
    prefix,
  );
  if (!inner.ok) return inner;
  if (inner.where.length === 0) return null;

  let ids = (await selectReadable(db, scope.table)).clearSelect().select('id');
  // For the index only, as on the list: the policy decides.
  const unit = await collectionScopeId(db, target);
  if (unit) ids = ids.where('tenant_id', '=', unit);
  for (const cond of inner.where) ids = ids.where(cond);
  const matching = scope.query(ids);
  if (!link) return sql<boolean>`${sql.id(field)} IN ${matching}`;
  return sql<boolean>`id IN (SELECT ${sql.id(link.sourceColumn)} FROM ${sql.table(link.junction)}
    WHERE ${sql.id(link.targetColumn)} IN ${matching})`;
}

/** Whether rows can be ordered by `field`: a column a client may name, of a type with an order. */
export const isSortable = (def: CollectionDef, field: string): boolean =>
  buildAllowedCols(def).has(field) &&
  !hasNoOrder(
    fieldTypeRegistry.get(normalizeFields(def).find((f) => f.name === field)?.type ?? '')?.db
      .columnType,
  );

/**
 * The list's grammar and refusals; `near` is refused, being an order and no
 * condition. `where` holds the conditions to AND, which an index can serve;
 * `matches` is them as one answer per row.
 */
export async function rowFilter(
  db: Database,
  def: CollectionDef,
  scope: ReadScope,
  filter: object,
  /** Without one, a condition on a related record is refused. */
  reader?: FilterReader,
): Promise<
  | { ok: true; where: RawBuilder<boolean>[]; matches: RawBuilder<boolean>; related: boolean }
  | Refusal
> {
  const parsed = parseFor(def, scope.readable, filter, { relations: !!reader });
  if (!parsed.ok) return parsed;
  if (parsed.near) return { ok: false, error: "'near' orders rows, it does not choose them" };
  const compiled = await compileFilter(db, def, parsed, reader);
  if (!compiled.ok) return compiled;
  // A comparison with NULL is NULL: the row does not match.
  return {
    ...compiled,
    matches: compiled.where.length
      ? sql<boolean>`coalesce(${sql.join(compiled.where, sql` AND `)}, false)`
      : sql<boolean>`true`,
  };
}
