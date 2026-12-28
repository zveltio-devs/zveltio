import { expect, it } from 'vitest';
import { i18n } from './i18n.svelte.js';

it('marks the page with the language it is in', async () => {
  expect(document.documentElement.lang).toBe(i18n.locale);
  await i18n.setLocale('ro');
  expect(document.documentElement.lang).toBe('ro');
  await i18n.setLocale('no-such');
  expect(document.documentElement.lang).toBe('ro');
});
