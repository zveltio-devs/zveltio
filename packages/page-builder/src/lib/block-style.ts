import { cssColor, cssRadius } from '@zveltio/sdk/theme';
import type { BlockStyle } from './builder-types.js';
import { safeCssNumber } from './sanitize.js';

/**
 * A block's base style as the canvas draws it: an inline `style` string built
 * only from checked numbers, colours and theme token names, never from a raw
 * authored value.
 */
export function styleStr(s: BlockStyle = {}): string {
  const parts: string[] = [];
  if (s.paddingTop != null) parts.push(`padding-top:${safeCssNumber(s.paddingTop, 0, 0, 1000)}px`);
  if (s.paddingBottom != null)
    parts.push(`padding-bottom:${safeCssNumber(s.paddingBottom, 0, 0, 1000)}px`);
  if (s.paddingLeft != null)
    parts.push(`padding-left:${safeCssNumber(s.paddingLeft, 0, 0, 1000)}px`);
  if (s.paddingRight != null)
    parts.push(`padding-right:${safeCssNumber(s.paddingRight, 0, 0, 1000)}px`);
  if (s.marginTop != null) parts.push(`margin-top:${safeCssNumber(s.marginTop, 0, -1000, 1000)}px`);
  if (s.marginBottom != null)
    parts.push(`margin-bottom:${safeCssNumber(s.marginBottom, 0, -1000, 1000)}px`);
  const background = cssColor(s.backgroundColor);
  if (background) parts.push(`background-color:${background}`);
  const text = cssColor(s.textColor);
  if (text) parts.push(`color:${text}`);
  const radius = cssRadius(s.borderRadius);
  if (radius) parts.push(`border-radius:${radius}`);
  if (s.textAlign && ['left', 'center', 'right'].includes(s.textAlign))
    parts.push(`text-align:${s.textAlign}`);
  return parts.join(';');
}
