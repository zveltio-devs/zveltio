#!/usr/bin/env bun
/**
 * llms.txt (https://llmstxt.org), generated from docs/agents.md so it cannot
 * drift from the docs: the summary is that page's opening paragraph, and the
 * links are every document it cites, grouped under the section that cites it
 * first, each described by the first sentence of that document.
 *
 *   bun run scripts/gen-llms-txt.ts            # write llms.txt
 *   bun run scripts/gen-llms-txt.ts --check    # exit 1 when llms.txt is stale
 *                                              # or a cited document is missing
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const SOURCE = 'docs/agents.md';
const OUT = join(ROOT, 'llms.txt');
const RAW = 'https://raw.githubusercontent.com/zveltio-devs/zveltio/master/';
const CHECK = process.argv.includes('--check');

const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

/**
 * The first prose paragraph between the H1 and the first H2, joined; '' when
 * there is none. A draft's `Status:` paragraph, lists, tables, quotes and HTML
 * are skipped: they are not a summary.
 */
function firstParagraph(md: string): string {
  const lines = md.split('\n');
  const h1 = lines.findIndex((l) => l.startsWith('# '));
  let para: string[] = [];
  for (const line of [...lines.slice(h1 + 1), '']) {
    const text = line.trim();
    if (text.startsWith('## ')) break;
    if (text) {
      para.push(text);
      continue;
    }
    const prose = para.length > 0 && !/^([-*+] |\d+\. |#|\||>|<|`|---|Status:)/.test(para[0]);
    if (prose) return para.join(' ');
    para = [];
  }
  return '';
}

const firstSentence = (p: string) => /^(.+?\.)(\s|$)/.exec(p)?.[1] ?? p;
const titleOf = (md: string, path: string) =>
  /^# (.+)$/m.exec(md)?.[1].trim() ?? path.split('/').pop()!;

const source = read(SOURCE);
let section = 'Start here';
const sections = new Map<string, string[]>([[section, [SOURCE]]]);
const seen = new Set<string>([SOURCE]);
const missing: string[] = [];

for (const line of source.split('\n')) {
  const h2 = /^## (?:\d+\.\s*)?(.+)$/.exec(line);
  if (h2) section = h2[1].replace(/`/g, '').trim();
  for (const m of line.matchAll(/\]\(([^)#\s]+\.md)(?:#[^)]*)?\)/g)) {
    const path = normalize(relative(ROOT, join(ROOT, dirname(SOURCE), m[1])));
    if (seen.has(path)) continue;
    seen.add(path);
    if (!existsSync(join(ROOT, path))) {
      missing.push(path);
      continue;
    }
    const list = sections.get(section) ?? [];
    list.push(path);
    sections.set(section, list);
  }
}

const link = (path: string) => {
  const md = read(path);
  const about = firstSentence(firstParagraph(md));
  return `- [${titleOf(md, path)}](${RAW}${path})${about ? `: ${about}` : ''}`;
};

const out = [
  '# Zveltio',
  '',
  `> ${firstParagraph(source)}`,
  '',
  `Generated from ${SOURCE} by scripts/gen-llms-txt.ts; edit that page, not this file.`,
  'Zveltio is a headless backend (Bun, Hono, PostgreSQL 18): collections, roles and data',
  'over HTTP under /api, multi-tenant through Postgres RLS. Start with the agent reference.',
  '',
  ...[...sections].flatMap(([name, paths]) => [`## ${name}`, '', ...paths.map(link), '']),
].join('\n');

if (missing.length) {
  console.error(`${SOURCE} cites documents that do not exist:\n  ${missing.join('\n  ')}`);
  process.exit(1);
}
if (CHECK) {
  const current = existsSync(OUT) ? readFileSync(OUT, 'utf8') : '';
  if (current !== out) {
    console.error('llms.txt is stale: run `bun run gen:llms-txt`.');
    process.exit(1);
  }
  console.log('llms.txt is current.');
} else {
  writeFileSync(OUT, out);
  console.log(`Wrote llms.txt (${seen.size} documents).`);
}
