/**
 * What the four row-rule operators MEAN — in one place, for all four appliers.
 *
 * A rule stored in `zvd_rls_policies` is read by four pieces of code that each
 * emit their own form of it:
 *
 *   applyRlsFilters       a Kysely WHERE, on the live table
 *   buildRowRulePredicate SQL text, as a Postgres RESTRICTIVE policy
 *   matchesRlsFilters     JavaScript, in-process, for realtime fan-out
 *   rlsJsonConditions     SQL over the jsonb snapshots, for `?as_of=`
 *
 * ── Why this file exists, in numbers ──────────────────────────
 *
 * Each of those is about four lines long. The divergences between them did not
 * come from complexity; they came from the four lines being edited separately.
 *
 *   an independent audit, across three of them      :  7 divergences
 *   the fourth, once it was finally compared        : 18 of 56 cases
 *
 * One of the seven was a leak — `neq` against a NULL column: absent from
 * `/api/data`, delivered over SSE. Twelve of the eighteen were the SAME leak,
 * still alive on `?as_of=` a day after three appliers were corrected, because
 * nobody had counted the fourth. A comment asking that they be kept adjacent did
 * not prevent it, and adjacency was never the mechanism it was taken for.
 *
 * So the shared thing is not a shape or a base class — the four outputs are
 * genuinely different — it is the DECISIONS. Every semantic choice below is made
 * once and read four times. Changing what an operator means is one edit here;
 * it cannot be made in three places and forgotten in a fourth.
 *
 * ── A new kind of rule (ADR 0036, decision 2) ──────────────────
 *
 * A new operator or value source is added here, to all four appliers, and to
 * the four-interpreters suite — or a collection that uses it cannot be
 * subscribed to by the readers it binds. Realtime delivers at most what `GET`
 * serves; a rule the in-process applier cannot decide on one record refuses
 * the subscription, as a query alter does. There is no third option.
 *
 * ── The decisions, and why each is what it is ─────────────────
 *
 * **Comparison is textual.** A rule's value is ALWAYS a string: the four sources
 * are `user_id`, `user_email`, `user_role` and `static:VAL`. Against an integer
 * column the engine sends the string and Postgres casts it, so `code = '5'`
 * matches the row where code is 5. JavaScript's `5 === '5'` does not, and that
 * disagreement hid a row on one path and showed it on another until it was
 * measured. `String(a) === String(b)` is the spelling that agrees with the
 * database, and `->>` is its equivalent over jsonb.
 *
 * **A NULL field drops the row, on every operator including the negatives.**
 * This is the audit's finding, and the one that is counter-intuitive enough to
 * have been written wrong twice. `NULL <> 'x'` is NULL, not TRUE, and a WHERE
 * discards what it cannot confirm — so SQL drops such a row from `neq` and
 * `not_in`. In-memory code that reasons `undefined !== 'x'` therefore KEEPS a
 * row the database hides. Both negative operators say so explicitly here so no
 * applier has to re-derive it.
 *
 * **An email compares without case.** An address is one account whatever its
 * case (migration 048), every engine path writes it in lower case, and 089
 * lowercased the rest — so a row naming the caller's address in another
 * spelling is still the caller's. `user_email` only: an id or a role is exact.
 * Both sides are folded. Accounts that share an address in another case (048
 * could not build its index) see each other's rows — the same mailbox.
 * ponytail: `lower(col)` misses a plain index on the column; an index on
 * `lower(col)` serves it if an email rule's table is large.
 *
 * **A number compares as a number.** A numeric column casts the rule's value, so
 * `5.0` is 5 there and `5.00` is stored. In memory and over jsonb both sides are
 * brought to one spelling first (`numericText`): as text, `neq static:5.0` hid a
 * 5 on the table and delivered it over SSE. A text column's `5.0` is not `5`.
 */

/** The operators a stored rule may use. Anything else fails closed, loudly. */
export type RuleOperator = 'eq' | 'neq' | 'in' | 'not_in';

export interface OperatorSemantics {
  /** True when the operator takes a list rather than a scalar. */
  readonly list: boolean;
  /** Spelling in generated SQL text — the policy predicate and the jsonb path. */
  readonly sql: string;
  /** Spelling Kysely's `.where()` expects, which is its own dialect. */
  readonly kysely: string;
  /**
   * Whether a row survives, evaluated in memory.
   *
   * `value` is already known to be neither null nor undefined: the NULL rule is
   * applied by the caller, once, because it is the same for all four and it is
   * the one every hand-written version got wrong.
   */
  readonly keep: (value: unknown, condition: unknown) => boolean;
}

/** Whether a rule from this source compares without case. See the header. */
export function foldsCase(source: string): boolean {
  return source === 'user_email';
}

