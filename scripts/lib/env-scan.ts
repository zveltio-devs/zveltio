/**
 * The one scan of "which environment variables does the engine read".
 *
 * Shared by `check-env-documented` (is each name findable?) and
 * `gen-env-reference` (what is each name, and what does it default to?).
 *
 * Non-test `packages/engine/src` only. Three read shapes are seen:
 *   - `process.env.NAME` / `process.env['NAME']`
 *   - `env.NAME` / `env['NAME']` on a parameter or alias that holds the env
 *     (startup guards, web-push, storage config take `env` so tests can inject)
 *   - `modeOn('NAME')` / `modeValue('NAME')` (the operational-mode register)
 *   - a helper that takes the name: `intFromEnv`, `retentionDaysFromEnv`,
 *     `timeoutSetting`, `flag`, `loadEnvKeys` (the default is its next argument)
 *   - the keyring's `{ single: 'NAME', list: 'NAME' }` table
 * A name built at run time (`${name}_FILE` in secret-files.ts) is not seen;
 * `SECRET_FILE_VARS` is the list for those.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { stripComments } from './strip-comments.ts';

const ROOT = join(import.meta.dir, '../..');
export const ENGINE_SRC = join(ROOT, 'packages/engine/src');

export interface EnvRead {
  /** Repo-relative files that read the name. */
  files: Set<string>;
  /** Literal defaults the code gives, de-duplicated, in order found. */
  defaults: string[];
}

function walk(dir: string, out: string[]): void {
  // Sorted: readdir order is the filesystem's (ext4 hashes names with a
  // per-filesystem seed), and `defaults` keeps the order found, so a name read
  // with two literals (PATH) came out in either order on different CI runners.
  for (const e of readdirSync(dir).sort()) {
    if (e === 'node_modules' || e === 'dist' || e === 'studio-dist') continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) {
      // Tests set env vars to exercise branches; that is not configuration.
      if (e === 'tests' || e === 'testing') continue;
      walk(p, out);
    } else if (p.endsWith('.ts') && !p.endsWith('.d.ts') && !p.includes('.test.')) {
      out.push(p);
    }
  }
}

const NAME = '[A-Z_][A-Z0-9_]*';
const READ = new RegExp(
  [
    `process\\.env(?:\\.(${NAME})|\\[\\s*['"](${NAME})['"]\\s*\\])`,
    `(?<![\\w.])env(?:\\.(${NAME})|\\[\\s*['"](${NAME})['"]\\s*\\])`,
    `mode(?:On|Value)\\(\\s*'(${NAME})'`,
    // Helpers that take the name: `intFromEnv('X', 1)`, `timeoutSetting('X', '5s')`, ...
    `(?:intFromEnv|retentionDaysFromEnv|timeoutSetting|flag|loadEnvKeys)\\(\\s*(?:variable = )?'(${NAME})'(?:\\s*,\\s*('[^']*'|[\\d_.]+))?`,
    // The keyring's name table: `{ single: 'FIELD_ENCRYPTION_KEY', list: '..._KEYS' }`.
    `(?:single|list): '(${NAME})'`,
  ].join('|'),
  'g',
);
// What follows a read: `?? 'x'`, `|| "x"`, `?? 3000`, `|| true`.
const DEFAULT =
  /^(?:\?\.\w+\([^)]*\))?\s*(?:\?\?|\|\|)\s*(?:'([^'\n]*)'|"([^"\n]*)"|(-?\d[\d_.]*|true|false)\b)/;

export function scanEnvReads(): Map<string, EnvRead> {
  const files: string[] = [];
  walk(ENGINE_SRC, files);
  const found = new Map<string, EnvRead>();
  for (const f of files) {
    const code = stripComments(readFileSync(f, 'utf8'));
    for (const m of code.matchAll(READ)) {
      const name = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? m[8]) as string;
      const r = found.get(name) ?? { files: new Set<string>(), defaults: [] };
      r.files.add(relative(ROOT, f));
      const d = DEFAULT.exec(code.slice(m.index + m[0].length, m.index + m[0].length + 80));
      const helper = m[7]?.replace(/^'|'$/g, '');
      const lit = helper ?? (d ? (d[1] ?? d[2] ?? d[3]) : undefined);
      // An empty literal is "unset", not a default.
      if (lit && !r.defaults.includes(lit)) r.defaults.push(lit);
      found.set(name, r);
    }
  }
  return found;
}

/**
 * Variables the engine no longer reads but warns about when still set
 * (`REMOVED_VARIABLES` in startup-guards.ts), with the reason it gives.
 */
export function scanRemovedVariables(): Map<string, string> {
  const src = readFileSync(join(ENGINE_SRC, 'lib/startup-guards.ts'), 'utf8');
  const block = /const REMOVED_VARIABLES[^{]*\{([\s\S]*?)\n\};/.exec(src)?.[1] ?? '';
  const out = new Map<string, string>();
  for (const m of block.matchAll(/^\s+([A-Z_][A-Z0-9_]*):\s*\n?\s*(['"])([\s\S]*?)\2,/gm))
    out.set(m[1]!, m[3]!);
  return out;
}
