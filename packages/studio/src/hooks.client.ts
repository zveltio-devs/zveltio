import { i18n } from '#lib/i18n.svelte.js';

/** Before the first screen: the person's language is a file of its own. */
export const init = () => i18n.ready;
