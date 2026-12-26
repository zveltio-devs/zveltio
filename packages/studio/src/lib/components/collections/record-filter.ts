/**
 * The record table's filter: rows of field, operator and value, of which all or
 * any must hold, and the data API's `filter` JSON they stand for (ADR 0085).
 * That JSON is also what the page's URL carries, so a filtered table is a link.
 */
import { valueType } from '@zveltio/sdk/view';
import type { CollectionField, FieldType } from './types.js';

/** The operators a row can hold, in the order the picker lists them. */
export const ROW_OPS = [
  'contains',
  'not_contains',
  'eq',
  'neq',
  'starts_with',
  'ends_with',
  'gt',
  'gte',
  'lt',
  'lte',
  'is_null',
  'is_not_null',
] as const;
export type RowOp = (typeof ROW_OPS)[number];

export interface FilterRow {
  field: string;
  op: RowOp;
  /** As the API takes it, in text; `''` for `is_null` and `is_not_null`. */
  value: string;
}

export interface RecordFilter {
  /** One row is enough; otherwise each of them must hold. */
  any: boolean;
  rows: FilterRow[];
}

/** The engine's limit on one filter (`MAX_CONDITIONS`, ADR 0085 d9). */
export const MAX_ROWS = 50;

export const noFilter = (): RecordFilter => ({ any: false, rows: [] });

const isEmptyOp = (op: RowOp) => op === 'is_null' || op === 'is_not_null';
export const needsValue = (op: RowOp): boolean => !isEmptyOp(op);

/**
 * The operators a field's type declares, less those a row cannot hold (a list,
 * a point on the map). None for an encrypted field, which the engine refuses.
 * A field that stores a list has no single value to compare.
 */
export function rowOps(field: CollectionField, types: FieldType[]): RowOp[] {
  if (field.encrypted) return [];
  // The data API says it on the field; the schema leaves it to the field's type.
  const declared =
    (field.filterOperators as string[] | undefined) ??
    types.find((t) => t.type === valueType(field))?.filterOperators ??
    [];
  const list = field.options?.multiple === true;
  return ROW_OPS.filter((op) => declared.includes(op) && (!list || isEmptyOp(op)));
}

/** The rows that ask something: one still waiting for its value does not. */
export function activeRows(filter: RecordFilter): FilterRow[] {
  return filter.rows.filter((r) => !needsValue(r.op) || r.value.trim() !== '');
}

/** The `filter` parameter, or `''` when no row asks anything. */
export function toFilterParam(filter: RecordFilter): string {
  const rows = activeRows(filter);
  if (rows.length === 0) return '';
  const conditions = rows.map((r) => ({
    [r.field]: { [r.op]: needsValue(r.op) ? r.value : true },
  }));
  return JSON.stringify({ [filter.any ? '_or' : '_and']: conditions });
}

/** The rows a `filter` parameter stands for; none when it is not one this table wrote. */
export function fromFilterParam(param: string | null): RecordFilter {
  if (!param) return noFilter();
  try {
    const parsed = JSON.parse(param) as Record<string, unknown>;
    const any = Array.isArray(parsed._or);
    const members = (any ? parsed._or : parsed._and) as Record<string, Record<string, unknown>>[];
    const rows = members.map((member) => {
      const [[field, condition]] = Object.entries(member);
      const [[op, value]] = Object.entries(condition);
      if (!ROW_OPS.includes(op as RowOp)) throw new Error(op);
      const row: FilterRow = { field, op: op as RowOp, value: '' };
      if (needsValue(row.op)) row.value = String(value);
      return row;
    });
    return { any, rows };
  } catch {
    return noFilter();
  }
}
