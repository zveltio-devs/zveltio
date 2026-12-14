/**
 * The canvas and the public renderer must speak one block vocabulary.
 *
 * The vocabulary and the breakpoint keys are the page model's
 * (`@zveltio/sdk/page`, ADR 0077 slice a). The editor and the public renderer
 * in the `content/pages` extension both import them, so no copy is left to hold
 * in parity (the renderer's side is held in Studio,
 * `packages/studio/src/lib/pages-renderer-model.test.ts`). What is left to
 * check is what the editor DOES with the model: a block the library offered
 * but the canvas could not preview showed authors a grey box on the one screen
 * meant to show the visitor's page.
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
    const src = readFileSync(join(__dirname, '../builder/BlockPreview.svelte'), 'utf8');
    const handled = new Set([...src.matchAll(/block\.type === '([a-z_]+)'/g)].map((m) => m[1]));
    expect(ALL_BLOCK_TYPES.filter((t) => !handled.has(t))).toEqual([]);
  });
});

describe('the canvas sanitises what an author typed', () => {
  const src = readFileSync(join(__dirname, '../builder/BlockPreview.svelte'), 'utf8');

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
