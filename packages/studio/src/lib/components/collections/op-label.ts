import { m } from '#lib/i18n.svelte.js';
import type { RowOp } from './record-filter.js';

const LABEL: Record<RowOp, () => string> = {
  contains: () => m['data.op_contains'](),
  not_contains: () => m['data.op_not_contains'](),
  eq: () => m['data.op_eq'](),
  neq: () => m['data.op_neq'](),
  starts_with: () => m['data.op_starts_with'](),
  ends_with: () => m['data.op_ends_with'](),
  gt: () => '>',
  gte: () => '≥',
  lt: () => '<',
  lte: () => '≤',
  is_null: () => m['data.op_is_null'](),
  is_not_null: () => m['data.op_is_not_null'](),
};

/** A filter operator in the reader's language. */
export const opLabel = (op: RowOp): string => LABEL[op]();
