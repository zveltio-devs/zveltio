/**
 * What a source column falls back to and what its rules allow, carried into the
 * collection where the engine has the same thing and named in the report where
 * it has not. Dropped without a word, an insert that worked before answers 422.
 */

/** Reads a constant out of a catalog's default text; an expression keeps its text. */
export type SrcDefault = { value: string } | { expr: string };

/** Parentheses around the whole text, as SQL Server stores every default. */
function unwrap(text: string): string {
  let s = text.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let quoted = false;
    let whole = true;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "'") quoted = !quoted;
      if (quoted) continue;
      if (s[i] === '(') depth++;
      if (s[i] === ')' && --depth === 0 && i < s.length - 1) whole = false;
    }
    if (!whole || depth !== 0) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

/**
 * The default as the catalog writes it: `'active'::text`, `((0))`, `N'x'`,
 * `now()`. Null when there is none, or it is NULL.
 */
export function readDefault(raw: string | null | undefined): SrcDefault | null {
  if (raw === null || raw === undefined) return null;
  const text = unwrap(raw);
  // PostgreSQL's cast: `'a'::character varying(20)`, `'{}'::text[]`.
  const bare = text.replace(/::[a-z_"][\w ".]*(\(\d+(,\d+)?\))?(\[\])*$/i, '');
  if (text === '' || /^null$/i.test(bare)) return null;
  const quoted = /^(?:N|_\w+)?'((?:[^']|'')*)'$/i.exec(bare);
  if (quoted) return { value: quoted[1]!.replace(/''/g, "'") };
  const bit = /^b'([01]+)'$/i.exec(bare);
  if (bit) return { value: bit[1]! };
  const n = unwrap(bare);
  if (/^[+-]?\d+(\.\d+)?$/.test(n) || /^(true|false)$/i.test(n)) return { value: n };
  return { expr: text };
}

const TEXT = new Set(['text', 'varchar', 'char', 'richtext', 'enum']);
const WHOLE = new Set(['integer', 'smallint', 'bigint']);
const NUMBER = new Set(['float', 'real']);
const NOW =
  /^(now\(\)|(current_timestamp|localtimestamp)(\(\d*\))?|(sys)?(utc)?getdate\(\)|sys(utc)?datetime(offset)?\(\)|statement_timestamp\(\)|transaction_timestamp\(\))$/i;
const TODAY = /^(current_date(\(\))?|curdate\(\)|\(?now\(\)\)?::date)$/i;
const UUID =
  /^(gen_random_uuid|uuid_generate_v4|(public|extensions)\.uuid_generate_v4|newid|uuid)\(\)$/i;
/** Texts the engine renders as SQL, not as the text (`renderSqlDefault`). */
const SQL_WORDS =
  /^(now\(\)|current_(timestamp|date|time)|gen_random_uuid\(\)|uuid_generate_v4\(\)|null|true|false)$/i;

/** The field's `defaultValue` for this source default, or undefined when it has no counterpart. */
export function fieldDefault(
  d: SrcDefault,
  type: string,
  options?: Record<string, unknown>,
): string | number | boolean | undefined {
  if ('expr' in d) {
    if (type === 'datetime' && NOW.test(d.expr)) return 'now()';
    if (type === 'date' && (TODAY.test(d.expr) || NOW.test(d.expr))) return 'current_date';
    if (type === 'uuid' && UUID.test(d.expr)) return 'gen_random_uuid()';
    return undefined;
  }
  const v = d.value;
  if (type === 'boolean') {
    if (/^(t|true|1)$/i.test(v)) return true;
    return /^(f|false|0)$/i.test(v) ? false : undefined;
  }
  if (WHOLE.has(type)) {
    const n = Number(v);
    return v.trim() !== '' && Number.isSafeInteger(n) ? n : undefined;
  }
  if (NUMBER.has(type)) {
    return v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined;
  }
  // Text, so that no digit of an amount is lost on the way.
  if (type === 'decimal') return /^[+-]?\d+(\.\d+)?$/.test(v) ? v : undefined;
  if (!TEXT.has(type) || SQL_WORDS.test(v.trim())) return undefined;
  const values = options?.values;
  return type === 'enum' && !(Array.isArray(values) && values.includes(v)) ? undefined : v;
}

/**
 * PostgreSQL's text of `CHECK (col IN ('a', 'b'))`: the column and its values,
 * or null for any other rule.
 */
export function checkedValues(definition: string): { column: string; values: string[] } | null {
  const m =
    /^CHECK \(\(+"?([\w$]+)"?\)?(?:::text)? = ANY \(\(?ARRAY\[(.*?)\]\)?(?:::text\[\])?\)\)+$/s.exec(
      definition,
    );
  if (!m) return null;
  const item =
    /\(?'((?:[^']|'')*)'(?:::(?:character varying|text|bpchar)(?:\(\d+\))?)?\)?(?:::text)?/g;
  const values = [...m[2]!.matchAll(item)].map((x) => x[1]!.replace(/''/g, "'"));
  // Anything between the values that is not a comma is a rule this does not read.
  if (values.length === 0 || m[2]!.replace(item, '').replace(/[,\s]/g, '') !== '') return null;
  return { column: m[1]!, values };
}
