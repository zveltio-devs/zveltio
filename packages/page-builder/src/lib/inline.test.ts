import { describe, expect, it } from 'vitest';
import type { Block } from './builder-types.js';
import {
  applyTyped,
  hasInlineText,
  inlineFields,
  markBlock,
  mountFields,
  readFields,
  readPath,
  writePath,
} from './inline.js';

const hero: Block = {
  id: 'h',
  type: 'hero',
  content: { title: 'Welcome', subtitle: '', cta_text: 'Go' },
};
const stats: Block = {
  id: 's',
  type: 'stats',
  content: { items: [{ value: '1', label: 'One' }, null, { value: '3', label: 'Three' }] },
};

describe('inline text fields', () => {
  it('lists a type’s own fields, then each item’s', () => {
    expect(inlineFields(hero).map((f) => f.path)).toEqual(['title', 'subtitle', 'cta_text']);
    expect(inlineFields(stats).map((f) => f.path)).toEqual([
      'items.0.value',
      'items.0.label',
      'items.2.value',
      'items.2.label',
    ]);
    expect(inlineFields({ id: 'r', type: 'richtext', content: {} })).toEqual([
      { path: 'content', rich: true },
    ]);
    expect(hasInlineText({ id: 'x', type: 'spacer', content: {} })).toBe(false);
  });

  it('reads and writes paths without touching the original', () => {
    expect(readPath(stats.content, 'items.2.label')).toBe('Three');
    expect(readPath(stats.content, 'items.1.label')).toBe('');
    const next = writePath(stats.content as Record<string, unknown>, 'items.2.label', 'Drei');
    expect(readPath(next, 'items.2.label')).toBe('Drei');
    expect(Array.isArray(next.items)).toBe(true);
    expect(readPath(stats.content, 'items.2.label')).toBe('Three');
  });

  it('writes into content held in a proxy, as the editor’s Svelte state is', () => {
    // structuredClone refuses a Proxy, which is what a $state block is.
    const proxied = new Proxy({ title: 'A', items: [{ label: 'x' }] }, {});
    const next = writePath(proxied, 'items.0.label', 'y');
    expect(next).toEqual({ title: 'A', items: [{ label: 'y' }] });
  });

  it('applies only what changed, and nothing when nothing did', () => {
    expect(applyTyped(hero, new Map([['title', 'Welcome']]))).toBeNull();
    const next = applyTyped(
      hero,
      new Map([
        ['title', 'Hello'],
        ['subtitle', ''],
      ]),
    );
    expect(next?.content).toEqual({ title: 'Hello', subtitle: '', cta_text: 'Go' });
    expect(hero.content?.title).toBe('Welcome');
  });

  it('marks each field with a marker of its own', () => {
    const { block, markers } = markBlock(hero, 'n1');
    expect([...markers.keys()]).toEqual(['zvinlinen1x0', 'zvinlinen1x1', 'zvinlinen1x2']);
    expect(block.content?.title).toBe('zvinlinen1x0');
    expect(hero.content?.title).toBe('Welcome');
  });

  it('turns marker text into editable fields and reads them back', () => {
    const { markers } = markBlock(hero, 'n2');
    const root = document.createElement('div');
    root.innerHTML =
      '<section><h1>zvinlinen2x0</h1><p>zvinlinen2x1</p><a href="/">zvinlinen2x2</a></section>';
    const fields = mountFields(
      root,
      markers,
      (f) => readPath(hero.content, f.path),
      (h) => h,
      'Type…',
    );
    expect(fields.map((f) => f.field.path)).toEqual(['title', 'subtitle', 'cta_text']);
    expect(root.querySelector('h1 [data-inline-field="title"]')?.textContent).toBe('Welcome');
    expect(fields[0]!.el.getAttribute('contenteditable')).toBe('plaintext-only');
    expect(fields[1]!.el.dataset.placeholder).toBe('Type…');
    fields[0]!.el.textContent = 'Hello\n';
    expect(readFields(fields, (h) => h)).toEqual(
      new Map([
        ['title', 'Hello'],
        ['subtitle', ''],
        ['cta_text', 'Go'],
      ]),
    );
  });

  it('keeps an untouched rich field as stored and cleans a typed one', () => {
    const rich: Block = { id: 'r', type: 'richtext', content: { content: '<p>Hi</p>' } };
    const { markers } = markBlock(rich, 'n3');
    const root = document.createElement('div');
    root.innerHTML = '<div class="prose">zvinlinen3x0</div>';
    // A cleaner that reformats: untouched text must not come back reformatted.
    const clean = (h: string) =>
      h.replace(/<script[^>]*>.*?<\/script>/g, '').replace(/<p>/g, '<p class="x">');
    const fields = mountFields(root, markers, (f) => readPath(rich.content, f.path), clean, '');
    expect(fields[0]!.el.getAttribute('contenteditable')).toBe('true');
    expect(readFields(fields, clean).get('content')).toBe('<p>Hi</p>');
    fields[0]!.el.innerHTML = '<p>Hi</p><script>alert(1)</script>';
    expect(readFields(fields, clean).get('content')).toBe('<p class="x">Hi</p>');
  });
});
