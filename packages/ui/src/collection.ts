/** The shape of a collection and its records as `GET /api/data` answers them. */

export interface CollectionField {
  name: string;
  label?: string | null;
  type: string;
  description?: string | null;
  required?: boolean;
  readonly?: boolean;
  /** Type options: a choice field's `values`, a relation's `related_collection`. */
  options?: unknown;
  /** A `file` field whose files are deleted with the record (ADR 0061). */
  ownsFile?: boolean;
  /** By locale: `label`, `description` and the labels of the `values` (ADR 0073). */
  translations?: unknown;
}

export interface CollectionMeta {
  name: string;
  display_name?: string | null;
  /** By locale: `displayName` (ADR 0073). */
  translations?: unknown;
  /** Only the fields this user may read. */
  fields: CollectionField[];
  /** Fields this user may fill in and no one is shown (`secret`, `password`). */
  write_only_fields?: CollectionField[];
}

/** A record a relation may point at. */
export interface RelationOption {
  id: string;
  label: string;
}

export type CollectionRecord = Record<string, unknown> & { id: string };

export interface CollectionSort {
  key: string;
  dir: 'asc' | 'desc';
}
