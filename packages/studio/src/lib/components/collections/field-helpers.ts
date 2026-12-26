// Pure display helpers shared by the collections page and its extracted
// components (RecordDrawer, CollectionDataTable, …). Extracted from
// collections/[name]/+page.svelte (H-07 studio split).
import '#lib/view/host.js';
import {
  collectionLabel,
  type NamedCollection,
  translated,
  type Translations,
} from '@zveltio/ui/view/labels';

export {
  cellText,
  choiceLabel,
  collectionLabel,
  fieldDescription,
  fieldLabel,
  fmtCell,
  humanize,
  isBlank,
  translated,
} from '@zveltio/ui/view/labels';

export function collectionSingular(c: NamedCollection, locale?: string): string {
  return (
    translated(c.translations as Translations, locale, 'singularName') ||
    c.singular_name ||
    collectionLabel(c, locale)
  );
}

/**
 * The collections the data API serves. The engine also lists the sign-in tables
 * (`user`, `session`, marked `is_system`) so they can be looked at; a rule, a
 * webhook, a flow or a query on one is stored and never does anything.
 */
export function servedCollections<T extends object>(list: readonly T[] | null | undefined): T[] {
  return (list ?? []).filter((c) => !(c as { is_system?: boolean }).is_system);
}

export function fieldBadgeColor(type: string): string {
  const m: Record<string, string> = {
    text: '',
    textarea: '',
    richtext: '',
    number: 'badge-info',
    integer: 'badge-info',
    decimal: 'badge-info',
    boolean: 'badge-success',
    date: 'badge-warning',
    datetime: 'badge-warning',
    timestamp: 'badge-warning',
    m2o: 'badge-secondary',
    reference: 'badge-secondary',
    uuid: 'badge-neutral',
    json: 'badge-neutral',
    jsonb: 'badge-neutral',
  };
  return m[type] ?? '';
}

/** A translations map as an editor holds it → what the API takes: empty texts
 * (and a `values` map left empty) and empty locales left out. */
type Draft = Record<string, Record<string, string | Record<string, string>>>;
export function cleanTranslations(draft: Draft): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [locale, texts] of Object.entries(draft)) {
    const kept: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(texts)) {
      if (typeof v === 'string') {
        if (v.trim()) kept[k] = v;
      } else {
        const vals = Object.fromEntries(Object.entries(v).filter(([, t]) => t.trim() !== ''));
        if (Object.keys(vals).length) kept[k] = vals;
      }
    }
    if (locale.trim() && Object.keys(kept).length) out[locale.trim()] = kept;
  }
  return out;
}
