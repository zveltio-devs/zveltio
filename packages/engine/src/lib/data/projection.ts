/**
 * `?fields=` on the list and on one record: the caller names the columns the
 * answer carries.
 *
 * It narrows the ANSWER, after every read gate has run, and never the query: an
 * entity-access check judges the whole record, and the cursor needs the sort
 * column. So it can only take columns away from what the caller is served.
 */

import type { Database } from '../../db/index.js';
import { checkAccess } from './auth.js';
import { DDLManager, SYSTEM_COLUMNS } from './ddl-manager.js';
import { readScope } from './read-scope.js';
import { INTERNAL_COLUMNS, normalizeFields } from './shape.js';
import type { CollectionDef, DynamicRow, ExpandTarget, RequestUser } from './types.js';

export type Projection =
  | {
      ok: true;
      /** Whether the answer needs this field: named, or expanded. */
      wants(field: string): boolean;
      apply<R extends Record<string, unknown>>(row: R): R;
    }
  | { ok: false; error: string };

const everything: Projection = { ok: true, wants: () => true, apply: (row) => row };

const pick = <R extends Record<string, unknown>>(row: R, keep: Set<string>): R =>
  Object.fromEntries(Object.entries(row).filter(([k]) => keep.has(k))) as R;

/** Every name a read of the collection can answer, hidden ones included. */
const columnsOf = (def: CollectionDef | null | undefined) =>
  new Set(
    [...SYSTEM_COLUMNS, ...normalizeFields(def).map((f) => f.name)].filter(
      (name) => !INTERNAL_COLUMNS.has(name),
    ),
  );

/** One record's columns to keep, and those of the records expanded in it. */
interface Narrowed {
  own: Set<string>;
  keep: Set<string>;
  nested: Map<string, Narrowed>;
}

function narrow<R extends Record<string, unknown>>(row: R, to: Narrowed): R {
  const out: Record<string, unknown> = pick(row, to.keep);
  for (const [field, inner] of to.nested) {
    const key = `${field}_expanded`;
    const value = out[key];
    if (Array.isArray(value)) out[key] = value.map((v) => narrow(v as DynamicRow, inner));
    else if (value) out[key] = narrow(value as DynamicRow, inner);
  }
  return out as R;
}

type Reader = { user: RequestUser; authType: 'session' | 'api_key' | 'anonymous' };

/** The names of one level, checked against its collection; a string is the refusal. */
async function narrowing(
  db: Database,
  names: string[],
  def: CollectionDef | null | undefined,
  readable: (column: string) => boolean,
  plan: ExpandTarget[],
  reader: Reader,
  prefix: string,
): Promise<Narrowed | string> {
  const columns = columnsOf(def);
  const own = new Set(prefix ? ['id', '_label'] : ['id']);
  const inner = new Map<string, string[]>();
  for (const name of names) {
    const dot = name.indexOf('.');
    const field = dot === -1 ? name : name.slice(0, dot);
    const target = plan.find((e) => e.field === field);
    // A collection expanded by its own name is no field, and was read-checked.
    const known = target?.back?.declared === false || (columns.has(field) && readable(field));
    if (!known && !(prefix && name === '_label')) return `Unknown field: '${prefix}${name}'`;
    if (dot === -1) {
      own.add(field);
      continue;
    }
    if (!target) return `'${prefix}${name}' needs expand=${prefix}${field}`;
    if (target.m2a) {
      return `'${prefix}${name}' names one field of records of several collections; use ${prefix}${field}`;
    }
    inner.set(field, [...(inner.get(field) ?? []), name.slice(dot + 1)]);
  }

  const nested = new Map<string, Narrowed>();
  for (const [field, list] of inner) {
    const target = plan.find((e) => e.field === field)!;
    const collection = target.targetCollection;
    // No read on the target: the expansion adds nothing, whatever was named, so
    // there is nothing to check the names against.
    if (!(await checkAccess(db, reader.user, collection, 'read').catch(() => false))) continue;
    const got = await narrowing(
      db,
      list,
      (await DDLManager.getCollection(db, collection)) as CollectionDef | null,
      (await readScope(db, collection, reader.user, reader.authType)).readable,
      target.nested ?? [],
      reader,
      `${prefix}${field}.`,
    );
    if (typeof got === 'string') return got;
    nested.set(field, got);
  }
  const keep = new Set([
    ...own,
    ...plan.flatMap((e) => [`${e.field}_expanded`, ...(e.back ? [`${e.field}_more`] : [])]),
  ]);
  return { own, keep, nested };
}

/**
 * Reads `fields=a,b,rel.c`. `rel.c` narrows the row `?expand=rel` adds, and
 * `rel.next.c` the one `?expand=rel.next` adds to that; a relation expanded
 * without one keeps its whole row. `id` always stays.
 *
 * A name that does not exist and one the caller may not read answer alike, as
 * for a filter or a sort: the refusal must not say that a hidden column exists.
 */
export async function parseProjection(
  db: Database,
  param: string | undefined,
  def: CollectionDef | null | undefined,
  readable: (column: string) => boolean,
  expandPlan: ExpandTarget[],
  user: RequestUser,
  authType: 'session' | 'api_key' | 'anonymous',
): Promise<Projection> {
  if (param === undefined) return everything;
  const names = param
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (names.length === 0) return { ok: false, error: 'fields names no field' };
  const got = await narrowing(db, names, def, readable, expandPlan, { user, authType }, '');
  if (typeof got === 'string') return { ok: false, error: got };
  return {
    ok: true,
    wants: (field) => got.own.has(field) || expandPlan.some((e) => e.field === field),
    apply: (row) => narrow(row, got),
  };
}
