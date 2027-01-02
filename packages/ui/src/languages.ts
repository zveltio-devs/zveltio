/** Languages a person has read through. The rest are offered as not checked yet. */
export const CHECKED_LANGUAGES: readonly string[] = ['en', 'ro'];

/** A language in its own words, so a reader finds theirs in a screen they cannot read. */
export function languageName(language: string): string {
  const name = new Intl.DisplayNames([language], { type: 'language' }).of(language) ?? language;
  return name.charAt(0).toLocaleUpperCase(language) + name.slice(1);
}
