/**
 * The theme's colours in the style panel (ADR 0077 decision 5): stored by
 * name, with the text colour the theme pairs with a surface.
 */
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Block } from '@zveltio/sdk/page';
import { hostContext, type PageBuilderHost } from '../host.js';
import Canvas from '../builder/Canvas.svelte';
import PropertiesPanel from '../builder/PropertiesPanel.svelte';
import { styleStr } from './block-style.js';
import { inkTokens, SURFACE_TOKENS, textAfter, textOn } from './theme-tokens.js';

afterEach(cleanup);

const m = new Proxy({}, { get: (_, key) => () => String(key) }) as PageBuilderHost['m'];
const context = () => hostContext({ m, backHref: '/pages' } as PageBuilderHost);

/** The Style tab of one block; `last()` is the block after the last edit. */
async function panel(start: Block, props: Record<string, unknown> = {}) {
  let block = start;
  const onPatch = vi.fn((fn: (b: Block) => Block) => {
    block = fn(block);
    void r.rerender({ block });
  });
  const r = render(PropertiesPanel, { props: { block, onPatch, ...props }, context: context() });
  const tab = [...r.container.querySelectorAll('button')].find((b) =>
    b.textContent?.includes('pageBuilder.tabStyle'),
  )!;
  await fireEvent.click(tab);
  const field = (label: string) =>
    r.container.querySelector<HTMLElement>(`[role="group"][aria-label="pageBuilder.${label}"]`)!;
  return { ...r, field, last: () => block };
}

const spacer = (style?: Block['style']): Block => ({ id: 'b', type: 'spacer', content: {}, style });

describe('the text colour follows the surface', () => {
  it('every offered surface has a paired text colour', () => {
    for (const s of SURFACE_TOKENS) expect(textOn(s), s).toMatch(/content$/);
    expect(textOn('#ffffff')).toBeUndefined();
    expect(inkTokens('primary')[0]).toBe('primary-content');
  });

  it('only text the author did not pick changes', () => {
    expect(textAfter(undefined, undefined, 'primary')).toBe('primary-content');
    expect(textAfter('primary-content', 'primary', 'neutral')).toBe('neutral-content');
    expect(textAfter('primary-content', 'primary', undefined)).toBeUndefined();
    expect(textAfter('#ff0000', 'primary', 'neutral')).toBe('#ff0000');
    expect(textAfter('accent', undefined, 'neutral')).toBe('accent');
  });
});

describe('the style panel', () => {
  it('stores a theme colour by name, with its text colour', async () => {
    const { field, last } = await panel(spacer());
    await fireEvent.click(field('background').querySelector('[data-token="primary"]')!);
    expect(last().style).toEqual({ backgroundColor: 'primary', textColor: 'primary-content' });
    expect(
      field('background').querySelector('[data-token="primary"]')!.getAttribute('aria-pressed'),
    ).toBe('true');
    // No CSS colour is offered until the author asks for one.
    expect(field('background').querySelector('input')).toBeNull();
  });

  it('writes the size being edited', async () => {
    const { field, last } = await panel(spacer({ backgroundColor: 'neutral' }), {
      device: 'tablet',
    });
    await fireEvent.click(field('background').querySelector('[data-token="accent"]')!);
    expect(last().style).toEqual({ backgroundColor: 'neutral' });
    expect(last().style_tablet).toEqual({
      backgroundColor: 'accent',
      textColor: 'accent-content',
    });
  });

  it('takes a value of the author’s own, and says when the page cannot draw it', async () => {
    const { container, field } = await panel(spacer());
    const own = [...field('textColor').querySelectorAll('button')].at(-1)!;
    expect(own.textContent).toContain('pageBuilder.ownValue');
    await fireEvent.click(own);
    const input = field('textColor').querySelector<HTMLInputElement>('input:not([type="color"])')!;
    await fireEvent.input(input, { target: { value: 'url(x)' } });
    expect(container.textContent).toContain('pageBuilder.notAColor');
    await fireEvent.input(input, { target: { value: 'rebeccapurple' } });
    expect(container.textContent).not.toContain('pageBuilder.notAColor');
  });

  it('offers the theme’s corners by name, then pixels', async () => {
    const { container, last } = await panel(spacer());
    const select = container.querySelector<HTMLSelectElement>('#sp-radius')!;
    await fireEvent.change(select, { target: { value: 'box' } });
    expect(last().style?.borderRadius).toBe('box');
    await fireEvent.change(select, { target: { value: 'own' } });
    const px = container.querySelector<HTMLInputElement>(
      'input[aria-label="pageBuilder.radiusPx"]',
    )!;
    await fireEvent.input(px, { target: { value: '12' } });
    expect(last().style?.borderRadius).toBe(12);
  });
});

describe('the canvas', () => {
  it('draws a token as the theme variable', () => {
    expect(
      styleStr({ backgroundColor: 'base-200', textColor: 'base-content', borderRadius: 'box' }),
    ).toBe(
      'background-color:var(--color-base-200);color:var(--color-base-content);border-radius:var(--radius-box)',
    );
    expect(styleStr({ backgroundColor: 'red;top:0', borderRadius: 8 })).toBe('border-radius:8px');
  });

  it('wears the site’s theme', () => {
    const { getByTestId } = render(Canvas, {
      props: {
        blocks: [],
        selectedId: null,
        device: 'base',
        onChange: () => {},
        onSelect: () => {},
        theme: { scheme: 'dark', dark: { colors: { primary: '#ff0000' } } },
      },
      context: context(),
    });
    const el = getByTestId('canvas-theme');
    expect(el.getAttribute('data-theme')).toBe('dark');
    expect(el.style.getPropertyValue('--color-primary')).toBe('#ff0000');
  });
});
