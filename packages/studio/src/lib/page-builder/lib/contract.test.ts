/**
 * The canvas and the public renderer must speak one block vocabulary.
 *
 * The vocabulary and the breakpoint keys are the page model's
 * (`@zveltio/sdk/page`, ADR 0077 slice a); the editor imports them. The public
 * renderer in the `content/pages` extension (carried here under
 * `#lib/ext/content/pages/client`) still keeps its own copy until the
 * extension imports the model too, so these checks hold that copy to the
 * model. A block the library offered but the canvas could not preview showed
 * authors a grey box on the one screen meant to show the visitor's page.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { ALL_BLOCK_TYPES, BLOCK_TYPES, BREAKPOINTS, spanKey, styleKey } from '@zveltio/sdk/page';
import {
  ALL_BLOCK_TYPES as RENDERER_ALL_BLOCK_TYPES,
  BLOCK_TYPES as RENDERER_BLOCK_TYPES,
} from '#lib/ext/content/pages/client/block-types.js';
import {
  BREAKPOINTS as RENDERER_BREAKPOINTS,
  spanKey as rendererSpanKey,
  styleKey as rendererStyleKey,
} from '#lib/ext/content/pages/client/responsive.js';
import { LIBRARY } from './builder-types.js';

const offered = new Set<string>(LIBRARY.map((b) => b.type));

describe('block vocabulary', () => {
  test('the library offers exactly the model list', () => {
    expect([...offered].sort()).toEqual([...BLOCK_TYPES].sort());
  });

  test("the public renderer's copy is the model list", () => {
    expect([...RENDERER_BLOCK_TYPES]).toEqual([...BLOCK_TYPES]);
    expect([...RENDERER_ALL_BLOCK_TYPES]).toEqual([...ALL_BLOCK_TYPES]);
  });

  test('the canvas previews every type the public renderer draws', () => {
    const src = readFileSync(join(__dirname, '../components/builder/BlockPreview.svelte'), 'utf8');
    const handled = new Set([...src.matchAll(/block\.type === '([a-z_]+)'/g)].map((m) => m[1]));
    expect(ALL_BLOCK_TYPES.filter((t) => !handled.has(t))).toEqual([]);
  });
});

describe('breakpoint key parity', () => {
  test('the renderer knows the same sizes, in the same order', () => {
    expect([...RENDERER_BREAKPOINTS]).toEqual([...BREAKPOINTS]);
  });

  test('the style and width keys agree for every size', () => {
    for (const bp of BREAKPOINTS) {
      expect(rendererStyleKey(bp)).toBe(styleKey(bp));
      expect(rendererSpanKey(bp)).toBe(spanKey(bp));
    }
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