/**
 * The one spelling of a number, as `trim_scale(v::numeric)::text` writes it:
 * `5.0`, `05` and `5e0` are `5`. Anything else comes back as it was.
 */
export function numericText(value: unknown): string {
  const text = String(value);
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d{1,3}))?$/i.exec(text);
  if (!m) return text;
  const [, sign, int = '', frac = '', exp = '0'] = m;
  const point = int.length + Number(exp);
  const digits = (int + frac).padStart(int.length + frac.length - Math.min(point, 0), '0');
  const at = Math.max(point, 0);
  const whole = digits.slice(0, at).padEnd(at, '0').replace(/^0+/, '') || '0';
  const rest = digits.slice(at).replace(/0+$/, '');
  const out = rest ? `${whole}.${rest}` : whole;
  return sign && out !== '0' ? `-${out}` : out;
}

/** Text comparison — the one that agrees with Postgres. See the header. */
const same = (a: unknown, b: unknown): boolean => String(a) === String(b);
const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);

export const RULE_OPERATORS: Readonly<Record<RuleOperator, OperatorSemantics>> = Object.freeze({
  eq: { list: false, sql: '=', kysely: '=', keep: (v, c) => same(v, c) },
  neq: { list: false, sql: '<>', kysely: '!=', keep: (v, c) => !same(v, c) },
  in: { list: true, sql: 'IN', kysely: 'in', keep: (v, c) => asList(c).some((x) => same(v, x)) },
  not_in: {
    list: true,
    sql: 'NOT IN',
    kysely: 'not in',
    keep: (v, c) => !asList(c).some((x) => same(v, x)),
  },
});

/**
 * A missing value drops the row, whatever the operator.
 *
 * Read by the in-memory applier. The three SQL appliers get it for free from
 * SQL's own NULL semantics, which is exactly why the in-memory one was the one
 * that disagreed: it had to be written by hand, and `undefined !== 'x'` looks
 * obviously true.
 */
export function droppedForMissingValue(value: unknown): boolean {
  return value === null || value === undefined;
}

/**
 * `in` against an empty list keeps NO row — in all four appliers.
 *
 * The in-memory one gets it for free (`[].some(...)` is false). SQL has no
 * `IN ()`: it is a syntax error, so the two SQL appliers read this and emit
 * `false` instead. That makes it the one condition every applier can express
 * as "nothing", which is what `getRlsFilters` hands out for a rule it cannot
 * resolve (see `resolveValue`) — so it must stay a deliberate `false`, never
 * an error someone later "fixes" by dropping the condition.
 */
export function keepsNothing(op: string, value: unknown): boolean {
  return op === 'in' && Array.isArray(value) && value.length === 0;
}

/**
 * `not_in` against an empty list excludes nothing — it keeps every row whose
 * field is PRESENT, in all four appliers.
 *
 * Present, not every row: a NULL field drops the row on every operator (see
 * the header), and "not in nothing" is no exception. The in-memory applier gets
 * this for free (`droppedForMissingValue`, then `![].some(...)`). SQL has no
 * `NOT IN ()`, so the SQL appliers read this and emit `IS NOT NULL`.
 *
 * Reachable although the save route refuses an empty list: `static:` or
 * `static:,` splits to `[]`, and a `*` rule, a PATCH or a row written straight
 * into the table never passes that door. It was `NOT IN ()` on the live table —
 * a syntax error, so every request to the collection failed — while the matcher
 * kept the rows and the database policy left the rule out.
 */
export function keepsEveryPresent(op: string, value: unknown): boolean {
  return op === 'not_in' && Array.isArray(value) && value.length === 0;
}

/**
 * A negative operator keeps every value whose text it does not name, so another
 * spelling of the named value (`5.0` for 5) passes it in memory; a typed column
 * casts both sides. A write judged in memory asks this of the value it was sent.
 */
export function keepsUnnamed(op: string): boolean {
  return op === 'neq' || op === 'not_in';
}

/** The refusal every applier gives for an operator it cannot express. */
export function unsupportedOperator(field: string, op: string): Error {
  // Fail CLOSED, and identically in all four. `in` and `not_in` were once
  // accepted by the policy route and silently dropped by one applier, so a
  // policy an administrator saved, saw listed as enabled, and believed was
  // hiding rows did nothing at all. A security filter that cannot be applied
  // must not let the rows through — an operator can act on an error, not on a
  // leak they cannot see.
  return new Error(
    `RLS policy on "${field}" uses operator "${op}", which this engine ` +
      `cannot apply. Refusing the query rather than returning rows the policy was ` +
      `meant to hide. Fix or disable the policy.`,
  );
}

/** Whether a stored string is one of the four. */
export function isRuleOperator(op: string): op is RuleOperator {
  return Object.hasOwn(RULE_OPERATORS, op);
}
