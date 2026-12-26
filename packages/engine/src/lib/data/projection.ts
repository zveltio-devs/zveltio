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

const unknown = (name: string): Projection => ({ ok: false, error: `Unknown field: '${name}'` });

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

/**
 * Reads `fields=a,b,rel.c`. `rel.c` narrows the row `?expand=rel` adds; a
 * relation expanded without one keeps its whole row. `id` always stays.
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

  const columns = columnsOf(def);
  const own = new Set(['id']);
  const nested = new Map<string, Set<string>>();
  for (const name of names) {
    const dot = name.indexOf('.');
    const field = dot === -1 ? name : name.slice(0, dot);
    if (!columns.has(field) || !readable(field)) return unknown(name);
    if (dot === -1) {
      own.add(field);
      continue;
    }
    if (!expandPlan.some((e) => e.field === field)) {
      return { ok: false, error: `'${name}' needs expand=${field}` };
    }
    if (expandPlan.some((e) => e.field === field && e.m2a)) {
      return {
        ok: false,
        error: `'${name}' names one field of records of several collections; use ${field}`,
      };
    }
    const inner = nested.get(field) ?? new Set(['id', '_label']);
    nested.set(field, inner.add(name.slice(dot + 1)));
  }

  for (const [field, inner] of nested) {
    const target = expandPlan.find((e) => e.field === field)!.targetCollection;
    // No read on the target: the expansion adds nothing, whatever was named, so
    // there is nothing to check the names against.
    if (!(await checkAccess(db, user, target, 'read').catch(() => false))) continue;
    const targetColumns = columnsOf(
      (await DDLManager.getCollection(db, target)) as CollectionDef | null,
    );
    const scope = await readScope(db, target, user, authType);
    for (const name of inner) {
      if (name === 'id' || name === '_label') continue;
      if (!targetColumns.has(name) || !scope.readable(name)) return unknown(`${field}.${name}`);
    }
  }

  const expanded = new Set(expandPlan.map((e) => e.field));
  const keep = new Set([...own, ...[...expanded].map((f) => `${f}_expanded`)]);
  return {
    ok: true,
    wants: (field) => own.has(field) || expanded.has(field),
    apply(row) {
      const out: Record<string, unknown> = pick(row, keep);
      for (const [field, inner] of nested) {
        const key = `${field}_expanded`;
        const value = out[key];
        if (Array.isArray(value)) out[key] = value.map((v) => pick(v as DynamicRow, inner));
        else if (value) out[key] = pick(value as DynamicRow, inner);
      }
      return out as typeof row;
    },
  };
}
