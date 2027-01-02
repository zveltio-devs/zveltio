#!/usr/bin/env bun
/**
 * Copies the `client/` of the extensions Studio takes in on purpose into
 * `src/lib/ext/<extension>/client/`: the renderer its portal and intranet draw a
 * site's pages with (ADR 0042 decision 9). Nothing else of an extension is
 * compiled into Studio: its pages are views, read from the engine (ADR 0109).
 *
 * Run automatically as `prebuild`. With no extensions checkout, which is every
 * release build, the committed copy stays.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'fs';
import { join } from 'path';

/** The extensions whose client Studio draws with. */
const TAKEN = ['content/pages'];

const STUDIO_ROOT = join(import.meta.dir, '..');
const LIB_EXT = join(STUDIO_ROOT, 'src/lib/ext');
/** The checkout beside this one, else the one the operator names. */
const root = [join(STUDIO_ROOT, '../../../zveltio-extensions'), process.env.EXTENSIONS_DIR].find(
  (p): p is string => !!p && existsSync(p),
);

if (process.env.SKIP_SYNC_EXT === '1' || !root) {
  console.log('[sync-ext] No extensions to read: the committed copy stays.');
  process.exit(0);
}

/** Overwrites file by file: `cpSync` with a `filter` leaves existing files as they are under Bun. */
function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (entry.isDirectory()) copyTree(join(from, entry.name), join(to, entry.name));
    // The extension's tests run in its own repository.
    else if (!/\.(test|spec)\.(ts|js|svelte)$/.test(entry.name)) {
      copyFileSync(join(from, entry.name), join(to, entry.name));
    }
  }
}

for (const name of TAKEN) {
  const from = join(root, name, 'client');
  // A half-cloned checkout is not "no client": nothing is removed on its word.
  if (!existsSync(from)) {
    console.error(`[sync-ext] FAIL: ${from} does not exist; nothing copied or removed.`);
    process.exit(1);
  }
  const to = join(LIB_EXT, name, 'client');
  rmSync(to, { recursive: true, force: true });
  copyTree(from, to);
  console.log(`[sync-ext] ✓  ${name}/client`);
}
