/**
 * Links to records of several collections (ADR 0090): an `m2a` field is a list
 * of `{collection, id}` held in the row's own `jsonb` column, so a comment can
 * be about an invoice or about a client.
 *
 * No foreign key can point at several tables, so the engine checks a link when
 * it is written: its collection is one the field allows and the record exists.
 * A record deleted later leaves its link behind; `?expand=` leaves it out.
 */

import { sql } from 'kysely';
import type { FilterCondition } from '../../db/dynamic.js';
import type { Database } from '../../db/index.js';
import { type FieldError, fieldError } from '../problem.js';
import { withCollectionRead } from '../tenancy/index.js';
import { DDLManager } from './ddl-manager.js';
import type { CollectionDef } from './types.js';

export interface AnyLink {
  collection: string;
  id: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME = /^[a-z][a-z0-9_]*$/;
const SHAPE = 'expects a list of links, each { "collection": "…", "id": "…" }';
/** One row holds at most this many: they are read and written whole. */
const MAX_LINKS = 1000;

/** The collections `options.related_collections` allows; null when it allows any. */
export function allowedTargets(field: { options?: unknown }): string[] | null {
  const list = (field.options as { related_collections?: unknown } | null | undefined)
    ?.related_collections;
  return Array.isArray(list) ? (list as string[]) : null;
}

/** What of an m2a field's own shape is refused: `[path, message]`, or null. The SDK's `schema validate` says the same. */
export function m2aShapeRefusal(f: {
  type: string;
  options?: unknown;
  unique?: boolean;
  defaultValue?: unknown;
}): [string[], string] | null {
  if (f.type !== 'm2a') return null;
  const list = (f.options as { related_collections?: unknown } | null | undefined)
    ?.related_collections;
  if (
    list != null &&
    (!Array.isArray(list) ||
      list.length === 0 ||
      list.some((n) => typeof n !== 'string' || !NAME.test(n)))
  ) {
    return [
      ['options', 'related_collections'],
      'related_collections is a list of collection names; leave it out to allow any collection',
    ];
  }
  if (f.unique) return [['unique'], 'an m2a field cannot be unique'];
  if (f.defaultValue != null) return [['defaultValue'], 'an m2a field takes no default'];
  return null;
}

/** A caller's links, validated and without repeats (`null` when there is none); or what is wrong, in place. */
export function parseAnyLinks(
  field: { name: string; required?: boolean; options?: unknown },
  value: unknown,
): { links: AnyLink[] | null } | { errors: FieldError[] } {
  const { name } = field;
  if (value !== null && !Array.isArray(value)) return { errors: [fieldError([name], SHAPE)] };
  const list = value ?? [];
  if (list.length > MAX_LINKS) {
    return { errors: [fieldError([name], `holds at most ${MAX_LINKS} links`)] };
  }
  const allowed = allowedTargets(field);
  const errors: FieldError[] = [];
  const links = new Map<string, AnyLink>();
  list.forEach((v, i) => {
    const link = v as Partial<Record<string, unknown>> | null;
    if (
      typeof link !== 'object' ||
      link === null ||
      typeof link.collection !== 'string' ||
      typeof link.id !== 'string' ||
      Object.keys(link).some((k) => k !== 'collection' && k !== 'id')
    ) {
      errors.push(fieldError([name, i], 'is not a link: { "collection": "…", "id": "…" }'));
    } else if (!UUID_RE.test(link.id)) {
      errors.push(fieldError([name, i, 'id'], 'not a record id'));
    } else if (allowed && !allowed.includes(link.collection)) {
      errors.push(
        fieldError([name, i, 'collection'], `links only to ${allowed.join(', ')}`, 'not_allowed'),
      );
    } else {
      const id = link.id.toLowerCase();
      links.set(`${link.collection}:${id}`, { collection: link.collection, id });
    }
  });
  if (errors.length > 0) return { errors };
  if (field.required && links.size === 0) {
    return { errors: [fieldError([name], 'needs at least one link', 'required')] };
  }
  return { links: links.size > 0 ? [...links.values()] : null };
}

/** The ids of `ids` that exist in `collection` where the write runs: its unit's rows, whoever may read them. */
async function existing(db: Database, collection: string, ids: string[]): Promise<Set<string>> {
  if (!NAME.test(collection)) return new Set();
  const def = (await DDLManager.getCollection(db, collection)) as CollectionDef | null;
  if (!def || def.source_type === 'virtual') return new Set();
  const found = await withCollectionRead(db, collection, () =>
    sql<{ id: string }>`
      SELECT id::text AS id FROM ${sql.table(DDLManager.getTableName(collection))}
       WHERE id = ANY(${ids}::uuid[])`.execute(db),
  );
  return new Set(found.rows.map((r) => r.id));
}

/**
 * The links of `sent` that name no record, refused in place, as a foreign key
 * would. One the row holds already is kept: its record may have been deleted
 * since, and that must not stop a write that sends the field back unchanged.
 */
export async function missingLinks(
  db: Database,
  sent: unknown[],
  field: string,
  links: AnyLink[],
  row: { collection: string; id: string } | null,
): Promise<FieldError[]> {
  const byCollection = new Map<string, string[]>();
  for (const l of links) {
    byCollection.set(l.collection, [...(byCollection.get(l.collection) ?? []), l.id]);
  }
  const missing = new Set<string>();
  for (const [collection, ids] of byCollection) {
    const found = await existing(db, collection, ids);
    for (const id of ids) if (!found.has(id)) missing.add(`${collection}:${id}`);
  }
  if (missing.size > 0 && row) {
    const held = await withCollectionRead(db, row.collection, () =>
      sql<{ v: AnyLink[] | null }>`
        SELECT ${sql.id(field)} AS v FROM ${sql.table(DDLManager.getTableName(row.collection))}
         WHERE id = ${row.id}`.execute(db),
    );
    for (const l of held.rows[0]?.v ?? []) missing.delete(`${l.collection}:${l.id}`);
  }
  return sent.flatMap((v, i) => {
    const l = v as AnyLink;
    return missing.has(`${l.collection}:${l.id.toLowerCase()}`)
      ? [
          fieldError(
            [field, i],
            `no record with this id exists in "${l.collection}"`,
            'foreign_key_violation',
          ),
        ]
      : [];
  });
}

const CONTAINS_FORMAT =
  '{"collection": "invoices", "id": "…"}, or "invoices:<id>"; without an id, any link to that collection';

/**
 * What a filter on an m2a field asks beside `null`: the error, else the
 * condition. `contains` finds a link, to a record or to any of a collection.
 */
export function anyLinkCond(field: string, op: string, value: unknown): FilterCondition | string {
  if (op !== 'contains') {
    return `Filter operator '${op}' does not apply to '${field}'`;
  }
  let link = value as Record<string, unknown> | null;
  if (typeof value === 'string') {
    const [collection, ...id] = value.split(':');
    link = { collection, ...(id.length > 0 ? { id: id.join(':') } : {}) };
  }
  if (
    typeof link !== 'object' ||
    link === null ||
    typeof link.collection !== 'string' ||
    !NAME.test(link.collection) ||
    (link.id !== undefined && (typeof link.id !== 'string' || !UUID_RE.test(link.id))) ||
    Object.keys(link).some((k) => k !== 'collection' && k !== 'id')
  ) {
    return `Filter 'contains' on '${field}' takes ${CONTAINS_FORMAT}`;
  }
  const { collection, id } = link as { collection: string; id?: string };
  return { op: 'links', value: [{ collection, ...(id ? { id: id.toLowerCase() } : {}) }] };
}
