import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hostContext, type PageBuilderHost } from '../host.js';
import type { Block } from '../lib/builder-types.js';
import { tick } from 'svelte';
import { LIBRARY } from '../lib/builder-types.js';
import { inlineFields } from '../lib/inline.js';
import BlockList from './BlockList.svelte';
import Canvas from './Canvas.svelte';

afterEach(cleanup);

// Every message reads as its own key; this test clicks no API.
const m = new Proxy({}, { get: (_, key) => () => String(key) }) as PageBuilderHost['m'];
const host = { m, backHref: '/pages' } as PageBuilderHost;

const inner: Block = { id: 'inner', type: 'spacer', content: { height: 8 } };
const outer: Block = { id: 'outer', type: 'container', content: { children: [inner], gap: 'md' } };

describe('BlockList', () => {
  it('Enter on a nested block selects that block, not its container', async () => {
    const onSelect = vi.fn();
    const { container } = render(BlockList, {
      props: {
        blocks: [outer],
        tree: [outer],
        selectedId: null,
        dragState: { active: false, zone: null },
        inline: { id: null, point: null },
        onChange: () => {},
        onSelect,
      },
      context: hostContext(host),
    });
    const blocks = container.querySelectorAll<HTMLElement>('[role="button"][tabindex="0"]');
    expect(blocks).toHaveLength(2);
    await fireEvent.keyDown(blocks[1], { key: 'Enter' });
    expect(onSelect.mock.calls).toEqual([['inner']]);
  });
});

describe('text typed on the canvas (ADR 0077 slice g)', () => {
  const draw = (blocks: Block[], onChange = vi.fn()) => {
    const r = render(Canvas, {
      props: {
        blocks,
        selectedId: null,
        device: 'desktop',
        icons: { star: 'M0 0h24' },
        onChange,
        onSelect: () => {},
      },
      context: hostContext(host),
    });
    const blockEl = (i: number) =>
      r.container.querySelectorAll<HTMLElement>('[role="button"][tabindex="0"]')[i]!;
    const fields = () =>
      [...r.container.querySelectorAll<HTMLElement>('[data-inline-field]')].map(
        (el) => el.dataset.inlineField,
      );
    return { ...r, blockEl, fields, onChange };
  };

  it('every text field of every block the library offers can be typed on the canvas', async () => {
    // Drawn by the kit as something other than a text of its own, so typed in the panel.
    const notOnCanvas = new Set(['image:caption']); // an image with no source draws no figure
    for (const lib of LIBRARY) {
      const block: Block = {
        id: `b-${lib.type}`,
        type: lib.type,
        content: structuredClone(lib.defaultContent),
      };
      const want = inlineFields(block)
        .map((f) => f.path)
        .filter((p) => !notOnCanvas.has(`${lib.type}:${p}`));
      const { blockEl, fields, unmount } = draw([block]);
      await fireEvent.dblClick(blockEl(0));
      await tick();
      // Tabs draw one panel at a time and an accordion keeps closed items in
      // the document, so each drawn field is a subset check on tabs.
      if (lib.type === 'tabs') expect(want).toEqual(expect.arrayContaining(fields()));
      else expect([lib.type, fields()]).toEqual([lib.type, want]);
      unmount();
    }
  });

  it('typed text joins the page in one change when the block loses focus', async () => {
    const hero: Block = {
      id: 'h',
      type: 'hero',
      content: { title: 'Welcome', subtitle: 'Sub', cta_text: 'Go', cta_url: '/' },
    };
    const { blockEl, container, onChange } = draw([hero]);
    await fireEvent.dblClick(blockEl(0));
    await tick();
    const title = container.querySelector<HTMLElement>('[data-inline-field="title"]')!;
    expect(title.textContent).toBe('Welcome');
    expect(title.closest('h1')).not.toBeNull();
    expect(document.activeElement).toBe(title);
    title.textContent = 'Hello';
    await fireEvent.focusOut(title, { relatedTarget: null });
    await tick();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0][0].content).toEqual({ ...hero.content, title: 'Hello' });
    // Back to the inert drawing.
    expect(container.querySelector('[data-inline-field]')).toBeNull();
  });

  it('Escape drops what was typed; leaving untouched text changes nothing', async () => {
    const button: Block = { id: 'b', type: 'button', content: { label: 'Click', href: '/' } };
    const { blockEl, container, onChange } = draw([button]);
    await fireEvent.dblClick(blockEl(0));
    await tick();
    const label = container.querySelector<HTMLElement>('[data-inline-field="label"]')!;
    label.textContent = 'Changed';
    await fireEvent.keyDown(label, { key: 'Escape' });
    await tick();
    expect(onChange).not.toHaveBeenCalled();
    await fireEvent.dblClick(blockEl(0));
    await tick();
    const again = container.querySelector<HTMLElement>('[data-inline-field="label"]')!;
    expect(again.textContent).toBe('Click');
    await fireEvent.keyDown(again, { key: 'Enter' });
    await tick();
    expect(onChange).not.toHaveBeenCalled();
    expect(container.querySelector('[data-inline-field]')).toBeNull();
  });

  it('a rich field is typed as HTML and cleaned before it is stored', async () => {
    const rich: Block = { id: 'r', type: 'richtext', content: { content: '<p>Hi</p>' } };
    const { blockEl, container, onChange } = draw([rich]);
    await fireEvent.dblClick(blockEl(0));
    await tick();
    const body = container.querySelector<HTMLElement>('[data-inline-field="content"]')!;
    expect(body.innerHTML).toBe('<p>Hi</p>');
    body.innerHTML = '<p>Hi <b>there</b></p><img src="x" onerror="alert(1)">';
    await fireEvent.focusOut(body, { relatedTarget: null });
    const stored = String(onChange.mock.calls[0]![0][0].content.content);
    expect(stored).toContain('<b>there</b>');
    expect(stored).not.toContain('onerror');
  });
});
