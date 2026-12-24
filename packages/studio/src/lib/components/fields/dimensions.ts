/** A `vector` field's size, fixed when the field is created (ADR 0082). */
export const DEFAULT_DIMENSIONS = 1536;
/** pgvector's limit; the engine refuses more (`lib/data/vector-near.ts`). */
export const MAX_DIMENSIONS = 16_000;

/** A number input's value as a size the engine takes; empty leaves the default. */
export const dimensionsOk = (value: number | null | undefined): boolean =>
  value === null ||
  value === undefined ||
  (Number.isInteger(value) && value >= 1 && value <= MAX_DIMENSIONS);
