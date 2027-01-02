/**
 * What a published page's address and language are, as `publish` writes them and
 * as the site and the sitemap read them.
 */

/** A page's address: what `publish` accepts as a slug. */
export const ADDRESS = /^[a-z0-9/-]+$/;

/**
 * The addresses a page had, as one text, `|old|older|`: the data API finds one
 * with `contains` and the marks around it (`formerFilter`). An address holds no `|`.
 */
export function groupedAddresses(slugs: string[]): string | null {
  const known = [...new Set(slugs)].filter((s) => ADDRESS.test(s));
  return known.length ? `|${known.join('|')}|` : null;
}

export function formerAddresses(value: unknown): string[] {
  return typeof value === 'string' ? value.split('|').filter(Boolean) : [];
}

/** The data API condition on `former_slugs` for one old address. */
export const formerFilter = (slug: string) => ({ contains: `|${slug}|` });

/** A page's `locale` as a language tag (`pt_BR` is `pt-BR`), `null` for what is not one. */
export function languageTag(locale: unknown): string | null {
  if (typeof locale !== 'string') return null;
  try {
    return Intl.getCanonicalLocales(locale.trim().replaceAll('_', '-'))[0] ?? null;
  } catch {
    return null;
  }
}

/** Whether a publication draws a record of a collection: it answers only with the record's key after its address. */
export const isRecordPage = (p: Published): boolean => Boolean((p.content as { record_collection?: unknown } | null)?.record_collection);

/** One language of a page: where it is, and `x-default` for the page the others translate. */
export type Alternate = { language: string; slug: string; is_homepage: boolean };

type Published = {
  page_id?: unknown;
  slug?: unknown;
  is_homepage?: unknown;
  is_noindex?: unknown;
  translation_group?: unknown;
  content?: unknown;
};

/**
 * The published pages of one group as `hreflang` alternates: each language once,
 * the page itself among them, then `x-default` for a visitor who reads none of
 * them. Empty when the page has no published translation. A page hidden from
 * search engines is left out.
 */
export function alternatesOf(pubs: Published[]): Alternate[] {
  const at = (p: Published, language: string): Alternate => ({
    language,
    slug: String(p.slug),
    is_homepage: p.is_homepage === true,
  });
  const out = new Map<string, Alternate>();
  let main: Published | undefined;
  for (const p of pubs) {
    const language = p.is_noindex === true ? null : languageTag((p.content as { locale?: unknown } | null)?.locale);
    if (!language || out.has(language)) continue;
    out.set(language, at(p, language));
    if (p.page_id === p.translation_group) main = p;
  }
  if (out.size < 2) return [];
  return [...out.values(), ...(main ? [at(main, 'x-default')] : [])];
}
