import { Puzzle, ScanSearch } from '@lucide/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import { i18n } from '#lib/i18n.svelte.js';
import {
  buildExtensionNavGroups,
  buildNavModel,
  buildPaletteNavItems,
  instanceScreen,
} from './nav-model.js';

const nav = (label: string, icon?: string) => ({
  initialized: true,
  isActive: () => true,
  mayRead: () => true,
  mayRun: () => true,
  meta: [
    {
      name: 'demo/shop',
      displayName: 'Shop',
      studio: {
        pages: [
          {
            path: '/admin/shop',
            label,
            icon,
            schema: { spec: 'zveltio.view/2', type: 'list', collection: 'orders' },
          },
        ],
      },
    },
  ],
});
const shown = (label: string) => buildExtensionNavGroups(nav(label))[0]!.items[0]!.label;

afterEach(() => i18n.setLocale('en'));

describe("an extension's name in the menu", () => {
  it('follows the language when the label is a message key', async () => {
    await i18n.setLocale('en');
    expect(shown('common.save')).toBe('Save');
    await i18n.setLocale('ro');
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

it('offers the first screen the person can use, and no entry when there is none', () => {
  const view = (collection: string) => ({
    spec: 'zveltio.view/2',
    id: 'v',
    type: 'list',
    collection,
  });
  const pages = [
    { path: '/admin/shop', label: 'Orders', schema: view('orders') },
    { path: '/admin/shop/:id', label: 'One', schema: view('items') },
    { path: '/admin/shop/items', label: 'Items', schema: view('items') },
    { path: '/admin/shop/old', label: 'No view' },
  ];
  const items = (...read: string[]) =>
    buildExtensionNavGroups({
      ...nav(''),
      meta: [{ name: 'demo/shop', studio: { pages } }],
      mayRead: (c: string) => read.includes(c),
    }).flatMap((g) => g.items.map((i) => i.label));
  expect(items('orders', 'items')).toEqual(['Orders']);
  expect(items('items')).toEqual(['Items']);
  expect(items()).toEqual([]);
});

it("draws the icon the extension's first page names, in either spelling", () => {
  const icon = (name?: string) => buildExtensionNavGroups(nav('CRM', name))[0]!.items[0]!.icon;
  expect(icon('ScanSearch')).toBe(ScanSearch);
  expect(icon('scan-search')).toBe(ScanSearch);
  expect(icon('no-such-icon')).toBe(Puzzle);
  expect(icon()).toBe(Puzzle);
});

describe("a unit administrator's menu", () => {
  const keys = (instance: boolean) =>
    buildNavModel(nav('CRM'), true, instance).flatMap((g) => g.items.map((i) => i.labelKey));

  it('leaves out what the engine keeps for the installation', () => {
    expect(keys(true)).toContain('nav.users');
    const unit = keys(false);
    for (const k of ['nav.users', 'nav.permissions', 'nav.marketplace', 'nav.backup']) {
      expect(unit).not.toContain(k);
    }
    for (const k of ['nav.dashboard', 'nav.collections', 'nav.apiKeys', 'nav.settings']) {
      expect(unit).toContain(k);
    }
  });

  it('knows such a screen by its address, and what is under it', () => {
    expect(instanceScreen('/admin/users/')?.labelKey).toBe('nav.users');
    expect(instanceScreen('/admin/users/42')?.labelKey).toBe('nav.users');
    expect(instanceScreen('/admin/settings')).toBeUndefined();
    expect(instanceScreen('/admin/')).toBeUndefined();
  });
});
