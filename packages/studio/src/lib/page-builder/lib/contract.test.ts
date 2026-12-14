/**
 * The canvas and the public renderer must speak one block vocabulary.
 *
 * The vocabulary and the breakpoint keys are the page model's
 * (`@zveltio/sdk/page`, ADR 0077 slice a). The editor and the public renderer
 * in the `content/pages` extension (pages 2.5.0, carried here under
 * `#lib/ext/content/pages/client`) both import them, so no copy is left to hold
 * in parity. What is left to check is what each side DOES with the model: a
 * block the library offered but the canvas could not preview showed authors a
 * grey box on the one screen meant to show the visitor's page.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { ALL_BLOCK_TYPES, BLOCK_TYPES } from '@zveltio/sdk/page';
import { LIBRARY } from './builder-types.js';

const offered = new Set<string>(LIBRARY.map((b) => b.type));

describe('block vocabulary', () => {
  test('the library offers exactly the model list', () => {
    expect([...offered].sort()).toEqual([...BLOCK_TYPES].sort());
  });

  test('the canvas previews every type the public renderer draws', () => {
    const src = readFileSync(join(__dirname, '../components/builder/BlockPreview.svelte'), 'utf8');
    const handled = new Set([...src.matchAll(/block\.type === '([a-z_]+)'/g)].map((m) => m[1]));
    expect(ALL_BLOCK_TYPES.filter((t) => !handled.has(t))).toEqual([]);
  });

  test('the public renderer takes the model and keeps no copy of it', () => {
    const dir = join(__dirname, '../../ext/content/pages/client');
    const responsive = readFileSync(join(dir, 'responsive.ts'), 'utf8');
    const entry = readFileSync(join(dir, 'index.ts'), 'utf8');
    expect(responsive).toMatch(/from '@zveltio\/sdk\/page'/);
    expect(entry).toMatch(/ALL_BLOCK_TYPES[^;]*from '@zveltio\/sdk\/page'/);
    expect(`${responsive}\n${entry}`).not.toMatch(
      /(?:const|function) (?:BLOCK_TYPES|BREAKPOINTS|styleKey|spanKey)\b/,
    );
  });
});

describe('the canvas sanitises what an author typed', () => {
  const src = readFileSync(join(__dirname, '../components/builder/BlockPreview.svelte'), 'utf8');

  // A video block once framed its URL here, and a `javascript:` one ran in
  // Studio's origin. The canvas now frames nothing (ADR 0042): a player belongs
  // on the published page.
  test('the canvas draws no frame', () => {
    expect(src).not.toMatch(/<iframe/i);
  });

  test('no style attribute interpolates a raw block value', () => {
    const raw = [...src.matchAll(/style="[^"]*\{(p\.[a-z_]+)[^}]*\}/g)].map((m) => m[1]);
    expect(raw).toEqual([]);
  });
});
