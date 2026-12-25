/**
 * Dates as the organization writes them: its zone and its date format (the
 * public settings `timezone` and `date_format`), in the reader's language. The
 * Studio and the App both format, and read what is typed, through here.
 */

/** How dates are written. Everything left out is the browser's own. */
export interface DateStyle {
  /** BCP 47, such as `ro`. */
  locale?: string;
  /** IANA, such as `Europe/Bucharest`. */
  timezone?: string;
  /** `iso`, `eu` or `us`; anything else is the language's own. */
  dateFormat?: string;
}

/** Each chosen format is a fixed order, whatever the language: the locale that writes it. */
const FORMAT_LOCALE: Record<string, string> = { iso: 'en-CA', eu: 'en-GB', us: 'en-US' };
const DAY = { year: 'numeric', month: '2-digit', day: '2-digit' } as const;
const PLAIN_DAY = { year: 'numeric', month: 'numeric', day: 'numeric' } as const;
const TIME = { hour: '2-digit', minute: '2-digit' } as const;

/** A language or a zone this browser does not know leaves its own, never a broken screen. */
function write(
  d: Date,
  locale: string | undefined,
  timeZone: string | undefined,
  options: Intl.DateTimeFormatOptions,
): string {
  for (const [l, z] of [
    [locale, timeZone],
    [undefined, timeZone],
    [locale, undefined],
  ]) {
    try {
      return new Intl.DateTimeFormat(l || undefined, {
        ...options,
        timeZone: z || undefined,
      }).format(d);
    } catch {
      /* the next one */
    }
  }
  return new Intl.DateTimeFormat(undefined, options).format(d);
}

function toDate(v: unknown): Date | null {
  if (v === null || v === undefined || v === '') return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** The day of an instant; empty for what is not one. */
export function dateText(v: unknown, style: DateStyle): string {
  const d = toDate(v);
  if (!d) return '';
  const fixed = FORMAT_LOCALE[style.dateFormat ?? ''];
  return fixed
    ? write(d, fixed, style.timezone, DAY)
    : write(d, style.locale, style.timezone, PLAIN_DAY);
}

/** A calendar day (a `date` field). It is no instant: read in UTC, so no zone moves it. */
export function dayText(v: unknown, style: DateStyle): string {
  return dateText(v, { ...style, timezone: 'UTC' });
}

/** The time of an instant. */
export function timeText(v: unknown, style: DateStyle): string {
  const d = toDate(v);
  return d ? write(d, style.locale, style.timezone, TIME) : '';
}

/** The day and the time of an instant. */
export function dateTimeText(v: unknown, style: DateStyle): string {
  const d = toDate(v);
  if (!d) return '';
  return FORMAT_LOCALE[style.dateFormat ?? '']
    ? `${dateText(d, style)}, ${timeText(d, style)}`
    : write(d, style.locale, style.timezone, { ...PLAIN_DAY, ...TIME });
}

/** Today as `YYYY-MM-DD` in a zone. Not `toISOString()`: that is the UTC day. */
export function todayIn(timezone: string | undefined, now: Date = new Date()): string {
  return write(now, 'en-CA', timezone, DAY);
}

/** How far a zone's wall clock is ahead of UTC at an instant, in milliseconds; the browser's without one. */
function ahead(at: number, timezone: string | undefined): number {
  if (timezone) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
      }).formatToParts(at);
      const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
      const wall = Date.UTC(
        n('year'),
        n('month') - 1,
        n('day'),
        n('hour'),
        n('minute'),
        n('second'),
      );
      return wall - Math.floor(at / 1000) * 1000;
    } catch {
      /* a zone this browser does not know */
    }
  }
  return -new Date(at).getTimezoneOffset() * 60_000;
}

/** An instant as a `datetime-local` input holds it, on the zone's wall clock; empty for what is not one. */
export function toWallClock(v: unknown, timezone?: string): string {
  const d = toDate(v);
  if (!d) return '';
  return new Date(d.getTime() + ahead(d.getTime(), timezone)).toISOString().slice(0, 19);
}

/** The instant a wall clock (`YYYY-MM-DDTHH:mm`) names in a zone; `null` for what is not one. */
export function fromWallClock(text: string, timezone?: string): Date | null {
  const wall = Date.parse(`${text}Z`);
  if (Number.isNaN(wall)) return null;
  // The offset holds at the instant, not at the wall clock read as UTC: the
  // second pass corrects the hours around a clock change.
  const near = wall - ahead(wall, timezone);
  return new Date(wall - ahead(near, timezone));
}
