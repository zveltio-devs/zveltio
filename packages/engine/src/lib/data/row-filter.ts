/**
 * A client's filter as SQL, in one place for every reader: the list, the
 * aggregate, and sync, which asks each row whether it matches (ADR 0084).
 */

import { type RawBuilder, sql } from 'kysely';
import { buildCondition } from '../../db/dynamic.js';
import type { Database } from '../../db/index.js';
import type { CollectionDef, CollectionField } from './types.js';
import { linkCondition, m2mFields } from './m2m-read.js';
import { normalizeFields } from './shape.js';
import {
  buildAllowedCols,
  buildLocationCols,
  buildM2mCols,
  type FilterNode,
  parseFilters,
} from './query-parse.js';
import type { ReadScope } from './read-scope.js';
import { vectorCols } from './vector-near.js';

/** Whether an m2m field is named anywhere in the filter. */
const hasLinks = (n: FilterNode): boolean =>
  Object.keys(n.links).length > 0 || [...(n.any ?? []), ...(n.all ?? [])].some(hasLinks);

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
  let unknown: string | undefined;
  const conditions = (node: FilterNode): RawBuilder<boolean>[] => {
    const out = Object.entries(node.filters).flatMap(([field, conds]) =>
      [conds].flat().map((cond) => buildCondition(field, cond)),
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
  return unknown === undefined
    ? { ok: true, where }
    : { ok: false, error: `Unknown filter field: '${unknown}'` };
}

/** The list's grammar and refusals; `near` is refused, being an order and no condition. */
export async function rowFilter(
  db: Database,
  def: CollectionDef,
  scope: ReadScope,
  filter: object,
): Promise<{ ok: true; matches: RawBuilder<boolean> } | { ok: false; error: string }> {
  const parsed = parseFilters(
    {},
    JSON.stringify(filter),
    new Set([...buildAllowedCols(def)].filter(scope.readable)),
    buildLocationCols(def),
    new Set([...buildM2mCols(def)].filter(scope.readable)),
    new Map([...vectorCols(normalizeFields(def))].filter(([f]) => scope.readable(f))),
  );
  if (!parsed.ok) return parsed;
  if (parsed.near) return { ok: false, error: "'near' orders rows, it does not choose them" };
  const compiled = await compileFilter(db, def, parsed);
  if (!compiled.ok) return compiled;
  // A comparison with NULL is NULL: the row does not match.
  return {
    ok: true,
    matches: compiled.where.length
      ? sql<boolean>`coalesce(${sql.join(compiled.where, sql` AND `)}, false)`
      : sql<boolean>`true`,
  };
}
