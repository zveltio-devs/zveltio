import { scrollable } from '@zveltio/ui/scrollable';
import { describe, expect, it } from 'vitest';

const box = (content: number, room: number) => {
  const el = document.createElement('div');
  Object.defineProperty(el, 'scrollWidth', { value: content });
  Object.defineProperty(el, 'clientWidth', { value: room });
  return el;
};

/** jsdom has no layout: answer the first measure by hand, as a browser does on `observe`. */
class Measures {
  constructor(private readonly measure: () => void) {}
  observe() {
    this.measure();
  }
  disconnect() {}
}

describe('scrollable', () => {
  it('is a stop for Tab only while its content is wider than it', () => {
    const real = globalThis.ResizeObserver;
    globalThis.ResizeObserver = Measures as unknown as typeof ResizeObserver;
    try {
      const wide = box(900, 300);
      const stop = scrollable(wide);
      expect(wide.tabIndex).toBe(0);
      stop();
      const fits = box(300, 300);
      fits.tabIndex = 0;
      scrollable(fits)();
      expect(fits.hasAttribute('tabindex')).toBe(false);
    } finally {
      globalThis.ResizeObserver = real;
    }
  });
});
