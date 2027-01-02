import { sql } from 'kysely';

/**
 * Bind a JavaScript value to a `jsonb` column so it arrives as the JSON value it
 * is, rather than as a JSON string containing it.
 *
 * There is one correct form and three plausible wrong ones. All four were
 * measured against this driver, on a real `jsonb` column:
 *
 *   JSON.stringify(v)              → jsonb STRING. `jsonb_typeof` says `string`,
 *                                    `v->>'field'` is NULL and `v ? 'field'` is
 *                                    false. This is the shape that has been
 *                                    written to four columns.
 *
 *   the raw value                  → correct for an object, WRONG for an array:
 *                                    the driver renders a JS array as a Postgres
 *                                    array literal, so `[{a:1}]` was stored as
 *                                    the string `{"[object Object]"}`.
 *
 *   JSON.stringify(v) + `::jsonb`  → still a jsonb STRING. The obvious repair
 *                                    and a trap: the driver has already encoded
 *                                    the parameter as JSON, so the cast turns a
 *                                    jsonb string into a jsonb string.
 *
 *   JSON.stringify(v) + `::text::jsonb` → correct, and correct for EVERY type —
 *                                    object, array, string, number, boolean and
 *                                    null. `::text` forces the parameter to be
 *                                    read as text first, and the second cast
 *                                    parses it.
 *
 * The "pass the raw object" advice that fixed `zv_revisions` is right only
 * because those columns always hold objects. Reaching for it on an array-valued
 * column corrupts the row, which is why this helper exists instead of a rule
 * people have to remember per column.
 *
 * Works in `.values()` and in `.set()`.
 *
 * A bigint (an int8 column read back) becomes its decimal string, as in
 * revisions-read: JSON has no bigint and a double would lose digits.
 */
export function toJsonb(value: unknown) {
  return sql`${jsonText(value)}::text::jsonb`;
}

/** The text `toJsonb` sends, for a function that reads the JSON itself. */
export function jsonText(value: unknown): string {
  return JSON.stringify(value ?? null, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
}

/** What Postgres `text` refuses in a string that came from outside, replaced. */
export const storableText = (value: string): string => value.replaceAll('\0', '\uFFFD');

/**
 * `toJsonb` for a log of what came from outside: another server's answer, a
 * script's result. `jsonb` refuses a NUL and half a surrogate pair, the only
 * two `JSON.stringify` writes as these escapes, and the refusal lost the whole
 * row. Not for a user's record, which is refused and not altered.
 */
export function toLogJsonb(value: unknown) {
  const stored = jsonText(value).replace(/\\(\\|u0000|ud[89a-f][0-9a-f]{2})/g, (all, what) =>
    what === '\\' ? all : '\uFFFD',
  );
  return sql`${stored}::text::jsonb`;
}
