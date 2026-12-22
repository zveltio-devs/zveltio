/**
 * `@zveltio/sdk/page` (ADR 0077 slice a): the block vocabulary, the breakpoint
 * keys and `validateBlocks`. The tree operations are in `page-tree.test.ts`.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ALL_BLOCK_TYPES,
  BLOCK_RADII,
  BLOCK_TYPES,
  BREAKPOINTS,
  CONTAINER_TYPE,
  LEGACY_BLOCK_TYPES,
  safeFrameSrc,
  safeHref,
  spanKey,
  styleKey,
  TEMPLATE_TYPE,
  validateBlocks,
} from '../page/index.js';
import { THEME_RADII } from '../theme/index.js';

describe('vocabulary', () => {
  it('every offered type is drawn, legacy types are drawn but not offered', () => {
    expect(ALL_BLOCK_TYPES).toEqual([...BLOCK_TYPES, ...LEGACY_BLOCK_TYPES]);
    for (const t of LEGACY_BLOCK_TYPES) expect(BLOCK_TYPES as readonly string[]).not.toContain(t);
    expect(BLOCK_TYPES as readonly string[]).toContain(CONTAINER_TYPE);
    expect(BLOCK_TYPES as readonly string[]).toContain(TEMPLATE_TYPE);
  });

  it('the stored keys per size are the ones pages already carry', () => {
    expect(BREAKPOINTS.map(styleKey)).toEqual(['style', 'style_tablet', 'style_desktop']);
    // `col_span` is the tablet key: renaming it would resize every stored page.
    expect(BREAKPOINTS.map(spanKey)).toEqual(['col_span_mobile', 'col_span', 'col_span_desktop']);
  });
});

describe('validateBlocks', () => {
  it('takes a corner by the theme’s name, in step with the theme module', () => {
    expect([...BLOCK_RADII]).toEqual([...THEME_RADII]);
    const styled = (borderRadius: unknown) =>
      validateBlocks([{ type: 'hero', style: { borderRadius } }], '/blocks');
    for (const v of [...BLOCK_RADII, 8, '8', '', null]) expect(styled(v)).toEqual([]);
    expect(styled('card')).toMatchObject([
      { pointer: '/blocks/0/style/borderRadius', code: 'invalid_style' },
    ]);
  });

  it('accepts a sound page, including what older pages stored', () => {
    const blocks = [
      {
        id: 'a',
        type: 'hero',
        content: { title: 'Hi' },
        col_span: 12,
        style: { paddingTop: 8, textAlign: 'center' },
      },
      {
        id: 'b',
        type: 'container',
        content: { children: [{ id: 'c', type: 'richtext', content: { html: '<p>x</p>' } }] },
        col_span_mobile: '6',
        style_tablet: { marginTop: '12', backgroundColor: '#fff', textColor: '' },
      },
      {
        id: 'd',
        type: 'collection_list',
        content: { view_type: 'template', item_template: { id: 'e', type: 'image', content: {} } },
      },
      { type: 'columns', content: { items: ['<p>1</p>', '<p>2</p>'] } },
      {
        id: 'f',
        type: 'spacer',
        content: null,
        col_span_desktop: null,
        style: null,
        extra: { kept: true },
      },
    ];
    expect(validateBlocks(blocks)).toEqual([]);
    expect(validateBlocks([])).toEqual([]);
  });

  it('names each problem with a pointer under the base', () => {
    const issues = validateBlocks(
      [
        { id: 'a', type: 'marquee', content: {} },
        'text',
        { id: 7, type: 'hero', content: [] },
        { id: 'b', type: 'hero', content: { children: [] } },
        { id: 'c', type: 'container', content: { children: [{ id: 'd', type: 'nope' }] } },
        { id: 'e', type: 'hero', col_span: 13, col_span_desktop: 2.5, style: 'red' },
        {
          id: 'f',
          type: 'hero',
          style_desktop: { paddingTop: 'wide', textColor: 3, textAlign: 'middle' },
        },
        { id: 'g', type: 'image', content: { item_template: { type: 'hero' } } },
        { id: 'h', type: 'collection_list', content: { item_template: { type: 'x' } } },
        { id: 'i', type: 'container', content: { children: 'nope' } },
      ],
      '/blocks',
    );
    expect(issues.map((i) => [i.pointer, i.code])).toEqual([
      ['/blocks/0/type', 'unknown_type'],
      ['/blocks/1', 'not_a_block'],
      ['/blocks/2/id', 'invalid_id'],
      ['/blocks/2/content', 'invalid_content'],
      ['/blocks/3/content/children', 'misplaced_children'],
      ['/blocks/4/content/children/0/type', 'unknown_type'],
      ['/blocks/5/style', 'invalid_style'],
      ['/blocks/5/col_span', 'invalid_span'],
      ['/blocks/5/col_span_desktop', 'invalid_span'],
      ['/blocks/6/style_desktop/paddingTop', 'invalid_style'],
      ['/blocks/6/style_desktop/textColor', 'invalid_style'],
      ['/blocks/6/style_desktop/textAlign', 'invalid_style'],
      ['/blocks/7/content/item_template', 'misplaced_children'],
      ['/blocks/8/content/item_template/type', 'unknown_type'],
      ['/blocks/9/content/children', 'not_a_list'],
    ]);
    for (const i of issues) expect(i.detail.length).toBeGreaterThan(0);
  });

  it('refuses a body that is not a list, ignores style keys it does not know', () => {
    expect(validateBlocks({ blocks: [] })).toEqual([
      { pointer: '', detail: 'Blocks are a list.', code: 'not_a_list' },
    ]);
    const [issue] = validateBlocks([{ type: 'hero', style: { 'a/b~': 1, textAlign: 1 } }]);
    expect(issue.pointer).toBe('/0/style/textAlign');
  });
});

it('the module imports nothing (zero-dependency subpath)', () => {
  // Run from `src/` or from the built `dist/` copy of this test.
  const ext = import.meta.path.endsWith('.js') ? 'js' : 'ts';
  const text = readFileSync(join(import.meta.dir, '..', 'page', `index.${ext}`), 'utf8');
  // `from` followed by a module string: English text such as "a quote from a
  // customer" in the ready-made messages is not an import.
  expect(text).not.toMatch(/^\s*(import|export)\s[^;]*\sfrom\s+['"]/m);
});

describe('links a block carries', () => {
  it('keeps relative, anchor, query, http(s), mailto and tel links', () => {
    for (const ok of [
      '/about',
      '#top',
      '?q=1',
      './a',
      '../b',
      'https://x.test',
      'HTTP://x',
      'mailto:a@b.c',
      'tel:+40',
    ])
      expect(safeHref(ok)).toBe(ok);
    expect(safeHref('  /trim  ')).toBe('/trim');
  });

  it('turns script, data, protocol-relative and empty links into #', () => {
    for (const bad of [
      'javascript:alert(1)',
      ' JaVaScRiPt:x',
      'data:text/html,x',
      '//evil.test',
      '/\\evil',
      '',
      null,
      42,
    ])
      expect(safeHref(bad)).toBe('#');
  });

  it('frames only http(s) sources', () => {
    expect(safeFrameSrc(' https://v.test/e ')).toBe('https://v.test/e');
    expect(safeFrameSrc('http://v.test')).toBe('http://v.test');
    expect(safeFrameSrc('javascript:x')).toBeNull();
    expect(safeFrameSrc('//v.test')).toBeNull();
    expect(safeFrameSrc(undefined)).toBeNull();
  });
});
