#!/usr/bin/env bun
/**
 * CI gate: every page of every extension is a valid `zveltio.view/2` document
 * (ADR 0042) that names only what its extension declares: the CLI's
 * `checkViews`, the same check `extension validate` and `pack` run.
 *
 * Scans SIBLING_ROOT (EXTENSIONS_ROOT, default: sibling ../zveltio-extensions).
 *
 * Usage: bun scripts/check-extension-views.ts
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { checkViews } from '../packages/cli/src/commands/extension-pack.ts';
import { SIBLING_ROOT, requireSibling } from './lib/require-sibling.js';

const EXT_ROOT = SIBLING_ROOT;

// Was a skip that exited 0, and an explicit EXTENSIONS_DIR bypassed the check
// entirely: pointed at an empty directory the gate said "extension SDUI schemas
// OK" having read no manifest. An absent or empty corpus is not a clean corpus.
requireSibling(EXT_ROOT, 'check-extension-views');
if (!existsSync(EXT_ROOT)) {
  console.log(`⏭️  check-extension-views: no ${EXT_ROOT} — skip`);
  process.exit(0);
}

function findManifests(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const st = statSync(full);
    if (st.isDirectory()) findManifests(full, acc);
    else if (name === 'manifest.json') acc.push(full);
  }
  return acc;
}

let failed = 0;

for (const manifestPath of findManifests(EXT_ROOT)) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: string };
  const extDir = join(manifestPath, '..');
  const extName = manifest.name ?? relative(EXT_ROOT, extDir);

  for (const e of checkViews(extDir, manifest)) {
    console.error(`❌ ${extName}: ${e.file} ${e.code} ${e.message}`);
    failed++;
  }
}

if (failed > 0) {
  console.error(`\n❌ check-extension-views: ${failed} problem(s)`);
  process.exit(1);
}

console.log('✅ check-extension-views: every extension page is a valid view');
