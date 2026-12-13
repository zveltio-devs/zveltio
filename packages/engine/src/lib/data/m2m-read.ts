/**
 * Many-to-many links on read (ADR 0079 d2): an m2m field is the set of target
 * ids its engine junction holds for the row, `string[]` in link order
 * (`created_at, id`), in every answer that carries the row.
 *
 * One grouped query per m2m field over the source ids the read gate already
 * returned, run as the caller: the junction's policies are the source
 * collection's (slice b), so no per-link check. A field whose relation joins
 * through any table but an engine junction is omitted.
 */

import { type RawBuilder, sql } from 'kysely';
import type { FilterCondition } from '../../db/dynamic.js';
import type { Database } from '../../db/index.js';
import { DDLManager, junctionColumns } from './ddl-manager.js';
import type { ColumnAccess } from '../tenancy/index.js';
import type { CollectionDef, CollectionField } from './types.js';

export interface M2mField {
  field: string;
  junction: string;
  sourceColumn: string;
  targetColumn: string;
  targetCollection: string;
}

/** The engine-junction m2m fields of a collection, minus the ones a column permission hides. */
export async function m2mFields(
  db: Database,
  collection: string,
  fields: CollectionField[],
  columns?: ColumnAccess,
): Promise<M2mField[]> {
  const names = fields
    .filter((f) => f.type === 'm2m')
    .map((f) => f.name)
    .filter((n) => !columns || !(columns.hidden.has(n) || columns.hidden.has('*')));
  if (names.length === 0) return [];
  const rows = await db
    .selectFrom('zvd_relations')
    .select(['source_field', 'target_collection', 'junction_table'])
    .where('type', '=', 'm2m')
    .where('source_collection', '=', collection)
    .where('source_field', 'in', names)
    .execute();
  const out: M2mField[] = [];
  for (const r of rows) {
    if (!r.junction_table || !DDLManager.isEngineJunction(r.junction_table)) continue;
    const cols = junctionColumns(collection, r.target_collection);
    out.push({
      field: r.source_field,
      junction: r.junction_table,
      sourceColumn: cols.source,
      targetColumn: cols.target,
      targetCollection: r.target_collection,
    });
  }
  return out;
}

/**
 * Sets `<field>: string[]` on each record (matched by `id`) for every m2m field
 * the caller may read. `columns` omitted: no column filter (a stored copy that
 * is hidden later by its reader).
 */
export async function attachLinks(
  db: Database,
  records: Record<string, unknown>[],
  def: CollectionDef | null | undefined,
  columns?: ColumnAccess,
): Promise<void> {
  if (!def?.name || records.length === 0) return;
  const fields = await m2mFields(db, def.name, (def.fields ?? []) as CollectionField[], columns);
  if (fields.length === 0) return;
  const ids = [
    ...new Set(records.map((r) => r.id).filter((v): v is string => typeof v === 'string')),
  ];
  if (ids.length === 0) return;
  for (const f of fields) {
    // Already carrying the set (a batch read it once): not read again.
    if (records.every((r) => Array.isArray(r[f.field]))) continue;
    const res = await sql<{ s: string; ids: string[] }>`
      SELECT ${sql.id(f.sourceColumn)}::text AS s,
             array_agg(${sql.id(f.targetColumn)}::text ORDER BY created_at, id) AS ids
        FROM ${sql.table(f.junction)}
       WHERE ${sql.id(f.sourceColumn)} IN (${sql.join(ids.map((i) => sql`${i}::uuid`))})
       GROUP BY ${sql.id(f.sourceColumn)}
    `.execute(db);
    const bySource = new Map(res.rows.map((r) => [r.s, r.ids]));
    for (const r of records) r[f.field] = bySource.get(String(r.id)) ?? [];
  }
}

/**
 * The m2m filters `parseFilters` set apart (ADR 0079 d7), as one function that
 * adds them to a query on the source table: `EXISTS` / `NOT EXISTS` on the
 * junction, correlated to the row, run as the caller (the junction's policies
 * are the source's). The junction is read through a derived table exposing
 * only `s` and `t`, so the bare `id` inside it is the outer row's. A field
 * whose relation is not an engine junction answers as an unknown field.
 */
export async function linkFilter(
  db: Database,
  def: CollectionDef,
  links: Record<string, FilterCondition[]>,
): Promise<{ ok: true; apply: <Q>(q: Q) => Q } | { ok: false; error: string }> {
  const names = Object.keys(links);
  if (names.length === 0) return { ok: true, apply: (q) => q };
  if (!def.name) return { ok: false, error: `Unknown filter field: '${names[0]}'` };
  const fields = await m2mFields(db, def.name, (def.fields ?? []) as CollectionField[]);
  const exprs: RawBuilder<boolean>[] = [];
  for (const name of names) {
    const f = fields.find((x) => x.field === name);
    if (!f) return { ok: false, error: `Unknown filter field: '${name}'` };
    const j = sql`(SELECT ${sql.id(f.sourceColumn)} AS s, ${sql.id(f.targetColumn)} AS t FROM ${sql.table(f.junction)}) zv_l`;
    for (const c of links[name]!) {
      exprs.push(
        c.op === 'null'
          ? sql<boolean>`NOT EXISTS (SELECT 1 FROM ${j} WHERE zv_l.s = id)`
          : c.op === 'not_null'
            ? sql<boolean>`EXISTS (SELECT 1 FROM ${j} WHERE zv_l.s = id)`
            : sql<boolean>`EXISTS (SELECT 1 FROM ${j} WHERE zv_l.s = id AND zv_l.t = ANY(${c.value}::uuid[]))`,
      );
    }
  }
  // The source's builder, whatever its row type: only `.where` is used.
  type Whereable<Q> = { where(e: RawBuilder<boolean>): Q };
  return {
    ok: true,
    apply: <Q>(q: Q) => exprs.reduce((acc, e) => (acc as unknown as Whereable<Q>).where(e), q),
  };
}
