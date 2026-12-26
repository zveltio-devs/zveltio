/**
 * Computed fields (ADR 0089): `options.expression`, a CEL formula over the
 * record's other fields, becomes a `GENERATED ALWAYS AS (…) STORED` column.
 *
 * Postgres works the value out on every write, whatever wrote the row, so a
 * computed field is read, filtered, sorted, aggregated, indexed and hidden as
 * any column of its result type. The formula never reaches SQL as text: it is
 * parsed, and only the operators and functions below are written out, over
 * quoted column names and quoted literals.
 */

import { parse } from '@bufbuild/cel';
import type { FieldConfig } from './field-type-registry.js';

/** What a formula may give: the field type a computed field is read as, and its column. */
export const COMPUTED_RESULTS = {
  number: 'NUMERIC',
  text: 'TEXT',
  boolean: 'BOOLEAN',
  date: 'DATE',
  datetime: 'TIMESTAMPTZ',
} as const;
export type ComputedResult = keyof typeof COMPUTED_RESULTS;

export const MAX_FORMULA_LENGTH = 1024;
const MAX_FORMULA_DEPTH = 32;

type FieldLike = Pick<FieldConfig, 'name' | 'type' | 'options' | 'encrypted'>;
type Expr = NonNullable<ReturnType<typeof parse>['expr']>;
type Kind = ComputedResult | 'null';
interface Typed {
  sql: string;
  kind: Kind;
}

/** A formula that cannot be used; the message reads on its own. */
export class FormulaError extends Error {}

/** The kind each field type is in a formula. A type missing here cannot be used in one. */
const OPERANDS: Readonly<Record<string, ComputedResult>> = {
  number: 'number',
  integer: 'number',
  smallint: 'number',
  float: 'number',
  real: 'number',
  decimal: 'number',
  money: 'number',
  text: 'text',
  textarea: 'text',
  richtext: 'text',
  email: 'text',
  url: 'text',
  slug: 'text',
  color: 'text',
  phone: 'text',
  enum: 'text',
  varchar: 'text',
  boolean: 'boolean',
  date: 'date',
  datetime: 'datetime',
};

const isResult = (v: unknown): v is ComputedResult =>
  typeof v === 'string' && Object.hasOwn(COMPUTED_RESULTS, v);

/** The field type a computed field's values have: `options.result`, a number when it is left out. */
export function computedResult(field: { options?: unknown }): ComputedResult {
  const r = (field.options as { result?: unknown } | null | undefined)?.result;
  return isResult(r) ? r : 'number';
}

/** What of a computed field's own shape is refused: `[path, message]`, or null. The SDK's `schema validate` says the same. */
export function computedShapeRefusal(f: {
  type: string;
  options?: unknown;
  required?: boolean;
  defaultValue?: unknown;
  encrypted?: boolean;
}): [string[], string] | null {
  if (f.type !== 'computed') return null;
  const o = (f.options ?? {}) as { expression?: unknown; result?: unknown };
  if (typeof o.expression !== 'string' || o.expression.trim() === '') {
    return [['options', 'expression'], 'a computed field needs its formula in options.expression'];
  }
  if (o.expression.length > MAX_FORMULA_LENGTH) {
    return [['options', 'expression'], `a formula has at most ${MAX_FORMULA_LENGTH} characters`];
  }
  if (o.result != null && !isResult(o.result)) {
    return [
      ['options', 'result'],
      `result must be one of ${Object.keys(COMPUTED_RESULTS).join(', ')}`,
    ];
  }
  for (const key of ['required', 'encrypted'] as const) {
    if (f[key]) return [[key], `a computed field cannot be ${key}`];
  }
  if (f.defaultValue != null) return [['defaultValue'], 'a computed field takes no default'];
  return null;
}

const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;
const KIND_WORD: Record<Kind, string> = {
  number: 'a number',
  text: 'a text',
  boolean: 'true or false',
  date: 'a date',
  datetime: 'a date and time',
  null: 'null',
};

