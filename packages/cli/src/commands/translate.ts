/**
 * `zveltio translate`: a draft for the texts a language does not have yet.
 *
 * A text that is there is never touched, so what a person wrote or corrected
 * stays. What a draft wrote is listed in `drafts/<locale>.json` until somebody
 * changes the text or says that they read it.
 *
 * It has no provider of its own: `--with` names any command that reads a request
 * on its input and answers on its output, and `--from` takes the answers of
 * whoever read `--json`. An answer that loses a placeholder, a plural form or a
 * word of the glossary is not written.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  bracketed,
  type CountedText,
  countedBy,
  type Glossary,
  type MessageText,
  pluralForms,
  pluralProblems,
  textsOf,
  wordProblems,
} from '@zveltio/sdk/validate';
import de from '../glossary/de.json';
import es from '../glossary/es.json';
import fr from '../glossary/fr.json';
import hu from '../glossary/hu.json';
import it from '../glossary/it.json';
import nl from '../glossary/nl.json';
import pl from '../glossary/pl.json';
import ro from '../glossary/ro.json';

const GLOSSARIES: Record<string, Glossary> = { de, es, fr, hu, it, nl, pl, ro };
const LOCALE = /^[a-z]{2}(-[A-Z]{2})?$/;
/** Texts in one request: enough to share its rules, few enough to answer in full. */
const BATCH = 60;

type Messages = Record<string, MessageText>;
/** What an answer gives for a text: the text, or a form per kind of number. */
type Answer = string | Record<string, string>;

export interface TranslateOptions {
  locale?: string;
  with?: string;
  from?: string;
  json?: boolean;
  glossary?: string;
  read?: boolean;
}

const readJson = <T>(path: string, otherwise: T): T =>
  existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : otherwise;

const placeholders = (text: string): string =>
  [...new Set(text.match(/\{\w+\}/g) ?? [])].sort().join(' ');

/** The message an answer becomes, or why it is refused. */
export function messageOf(
  locale: string,
  key: string,
  english: MessageText,
  answer: unknown,
  glossary: Glossary,
): { text: MessageText } | { refused: string } {
  const counted = typeof english === 'string' ? null : countedBy(english);
  let text: MessageText;
  if (typeof english === 'string') {
    if (typeof answer !== 'string' || !answer.trim()) return { refused: 'no text' };
    if (placeholders(answer) !== placeholders(english)) {
      return { refused: `the placeholders are not ${placeholders(english) || 'none'}` };
    }
    text = answer;
  } else {
    if (!counted) return { refused: 'it picks its text by something other than a number' };
    if (typeof answer !== 'object' || answer === null) return { refused: 'not a set of forms' };
    const forms = Object.entries(answer as Record<string, unknown>);
    const known = new Set(textsOf(english).flatMap((t) => t.match(/\{\w+\}/g) ?? []));
    if (
      forms.some(
        ([, t]) => typeof t !== 'string' || (t.match(/\{\w+\}/g) ?? []).some((p) => !known.has(p)),
      )
    ) {
      return { refused: 'a form is not a text with the placeholders of the English one' };
    }
    text = {
      ...english,
      match: Object.fromEntries(forms.map(([form, t]) => [`${counted.name}=${form}`, String(t)])),
    } satisfies CountedText;
  }
  const catalogue = { [key]: text };
  const problem = [
    ...pluralProblems({ [locale]: catalogue }),
    ...bracketed({ [locale]: catalogue }),
    ...wordProblems(locale, { [key]: english }, catalogue, glossary),
  ][0];
  return problem
    ? { refused: problem.slice(problem.indexOf(`"${key}" `) + key.length + 3) }
    : { text };
}

/** What a translator, person or program, is given for one language. */
export function requestFor(locale: string, texts: Messages, glossary: Glossary) {
  const language = new Intl.DisplayNames(['en'], { type: 'language' }).of(locale) ?? locale;
  const words = Object.values(texts).flatMap(textsOf).join('\n');
  const terms = Object.fromEntries(
    Object.entries(glossary)
      .filter(([term]) => new RegExp(`\\b${term}s?\\b`, 'i').test(words))
      .map(([term, { use }]) => [term, use]),
  );
  return {
    task: `Translate these texts of a business application's screens from English into ${language}.`,
    rules: [
      'Answer with one JSON object and nothing else: each key as given, with its translation.',
      'Keep every {placeholder} as it is, and the tone short and plain.',
      `Where the English has a word of "glossary", use the ${language} word given there, inflected as the sentence needs.`,
      `A text given as an object counts something. Answer it with an object of the forms ${[...pluralForms(locale), '*'].map((f) => `"${f}"`).join(', ')}, as Intl.PluralRules names them; "*" is every other number.`,
      'Never write a word with its ending in brackets, such as "file(s)".',
    ],
    glossary: terms,
    texts: Object.fromEntries(
      Object.entries(texts).map(([key, text]) => {
        const counted = typeof text === 'string' ? null : countedBy(text);
        if (typeof text === 'string' || !counted) return [key, text];
        const forms = Object.entries(text.match).map(([k, t]) => [
          k.slice(counted.name.length + 1),
          t,
        ]);
        return [key, Object.fromEntries(forms)];
      }),
    ) as Record<string, unknown>,
  };
}

