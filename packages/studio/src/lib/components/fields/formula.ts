/** What a computed field's formula may give (ADR 0089); the engine's `COMPUTED_RESULTS`. */
export const FORMULA_RESULTS = ['number', 'text', 'boolean', 'date', 'datetime'] as const;
/** The engine refuses a longer one (`lib/data/computed.ts`). */
export const MAX_FORMULA_LENGTH = 1024;
/** The first is the input's placeholder; the others stand under it. */
export const FORMULA_EXAMPLES = [
  'round(quantity * price, 2)',
  'paid ? "yes" : "no"',
  'first_name + " " + last_name',
  'due_on - issued_on',
];
