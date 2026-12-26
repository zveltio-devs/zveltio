import { api } from '#lib/api.js';
import { configText } from './rule-config.js';

/** A rule as a file carries it: what `POST /api/validation/rules/import` takes, and its collection. */
export interface FileRule {
  collection?: string;
  field_name: string;
  rule_type: string;
  rule_config: unknown;
  error_message: string | null;
}

const config = (c: unknown) => (typeof c === 'string' ? JSON.parse(c) : (c ?? {}));

/** The rules as a file. An extension's `custom` is judged as `nlp` is, the one of the two that can be created. */
export const rulesFile = (rules: readonly FileRule[]): string =>
  JSON.stringify(
    {
      rules: rules.map((r) => ({
        collection: r.collection,
        field_name: r.field_name,
        rule_type: r.rule_type === 'custom' ? 'nlp' : r.rule_type,
        rule_config: config(r.rule_config),
        error_message: r.error_message,
      })),
    },
    null,
    2,
  );

/** The rules a file holds: a list, or `{ collection?, rules }`. Null when it is neither, or holds none. */
export function readRules(text: string): FileRule[] | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const file = Array.isArray(data) ? { rules: data } : (data as Record<string, unknown> | null);
  const list = file?.rules;
  if (!Array.isArray(list) || list.length === 0) return null;
  if (!list.every((r) => r && typeof r === 'object' && typeof r.field_name === 'string'))
    return null;
  const collection = typeof file?.collection === 'string' ? file.collection : undefined;
  return list.map((r) => ({ collection, ...r }));
}

/** Two rules that check the same thing are the same rule. */
const key = (r: FileRule) =>
  JSON.stringify([
    r.collection,
    r.field_name,
    r.rule_type === 'custom' ? 'nlp' : r.rule_type,
    configText(r.rule_type, r.rule_config),
  ]);

export interface Imported {
  added: number;
  /** Rules that were there already, left out so that a file read twice adds nothing. */
  known: number;
  refused: { rule: FileRule; why: string }[];
}

/** Adds the rules, one request per collection; `existing` are those the page lists. */
export async function importRules(
  rules: readonly FileRule[],
  existing: readonly FileRule[],
): Promise<Imported> {
  const seen = new Set(existing.map(key));
  const out: Imported = { added: 0, known: 0, refused: [] };
  const by = new Map<string, FileRule[]>();
  for (const rule of rules) {
    const k = key(rule);
    if (seen.has(k)) {
      out.known++;
      continue;
    }
    seen.add(k);
    const c = String(rule.collection);
    by.set(c, [...(by.get(c) ?? []), rule]);
  }
  for (const [collection, list] of by) {
    let errors: { pointer?: string; detail?: string }[];
    try {
      const res = await api.post<{ imported: number; errors: typeof errors }>(
        '/api/validation/rules/import',
        { collection, rules: list.map(({ collection: _, ...r }) => r) },
      );
      out.added += res.imported;
      errors = res.errors;
    } catch (err) {
      // 422: none of them went in, each with its reason.
      const e = err as Error & { errors?: typeof errors };
      errors = e.errors?.length
        ? e.errors
        : list.map((_, i) => ({ pointer: `/rules/${i}`, detail: e.message }));
    }
    for (const e of errors) {
      const rule = list[Number(e.pointer?.split('/')[2])];
      if (rule) out.refused.push({ rule, why: e.detail ?? '' });
    }
  }
  return out;
}
