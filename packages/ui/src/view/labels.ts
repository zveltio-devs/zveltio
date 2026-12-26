/**
 * What a collection's fields, choices and values are called on screen, in the
 * locale and the tenant's formats of the front end that draws them.
 */
import { valueType } from '@zveltio/sdk/view';
import { filesText, locationText, tagsText } from '../fields.js';
import { fmtDateTime, fmtDay, m } from './host.js';

export interface FieldOptions {
  related_collection?: string;
  [key: string]: unknown;
}

/** A custom or system field in a collection's schema. */
export interface CollectionField {
  name: string;
  label?: string;
  type: string;
  required?: boolean;
  unique?: boolean;
  indexed?: boolean;
  is_system?: boolean;
  options?: FieldOptions;
  /** ADR 0073: `{ "<locale>": { label?, description?, values? } }`. */
  translations?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

/** Convert "snake_case" into "Snake Case" — a fallback label when a field has
 * no explicit `label`. */
export function humanize(s: string): string {
  return s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** ADR 0073: the engine returns `translations` as written and never picks a
 * language; the UI locale picks here. `translations[locale]` first, then
 * `translations[language part]`, then the untranslated text. */
export type Translations = Record<string, Record<string, unknown>> | null | undefined;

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

export interface NamedCollection {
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
  if (typeof value === 'boolean') return value ? m['common.yes']() : m['common.no']();
  if (typeof value === 'object') {
    const json = JSON.stringify(value);
    return json.length > 50 ? `${json.slice(0, 50)}…` : json;
  }
  const s = String(value);
  return s.length > 60 ? `${s.slice(0, 60)}…` : s;
}
