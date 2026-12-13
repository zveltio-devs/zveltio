/**
 * `@zveltio/sdk/theme` (ADR 0076 slice a): value checks, WCAG contrast, the
 * contrast rule both palettes are held to, and the palette one colour makes.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkTheme,
  contrastRatio,
  isThemeColor,
  isThemeLength,
  paletteFromColor,
  readyThemes,
  THEME_COLORS,
} from '../theme/index.js';

describe('theme value checks', () => {
  it('accepts colours and lengths, refuses what could leave the declaration', () => {
    for (const c of [
      '#fff',
      '#ffff',
      '#0369a1',
      '#0369a1cc',
      'oklch(62.8% 0.2577 29.23)',
      'oklch(0.5 0.1 200)',
    ])
      expect(isThemeColor(c)).toBe(true);
    for (const c of [
      'red',
      'red;background:url(x)',
      'rgb(0,0,0)',
      'var(--x)',
      '#12345',
      'oklch(50% 0.1 20);x:y',
      7,
    ])
      expect(isThemeColor(c)).toBe(false);
    for (const l of ['0', '1rem', '0.25rem', '12px']) expect(isThemeLength(l)).toBe(true);
    for (const l of ['1em', '100px', '-1px', '1rem;x:y']) expect(isThemeLength(l)).toBe(false);
  });
});

describe('contrastRatio', () => {
  it('matches the WCAG 2 values', () => {
    expect(contrastRatio('#000', '#fff')).toBe(21);
    expect(contrastRatio('#fff', '#fff')).toBe(1);
    expect(contrastRatio('#777777', '#ffffff')).toBeCloseTo(4.48, 2);
    // Same red written two ways.
    expect(contrastRatio('oklch(62.8% 0.2577 29.23)', '#ff0000')).toBeCloseTo(1, 2);
    expect(contrastRatio('oklch(100% 0 0)', 'oklch(0% 0 0)')).toBe(21);
  });

  it('lays a translucent text colour over its background', () => {
    expect(contrastRatio('#00000000', '#ffffff')).toBe(1);
    expect(contrastRatio('#00000080', '#ffffff')!).toBeLessThan(21);
  });

  it('is null for a value that is not a theme colour', () => {
    expect(contrastRatio('red', '#fff')).toBeNull();
  });
});

describe('checkTheme', () => {
  it('refuses a required pair below AA, naming the text colour, in either palette', () => {
    const r = checkTheme({
      colors: { primary: '#777777', 'primary-content': '#ffffff' },
      dark: { colors: { error: '#222222', 'error-content': '#333333' } },
    });
    expect(r.errors.map((e) => e.path)).toEqual([
      '/colors/primary-content',
      '/dark/colors/error-content',
    ]);
    expect(r.errors[0]).toMatchObject({
      foreground: 'primary-content',
      background: 'primary',
      ratio: 4.47,
      min: 4.5,
    });
    expect(r.warnings).toEqual([]);
  });

  it('warns, without refusing, when base-200/300 text is below AA', () => {
    const r = checkTheme({
      colors: { 'base-100': '#ffffff', 'base-200': '#999999', 'base-content': '#555555' },
    });
    expect(r.errors).toEqual([]);
    expect(r.warnings.map((w) => w.path)).toEqual(['/colors/base-content']);
    expect(r.warnings[0]!.background).toBe('base-200');
  });

  it('judges only pairs the theme sets whole, and passes a theme without colours', () => {
    expect(checkTheme({ colors: { primary: '#ffffff' } })).toEqual({ errors: [], warnings: [] });
    expect(checkTheme({ scheme: 'dark' })).toEqual({ errors: [], warnings: [] });
    expect(checkTheme(null)).toEqual({ errors: [], warnings: [] });
  });
});

describe('paletteFromColor', () => {
  const seeds = [
    '#000000',
    '#ffffff',
    '#ffff00',
    '#00ffff',
    '#ff00ff',
    '#808080',
    'oklch(50% 0.37 140)',
  ];
  for (let h = 0; h < 360; h += 15)
    for (const l of [25, 50, 75, 90]) seeds.push(`oklch(${l}% 0.2 ${h})`);

  it('makes two whole palettes of theme colours in which every required pair reads', () => {
    for (const seed of seeds) {
      const p = paletteFromColor(seed)!;
      for (const mode of [p.light, p.dark]) {
        expect(Object.keys(mode).sort()).toEqual([...THEME_COLORS].sort());
        for (const v of Object.values(mode)) expect(isThemeColor(v)).toBe(true);
      }
      const r = checkTheme({ colors: p.light, dark: { colors: p.dark } });
      if (r.errors.length || r.warnings.length) throw new Error(`${seed}: ${JSON.stringify(r)}`);
    }
  });

  it('keeps a colour that already reads and moves one that does not only as far as needed', () => {
    const kept = paletteFromColor('#0369a1')!;
    expect(contrastRatio(kept.light.primary, '#0369a1')!).toBeLessThan(1.01);

    // #7a7a7a reads at 4.11 under the near-white and 4.22 under the near-dark:
    // the surface lightens until the near-dark reaches AA, and no further.
    const moved = paletteFromColor('#7a7a7a')!;
    const ratio = contrastRatio(moved.light['primary-content'], moved.light.primary)!;
    expect(ratio).toBeGreaterThanOrEqual(4.5);
    expect(ratio).toBeLessThan(4.52);
    expect(contrastRatio(moved.light.primary, '#7a7a7a')!).toBeLessThan(1.1);
  });

  it('is null for a value that is not a theme colour', () => {
    expect(paletteFromColor('red')).toBeNull();
  });
});

describe('readyThemes', () => {
  it('holds eight distinct themes, light and dark, that pass the contrast rule', () => {
    const themes = readyThemes();
    expect(themes.length).toBe(8);
    expect(new Set(themes.map((t) => t.id)).size).toBe(8);
    for (const t of themes) {
      expect(Object.keys(t.theme.colors!).length).toBe(THEME_COLORS.length);
      expect(Object.keys(t.theme.dark!.colors!).length).toBe(THEME_COLORS.length);
      expect(checkTheme(t.theme).errors).toEqual([]);
    }
    expect(readyThemes()).toBe(themes);
  });
});

it('the module imports nothing (zero-dependency subpath)', () => {
  // Run from `src/` or from the built `dist/` copy of this test.
  const ext = import.meta.path.endsWith('.js') ? 'js' : 'ts';
  const text = readFileSync(join(import.meta.dir, '..', 'theme', `index.${ext}`), 'utf8');
  expect(text).not.toMatch(/^\s*(import|export)\s[^;]*\sfrom\s/m);
});
