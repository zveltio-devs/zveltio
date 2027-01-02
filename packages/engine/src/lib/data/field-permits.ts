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

/**
 * `link_unreadable`: a new link of the field asks only that its target exists.
 * `open_file`: the record opens the file it owns there to whoever may read the
 * record (ADR 0106, `handlers/record-file.ts`).
 */
export const FIELD_PERMITS = ['link_unreadable', 'open_file'] as const;
export type FieldPermit = (typeof FIELD_PERMITS)[number];

const LINK_TYPES = new Set(['m2o', 'reference', 'm2m', 'm2a']);

/**
 * Why `permit` cannot be given on `field` of `collection`, or null. `fields` and
 * `relations` are the collection's own: a plain `uuid` field links only when a
 * relation is keyed on it. A file opens only where the row owns it (ADR 0061):
 * elsewhere its writer may have named a stranger's.
 */
export function fieldPermitRefusal(
  collection: string,
  { field, permit }: { field: string; permit: string },
  fields: { name?: unknown; type?: unknown; ownsFile?: unknown }[],
  relations: RelationKeyed[],
): string | null {
  if (!(FIELD_PERMITS as readonly string[]).includes(permit)) {
    return `there is no permit "${permit}"; it is one of ${FIELD_PERMITS.join(', ')}`;
  }
  const f = fields.find((x) => x.name === field);
  if (!f) return `"${collection}" has no field "${field}"`;
  if (permit === 'open_file') {
    return f.type === 'file' && f.ownsFile === true
      ? null
      : `"${field}" does not own its files (ownsFile), so its records cannot open them`;
  }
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
  p: { collection_name: string; field_name: string; permit: FieldPermit },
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

/**
 * An extension's file made `field` link to collections it did not before, so the
 * administrator's permit, given for the old list, does not pass to the new one.
 */
export async function dropWidenedPermit(
  db: Database,
  collection: string,
  field: string,
): Promise<void> {
  const { rows } = await sql`
    DELETE FROM zv_field_permits
     WHERE collection_name = ${collection} AND field_name = ${field} AND permit = 'link_unreadable'
    RETURNING id`.execute(db);
  if (rows.length === 0) return;
  console.warn(
    `[collections] "${collection}"."${field}" links to more collections than before: its ` +
      '`link_unreadable` permit was removed. Give it again if the new ones are meant too.',
  );
}

/** Whether `next` admits a collection that `was` does not. No list admits all. */
export const widensLinks = (was: unknown, next: unknown): boolean => {
  const list = (o: unknown) =>
    (o as { related_collections?: string[] } | null)?.related_collections;
  const [old, now] = [list(was), list(next)];
  return old !== undefined && (now === undefined || now.some((c) => !old.includes(c)));
};

/** Whether an administrator gave `permit` on `field`. */
export async function hasFieldPermit(
  db: Database,
  collection: string,
  field: string,
  permit: FieldPermit,
): Promise<boolean> {
  const row = await db
    .selectFrom('zv_field_permits')
    .select('id')
    .where('collection_name', '=', collection)
    .where('field_name', '=', field)
    .where('permit', '=', permit)
    .executeTakeFirst();
  return row !== undefined;
}
