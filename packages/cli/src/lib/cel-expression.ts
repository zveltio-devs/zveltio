/**
 * Why an expression rule (`custom`, `nlp`, `transition`) cannot be stored, or
 * null: the engine's own check (`compile` in
 * `packages/engine/src/lib/validation-engine.ts`), for `schema validate` and
 * `extension validate`, which have no engine to ask. The CLI cannot import the
 * engine; `tests/unit/cel-expression-parity.test.ts` there gives both the same
 * expressions and holds them to the same words.
 */

import { celEnv, parse, plan } from '@bufbuild/cel';

const MAX_LENGTH = 1024;
const MAX_DEPTH = 32;
const UNSAFE_TOKEN = /(__proto__|constructor|prototype|__define[GS]etter__|__lookup[GS]etter__)/;
const env = celEnv();

type Expr = ReturnType<typeof parse>['expr'];

/** Collects what the expression names and does not bind, and how deep it nests. */
function inspect(
  e: Expr | undefined,
  bound: ReadonlySet<string>,
  depth: number,
  out: { names: Set<string>; calls: Set<string>; depth: number },
): void {
  if (!e) return;
  out.depth = Math.max(out.depth, depth);
  const within = (x: Expr | undefined, scope = bound) => inspect(x, scope, depth + 1, out);
  const k = e.exprKind;
  switch (k.case) {
    case 'identExpr':
      if (!bound.has(k.value.name)) out.names.add(k.value.name);
      return;
    case 'selectExpr':
      within(k.value.operand);
      return;
    case 'callExpr':
      if (/^[A-Za-z]\w*$/.test(k.value.function) && !env.funcs.find(k.value.function)) {
        out.calls.add(k.value.function);
      }
      within(k.value.target);
      for (const a of k.value.args) within(a);
      return;
    case 'listExpr':
      for (const a of k.value.elements) within(a);
      return;
    case 'structExpr':
      for (const entry of k.value.entries) {
        if (entry.keyKind.case === 'mapKey') within(entry.keyKind.value);
        within(entry.value);
      }
      return;
    case 'comprehensionExpr': {
      const c = k.value;
      within(c.iterRange);
      within(c.accuInit);
      const inner = new Set(bound);
      for (const name of [c.iterVar, c.iterVar2, c.accuVar]) if (name) inner.add(name);
      for (const x of [c.loopCondition, c.loopStep, c.result]) within(x, inner);
    }
  }
}

const quoted = (names: Iterable<string>) => [...names].map((v) => `\`${v}\``).join(', ');

export function expressionRefusal(expression: string, rule?: string): string | null {
  if (expression.length > MAX_LENGTH) return `is longer than ${MAX_LENGTH} characters`;
  if (UNSAFE_TOKEN.test(expression)) {
    return 'contains a blocked token (prototype-pollution vector)';
  }
  // A `transition` rule also sees the value stored before.
  const scope = new Set(rule === 'transition' ? ['value', 'previous'] : ['value']);
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(expression);
  } catch (err) {
    return `could not be parsed as CEL (use \`&&\`, \`||\`, \`!\`): ${(err as Error).message}`;
  }
  const found = { names: new Set<string>(), calls: new Set<string>(), depth: 0 };
  inspect(parsed.expr, scope, 1, found);
  if (found.depth > MAX_DEPTH) return `nests deeper than ${MAX_DEPTH} levels`;
  if (found.names.size > 0) {
    const only = scope.size === 1 ? 'value in scope is' : 'values in scope are';
    return `refers to ${quoted(found.names)}, and the only ${only} ${quoted(scope)}`;
  }
  if (found.calls.size > 0) return `calls ${quoted(found.calls)}, which CEL does not define`;
  try {
    plan(env, parsed);
    return null;
  } catch (err) {
    return `could not be compiled: ${(err as Error).message}`;
  }
}
