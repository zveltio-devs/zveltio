// Shared shapes for the collections detail components (RecordDrawer,
// CollectionDataTable, CollectionSchemaPanel). These describe the dynamic
// collection metadata the API returns; the index signatures keep them
// permissive (extra keys are `unknown`) so we get real types on the known
// fields without pretending the payload is fully closed. Replaces the repeated
// `any` prop/state annotations that the extraction would otherwise duplicate.

import type { CollectionField } from '@zveltio/ui/view/labels';

export type { CollectionField, FieldOptions } from '@zveltio/ui/view/labels';

/** ADR 0074: whose rows a collection's reader sees, or its writer updates. */
export type Reach = 'member' | 'tree';

/** A unique key that `readReach: "tree"` makes instance-wide (`GET …/reach-keys`). */
export interface ReachKey {
  fields: string[];
  /** Values several units hold; null: too many records to count. */
  repeated: number | null;
  records: Array<{ id: string; tenant_id: string; tenant_name: string | null }>;
}

/** A relation row from `/api/relations`. */
export interface Relation {
  id: string;
  name: string;
  type: string;
  source_collection?: string;
  source_field?: string;
  target_collection: string;
  target_field?: string;
  on_delete?: string;
  junction_table?: string;
  [key: string]: unknown;
}

/** A collection summary (from `collectionsApi.list()`), enough to resolve
 * relation targets. `fields` may arrive as a JSON string or a parsed array. */
export interface CollectionSummary {
  name: string;
  display_name?: string;
  singular_name?: string | null;
  /** ADR 0073: `{ "<locale>": { displayName?, singularName?, description? } }`. */
  translations?: Record<string, Record<string, unknown>>;
  fields?: CollectionField[] | string;
  /** The extension that declared it (ADR 0012); its fields are read-only here. */
  owner_extension?: string | null;
  /** ADR 0074: which units of the tenant tree read / update the rows. */
  read_reach?: 'member' | 'tree';
  write_reach?: 'member' | 'tree';
  is_system?: boolean;
  [key: string]: unknown;
}

/** A data row of a collection — a stable `id` plus arbitrary column values. */
export interface CollectionRecord {
  id: string;
  [key: string]: unknown;
}

/** A field-type registry entry (from the field-types API) — the palette of
 * types the add-field form offers. Permissive: only the display keys are known. */
export interface FieldType {
  type: string;
  label?: string;
  /** The operators a filter on the field can use; none when it cannot be filtered. */
  filterOperators?: string[];
  [key: string]: unknown;
}
