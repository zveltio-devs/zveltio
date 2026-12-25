import { describe, expect, it } from 'vitest';
import { fromInput, toInput } from '@zveltio/ui/fields';
import {
  dateText,
  dateTimeText,
  dayText,
  fromWallClock,
  todayIn,
  toWallClock,
} from '@zveltio/ui/dates';

const at = '2026-12-22T22:20:30.000Z';

describe('dates as the organization writes them', () => {
  it('writes each chosen format in its own order, whatever the language', () => {
    for (const locale of ['en', 'ro']) {
      const style = { locale, timezone: 'Europe/Bucharest' };
      expect(dateText(at, { ...style, dateFormat: 'iso' })).toBe('2026-12-23');
      expect(dateText(at, { ...style, dateFormat: 'eu' })).toBe('23/12/2026');
      expect(dateText(at, { ...style, dateFormat: 'us' })).toBe('12/23/2026');
    }
    const iso = { locale: 'ro', timezone: 'Europe/Bucharest', dateFormat: 'iso' };
    expect(dateTimeText(at, iso)).toBe('2026-12-23, 00:20');
  });

  it("uses the language's own where none is chosen, and moves no calendar day", () => {
    const style = { locale: 'ro', timezone: 'America/New_York' };
    expect(dateTimeText(at, style)).toBe('22.12.2026, 17:20');
    expect(dayText('2026-12-22', style)).toBe('22.12.2026');
    expect(dateText('soon', style)).toBe('');
  });

  it('keeps a screen up when the language or the zone does not exist', () => {
    expect(dateText(at, { locale: 'not a tag', timezone: 'UTC', dateFormat: 'iso' })).toBe(
      '2026-12-22',
    );
    expect(dateTimeText(at, { locale: 'not a tag', timezone: 'UTC' })).not.toBe('');
    expect(dateText(at, { locale: 'ro', timezone: 'Mars/Olympus_Mons' })).toMatch(/12\.2026$/);
  });

  it('knows today in a zone', () => {
    expect(todayIn('Europe/Bucharest', new Date(at))).toBe('2026-12-23');
    expect(todayIn('America/New_York', new Date(at))).toBe('2026-12-22');
  });
});

describe('an instant typed on the organization clock', () => {
  it('goes into the input and back unchanged, in any zone and season', () => {
    for (const zone of ['Europe/Bucharest', 'America/New_York', 'Asia/Kolkata', undefined])
      for (const stored of [at, '2026-07-01T00:00:00.000Z', '2026-10-25T03:30:00.000Z']) {
        const held = toInput('datetime-local', stored, zone);
        expect(fromInput('datetime-local', held, 'at', zone)).toBe(stored);
      }
    expect(toWallClock(at, 'Europe/Bucharest')).toBe('2026-12-23T00:20:30');
  });

  it('reads the hours around a clock change with the offset that holds there', () => {
    // Bucharest leaves summer time on 2026-10-25 at 01:00 UTC.
    const read = (wall: string) => fromWallClock(wall, 'Europe/Bucharest')?.toISOString();
    expect(read('2026-10-25T02:30')).toBe('2026-10-24T23:30:00.000Z');
    expect(read('2026-10-25T04:30')).toBe('2026-10-25T02:30:00.000Z');
    expect(fromWallClock('soon', 'Europe/Bucharest')).toBeNull();
  });
});
