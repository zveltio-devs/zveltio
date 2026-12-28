/**
 * The index an "own records" row rule needs.
 *
 * A rule such as `created_by eq user_id` is a filter on every read of its
 * collection. Without an index on its column a list walks the unit's rows newest
 * first and drops everyone else's until the page is full, so it slowed down with
 * every record the others added. On 320 000 records of 500 people a page took
 * 24 ms for one of them and 73 ms, total included, for a newcomer with five
 * records; with the index, 5 ms for both. (Whose many records are all older than
 * everyone else's still walks: the planner assumes they are spread evenly.)
 *
 * Only `eq` on the caller's id or email: those pick one person's rows. A role or a
 * fixed value matches a large share of a table, where an index saves nothing.
 */
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { indexName } from '../pg-identifier.js';

/**
 * The statements for the missing indexes, of one collection or of all.
 *
 * The rule's column goes first and the unit second: a collection read across units
 * has no single unit to seek by, and still finds the person's rows. `created_at`
 * and `id` keep a unit's page in the list's own order. An index that begins with
 * the same two columns the other way round (a field marked `indexed`) serves as
 * well and is not doubled.
 * Found by definition, not by name: a renamed column keeps its index's old name.
 */
export async function missingRuleIndexes(db: Database, collection?: string): Promise<string[]> {
  const { rows } = await sql<{ tbl: string; col: string; folded: boolean }>`
    WITH wanted AS (
      SELECT DISTINCT c.oid AS rel, c.relname AS tbl, a.attname AS col,
             p.filter_value_source = 'user_email' AS folded
        FROM zvd_rls_policies p
        JOIN zvd_collections zc ON p.collection IN (zc.name, '*')
        JOIN pg_class c ON c.oid = to_regclass(quote_ident('zvd_' || zc.name)) AND c.relkind = 'r'
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = p.filter_field
                           AND NOT a.attisdropped
       WHERE p.is_enabled AND p.filter_op = 'eq'
         AND p.filter_value_source IN ('user_id', 'user_email')
         AND a.atttypid IN ('text'::regtype, 'varchar'::regtype, 'uuid'::regtype)
         AND (p.filter_value_source = 'user_id' OR a.atttypid <> 'uuid'::regtype)
         AND (SELECT count(*) FROM pg_attribute s
               WHERE s.attrelid = c.oid AND s.attname IN ('tenant_id', 'created_at')
                 AND NOT s.attisdropped) = 2
         ${collection === undefined ? sql`` : sql`AND zc.name = ${collection}`}
    )
    SELECT tbl, col, folded FROM wanted w
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_index i,
              LATERAL (SELECT pg_get_indexdef(i.indexrelid, 1, false) AS k1,
                              pg_get_indexdef(i.indexrelid, 2, false) AS k2) k
        WHERE i.indrelid = w.rel AND i.indisvalid AND i.indpred IS NULL
          AND CASE WHEN w.folded
                THEN k.k2 = 'tenant_id' AND k.k1 IN (
                       'lower(' || quote_ident(w.col) || ')',
                       'lower((' || quote_ident(w.col) || ')::text)')
                ELSE (k.k1, k.k2) IN ((quote_ident(w.col), 'tenant_id'),
                                      ('tenant_id', quote_ident(w.col)))
              END)
     ORDER BY 1, 2, 3
  `.execute(db);
  return rows
    .filter((r) => /^[a-z_][a-z0-9_]*$/i.test(r.col))
    .map((r) => {
      const name = indexName(r.tbl, `${r.folded ? 'rule_email' : 'rule'}_${r.col}`);
      const key = r.folded ? `lower("${r.col}")` : `"${r.col}"`;
      return `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${name}" ON "${r.tbl}" (${key}, tenant_id, created_at DESC, id DESC)`;
    });
}
