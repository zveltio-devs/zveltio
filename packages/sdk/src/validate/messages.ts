/**
 * What a set of message catalogues, one per locale, must hold to: each language's
 * own forms in a text that counts, and one word for one thing (its glossary).
 */

/** A counted text: a form per kind of number, in the format Paraglide compiles. */
export interface CountedText {
  declarations?: string[];
  match: Record<string, string>;
}
export type MessageText = string | CountedText;

/** Per term of the English text: the word to use, and patterns of the words not to. */
export type Glossary = Record<string, { use: string; never?: string[] }>;

export type Catalogues = Record<string, Record<string, unknown>>;

/** Whole numbers that together meet every form a language has for them, millions aside. */
const NUMBERS = Array.from({ length: 200 }, (_, i) => i);

/**
 * The forms to write for a language, `*` left out: it stands for `other`, or for
 * `many` where `other` is only for fractions, as in Polish.
 */
export function pluralForms(locale: string): string[] {
  const rules = new Intl.PluralRules(locale);
  const used = new Set<string>(NUMBERS.map((n) => rules.select(n)));
  used.delete(used.has('other') ? 'other' : 'many');
  return [...used].sort();
}

/** `local countPlural = count: plural` */
const LOCAL = /^local (\w+) = (\w+): plural$/;

/** The number a counted text counts, and the name its forms are written under. */
export function countedBy(text: CountedText): { name: string; input: string } | null {
  for (const declaration of text.declarations ?? []) {
    const local = LOCAL.exec(declaration);
    if (local) return { name: local[1]!, input: local[2]! };
  }
  return null;
}

/** Every text of a message: itself, or its forms. */
export const textsOf = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : Object.values((value as CountedText | null)?.match ?? {});

/** Problems of one message with forms; none for a match that counts nothing. */
function ofMessage(locale: string, value: unknown): string[] {
  const { declarations = [], match } = (value ?? {}) as {
    declarations?: string[];
    match?: Record<string, string>;
  };
  if (typeof match !== 'object' || match === null || Array.isArray(value)) {
    return ['is neither a text nor an object with "match"'];
  }
  const found: string[] = [];
  for (const declaration of declarations) {
    const local = LOCAL.exec(declaration);
    if (!local) continue;
    const [, name, input] = local;
    const written = Object.keys(match).flatMap((key) =>
      key
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.startsWith(`${name}=`))
        .map((part) => part.slice(`${name}=`.length)),
    );
    for (const form of [...pluralForms(locale), '*']) {
      if (!written.includes(form)) found.push(`has no "${name}=${form}"`);
    }
    if (!Object.values(match).some((text) => text.includes(`{${input}}`))) {
      found.push(`never shows {${input}}`);
    }
  }
  return found;
}

export function pluralProblems(catalogues: Catalogues): string[] {
  const keys = new Set<string>();
  for (const messages of Object.values(catalogues)) {
    for (const [key, value] of Object.entries(messages)) {
      if (typeof value !== 'string') keys.add(key);
    }
  }
  const problems: string[] = [];
  for (const key of keys) {
    for (const [locale, messages] of Object.entries(catalogues)) {
      const value = messages[key];
      // A missing translation is the English text, forms and all.
      if (value === undefined) continue;
      if (typeof value === 'string') {
        problems.push(
          `${locale}.json: "${key}" is one text here and has forms in another language`,
        );
        continue;
      }
      for (const p of ofMessage(locale, value)) problems.push(`${locale}.json: "${key}" ${p}`);
    }
  }
  return problems;
}

/** `file(s)`, `Regel(n)`, `reguł(y)`: a word with its ending in brackets. */
const BRACKET = /\p{L}{2,}\(\p{Ll}{1,3}\)/u;

export function bracketed(catalogues: Catalogues): string[] {
  const problems: string[] = [];
  for (const [locale, messages] of Object.entries(catalogues)) {
    for (const [key, value] of Object.entries(messages)) {
      const hit = typeof value === 'string' ? BRACKET.exec(value) : null;
      if (hit) problems.push(`${locale}.json: "${key}" writes "${hit[0]}" for one and for many`);
    }
  }
  return problems;
}

/** Words the glossary of a language says not to use for a term of the English text. */
export function wordProblems(
  locale: string,
  english: Record<string, unknown>,
  messages: Record<string, unknown>,
  glossary: Glossary,
): string[] {
  const terms = Object.entries(glossary).flatMap(([term, { use, never }]) =>
    never?.length
      ? [
          {
            term,
            use,
            asked: new RegExp(`\\b${term}s?\\b`, 'i'),
            never: new RegExp(never.join('|'), 'iu'),
          },
        ]
      : [],
  );
  const problems: string[] = [];
  for (const [key, value] of Object.entries(messages)) {
    const source = textsOf(english[key]).join('\n');
    for (const t of terms) {
      if (!t.asked.test(source)) continue;
      const hit = t.never.exec(textsOf(value).join('\n'));
      if (hit)
        problems.push(`${locale}.json: "${key}" says "${hit[0]}" for ${t.term}: use "${t.use}"`);
    }
  }
  return problems;
}
