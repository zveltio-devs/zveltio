/**
 * Vitest setup — adds @testing-library/jest-dom matchers
 * (`toBeInTheDocument`, etc.) onto `expect` before every test file.
 */

import '@testing-library/jest-dom/vitest';

// jsdom lays nothing out and has no ResizeObserver; the kit's scrolling boxes watch their size with one.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

// The words, as the hooks await them before the first screen.
const { i18n } = await import('#lib/i18n.svelte.js');
await i18n.ready;