/** The JSON object in an answer; models like to wrap it. */
export function answersIn(output: string): Record<string, Answer> {
  const start = output.indexOf('{');
  const end = output.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('the answer holds no JSON object');
  return JSON.parse(output.slice(start, end + 1)) as Record<string, Answer>;
}

function ask(command: string, request: unknown): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(command, { shell: true, stdio: ['pipe', 'pipe', 'inherit'] });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk;
    });
    child.on('error', fail);
    child.on('close', (code) =>
      code === 0 ? done(output) : fail(new Error(`"${command}" ended with code ${code}`)),
    );
    // A command that ends without reading its input is judged by its exit code.
    child.stdin.on('error', () => {});
    child.stdin.end(`${JSON.stringify(request, null, 2)}\n`);
  });
}

export async function translateCommand(dir: string, options: TranslateOptions): Promise<void> {
  const root = resolve(dir);
  const stop = (why: string): never => {
    console.error(`✗ ${why}`);
    process.exit(1);
  };
  if (!existsSync(join(root, 'en.json'))) stop(`${join(dir, 'en.json')} does not exist.`);
  if (options.read && !options.locale) stop('--read needs --locale: which language did you read?');
  if (options.with && options.from) stop('--with asks for answers and --from has them: use one.');

  const english = readJson<Messages>(join(root, 'en.json'), {});
  const locales = options.locale
    ? options.locale.split(',').map((l) => l.trim())
    : readdirSync(root)
        .filter((f) => f.endsWith('.json') && f !== 'en.json' && LOCALE.test(f.slice(0, -5)))
        .map((f) => f.slice(0, -5))
        .sort();
  for (const l of locales) {
    if (!LOCALE.test(l) || l === 'en') stop(`"${l}" is not a language to translate into.`);
  }

  const answers = options.from
    ? readJson<Record<string, Record<string, Answer>>>(resolve(options.from), {})
    : {};
  const requests: Record<string, unknown> = {};
  let failed = false;

  for (const locale of locales) {
    const file = join(root, `${locale}.json`);
    const listed = join(root, 'drafts', `${locale}.json`);
    const messages = readJson<Messages>(file, {});
    const glossary: Glossary = {
      ...GLOSSARIES[locale],
      ...(options.glossary
        ? readJson<Glossary>(join(resolve(options.glossary), `${locale}.json`), {})
        : {}),
    };
    // A draft somebody changed is theirs now.
    const drafts = Object.fromEntries(
      Object.entries(options.read ? {} : readJson<Messages>(listed, {})).filter(
        ([key, text]) => JSON.stringify(messages[key]) === JSON.stringify(text),
      ),
    );
    const missing = Object.keys(english).filter((k) => k !== '$schema' && !(k in messages));
    const asked = (keys: string[]) =>
      requestFor(locale, Object.fromEntries(keys.map((k) => [k, english[k]!])), glossary);

    const refused: string[] = [];
    let written = 0;
    const save = () => {
      const all = { ...messages };
      const ordered = Object.fromEntries([
        ...Object.keys(english)
          .filter((k) => k in all)
          .map((k) => [k, all[k]]),
        ...Object.entries(all).filter(([k]) => !(k in english)),
      ]);
      writeFileSync(file, `${JSON.stringify(ordered, null, 2)}\n`);
    };
    const take = (keys: string[], given: Record<string, Answer>) => {
      for (const key of keys) {
        const result = messageOf(locale, key, english[key]!, given[key], glossary);
        if ('refused' in result) refused.push(`${key}: ${result.refused}`);
        else {
          messages[key] = drafts[key] = result.text;
          written++;
        }
      }
      if (written > 0) save();
    };

    if (options.json) {
      if (missing.length > 0) requests[locale] = asked(missing);
      continue;
    }
    if (options.from) {
      const given = answers[locale] ?? {};
      take(
        missing.filter((k) => k in given),
        given,
      );
    } else if (options.with) {
      for (let i = 0; i < missing.length; i += BATCH) {
        const keys = missing.slice(i, i + BATCH);
        try {
          take(keys, answersIn(await ask(options.with, asked(keys))));
        } catch (err) {
          // What the batches before it wrote stays; the rest is still missing.
          refused.push(err instanceof Error ? err.message : String(err));
          break;
        }
      }
    }

    if (Object.keys(drafts).length > 0) {
      mkdirSync(join(root, 'drafts'), { recursive: true });
      writeFileSync(listed, `${JSON.stringify(drafts, null, 2)}\n`);
    } else rmSync(listed, { force: true });

    const line = [
      `${missing.length - written} missing`,
      written > 0 && `${written} drafted now`,
      `${Object.keys(drafts).length} drafts nobody has read`,
    ];
    console.log(`${locale}  ${line.filter(Boolean).join(', ')}`);
    for (const r of refused) console.log(`    not written: ${r}`);
    failed ||= refused.length > 0;
  }

  if (options.json) console.log(JSON.stringify(requests, null, 2));
  if (failed) process.exit(1);
}
