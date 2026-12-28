/**
 * The words of a menu entry; they follow the language when called from $derived.
 */
import { m } from '#lib/i18n.svelte.js';
import type { NavLabelKey } from '#lib/nav-model.js';

export function navLabel(key: NavLabelKey): string {
  return m[key as string]?.() ?? key;
}
