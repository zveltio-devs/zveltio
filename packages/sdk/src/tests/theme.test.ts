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
  cssColor,
  cssRadius,
  THEME_RADII,
  themeOf,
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

describe('cssColor', () => {
  it('passes the colour notations blocks actually use', () => {
    expect(cssColor('#fff')).toBe('#fff');
    expect(cssColor('#1e293b')).toBe('#1e293b');
    expect(cssColor('#11223344')).toBe('#11223344');
    expect(cssColor('rgb(1,2,3)')).toBe('rgb(1,2,3)');
    expect(cssColor('rgba(1,2,3,0.5)')).toBe('rgba(1,2,3,0.5)');
    expect(cssColor('hsl(200, 50%, 40%)')).toBe('hsl(200, 50%, 40%)');
    expect(cssColor('rebeccapurple')).toBe('rebeccapurple');
  });

  it('draws a theme colour by name as its variable', () => {
    for (const t of THEME_COLORS) expect(cssColor(t)).toBe(`var(--color-${t})`);
    // A name that is no token and no CSS keyword is nothing.
    expect(cssColor('primary-text')).toBeUndefined();
  });

  it('rejects a value that closes the declaration and adds another', () => {
    // The tracking-pixel payload: fires on preview, leaks the admin's IP.
    expect(cssColor('red; background-image: url(https://evil/track?id=1)')).toBeUndefined();
  });

  it('rejects a url() even without a semicolon', () => {
    expect(cssColor('url(https://evil/x)')).toBeUndefined();
  });

  it('rejects expression-like and escaped payloads', () => {
    expect(cssColor('expression(alert(1))')).toBeUndefined();
    expect(cssColor('\\75 rl(https://evil)')).toBeUndefined();
  });

  it('passes the theme notations the public renderer draws', () => {
    for (const v of [
      'var(--brand)',
      'var(--zv-bg, #f2f2f2)',
      'oklch(70% 0.1 200)',
      'oklch(0.7 0.1 200 / 50%)',
      'color-mix(in oklch, var(--brand) 40%, white)',
      'color-mix(in srgb, rgb(1 2 3) 20%, transparent)',
      'hwb(200 10% 20%)',
      'light-dark(#fff, #000)',
    ]) {
      expect(cssColor(v)).toBe(v);
    }
  });

  it('rejects a colour function that smuggles a declaration inside it', () => {
    // `[^)]` inside `rgb(...)` once let `;` and `url(` through.
    expect(cssColor('rgb(;background-image:url(https://evil/x)')).toBeUndefined();
    expect(cssColor('rgb(1,2,3);color:red')).toBeUndefined();
    expect(cssColor('var(--a);background:red')).toBeUndefined();
  });

  it('rejects any call that is not a colour function, at any depth', () => {
    expect(cssColor('color-mix(in srgb, url(https://evil/x) 50%, red)')).toBeUndefined();
    expect(cssColor('var(--a, image-set(https://evil/x))')).toBeUndefined();
    expect(cssColor('rgb((1),2,3)')).toBeUndefined();
    expect(cssColor('var(red)')).toBeUndefined();
  });

  it('rejects a value that is not one balanced call', () => {
    expect(cssColor('rgb(1,2,3) rgb(4,5,6)')).toBeUndefined();
    expect(cssColor('rgb(1,2,3')).toBeUndefined();
    expect(cssColor('rgb(1,2,3))')).toBeUndefined();
    expect(cssColor('oklch(70% 0.1 200 /* x */)')).toBeUndefined();
    expect(cssColor("var(--a, 'x')")).toBeUndefined();
  });

  it('is undefined for non-strings, empties and absurd lengths', () => {
    expect(cssColor(undefined)).toBeUndefined();
    expect(cssColor(null)).toBeUndefined();
    expect(cssColor(42)).toBeUndefined();
    expect(cssColor('   ')).toBeUndefined();
    expect(cssColor('a'.repeat(101))).toBeUndefined();
  });
});

describe('cssRadius', () => {
  it('draws a theme corner by name and a number as pixels', () => {
    for (const r of THEME_RADII) expect(cssRadius(r)).toBe(`var(--radius-${r})`);
    expect(cssRadius(12)).toBe('12px');
    expect(cssRadius('8')).toBe('8px');
    expect(cssRadius(-4)).toBe('0px');
    for (const v of ['card', '1rem;top:0', '', null, undefined, {}])
      expect(cssRadius(v)).toBeUndefined();
  });
});

describe('themeOf', () => {
  it('reads a json field, parsed or raw, and nothing else', () => {
    const t = { scheme: 'dark' };
    expect(themeOf(t)).toEqual(t as never);
    expect(themeOf(JSON.stringify(t))).toEqual(t as never);
    for (const v of [null, undefined, '', '{', '[]', [], {}, 3]) expect(themeOf(v)).toBeNull();
  });
});

it('the module imports nothing (zero-dependency subpath)', () => {
  // Run from `src/` or from the built `dist/` copy of this test.
  const ext = import.meta.path.endsWith('.js') ? 'js' : 'ts';
  const text = readFileSync(join(import.meta.dir, '..', 'theme', `index.${ext}`), 'utf8');
  expect(text).not.toMatch(/^\s*(import|export)\s[^;]*\sfrom\s/m);
});
