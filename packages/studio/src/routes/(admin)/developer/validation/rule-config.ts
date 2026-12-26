/** What each rule type needs in its `rule_config` (`docs/engine/collections.md`), as the form asks for it. */
export const RULE_TYPES = [
  'required',
  'min',
  'max',
  'range',
  'minLength',
  'maxLength',
  'email',
  'url',
  'pattern',
  'nlp',
  'transition',
] as const;
export type RuleType = (typeof RULE_TYPES)[number];

/** The form's inputs; each type uses some of them. */
export interface ConfigDraft {
  value: string;
  from: string;
  to: string;
  text: string;
}

export const uses = (type: RuleType): 'none' | 'value' | 'range' | 'pattern' | 'expression' =>
  type === 'range'
    ? 'range'
    : type === 'pattern'
      ? 'pattern'
      : type === 'nlp' || type === 'transition'
        ? 'expression'
        : ['min', 'max', 'minLength', 'maxLength'].includes(type)
          ? 'value'
          : 'none';

export function ruleConfig(type: RuleType, d: ConfigDraft): Record<string, unknown> {
  switch (uses(type)) {
    case 'value':
      return { value: Number(d.value) };
    case 'range':
      return { min: Number(d.from), max: Number(d.to) };
    case 'pattern':
      return { pattern: d.text };
    case 'expression':
      return { expression: d.text };
    default:
      return {};
  }
}

/** A stored config in a few characters, beside its rule's type. */
export function configText(type: string, config: unknown): string {
  const c = (typeof config === 'string' ? JSON.parse(config) : (config ?? {})) as Record<
    string,
    unknown
  >;
  if (type === 'range') return `${c.min} – ${c.max}`;
  return String(c.value ?? c.pattern ?? c.expression ?? '');
}
