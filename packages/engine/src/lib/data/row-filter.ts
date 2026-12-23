/**
 * A client's `?filter=` object as ONE boolean expression, for a reader that asks
 * each row whether it matches instead of leaving out those that do not: sync
 * pull sends a changed row that no longer matches as a removal (ADR 0084).
 */

import { type RawBuilder, sql } from 'kysely';
import { buildCondition } from '../../db/dynamic.js';
import type { Database } from '../../db/index.js';
import type { CollectionDef } from './types.js';
import { linkFilter } from './m2m-read.js';
import { normalizeFields } from './shape.js';
import { buildAllowedCols, buildLocationCols, buildM2mCols, parseFilters } from './query-parse.js';
import type { ReadScope } from './read-scope.js';
import { vectorCols } from './vector-near.js';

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
  const links = await linkFilter(db, def, parsed.links);
  if (!links.ok) return links;

  const exprs = Object.entries(parsed.filters).flatMap(([field, conds]) =>
    [conds].flat().map((cond) => buildCondition(field, cond)),
  );
  const collect = {
    where(e: RawBuilder<boolean>) {
      exprs.push(e);
      return collect;
    },
  };
  links.apply(collect);
  // A comparison with NULL is NULL: the row does not match.
  return {
    ok: true,
    matches: exprs.length
      ? sql<boolean>`coalesce(${sql.join(exprs, sql` AND `)}, false)`
      : sql<boolean>`true`,
  };
}
