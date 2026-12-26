/**
 * An m2a field (ADR 0090): links to records of several collections, each
 * `{collection, id}`.
 */
import type { CollectionField, CollectionSummary } from './types.js';

export interface AnyLink {
  collection: string;
  id: string;
}

export const linkKey = (l: AnyLink): string => `${l.collection}:${l.id}`;

/** The collections a field may link to: those it names, else every one that holds rows of its own. */
export function linkTargets(
  field: Pick<CollectionField, 'options'>,
  all: readonly CollectionSummary[],
): CollectionSummary[] {
  const named = field.options?.related_collections;
  const own = all.filter((c) => !c.is_system && c.source_type !== 'virtual');
  return Array.isArray(named) ? own.filter((c) => named.includes(c.name)) : own;
}

/** A filter's `contains` value in text, `collection:id`; without the id, any link to the collection. */
export function parseLinkText(value: string): { collection: string; id: string } {
  const at = value.indexOf(':');
  return at < 0
    ? { collection: value, id: '' }
    : { collection: value.slice(0, at), id: value.slice(at + 1) };
}