function textLiteral(v: string): string {
  if (v.includes('\0')) throw new FormulaError('The formula holds a character text cannot store.');
  return `'${v.replace(/'/g, "''")}'::text`;
}

function numberLiteral(v: number | bigint): string {
  if (typeof v === 'number' && !Number.isFinite(v)) {
    throw new FormulaError('The formula holds a number that is too large.');
  }
  return `(${v})::numeric`;
}

function dateLiteral(v: string): string {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00Z`) : null;
  if (!day || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== v) {
    throw new FormulaError(`date("${v}") is not a day: write it as date("2026-12-31").`);
  }
  return `'${v}'::date`;
}

const COMPARE: Readonly<Record<string, string>> = {
  '_<_': '<',
  '_<=_': '<=',
  '_>_': '>',
  '_>=_': '>=',
  '_==_': '=',
  '_!=_': 'IS DISTINCT FROM',
};
const ARITHMETIC: Readonly<Record<string, string>> = {
  '_+_': '+',
  '_-_': '-',
  '_*_': '*',
  '_/_': '/',
  '_%_': '%',
};

/** The functions a formula may call, with how each is written: its arguments' kinds, its result. */
const FUNCTIONS: Readonly<
  Record<string, { args: ComputedResult[]; gives: ComputedResult; sql: (...a: string[]) => string }>
> = {
  abs: { args: ['number'], gives: 'number', sql: (a) => `abs(${a})` },
  floor: { args: ['number'], gives: 'number', sql: (a) => `floor(${a})` },
  ceil: { args: ['number'], gives: 'number', sql: (a) => `ceil(${a})` },
  lower: { args: ['text'], gives: 'text', sql: (a) => `lower(${a})` },
  upper: { args: ['text'], gives: 'text', sql: (a) => `upper(${a})` },
  trim: { args: ['text'], gives: 'text', sql: (a) => `btrim(${a})` },
  size: { args: ['text'], gives: 'number', sql: (a) => `char_length(${a})::numeric` },
  year: { args: ['date'], gives: 'number', sql: (a) => `extract(year from ${a})` },
  month: { args: ['date'], gives: 'number', sql: (a) => `extract(month from ${a})` },
  day: { args: ['date'], gives: 'number', sql: (a) => `extract(day from ${a})` },
  hours: {
    args: ['datetime', 'datetime'],
    gives: 'number',
    sql: (from, to) => `(extract(epoch from (${to} - ${from})) / 3600)`,
  },
  contains: { args: ['text', 'text'], gives: 'boolean', sql: (a, b) => `(strpos(${a}, ${b}) > 0)` },
  startsWith: {
    args: ['text', 'text'],
    gives: 'boolean',
    sql: (a, b) => `starts_with(${a}, ${b})`,
  },
  endsWith: {
    args: ['text', 'text'],
    gives: 'boolean',
    sql: (a, b) => `(right(${a}, char_length(${b})) = ${b})`,
  },
};
/** The ones written as `name.contains("x")`, as CEL writes them. */
const METHODS = new Set(['contains', 'startsWith', 'endsWith']);
const FUNCTION_NAMES = [
  ...Object.keys(FUNCTIONS),
  'round',
  'min',
  'max',
  'coalesce',
  'string',
  'date',
].sort();

/** Values that must all be of one kind (`null` aside): that kind. */
function common(what: string, of: Typed[]): Kind {
  const kinds = [...new Set(of.map((t) => t.kind).filter((k) => k !== 'null'))];
  if (kinds.length > 1) {
    throw new FormulaError(
      `${what} mixes ${KIND_WORD[kinds[0]!]} with ${KIND_WORD[kinds[1]!]}; both sides must be of one kind.`,
    );
  }
  return kinds[0] ?? 'null';
}

function need(what: string, t: Typed, kind: ComputedResult): string {
  if (t.kind !== kind && t.kind !== 'null') {
    throw new FormulaError(`${what} needs ${KIND_WORD[kind]}, and got ${KIND_WORD[t.kind]}.`);
  }
  return t.sql;
}

function compileCall(name: string, args: Expr[], target: Expr | undefined, go: (e: Expr) => Typed) {
  const op = Object.hasOwn(ARITHMETIC, name) ? ARITHMETIC[name] : undefined;
  if (op) return arithmetic(op, go(args[0]!), go(args[1]!));
  if (Object.hasOwn(COMPARE, name)) {
    const [a, b] = [go(args[0]!), go(args[1]!)];
    if (a.kind === 'null' || b.kind === 'null') {
      if (name !== '_==_' && name !== '_!=_') {
        throw new FormulaError('null can only be compared with == and !=.');
      }
      const side = a.kind === 'null' ? b : a;
      return bool(`(${side.sql} IS ${name === '_==_' ? '' : 'NOT '}NULL)`);
    }
    common('A comparison', [a, b]);
    return bool(`(${a.sql} ${COMPARE[name]} ${b.sql})`);
  }
  switch (name) {
    case '_&&_':
    case '_||_': {
      const [a, b] = args.map((e) => need(name === '_&&_' ? '&&' : '||', go(e), 'boolean'));
      return bool(`(${a} ${name === '_&&_' ? 'AND' : 'OR'} ${b})`);
    }
    case '!_':
      return bool(`(NOT ${need('!', go(args[0]!), 'boolean')})`);
    case '-_':
      return num(`(- ${need('-', go(args[0]!), 'number')})`);
    case '_?_:_': {
      const [when, yes, no] = args.map(go) as [Typed, Typed, Typed];
      const kind = common('? :', [yes, no]);
      return {
        sql: `(CASE WHEN ${need('?', when, 'boolean')} THEN ${yes.sql} ELSE ${no.sql} END)`,
        kind,
      };
    }
    case '@in': {
      const list = args[1]!.exprKind;
      if (list.case !== 'listExpr' || list.value.elements.length === 0) {
        throw new FormulaError('`in` needs a list of values, like status in ["paid", "sent"].');
      }
      const [value, ...of] = [args[0]!, ...list.value.elements].map(go) as [Typed, ...Typed[]];
      if (of.some((t) => t.kind === 'null')) throw new FormulaError('`in` cannot look for null.');
      common('`in`', [value, ...of]);
      return bool(`(${value.sql} IN (${of.map((t) => t.sql).join(', ')}))`);
    }
  }
  if (target && !METHODS.has(name)) throw unknownFunction(name);
  const all = target ? [target, ...args] : args;
  switch (name) {
    case 'round': {
      const places = all[1]?.exprKind;
      const n =
        places === undefined
          ? 0n
          : places.case === 'constExpr' && places.value.constantKind.case === 'int64Value'
            ? places.value.constantKind.value
            : -1n;
      if (all.length < 1 || all.length > 2 || n < 0n || n > 10n) {
        throw new FormulaError('round takes a number and how many decimals to keep, 0 to 10.');
      }
      return num(`round(${need('round', go(all[0]!), 'number')}, ${n})`);
    }
    case 'min':
    case 'max':
    case 'coalesce': {
      const of = all.map(go);
      const kind = common(name, of);
      if (of.length < 2) throw new FormulaError(`${name} needs at least two values.`);
      const fn = { min: 'least', max: 'greatest', coalesce: 'coalesce' }[name];
      return { sql: `${fn}(${of.map((t) => t.sql).join(', ')})`, kind };
    }
    case 'string': {
      if (all.length !== 1) throw new FormulaError('string takes one value.');
      const v = go(all[0]!);
      // A date's text depends on the session's settings, so Postgres refuses it here.
      if (v.kind === 'date' || v.kind === 'datetime') {
        throw new FormulaError(
          'string cannot write a date; use year, month and day, like string(year(d)).',
        );
      }
      return { sql: `(${v.sql})::text`, kind: 'text' as const };
    }
    case 'date': {
      const day = all[0]?.exprKind;
      if (
        all.length !== 1 ||
        day?.case !== 'constExpr' ||
        day.value.constantKind.case !== 'stringValue'
      ) {
        throw new FormulaError('date takes a day in quotes, like date("2026-12-31").');
      }
      return { sql: dateLiteral(day.value.constantKind.value), kind: 'date' as const };
    }
  }
  const fn = Object.hasOwn(FUNCTIONS, name) ? FUNCTIONS[name] : undefined;
  if (!fn) throw unknownFunction(name);
  if (all.length !== fn.args.length) {
    throw new FormulaError(
      `${name} takes ${fn.args.length === 1 ? 'one value' : `${fn.args.length} values`}.`,
    );
  }
  return {
    sql: fn.sql(...fn.args.map((kind, i) => need(name, go(all[i]!), kind))),
    kind: fn.gives,
  };
}

const bool = (sql: string): Typed => ({ sql, kind: 'boolean' });
const num = (sql: string): Typed => ({ sql, kind: 'number' });
const unknownFunction = (name: string) =>
  new FormulaError(
    /^\w+$/.test(name) && !name.startsWith('_')
      ? `${name} is not a function a formula knows. It knows ${FUNCTION_NAMES.join(', ')}.`
      : 'The formula uses an operator that computed fields do not have.',
  );

function arithmetic(op: string, a: Typed, b: Typed): Typed {
  const kinds = `${a.kind} ${b.kind}`;
  if (op === '+' && kinds === 'text text') return { sql: `(${a.sql} || ${b.sql})`, kind: 'text' };
  // A day and a number of days; two days apart.
  const days = (t: Typed) => `trunc(${t.sql})::integer`;
  if (kinds === 'date number' && (op === '+' || op === '-')) {
    return { sql: `(${a.sql} ${op} ${days(b)})`, kind: 'date' };
  }
  if (op === '+' && kinds === 'number date') {
    return { sql: `(${b.sql} + ${days(a)})`, kind: 'date' };
  }
  if (op === '-' && kinds === 'date date') return num(`(${a.sql} - ${b.sql})::numeric`);
  if (op === '+' && a.kind !== b.kind && (a.kind === 'text' || b.kind === 'text')) {
    throw new FormulaError(
      '+ joins two texts; turn the other value into text with string(…), like string(year) + "-" + code.',
    );
  }
  const [x, y] = [need(op, a, 'number'), need(op, b, 'number')];
  // Divided by zero is no value. An error would refuse every write of the row.
  return num(op === '/' || op === '%' ? `(${x} ${op} NULLIF(${y}, 0))` : `(${x} ${op} ${y})`);
}

/**
 * The generation expression of computed `field`, over `siblings` (the
 * collection's fields). Throws `FormulaError` for a formula that cannot be used.
 */
export function compileFormula(field: FieldLike, siblings: ReadonlyArray<FieldLike>): string {
  const shape = computedShapeRefusal(field);
  if (shape) throw new FormulaError(`"${field.name}": ${shape[1]}.`);
  const formula = String(field.options?.expression);
  const byName = new Map(siblings.map((f) => [f.name, f]));

  const operand = (name: string): Typed => {
    const f = byName.get(name);
    if (!f || name === field.name) {
      throw new FormulaError(
        name === field.name
          ? 'A formula cannot use its own field.'
          : `"${name}" is not a field of this collection.`,
      );
    }
    if (f.type === 'computed') {
      throw new FormulaError(
        `"${name}" is computed too, and a formula reads stored fields only: write its formula out here.`,
      );
    }
    const kind = Object.hasOwn(OPERANDS, f.type) ? OPERANDS[f.type] : undefined;
    if (!kind || f.encrypted) {
      throw new FormulaError(
        `"${name}" cannot be used in a formula: it is ${f.encrypted ? 'encrypted' : `a ${f.type} field`}.`,
      );
    }
    return {
      sql: `${ident(name)}::${kind === 'datetime' ? 'timestamptz' : COMPUTED_RESULTS[kind].toLowerCase()}`,
      kind,
    };
  };

  const go = (e: Expr, depth: number): Typed => {
    if (depth > MAX_FORMULA_DEPTH) {
      throw new FormulaError(`The formula nests deeper than ${MAX_FORMULA_DEPTH} levels.`);
    }
    const k = e.exprKind;
    if (k.case === 'identExpr') return operand(k.value.name);
    if (k.case === 'callExpr') {
      return compileCall(k.value.function, k.value.args, k.value.target, (x) => go(x, depth + 1));
    }
    if (k.case === 'constExpr') {
      const c = k.value.constantKind;
      switch (c.case) {
        case 'int64Value':
        case 'uint64Value':
        case 'doubleValue':
          return num(numberLiteral(c.value));
        case 'stringValue':
          return { sql: textLiteral(c.value), kind: 'text' };
        case 'boolValue':
          return bool(c.value ? 'TRUE' : 'FALSE');
        case 'nullValue':
          return { sql: 'NULL', kind: 'null' };
      }
    }
    throw new FormulaError(
      'A formula is made of fields, numbers, texts in quotes, operators and functions; this one holds something else.',
    );
  };

  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(formula);
  } catch (err) {
    throw new FormulaError(`The formula could not be read: ${(err as Error).message}`);
  }
  if (!parsed.expr) throw new FormulaError('The formula is empty.');
  const out = go(parsed.expr, 1);
  const result = computedResult(field);
  if (out.kind !== result) {
    throw new FormulaError(
      out.kind === 'null'
        ? 'The formula never has a value.'
        : `The formula gives ${KIND_WORD[out.kind]}, and the field's result is ${KIND_WORD[result]}: set its result to "${out.kind}".`,
    );
  }
  return `(${out.sql})::${COMPUTED_RESULTS[result].toLowerCase()}`;
}

