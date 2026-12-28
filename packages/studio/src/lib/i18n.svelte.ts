/**
 * The Console's words. `m['common.save']()` is the text in the person's
 * language, `m['passkey.empty']({ action })` one with a value in it; both follow
 * a change of language.
 *
 * A new text goes in `messages/core/{locale}.json`, in all nine, then
 * `bun run i18n:merge`. See `messages/README.md`.
 */
import { createI18n } from '@zveltio/ui/messages';
import type en from '../../messages/en.json';

export const { i18n, m } = createI18n<keyof typeof en>(
  import.meta.glob('../../messages/*.json', { import: 'default' }),
);

/** The installed extensions' own messages, as the engine sent them, by key. */
let installed = $state.raw<Readonly<Record<string, string>>>({});

export function setExtensionTexts(texts: Readonly<Record<string, string>>): void {
  installed = texts;
}

/**
 * A label an extension wrote, in a view or in its manifest: the message of
 * that key when there is one, the text itself otherwise. Follows the locale.
 * The installed extension's words come first: the bundle holds those of the
 * extensions as they were when this Studio was built.
 */
export function labelText(s?: string): string {
  if (!s) return '';
  if (Object.hasOwn(installed, s)) return installed[s] as string;
  return m[s]?.() ?? s;
}
