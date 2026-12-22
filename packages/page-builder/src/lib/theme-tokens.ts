/**
 * What the style panel offers of the theme (ADR 0077 decision 5): the colours
 * for a surface and for text, by token name, and the text that reads on each
 * surface. Pure, so the rules are tested without a DOM.
 */
import { REQUIRED_PAIRS, type ThemeColor, isThemeToken } from '@zveltio/sdk/theme';

/** Colours offered for a background. */
export const SURFACE_TOKENS: readonly ThemeColor[] = [
  'base-100',
  'base-200',
  'base-300',
  'neutral',
  'primary',
  'secondary',
  'accent',
  'info',
  'success',
  'warning',
  'error',
];

/** Colours offered for text, an icon or a line, on the page's own background. */
export const INK_TOKENS: readonly ThemeColor[] = [
  'base-content',
  'neutral',
  'primary',
  'secondary',
  'accent',
  'info',
  'success',
  'warning',
  'error',
];

/** Colours offered for a line: the theme's rule colour first. */
export const LINE_TOKENS: readonly ThemeColor[] = ['base-300', ...INK_TOKENS];

/** The text colour a theme pairs with a surface; `undefined` for a colour of the author's own. */
export function textOn(surface: unknown): ThemeColor | undefined {
  if (!isThemeToken(surface)) return undefined;
  if (surface === 'base-200' || surface === 'base-300') return 'base-content';
  return REQUIRED_PAIRS.find(([, background]) => background === surface)?.[0];
}

/** The text colours offered on a background: the one the theme pairs with it first. */
export function inkTokens(surface: unknown): readonly ThemeColor[] {
  const paired = textOn(surface);
  return paired ? [paired, ...INK_TOKENS.filter((t) => t !== paired)] : INK_TOKENS;
}

/**
 * The text colour once the background changes from `from` to `to`. A theme's
 * text pairs are checked to read, so text the author never picked (unset, or
 * the pair of the old background) follows the background; a colour they did
 * pick stays.
 */
export function textAfter(text: unknown, from: unknown, to: unknown): string | undefined {
  const own = typeof text === 'string' && text !== '' ? text : undefined;
  return own === undefined || own === textOn(from) ? textOn(to) : own;
}
