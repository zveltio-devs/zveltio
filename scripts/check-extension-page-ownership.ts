#!/usr/bin/env bun
/**
 * Gate: an extension's screen belongs to the extension.
 *
 * What an extension shows is a view, data the engine serves with its manifest,
 * and nothing of it is compiled into a front end (ADR 0042, ADR 0109). Two ways
 * to break that in Studio, both of which happened:
 *
 *   ORPHAN     a Studio page that calls `/ext/*`: an extension's screen written
 *              here. Uninstall the extension and the page stays, pointing at
 *              routes that are gone.
 *   SHADOWS    a Studio page at an address an extension declares a view for: the
 *              view never renders, and whoever maintains it has no way to tell.
 *
 * Usage: bun scripts/check-extension-page-ownership.ts [extensions-root]
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { SIBLING_ROOT } from './lib/require-sibling.js';

const EXT_ROOT = process.argv[2] ?? SIBLING_ROOT;
const ADMIN = join(import.meta.dir, '../packages/studio/src/routes/(admin)');

/** Every file called `name` under `dir`, at whatever depth. */
function named(dir: string, name: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) named(path, name, acc);
    else if (entry.name === name) acc.push(path);
  }
  return acc;
}

const manifests = existsSync(EXT_ROOT) ? named(EXT_ROOT, 'manifest.json') : [];
if (manifests.length === 0) {
  console.error(`❌ extension-page-ownership: no extension manifest under ${EXT_ROOT}.`);
  process.exit(1);
}

/** The addresses the extensions declare, below `/admin/`, and whose each is. */
const declared = new Map<string, string>();
for (const file of manifests) {
  const manifest = JSON.parse(readFileSync(file, 'utf8')) as {
    name?: string;
    studio?: { pages?: { path?: string; schema?: string }[] };
  };
  for (const { path, schema } of manifest.studio?.pages ?? []) {
    if (schema && path?.startsWith('/admin/')) {
      declared.set(path.slice('/admin/'.length), manifest.name ?? relative(EXT_ROOT, file));
    }
  }
}

const pages = named(ADMIN, '+page.svelte');
const problems = pages.flatMap((file) => {
  const route = relative(ADMIN, dirname(file));
  const owner = declared.get(route);
  if (owner) {
    return `SHADOWS  ${route}: ${owner} ships a view for this address, and this page is drawn instead.`;
  }
  return /['"`]\/ext\//.test(readFileSync(file, 'utf8'))
    ? `ORPHAN   ${route}: calls /ext/*. An extension's screen is a view in that extension.`
    : [];
});

if (problems.length > 0) {
  console.error(`❌ extension-page-ownership: ${problems.length} page(s) of Studio's:\n`);
  for (const p of problems) console.error(`  ${p}`);
  console.error('\n  See docs/extensions/ui-model.md.');
  process.exit(1);
}
console.log(
  `✅ extension-page-ownership: none of Studio's ${pages.length} pages is an extension's (${declared.size} addresses declared).`,
);
