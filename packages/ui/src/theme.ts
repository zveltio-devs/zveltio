/**
 * Apply a theme (ADR 0007): a few daisyUI 5 tokens held as data, turned into
 * the CSS variables daisyUI already reads. No second token layer.
 *
 * The engine validates a theme when it is written; this checks every value
 * again, because the result lands in a style attribute and the kit also serves
 * front ends whose theme did not come from the engine. A value that is not a
 * colour, a length or a known name is dropped, not escaped.
 */

import {
  isThemeColor,
  isThemeLength,
  THEME_COLORS,
  type Theme,
  type ThemeColor,
  type ThemeColors,
} from '@zveltio/sdk/theme';

// The types and value checks are the SDK's (ADR 0076 decision 3): the engine
// checks a theme at write with the same ones.
export { isThemeColor, isThemeLength, THEME_COLORS, type Theme, type ThemeColor };

const FONTS: Record<NonNullable<Theme['font']>, string> = {
  system: 'system-ui, sans-serif',
  sans: 'ui-sans-serif, system-ui, sans-serif',
  serif: 'ui-serif, Georgia, serif',
  mono: 'ui-monospace, SFMono-Regular, Menlo, monospace',
};

// daisyUI's own defaults are 0.25rem for both; one step either way.
const DENSITY: Record<NonNullable<Theme['density']>, string> = {
  compact: '0.21875rem',
  normal: '0.25rem',
  comfortable: '0.28125rem',
};

/** A palette's colours that pass the check, by token. */
function validColors(colors: ThemeColors | undefined): Map<ThemeColor, string> {
  const out = new Map<ThemeColor, string>();
  if (!colors || typeof colors !== 'object') return out;
  for (const k of THEME_COLORS) {
    const v = colors[k];
    if (isThemeColor(v)) out.set(k, v);
  }
  return out;
}

/**
 * The CSS variables a theme sets; anything invalid is left out.
 *
 * Colours (ADR 0076 decision 4): a theme with only `colors` sets them in both
 * modes, as before. With a `dark` palette, `scheme` picks one palette when it
 * forces a mode; absent, each colour both palettes set becomes
 * `light-dark(light, dark)`, which follows the `color-scheme` daisyUI sets from
 * `[data-theme]` or, with none, from `prefers-color-scheme`. A colour only one
 * palette sets is left to daisyUI's base theme: a style attribute cannot set it
 * for one mode alone, and setting it in both would put a light surface under
 * dark-mode text.
 */
export function themeVars(theme: Theme | null | undefined): Record<string, string> {
  const vars: Record<string, string> = {};
  if (!theme || typeof theme !== 'object') return vars;
  const light = validColors(theme.colors);
  const dark = validColors(theme.dark?.colors);
  if (dark.size === 0 || theme.scheme === 'light') {
    for (const [k, v] of light) vars[`--color-${k}`] = v;
  } else if (theme.scheme === 'dark') {
    for (const [k, v] of dark) vars[`--color-${k}`] = v;
  } else {
    for (const [k, v] of light) {
      const d = dark.get(k);
      if (d) vars[`--color-${k}`] = `light-dark(${v}, ${d})`;
    }
  }
  for (const k of ['selector', 'field', 'box'] as const) {
    const v = theme.radius?.[k];
    if (isThemeLength(v)) vars[`--radius-${k}`] = v;
  }
  if (isThemeLength(theme.border)) vars['--border'] = theme.border;
  const font = theme.font && Object.hasOwn(FONTS, theme.font) ? FONTS[theme.font] : null;
  if (font) vars['--font-sans'] = font;
  const size =
    theme.density && Object.hasOwn(DENSITY, theme.density) ? DENSITY[theme.density] : null;
  if (size) {
    vars['--size-field'] = size;
    vars['--size-selector'] = size;
  }
  return vars;
}

/** The same, as a `style` attribute value. */
export function themeStyle(theme: Theme | null | undefined): string {
  return Object.entries(themeVars(theme))
    .map(([k, v]) => `${k}:${v}`)
    .join(';');
}

/** daisyUI's base theme to start from: the one named by `scheme`, else none. */
export function themeName(theme: Theme | null | undefined): 'light' | 'dark' | undefined {
  return theme?.scheme === 'dark' || theme?.scheme === 'light' ? theme.scheme : undefined;
}

const DENSITY_OF = (size: string): NonNullable<Theme['density']> => {
  const rem = Number.parseFloat(size) / (size.endsWith('px') ? 16 : 1);
  return rem < 0.25 ? 'compact' : rem > 0.25 ? 'comfortable' : 'normal';
};

/**
 * A daisyUI theme as data: the declarations of a theme block (the theme
 * generator's `@plugin "daisyui/theme" { … }` or a `[data-theme=x] { … }` rule).
 * Only what a `Theme` holds is read, each value checked like `themeVars` checks
 * it; the rest (`--depth`, `--noise`, names) is ignored. Font is not a daisyUI token.
 */
export function importDaisyTheme(css: string): Theme {
  const theme: Theme = {};
  const colors: ThemeColors = {};
  const radius: NonNullable<Theme['radius']> = {};
  for (const [, name, raw] of css.matchAll(/([a-z0-9-]+)\s*:\s*([^;{}]+)/gi)) {
    const key = name.toLowerCase();
    const value = raw.trim();
    if (key === 'color-scheme' && (value === 'light' || value === 'dark')) theme.scheme = value;
    else if (key.startsWith('--color-')) {
      const c = key.slice(8) as ThemeColor;
      if (THEME_COLORS.includes(c) && isThemeColor(value)) colors[c] = value;
    } else if (key.startsWith('--radius-')) {
      const r = key.slice(9);
      if ((r === 'selector' || r === 'field' || r === 'box') && isThemeLength(value))
        radius[r] = value;
    } else if (key === '--border' && isThemeLength(value)) theme.border = value;
    else if (key === '--size-field' && /^\d*\.?\d+(rem|px)$/.test(value))
      theme.density = DENSITY_OF(value);
  }
  if (Object.keys(colors).length) theme.colors = colors;
  if (Object.keys(radius).length) theme.radius = radius;
  return theme;
}
