/**
 * Ready-made page parts and pages (ADR 0077 slice b): data only, every text an
 * i18n key with English text, and every instantiated tree a sound page.
 */
import { describe, expect, it } from 'bun:test';
import {
  BLOCK_TYPES,
  flatten,
  instantiate,
  instantiatePage,
  READY_PAGE_MESSAGES,
  READY_PAGES,
  READY_PART_CATEGORIES,
  READY_PARTS,
  type ReadyBlock,
  type ReadyValue,
  readyPart,
  validateBlocks,
} from '../page/index.js';

function keysIn(value: ReadyValue | ReadyBlock, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const v of value) keysIn(v, out);
  else if (typeof value === 'object' && value !== null) {
    if (typeof (value as { $t?: unknown }).$t === 'string') out.push((value as { $t: string }).$t);
    else for (const v of Object.values(value)) keysIn(v as ReadyValue, out);
  }
  return out;
}

function stringsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) stringsIn(v, out);
  else if (typeof value === 'object' && value !== null)
    for (const v of Object.values(value)) stringsIn(v, out);
  return out;
}

const counter = () => {
  let n = 0;
  return () => `b${++n}`;
};

describe('ready-made data', () => {
  it('ids are unique, categories closed, pages name existing parts', () => {
    const partIds = READY_PARTS.map((p) => p.id);
    expect(new Set(partIds).size).toBe(partIds.length);
    for (const p of READY_PARTS) expect(READY_PART_CATEGORIES).toContain(p.category);
    for (const c of READY_PART_CATEGORIES) {
      expect(READY_PARTS.some((p) => p.category === c)).toBe(true);
      expect(READY_PAGE_MESSAGES[`page.ready.category.${c}`]).toBeString();
    }
    const pageIds = READY_PAGES.map((p) => p.id);
    expect(pageIds).toEqual(['home', 'about', 'services', 'contact', 'landing']);
    for (const page of READY_PAGES) {
      expect(page.parts.length).toBeGreaterThan(0);
      for (const id of page.parts) expect(readyPart(id)).toBeDefined();
    }
  });

  it('every key has English text and every English text is used', () => {
    const used = new Set<string>(READY_PART_CATEGORIES.map((c) => `page.ready.category.${c}`));
    for (const p of READY_PARTS) {
      used.add(p.label);
      used.add(p.description);
      for (const k of keysIn(p.blocks as unknown as ReadyValue)) used.add(k);
    }
    for (const p of READY_PAGES) {
      used.add(p.label);
      used.add(p.description);
    }
    for (const k of used) expect(READY_PAGE_MESSAGES[k], k).toBeString();
    expect(Object.keys(READY_PAGE_MESSAGES).filter((k) => !used.has(k))).toEqual([]);
  });

  it('offers only types the editor offers and sets no colour (the theme decides)', () => {
    for (const p of READY_PARTS) {
      for (const b of flatten(instantiate(p.blocks))) {
        expect(BLOCK_TYPES as readonly string[]).toContain(b.type);
        expect(Object.keys(b.content)).not.toContainAnyValues(['bg_color', 'text_color', 'color']);
        expect(b.style).toBeUndefined();
      }
    }
  });
});

describe('instantiate', () => {
  it('every part and page is a sound page', () => {
    for (const p of READY_PARTS)
      expect(validateBlocks(instantiate(p.blocks), '/blocks')).toEqual([]);
    for (const p of READY_PAGES) {
      const blocks = instantiatePage(p.id);
      expect(blocks.length).toBeGreaterThan(0);
      expect(validateBlocks(blocks, '/blocks')).toEqual([]);
    }
  });

  it('gives every block a fresh id, also when one part is dropped twice', () => {
    const newId = counter();
    const hero = readyPart('features')!.blocks;
    const all = flatten([...instantiate(hero, { newId }), ...instantiate(hero, { newId })]);
    const ids = all.map((b) => b.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids[0]).toBe('b1');
  });

  it('leaves no key behind: English by default, the translation when given', () => {
    for (const p of READY_PAGES) {
      for (const s of stringsIn(instantiatePage(p.id))) expect(s).not.toMatch(/page\.ready\./);
    }
    const [hero] = instantiate(readyPart('hero')!.blocks);
    expect(hero!.content.title).toBe(READY_PAGE_MESSAGES['page.ready.part.hero.title']);

    const ro = (key: string) => (key === 'page.ready.part.hero.title' ? 'Bun venit' : undefined);
    const [translated] = instantiate(readyPart('hero')!.blocks, { translate: ro });
    expect(translated!.content.title).toBe('Bun venit');
    // No translation for this one: English.
    expect(translated!.content.cta_text).toBe('Get started');
  });

  it('a rich text body is tagged, escaped HTML built from plain translations', () => {
    const [text] = instantiate(readyPart('text')!.blocks, {
      translate: (k) => (k === 'page.ready.part.text.title' ? 'Tom & <Jerry>' : undefined),
    });
    expect(text!.content.content).toBe(
      `<h2>Tom &amp; &lt;Jerry&gt;</h2><p>${READY_PAGE_MESSAGES['page.ready.part.text.body']}</p>`,
    );
  });

  it('the FAQ part is an accordion: plain titles, escaped HTML answers', () => {
    const [heading, faq] = instantiate(readyPart('faq')!.blocks, {
      translate: (k) =>
        k === 'page.ready.part.faq.item1.question'
          ? 'Tom & Jerry?'
          : k === 'page.ready.part.faq.item1.answer'
            ? 'Yes & <no>'
            : undefined,
    });
    expect(heading!.content.content).toBe('<h2>Frequently asked questions</h2>');
    expect(faq!.type).toBe('accordion');
    expect(faq!.content.open_first).toBe(true);
    const items = faq!.content.items as Array<{ title: string; content: string }>;
    expect(items).toHaveLength(3);
    // The title is drawn as text, so it stays as written; the answer is HTML.
    expect(items[0]).toEqual({ title: 'Tom & Jerry?', content: '<p>Yes &amp; &lt;no&gt;</p>' });
    expect(items[1]!.title).toBe(READY_PAGE_MESSAGES['page.ready.part.faq.item2.question']);
  });

  it('keeps widths and nests children; the data is not shared with the result', () => {
    const [box] = instantiate(readyPart('hero_split')!.blocks);
    const cols = box!.content.children!;
    expect(cols.map((c) => [c.col_span_mobile, c.col_span])).toEqual([
      [12, 6],
      [12, 6],
    ]);
    cols[0]!.content.children!.push({ id: 'x', type: 'spacer', content: {} });
    const [again] = instantiate(readyPart('hero_split')!.blocks);
    expect(again!.content.children![0]!.content.children).toHaveLength(2);
  });

  it('an unknown page is empty, an unknown key is kept as text', () => {
    expect(instantiatePage('nope')).toEqual([]);
    const [b] = instantiate([{ type: 'richtext', content: { content: { $t: 'x.y' } } }]);
    expect(b!.content.content).toBe('x.y');
  });
});
