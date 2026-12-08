// Pure display helpers shared by the collections page and its extracted
// components (RecordDrawer, CollectionDataTable, …). Extracted from
// collections/[name]/+page.svelte (H-07 studio split).
import type { CollectionField, CollectionRecord } from './types.js';

/** Convert "snake_case" into "Snake Case" — a fallback label when a field has
 * no explicit `label`. */
export function humanize(s: string): string {
  return s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** ADR 0073: the engine returns `translations` as written and never picks a
 * language; the UI locale picks here. `translations[locale]` first, then
 * `translations[language part]`, then the untranslated text. */
type Translations = Record<string, Record<string, unknown>> | null | undefined;

export function translated(
  t: Translations,
  locale: string | undefined,
  key: string,
): string | undefined {
  if (!t || !locale) return undefined;
  for (const l of [locale, locale.split(/[-_]/)[0]]) {
    const v = t[l]?.[key];
    if (typeof v === 'string' && v) return v;
  }
  return undefined;
}

export function fieldLabel(f: CollectionField, locale?: string): string {
  return translated(f.translations as Translations, locale, 'label') || f.label || humanize(f.name);
}

export function fieldDescription(f: CollectionField, locale?: string): string | undefined {
  const d = translated(f.translations as Translations, locale, 'description');
  return d || (typeof f.description === 'string' && f.description ? f.description : undefined);
}

/** A choice's label for a stored value (`translations[locale].values[value]`);
 * `fallback` (the raw value when unset) when the field has none for it. */
export function choiceLabel(
  f: object | undefined,
  value: unknown,
  locale?: string,
  fallback: string = String(value),
): string {
  const t = (f as { translations?: Translations } | undefined)?.translations;
  if (!t || !locale) return fallback;
  for (const l of [locale, locale.split(/[-_]/)[0]]) {
    const v = (t[l]?.values as Record<string, unknown> | undefined)?.[String(value)];
    if (typeof v === 'string' && v) return v;
  }
  return fallback;
}

interface NamedCollection {
  name: string;
  display_name?: string | null;
  singular_name?: string | null;
  translations?: unknown;
}

/** A collection's name for the UI locale; its own display name, else the name. */
export function collectionLabel(c: NamedCollection, locale?: string): string {
  return (
    translated(c.translations as Translations, locale, 'displayName') || c.display_name || c.name
  );
}

export function collectionSingular(c: NamedCollection, locale?: string): string {
  return (
    translated(c.translations as Translations, locale, 'singularName') ||
    c.singular_name ||
    collectionLabel(c, locale)
  );
}

/** A cell as the table shows it: an enum or select value by its choice label. */
export function cellText(
  f: { type?: unknown; translations?: unknown },
  value: unknown,
  locale?: string,
): string {
  const type = typeof f.type === 'string' ? f.type : undefined;
  if ((type === 'enum' || type === 'select') && typeof value === 'string') {
    return choiceLabel(f, value, locale, fmtCell(value, type));
  }
  return fmtCell(value, type);
}

export function labelFromRecord(record: CollectionRecord): string {
  for (const k of ['name', 'title', 'label', 'email', 'slug', 'full_name', 'display_name']) {
    if (record[k]) return String(record[k]);
  }
  const kv = Object.entries(record).find(
    ([k, v]) => k !== 'id' && !k.startsWith('created') && !k.startsWith('updated') && v != null,
  );
  return kv ? String(kv[1]) : (record.id?.slice(0, 8) ?? '—');
}

export function fmtCell(value: unknown, _type?: string): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'object') return `${JSON.stringify(value).slice(0, 50)}…`;
  const s = String(value);
  return s.length > 60 ? `${s.slice(0, 60)}…` : s;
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
