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
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, render } from '@testing-library/svelte';
import { afterEach, describe, expect, test } from 'vitest';
import { ALL_BLOCK_TYPES, BLOCK_TYPES, type Block, SECTION_TYPE } from '@zveltio/sdk/page';
import { hostContext, type PageBuilderHost } from '../host.js';
import BlockList from '../builder/BlockList.svelte';
import { LIBRARY, word } from './builder-types.js';
import { newBlock } from './ready.js';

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
      inline: { id: null, point: null },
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

describe('the words of the editor', () => {
  // Studio is the host this repository ships. A type or an operator without its
  // message would show the author the stored value.
  const words = JSON.parse(
    readFileSync(join(import.meta.dirname, '../../../studio/messages/core/en.json'), 'utf8'),
  ) as Record<string, string>;

  test.each(LIBRARY.map((b) => b.type))('names and explains the %s block', (type) => {
    expect(words[`pageBuilder.block.${type}`]).toBeTruthy();
    expect(words[`pageBuilder.blockHint.${type}`]).toBeTruthy();
  });

  test('shows the value itself when the host has no message for it', () => {
    expect(word({}, 'motion', 'spin')).toBe('spin');
    expect(word({ 'pageBuilder.motion.fade': () => 'Fades in' }, 'motion', 'fade')).toBe(
      'Fades in',
    );
  });
});

describe('block vocabulary', () => {
  test('the library offers exactly the model list', () => {
    // A section is placed from the site's own list, not made from the library.
    expect([...offered, SECTION_TYPE].sort()).toEqual([...BLOCK_TYPES].sort());
  });

  test('every type draws something on the canvas, never an empty block', () => {
    const fallback = new Map(LIBRARY.map((b) => [b.type, newBlock(b, m).content]));
    for (const type of ALL_BLOCK_TYPES) {
      if (type === 'container') continue; // drawn as its children
      const el = draw(block(type, fallback.get(type) ?? {}));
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

describe('the ADR 0077 h blocks', () => {
  const panels = [
    { title: 'One', content: '<p>First</p><script>alert(1)</script>' },
    { title: 'Two', content: '<p>Second</p>' },
    { title: '', content: '<p>untitled is dropped</p>' },
  ];

  test('tabs draw a tab list, one titled tab per item, the first panel sanitised', () => {
    const el = draw(block('tabs', { label: 'Plans', items: panels }));
    expect(el.querySelector('[role="tablist"]')?.getAttribute('aria-label')).toBe('Plans');
    expect([...el.querySelectorAll('[role="tab"]')].map((t) => t.textContent?.trim())).toEqual([
      'One',
      'Two',
    ]);
    expect(el.querySelector('[role="tabpanel"] .prose')?.innerHTML).toBe('<p>First</p>');
  });

  test('an accordion is native details, the first open only when asked', () => {
    let el = draw(block('accordion', { items: panels }));
    const details = el.querySelectorAll('details');
    expect(details.length).toBe(2);
    expect(details[0].open).toBe(false);
    expect(details[0].querySelector('summary')?.textContent).toBe('One');
    expect(details[0].querySelector('.prose')?.innerHTML).toBe('<p>First</p>');
    cleanup();
    el = draw(block('accordion', { open_first: true, items: panels }));
    expect(el.querySelector('details')?.open).toBe(true);
  });

  test('tabs or an accordion with no titled item are a placeholder', () => {
    for (const type of ['tabs', 'accordion']) {
      const el = draw(block(type, { items: [{ title: '', content: '<p>x</p>' }] }));
      expect(el.querySelector('[data-testid="block-placeholder"]'), type).not.toBeNull();
      cleanup();
    }
  });

  test('an icon box draws its icon path, title and a safe link', () => {
    const el = render(BlockList, {
      props: {
        blocks: [
          block('icon_box', { icon: 'star', title: 'Fast', text: 'Very', href: 'javascript:x' }),
        ],
        tree: [],
        selectedId: null,
        dragState: { active: false, zone: null },
        inline: { id: null, point: null },
        onChange: () => {},
        onSelect: () => {},
        icons: { star: 'M1 1L2 2' },
      },
      context: hostContext(host),
    }).container;
    expect(el.querySelector('[inert] svg path')?.getAttribute('d')).toBe('M1 1L2 2');
    expect(el.querySelector('h3')?.textContent?.trim()).toBe('Fast');
    expect(el.querySelector('h3 a')?.getAttribute('href')).toBe('#');
    expect(el.textContent).toContain('Very');
  });

  test('a counter shows its final figure as authored, decimals kept', () => {
    const el = draw(block('counter', { value: '4.5', prefix: '$', suffix: 'k', label: 'Raised' }));
    expect(el.textContent?.replace(/\s+/g, '')).toContain('$4.5k');
    expect(el.textContent).toContain('Raised');
  });

  test('a countdown to a valid moment draws four units; an unreadable one is a placeholder', () => {
    const at = new Date(Date.now() + 2 * 86_400_000).toISOString();
    let el = draw(block('countdown', { target: at, label: 'Launch' }));
    expect(el.querySelectorAll('[role="timer"] > div').length).toBe(4);
    expect(el.textContent).toContain('Launch');
    cleanup();
    el = draw(block('countdown', { target: 'next friday' }));
    expect(el.querySelector('[data-testid="block-placeholder"]')).not.toBeNull();
  });

  test('a countdown that has passed shows its text', async () => {
    const el = draw(
      block('countdown', { target: '2000-01-01T00:00:00Z', expired_text: 'Open now' }),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(el.textContent).toContain('Open now');
  });
});
