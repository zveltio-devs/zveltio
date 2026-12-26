/**
 * A client's filter as SQL, in one place for every reader: the list, the
 * aggregate, and sync, which asks each row whether it matches (ADR 0084).
 */

import { type RawBuilder, sql } from 'kysely';
import { buildCondition, type FilterCondition, textCondition } from '../../db/dynamic.js';
import type { Database } from '../../db/index.js';
import { toJsonb } from '../jsonb.js';
import type { CollectionDef, CollectionField } from './types.js';
import { fieldTypeRegistry } from './field-type-registry.js';
import { linkCondition, m2mFields } from './m2m-read.js';
import { normalizeFields } from './shape.js';
import {
  buildAllowedCols,
  buildLocationCols,
  buildM2aCols,
  buildM2mCols,
  type FilterNode,
  parseFilters,
} from './query-parse.js';
import type { ReadScope } from './read-scope.js';
import { vectorCols } from './vector-near.js';

/** Whether an m2m field is named anywhere in the filter. */
const hasLinks = (n: FilterNode): boolean =>
  Object.keys(n.links).length > 0 || [...(n.any ?? []), ...(n.all ?? [])].some(hasLinks);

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
 */
export async function compileFilter(
  db: Database,
  def: CollectionDef,
  root: FilterNode,
): Promise<{ ok: true; where: RawBuilder<boolean>[] } | { ok: false; error: string }> {
  const m2m =
    hasLinks(root) && def.name
      ? await m2mFields(db, def.name, (def.fields ?? []) as CollectionField[])
      : [];
  const columnOf = new Map(
    normalizeFields(def).map((f) => [f.name, fieldTypeRegistry.get(f.type)?.db.columnType]),
  );
  for (const f of SYSTEM_MOMENTS) columnOf.set(f, 'timestamptz');
  const m2a = buildM2aCols(def);
  let unknown: string | undefined;
  let refused: string | undefined;
  const conditions = (node: FilterNode): RawBuilder<boolean>[] => {
    const out = Object.entries(node.filters).flatMap(([field, conds]) =>
      [conds].flat().map((cond) => {
        const type = columnOf.get(field);
        if (type && COMPARISONS.has(cond.op)) {
          if (NOT_COMPARED.has(type) || (type.endsWith('[]') && LIST_OPS.has(cond.op))) {
            refused ??= `Filter operator '${cond.op}' does not apply to '${field}'`;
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
    ? { ok: true, where }
    : { ok: false, error: `Unknown filter field: '${unknown}'` };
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
): Promise<
  | { ok: true; where: RawBuilder<boolean>[]; matches: RawBuilder<boolean> }
  | { ok: false; error: string }
> {
  const parsed = parseFilters(
    {},
    JSON.stringify(filter),
    new Set([...buildAllowedCols(def)].filter(scope.readable)),
    buildLocationCols(def),
    new Set([...buildM2mCols(def)].filter(scope.readable)),
    new Map([...vectorCols(normalizeFields(def))].filter(([f]) => scope.readable(f))),
    buildM2aCols(def),
  );
  if (!parsed.ok) return parsed;
  if (parsed.near) return { ok: false, error: "'near' orders rows, it does not choose them" };
  const compiled = await compileFilter(db, def, parsed);
  if (!compiled.ok) return compiled;
  // A comparison with NULL is NULL: the row does not match.
  return {
    ok: true,
    where: compiled.where,
    matches: compiled.where.length
      ? sql<boolean>`coalesce(${sql.join(compiled.where, sql` AND `)}, false)`
      : sql<boolean>`true`,
  };
}
