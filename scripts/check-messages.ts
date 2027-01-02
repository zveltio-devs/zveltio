#!/usr/bin/env bun
/**
 * Gate: a text that counts has each language's own forms, and one thing has one word.
 *
 * One text for every number reads "1 files" in English and "20 fișiere" in
 * Romanian, where it is "20 de fișiere"; "file(s)" is the same fault, written
 * down. A message carries its forms in Paraglide's own format, and the browser's
 * `Intl.PluralRules` picks one:
 *
 *   "storage.files": {
 *     "declarations": ["local countPlural = count: plural"],
 *     "match": {
 *       "countPlural=one": "{count} fișier",
 *       "countPlural=few": "{count} fișiere",
 *       "countPlural=*": "{count} de fișiere"
 *     }
 *   }
 *
 * WHAT IS CHECKED
 *   FORMS     a message has the forms that its language uses for whole numbers,
 *             the last of them as `*`. Without `*` a number of a form nobody
 *             wrote reaches the screen as the message's key, and an English text
 *             standing in for a missing translation does exactly that.
 *   LOCALES   a message with forms in one language has them in all nine.
 *   BRACKETS  no "file(s)" in the Studio's and the App's own texts.
 *   WORDS     one word for one thing: where the English text has a term of the
 *             glossary (`packages/cli/src/glossary/<locale>.json`), none of the
 *             words that the language rules out for it. Hungarian had four words
 *             for a passkey, and Romanian called one thing "firmă" and "tenant".
 *
 * Usage: bun run scripts/check-messages.ts
 */

import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { findExtensions, LOCALES } from '../packages/studio/scripts/lib/extension-i18n.ts';
import {
  bracketed,
  type Glossary,
  pluralProblems,
  wordProblems,
} from '../packages/sdk/src/validate/messages.js';
import { requireSibling, SIBLING_ROOT } from './lib/require-sibling.js';

const ROOT = join(import.meta.dir, '..');
const OWN = ['packages/studio/messages/core', 'packages/client/messages'].map((d) => join(ROOT, d));

requireSibling(SIBLING_ROOT, 'messages');
const extensions = existsSync(SIBLING_ROOT)
  ? findExtensions(SIBLING_ROOT).map((e) => join(SIBLING_ROOT, e, 'studio', 'messages'))
  : [];

const glossaries: Record<string, Glossary> = {};
for (const locale of LOCALES) {
  if (locale === 'en') continue;
  glossaries[locale] = await Bun.file(
    join(ROOT, `packages/cli/src/glossary/${locale}.json`),
  ).json();
}

const problems: string[] = [];
let withForms = 0;

for (const dir of [...OWN, ...extensions]) {
  const catalogues: Record<string, Record<string, unknown>> = {};
  for (const locale of LOCALES) {
    const file = join(dir, `${locale}.json`);
    if (existsSync(file)) catalogues[locale] = await Bun.file(file).json();
  }
  const at = relative(ROOT, dir);
  problems.push(...pluralProblems(catalogues).map((p) => `${at}/${p}`));
  if (OWN.includes(dir)) {
    problems.push(...bracketed(catalogues).map((p) => `${at}/${p}`));
    for (const [locale, glossary] of Object.entries(glossaries)) {
      const words = wordProblems(locale, catalogues.en ?? {}, catalogues[locale] ?? {}, glossary);
      problems.push(...words.map((p) => `${at}/${p}`));
    }
  }
  withForms += Object.values(catalogues.en ?? {}).filter((v) => typeof v === 'object').length;
}

if (problems.length > 0) {
  console.error(`❌ messages: ${problems.length} problem(s)\n`);
  for (const p of problems) console.error(`   ${p}`);
  console.error('\nThe format is in packages/studio/messages/README.md, "A text that counts".');
  process.exit(1);
}
console.log(
  `✅ messages: ${withForms} counted texts, each with its language's forms in ` +
    `${LOCALES.length} languages (${OWN.length + extensions.length} catalogues), and no word a glossary rules out`,
);
