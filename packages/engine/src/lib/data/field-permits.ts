/**
 * What an instance administrator permits on one field (`zv_field_permits`, ADR
 * 0102 d4 and d8): beside the column rules, not in the field's definition, so an
 * extension that declares the field neither grants a permit nor removes one.
 * Written through `/api/admin/field-permits` and the instance's schema files.
 */

import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { relationKey, type RelationKeyed } from './relations.js';
import { normalizeFields } from './shape.js';
import type { CollectionDef } from './types.js';

/** `link_unreadable`: a new link of the field asks only that its target exists. */
export const FIELD_PERMITS = ['link_unreadable'] as const;

const LINK_TYPES = new Set(['m2o', 'reference', 'm2m', 'm2a']);

/**
 * Why `permit` cannot be given on `field` of `collection`, or null. `fields` and
 * `relations` are the collection's own: a plain `uuid` field links only when a
 * relation is keyed on it.
 */
export function fieldPermitRefusal(
  collection: string,
  { field, permit }: { field: string; permit: string },
  fields: { name?: unknown; type?: unknown }[],
  relations: RelationKeyed[],
): string | null {
  if (!(FIELD_PERMITS as readonly string[]).includes(permit)) {
    return `there is no permit "${permit}"; it is one of ${FIELD_PERMITS.join(', ')}`;
  }
  const f = fields.find((x) => x.name === field);
  if (!f) return `"${collection}" has no field "${field}"`;
  const keyed = () =>
    relations.map(relationKey).some((k) => k?.holder === collection && k.column === field);
  if (LINK_TYPES.has(String(f.type)) || (f.type === 'uuid' && keyed())) return null;
  return `"${field}" is no relation, so it makes no links to permit`;
}

/** Refused: the field is not there, or the permit does not apply to it. */
export class FieldPermitError extends Error {}

/** Gives a permit; one that is there already stays. On the pool, as the tables' owner. */
export async function putFieldPermit(
  db: Database,
  p: { collection_name: string; field_name: string; permit: (typeof FIELD_PERMITS)[number] },
) {
  return db.transaction().execute(async (trx) => {
    // The row is held so that the field is still there when the permit is stored:
    // one left without its field would be waiting for the next of that name.
    // ponytail: a drop that has deleted the field's rules but not yet written the
    // row slips past; `dropFieldRules` would have to take this lock first.
    const { rows } = await sql<{ fields: CollectionDef['fields'] }>`
      SELECT fields FROM zvd_collections WHERE name = ${p.collection_name} FOR SHARE`.execute(trx);
    const relations = await trx.selectFrom('zvd_relations').selectAll().execute();
    const why = fieldPermitRefusal(
      p.collection_name,
      { field: p.field_name, permit: p.permit },
      normalizeFields(rows[0]),
      relations,
    );
    if (why) throw new FieldPermitError(why);
    return (
      trx
        .insertInto('zv_field_permits')
        .values(p)
        // Named, not DO NOTHING: the row comes back either way.
        .onConflict((oc) =>
          oc
            .columns(['collection_name', 'field_name', 'permit'])
            .doUpdateSet({ permit: (eb) => eb.ref('excluded.permit') }),
        )
        .returningAll()
        .executeTakeFirstOrThrow()
    );
  });
}

/** Whether an administrator permits new links of `field` to records their writer may not read. */
export async function mayLinkUnreadable(
  db: Database,
  collection: string,
  field: string,
): Promise<boolean> {
  const row = await db
    .selectFrom('zv_field_permits')
    .select('id')
    .where('collection_name', '=', collection)
    .where('field_name', '=', field)
    .where('permit', '=', 'link_unreadable')
    .executeTakeFirst();
  return row !== undefined;
}
