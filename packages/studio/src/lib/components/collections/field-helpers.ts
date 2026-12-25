// Pure display helpers shared by the collections page and its extracted
// components (RecordDrawer, CollectionDataTable, …). Extracted from
// collections/[name]/+page.svelte (H-07 studio split).
import { valueType } from '@zveltio/sdk/view';
import { filesText, locationText, tagsText } from '@zveltio/ui/fields';
import { m as messages } from '#lib/i18n.svelte.js';
import { fmtDateTime, fmtDay } from '#lib/stores/format.svelte.js';
import type { CollectionField } from './types.js';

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

/**
 * The collections the data API serves. The engine also lists the sign-in tables
 * (`user`, `session`, marked `is_system`) so they can be looked at; a rule, a
 * webhook, a flow or a query on one is stored and never does anything.
 */
export function servedCollections<T extends object>(list: readonly T[] | null | undefined): T[] {
  return (list ?? []).filter((c) => !(c as { is_system?: boolean }).is_system);
}

/** Nothing to show: no value, or a list that holds none (an m2m with no links). */
export function isBlank(value: unknown): boolean {
  return value === null || value === undefined || (Array.isArray(value) && value.length === 0);
}

/**
 * A cell as the table shows it: an enum or select value by its choice label, a
 * date or an instant in the tenant's format.
 */
export function cellText(
  f: { type?: unknown; options?: unknown; translations?: unknown },
  value: unknown,
  locale?: string,
): string {
  const type =
    typeof f.type === 'string' ? valueType({ type: f.type, options: f.options }) : undefined;
  if ((type === 'enum' || type === 'select') && typeof value === 'string') {
    return choiceLabel(f, value, locale, fmtCell(value, type));
  }
  // A value that is no date stays as stored, rather than vanish.
  if (type === 'tags' && !isBlank(value)) return fmtCell(tagsText(value), type);
  if (type === 'location' && !isBlank(value)) return locationText(value);
  if ((type === 'file' || type === 'image') && !isBlank(value)) {
    return fmtCell(filesText(value) || value, type);
  }
  if (type === 'date') return fmtDay(value) || fmtCell(value, type);
  if (type === 'datetime') return fmtDateTime(value) || fmtCell(value, type);
  return fmtCell(value, type);
}

export function fmtCell(value: unknown, _type?: string): string {
  if (isBlank(value)) return '';
  if (typeof value === 'boolean') return value ? messages['common.yes']() : messages['common.no']();
  if (typeof value === 'object') {
    const json = JSON.stringify(value);
    return json.length > 50 ? `${json.slice(0, 50)}…` : json;
  }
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