/** The first refusal among a collection's computed fields, naming the field; null when all hold. */
export function computedRefusal(
  fields: ReadonlyArray<FieldLike>,
): { field: string; message: string } | null {
  for (const f of fields) {
    if (f.type !== 'computed') continue;
    try {
      compileFormula(f, fields);
    } catch (err) {
      if (!(err instanceof FormulaError)) throw err;
      return { field: f.name, message: err.message };
    }
  }
  return null;
}

// A quoted text (either quote, triple or not, raw or not), or a name that is
// neither a member (`a.name`) nor a call (`name(…)`).
const NAME_OR_TEXT =
  /[rRbB]{0,2}("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(?<![\w.])[A-Za-z_]\w*(?!\w*\s*\()/g;

/** Whether computed `field`'s formula reads `name`. */
export function formulaReads(field: { type: string; options?: unknown }, name: string): boolean {
  return field.type === 'computed' && renamed(field, name, `${name}_`) !== formulaOf(field);
}

const formulaOf = (field: { options?: unknown }): string =>
  String((field.options as { expression?: unknown } | null | undefined)?.expression ?? '');

function renamed(field: { options?: unknown }, from: string, to: string): string {
  return formulaOf(field).replace(NAME_OR_TEXT, (m, text) => (!text && m === from ? to : m));
}

/** `field` after its collection's field `from` became `to`: Postgres follows the column, the stored formula has to too. */
export function followRename<F extends { type: string; options?: unknown }>(
  field: F,
  from: string,
  to: string,
): F {
  if (field.type !== 'computed') return field;
  return {
    ...field,
    options: { ...(field.options as object), expression: renamed(field, from, to) },
  };
}
