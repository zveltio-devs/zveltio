import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { flatten, READY_PAGES, READY_PARTS, validateBlocks } from '@zveltio/sdk/page';
import { afterEach, describe, expect, it, vi } from 'vitest';
import BlockLibrary from '../builder/BlockLibrary.svelte';
import Canvas from '../builder/Canvas.svelte';
import { hostContext, type PageBuilderHost } from '../host.js';
import type { Block } from './builder-types.js';
import { insertAll, pageBlocks, partBlocks, readyText } from './ready.js';

afterEach(cleanup);

/** A host that knows the editor's own keys and only some ready-made ones, as Studio may. */
function hostWith(known: Record<string, string>): PageBuilderHost {
  const m = new Proxy({} as PageBuilderHost['m'], {
    get: (_, key) => {
      const k = String(key);
      if (k in known) return () => known[k];
      return k.startsWith('page.ready.') ? undefined : () => k;
    },
  });
  return { m, backHref: '/pages' } as PageBuilderHost;
}

describe('readyText', () => {
  it("uses the host's text, then the SDK's English, then the key", () => {
    const text = readyText(hostWith({ 'page.ready.part.hero.label': 'Erou' }).m);
    expect(text('page.ready.part.hero.label')).toBe('Erou');
    expect(text('page.ready.part.cta.label')).toBe('Call to action');
    expect(text('page.ready.nope')).toBe('page.ready.nope');
  });
});

describe('ready-made blocks', () => {
  const { m } = hostWith({ 'page.ready.part.cta.heading': 'Gata să începi?' });

  it('every part and page instantiates to blocks the page model accepts', () => {
    for (const p of READY_PARTS) expect(validateBlocks(partBlocks(p.id, m))).toEqual([]);
    for (const p of READY_PAGES) {
      const blocks = pageBlocks(p.id, m);
      expect(blocks.length).toBeGreaterThan(0);
      expect(validateBlocks(blocks)).toEqual([]);
    }
  });

  it("writes the host's language into the blocks", () => {
    expect(partBlocks('cta', m)[0]?.content.heading).toBe('Gata să începi?');
  });

  it('dropping a part twice gives no shared id', () => {
    const tree = insertAll(
      insertAll([], null, 0, partBlocks('features', m)),
      null,
      0,
      partBlocks('features', m),
    );
    const ids = flatten(tree).map((b) => b.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('insertAll keeps the order and lands inside a container', () => {
    const box: Block = { id: 'box', type: 'container', content: { children: [] } };
    const a: Block = { id: 'a', type: 'spacer', content: {} };
    const b: Block = { id: 'b', type: 'spacer', content: {} };
    const tree = insertAll([box], 'box', 0, [a, b]);
    expect((tree[0]!.content.children as Block[]).map((c) => c.id)).toEqual(['a', 'b']);
  });

  it('an unknown part or page adds nothing', () => {
    expect(partBlocks('nope', m)).toEqual([]);
    expect(pageBlocks('nope', m)).toEqual([]);
  });
});

describe('Ready-made tab', () => {
  it('lists every part under its category and adds the clicked one', async () => {
    const onAdd = vi.fn();
    const { getByRole, getByText } = render(BlockLibrary, {
      props: { onAdd },
      context: hostContext(hostWith({})),
    });
    await fireEvent.click(getByRole('tab', { name: 'pageBuilder.readyMade' }));
    for (const p of READY_PARTS) expect(getByText(readyText(hostWith({}).m)(p.label))).toBeTruthy();
    await fireEvent.click(getByText('Call to action'));
    const added = onAdd.mock.calls[0]![0] as Block[];
    expect(added.map((b) => b.type)).toEqual(['cta']);
  });
});

describe('Start from', () => {
  it('an empty page offers the ready-made pages; a click fills it', async () => {
    const onChange = vi.fn();
    const { getAllByRole, getByText } = render(Canvas, {
      props: { blocks: [], selectedId: null, device: 'base', onChange, onSelect: () => {} },
      context: hostContext(hostWith({ 'page.ready.page.about.label': 'Despre noi' })),
    });
    expect(getAllByRole('button')).toHaveLength(READY_PAGES.length);
    await fireEvent.click(getByText('Despre noi'));
    const blocks = onChange.mock.calls[0]![0] as Block[];
    expect(blocks.length).toBe(pageBlocks('about', hostWith({}).m).length);
  });

  it('a page with blocks shows no choices', () => {
    const one: Block = { id: 'x', type: 'spacer', content: { height: 8 } };
    const { queryByText } = render(Canvas, {
      props: {
        blocks: [one],
        selectedId: null,
        device: 'base',
        onChange: () => {},
        onSelect: () => {},
      },
      context: hostContext(hostWith({})),
    });
    expect(queryByText('Home')).toBeNull();
  });
});
