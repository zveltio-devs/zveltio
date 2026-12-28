import { i18n } from '#lib/i18n.svelte.js';
import { watchSecondFactor } from '#lib/second-factor.js';

watchSecondFactor();

/** Before the first page: the person's language is a file of its own. */
export const init = () => i18n.ready;
