/**
 * A saved query as its form edits it, and the config `/api/saved-queries`
 * stores. The two name operators differently (`eq` / `equals`), and the API
 * takes shapes the form has no row for: such a query is shown, not edited.
 */
import {
  activeRows,
  type FilterRow,
  needsValue,
  noFilter,
  type RecordFilter,
  ROW_OPS,
  type RowOp,
} from '../collections/record-filter.js';

export interface Sort {
  field: string;
  direction: 'asc' | 'desc';
}

export interface QueryDraft {
  filter: RecordFilter;
  /** Empty for every column the reader may see. */
  columns: string[];
  sorts: Sort[];
  limit: number;
}

export interface QueryConfig {
  filters: { field: string; operator: string; value?: unknown; group?: string }[];
  filter_mode: 'AND' | 'OR';
  columns: string[];
  sorts: Sort[];
  limit: number;
}

export interface SavedQuery {
  id: string;
  name: string;
  description: string | null;
  collection: string;
  config: QueryConfig;
  is_shared: boolean;
  is_owner: boolean;
}

/** Fields that are no column of the table, which a saved query cannot read. */
const NOT_STORED = ['o2m', 'm2m', 'm2a', 'computed'];
export const isStored = (f: { type: string }): boolean => !NOT_STORED.includes(f.type);

const SAVED_OP: Partial<Record<RowOp, string>> = { eq: 'equals', neq: 'not_equals' };
const savedOp = (op: RowOp): string => SAVED_OP[op] ?? op;

export const emptyDraft = (): QueryDraft => ({
  filter: noFilter(),
  columns: [],
  sorts: [],
  limit: 50,
});

export function toConfig(draft: QueryDraft): QueryConfig {
  return {
    filters: activeRows(draft.filter).map((r) =>
      needsValue(r.op)
        ? { field: r.field, operator: savedOp(r.op), value: r.value }
        : { field: r.field, operator: r.op },
    ),
    filter_mode: draft.filter.any ? 'OR' : 'AND',
    columns: draft.columns,
    sorts: draft.sorts.filter((s) => s.field),
    limit: draft.limit,
  };
}

/** `null` when the config says something the form has no row for. */
export function toDraft(config: QueryConfig): QueryDraft | null {
  const rows: FilterRow[] = [];
  for (const f of config.filters) {
    const op = ROW_OPS.find((o) => savedOp(o) === f.operator);
    if (!op || f.group) return null;
    rows.push({ field: f.field, op, value: needsValue(op) ? String(f.value ?? '') : '' });
  }
  return {
    filter: { any: config.filter_mode === 'OR', rows },
    columns: config.columns,
    sorts: config.sorts,
    limit: config.limit,
  };
}
