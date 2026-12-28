/**
 * The App's words. `m['auth.sign_in']()` is the text in the person's language
 * and follows a change of it. A new text goes in `messages/{locale}.json`, in
 * all nine.
 */
import { createI18n } from '@zveltio/ui/messages';
import type en from '../../messages/en.json';

export const { i18n, m } = createI18n<keyof typeof en>(
  import.meta.glob('../../messages/*.json', { import: 'default' }),
);
