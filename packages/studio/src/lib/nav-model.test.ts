import { Puzzle, ScanSearch } from '@lucide/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import { i18n } from '#lib/i18n.svelte.js';
import { buildExtensionNavGroups, buildPaletteNavItems } from './nav-model.js';

const nav = (label: string, icon?: string) => ({
  initialized: true,
  isActive: () => true,
  meta: [
    {
      name: 'demo/shop',
      displayName: 'Shop',
      studio: { pages: [{ path: '/admin/shop', label, icon }] },
    },
  ],
});
const shown = (label: string) => buildExtensionNavGroups(nav(label))[0]!.items[0]!.label;

afterEach(() => i18n.setLocale('en'));

describe("an extension's name in the menu", () => {
  it('follows the language when the label is a message key', () => {
    i18n.setLocale('en');
    expect(shown('common.save')).toBe('Save');
    i18n.setLocale('ro');
    expect(shown('common.save')).toBe('Salvează');
    const palette = buildPaletteNavItems(
      nav('common.save'),
      (k) => k,
      (id) => id,
      '',
    );
    expect(palette.at(-1)!.label).toBe('Salvează');
  });

  it('is drawn as written otherwise, and falls back to the display name', () => {
    expect(shown('CRM')).toBe('CRM');
    expect(shown('toString')).toBe('toString');
    expect(shown('')).toBe('Shop');
  });
});

it("draws the icon the extension's first page names, in either spelling", () => {
  const icon = (name?: string) => buildExtensionNavGroups(nav('CRM', name))[0]!.items[0]!.icon;
  expect(icon('ScanSearch')).toBe(ScanSearch);
  expect(icon('scan-search')).toBe(ScanSearch);
  expect(icon('no-such-icon')).toBe(Puzzle);
  expect(icon()).toBe(Puzzle);
});
