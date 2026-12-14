/**
 * The `content/pages` public renderer (carried here under
 * `#lib/ext/content/pages/client`) takes the page model from
 * `@zveltio/sdk/page` (ADR 0077 slice a) and keeps no copy of it. The editor's
 * side of the same check lives with the editor, in `@zveltio/page-builder`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

describe('block vocabulary', () => {
  test('the public renderer takes the model and keeps no copy of it', () => {
    const dir = join(__dirname, 'ext/content/pages/client');
    const responsive = readFileSync(join(dir, 'responsive.ts'), 'utf8');
    const entry = readFileSync(join(dir, 'index.ts'), 'utf8');
    expect(responsive).toMatch(/from '@zveltio\/sdk\/page'/);
    expect(entry).toMatch(/ALL_BLOCK_TYPES[^;]*from '@zveltio\/sdk\/page'/);
    expect(`${responsive}\n${entry}`).not.toMatch(
      /(?:const|function) (?:BLOCK_TYPES|BREAKPOINTS|styleKey|spanKey)\b/,
    );
  });
});
