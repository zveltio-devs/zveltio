import { i18n } from '#lib/i18n.svelte.js';
import { elapsed } from '#lib/view/engine.js';

/** "3 hours ago" in the language of the interface. */
export const ago = (value: string): string => elapsed(value, Date.now(), i18n.locale);
