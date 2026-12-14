/**
 * The canvas and the public renderer must speak one block vocabulary.
 *
 * The vocabulary and the breakpoint keys are the page model's
 * (`@zveltio/sdk/page`, ADR 0077 slice a). The editor and the public renderer
 * in the `content/pages` extension both import them, so no copy is left to hold
 * in parity (the renderer's side is held in Studio,
 * `packages/studio/src/lib/pages-renderer-model.test.ts`). The canvas draws a
 * block with `@zveltio/ui`'s `PageBlock` (ADR 0077 slice d), so what is left to
 * check is what the editor DOES with the model: a block the library offered
 * but the canvas could not draw showed authors a grey box on the one screen
 * meant to show the visitor's page.
 */
import { cleanup, render } from '@testing-library/svelte';
import { afterEach, describe, expect, test } from 'vitest';
import { ALL_BLOCK_TYPES, BLOCK_TYPES, type Block } from '@zveltio/sdk/page';
import { hostContext, type PageBuilderHost } from '../host.js';
import BlockList from '../builder/BlockList.svelte';
import { LIBRARY } from './builder-types.js';

afterEach(cleanup);

const offered = new Set<string>(LIBRARY.map((b) => b.type));
const m = new Proxy({}, { get: (_, key) => () => String(key) }) as PageBuilderHost['m'];
const host = { m, backHref: '/pages' } as PageBuilderHost;

function draw(...blocks: Block[]): HTMLElement {
  return render(BlockList, {
    props: {
      blocks,
      tree: blocks,
      selectedId: null,
      dragState: { active: false, zone: null },
      onChange: () => {},
      onSelect: () => {},
    },
    context: hostContext(host),
  }).container;
}

const block = (type: string, content: Record<string, unknown>): Block => ({
  id: `b-${type}`,
  type,
  content,
});

describe('block vocabulary', () => {
  test('the library offers exactly the model list', () => {
    expect([...offered].sort()).toEqual([...BLOCK_TYPES].sort());
  });

  test('every type draws something on the canvas, never an empty block', () => {
    const fallback = new Map(LIBRARY.map((b) => [b.type, b.defaultContent]));
    for (const type of ALL_BLOCK_TYPES) {
      if (type === 'container') continue; // drawn as its children
      const el = draw(block(type, structuredClone(fallback.get(type) ?? {})));
      const drawn = el.querySelector('[inert]');
      expect(drawn?.childElementCount, type).toBeGreaterThan(0);
      cleanup();
    }
  });
});

describe('the canvas draws the kit blocks the published page mounts', () => {
  test('a hero is the kit hero, its button a real button that cannot navigate', () => {
    const el = draw(block('hero', { title: 'Hello', cta_text: 'Go', cta_url: '/go' }));
    expect(el.querySelector('h1')?.textContent).toBe('Hello');
    const a = el.querySelector('a');
    expect(a?.getAttribute('href')).toBe('/go');
    expect(a?.className).toContain('btn-primary');
    expect(a?.closest('[inert]')?.className).toContain('pointer-events-none');
  });

  test("a stored variant keeps the renderer's meaning", () => {
    const el = draw(block('button', { label: 'B', href: '/b', variant: 'dark' }));
    expect(el.querySelector('a')?.className).toContain('btn-neutral');
  });

  test('legacy `text` draws its HTML, sanitised', () => {
    const el = draw(block('text', { html: '<p>Hi</p><script>alert(1)</script>' }));
    expect(el.querySelector('.prose')?.innerHTML).toBe('<p>Hi</p>');
  });

  test('a link in rich text cannot carry script', () => {
    const el = draw(block('richtext', { content: '<a href="javascript:alert(1)">x</a>' }));
    expect(el.querySelector('.prose a')?.getAttribute('href') ?? '').not.toMatch(/javascript/i);
  });
});

describe('the canvas sanitises what an author typed', () => {
  // A video block once framed its URL here, and a `javascript:` one ran in
  // Studio's origin. The canvas frames nothing (ADR 0042): a player belongs on
  // the published page.
  test('a video draws no frame, only its address', () => {
    const el = draw(block('video', { url: 'https://video.test/v' }));
    expect(el.querySelector('iframe')).toBeNull();
    expect(el.querySelector('[data-testid="video-url"]')?.textContent).toBe('https://video.test/v');
  });

  test('a style value that is not a colour or a number does not reach the style', () => {
    const el = draw({
      ...block('spacer', { height: 8 }),
      style: { backgroundColor: 'red;background-image:url(x)', paddingTop: '1;x:y' as never },
    });
    const style = el.querySelector('[inert]')?.getAttribute('style') ?? '';
    expect(style).not.toMatch(/url\(|x:y/);
  });
});
