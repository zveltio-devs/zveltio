/** The wall clock in `timeZone` at `at`, as `YYYY-MM-DDTHH:mm:ss`. */
function clock(at: Date, timeZone: string): string {
  // sv-SE writes a date and time as `YYYY-MM-DD HH:mm:ss`.
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    dateStyle: 'short',
    timeStyle: 'medium',
  })
    .format(at)
    .replace(' ', 'T');
}

/**
 * An instant as the cell a person in `timeZone` (IANA; `ActionHost.timezone`)
 * expects: a workbook has no time zone, so it holds what the clock showed.
 */
export const toXlsxDateTime = (instant: string | Date, timeZone: string): { dateTime: string } => ({
  dateTime: clock(new Date(instant), timeZone),
});

/**
 * The instant a cell's `dateTime` names on a clock in `timeZone`, with that
 * zone's offset (`2026-12-28T09:30:00+02:00`), so its date is still the date in
 * the cell. An hour that comes twice in autumn is the first of the two; one that
 * spring skips is moved forward by what was skipped.
 */
export function fromXlsxDateTime(dateTime: string, timeZone: string): string {
  const wall = Date.parse(`${dateTime}Z`);
  const offsetAt = (at: number) => Date.parse(`${clock(new Date(at), timeZone)}Z`) - at;
  // The offsets in force a day before and a day after: the same one, or both sides of a change.
  const before = offsetAt(wall - 86_400_000);
  const after = offsetAt(wall + 86_400_000);
  const right = [before, after].find((o) => offsetAt(wall - o) === o);
  const offset = right ?? after;
  const local = right === undefined ? wall + after - before : wall;
  const minutes = Math.round(Math.abs(offset) / 60_000);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${new Date(local).toISOString().slice(0, 19)}${offset < 0 ? '-' : '+'}${two(Math.floor(minutes / 60))}:${two(minutes % 60)}`;
}
