/**
 * Tenant-aware display formatting (TECHNICAL-GAPS 6.3).
 *
 * `language`, `timezone` and `date_format` have long been writable settings —
 * but nothing read them and there was no UI to set them, so every screen fell
 * back to the *browser's* locale/timezone via bare `toLocaleDateString()`. A
 * Romanian tenant on a US-locale laptop saw US dates. This centralises it: one
 * place reads the tenant's settings, everything formats through it.
 *
 * Settings load once (public endpoint, no auth needed) and are reactive — screens
 * that render before the fetch resolves show browser-default formatting and then
 * re-render with the tenant's once it lands.
 */
import {
  type DateStyle,
  dateText,
  dateTimeText,
  dayText,
  fromWallClock,
  timeText,
  todayIn,
} from '@zveltio/ui/dates';
import { settingsApi } from '#lib/api.js';

type FormatSettings = {
  language?: string; // BCP-47, e.g. "ro" / "de-AT"
  timezone?: string; // IANA, e.g. "Europe/Bucharest"
  date_format?: string; // 'iso' | 'eu' | 'us' | undefined (= locale default)
  maintenance?: boolean; // the engine answers 503 to all but instance administrators
};

const s = $state<FormatSettings>({});
let loading: Promise<void> | null = null;

/** Load the tenant's formatting settings. Idempotent; safe to call from any layout. */
export function initFormat(): Promise<void> {
  if (loading) return loading;
  loading = settingsApi
    .getPublic()
    .then((data: Record<string, unknown>) => {
      s.language = typeof data?.language === 'string' ? data.language : undefined;
      s.timezone = typeof data?.timezone === 'string' ? data.timezone : undefined;
      s.date_format = typeof data?.date_format === 'string' ? data.date_format : undefined;
      s.maintenance = data?.maintenance_mode === true;
    })
    .catch(() => {
      /* keep browser defaults — formatting must never break a screen */
    });
  return loading;
}

/** Read them again: after they were saved, or on the way in. */
export function refreshFormat(): Promise<void> {
  loading = null;
  return initFormat();
}

/**
 * Today, `YYYY-MM-DD`, in the tenant's zone (its own, else the instance's — the
 * public settings carry the one that applies), else the browser's.
 */
export function localToday(now: Date = new Date()): string {
  return todayIn(s.timezone, now);
}

/** Current settings (reactive) — exposed for the settings screen / debugging. */
export function formatSettings(): Readonly<FormatSettings> {
  return s;
}

const style = (): DateStyle => ({
  locale: s.language,
  timezone: s.timezone,
  dateFormat: s.date_format,
});

/** Date only, in the tenant's format + timezone. Empty string for unparseable input. */
export const fmtDate = (v: unknown): string => dateText(v, style());

/** A calendar day (a `date` field) in the tenant's format; no zone moves it. */
export const fmtDay = (v: unknown): string => dayText(v, style());

/** Date + time, in the tenant's format + timezone. */
export const fmtDateTime = (v: unknown): string => dateTimeText(v, style());

/** Time only, in the tenant's timezone. */
export const fmtTime = (v: unknown): string => timeText(v, style());

/** The instant a wall clock (`YYYY-MM-DDTHH:mm`) names in the tenant's zone, in ISO; `null` for none. */
export const instantOf = (wall: string): string | null =>
  fromWallClock(wall, s.timezone)?.toISOString() ?? null;

/** Number in the tenant's locale (thousands separators etc.). */
export function fmtNumber(n: unknown): string {
  const v = typeof n === 'number' ? n : Number(n);
  return Number.isFinite(v) ? v.toLocaleString(s.language || undefined) : '';
}
