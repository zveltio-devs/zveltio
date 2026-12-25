import { beforeEach, describe, expect, it, vi } from 'vitest';

/** "Today" is the tenant's date (#1187), not the UTC one `toISOString()` gives. */
const getPublic = vi.hoisted(() => vi.fn());
vi.mock('../api.js', () => ({ settingsApi: { getPublic } }));

// 22:30 UTC on the 18th is already the 19th in Bucharest.
const lateEvening = new Date('2026-10-18T22:30:00Z');

async function todayWith(timezone: unknown): Promise<string> {
  vi.resetModules();
  getPublic.mockResolvedValue({ timezone });
  const { initFormat, localToday } = await import('./format.svelte.js');
  await initFormat();
  return localToday(lateEvening);
}

describe('fmtDateTime and fmtDay', () => {
  it('shows the date beside the time when the tenant chose no format', async () => {
    vi.resetModules();
    getPublic.mockResolvedValue({ language: 'ro', timezone: 'America/New_York' });
    const { initFormat, fmtDateTime, fmtDay } = await import('./format.svelte.js');
    await initFormat();
    expect(fmtDateTime('2026-12-22T10:20:30.000Z')).toBe('22.12.2026, 05:20');
    // A calendar day does not move with the zone.
    expect(fmtDay('2026-12-22T00:00:00.000Z')).toBe('22.12.2026');
  });

  it('writes the format the tenant chose, whatever its language', async () => {
    for (const [date_format, day] of [
      ['iso', '2026-12-22'],
      ['eu', '22/12/2026'],
      ['us', '12/22/2026'],
    ]) {
      vi.resetModules();
      getPublic.mockResolvedValue({ language: 'ro', timezone: 'Europe/Bucharest', date_format });
      const { initFormat, fmtDate, fmtDateTime, instantOf } = await import('./format.svelte.js');
      await initFormat();
      expect(fmtDate('2026-12-22T10:20:30.000Z')).toBe(day);
      expect(fmtDateTime('2026-12-22T10:20:30.000Z')).toBe(`${day}, 12:20`);
      expect(instantOf('2026-12-22T12:20')).toBe('2026-12-22T10:20:00.000Z');
    }
  });
});

beforeEach(() => getPublic.mockReset());

describe('localToday', () => {
  it("is the tenant's date, not the UTC one", async () => {
    expect(await todayWith('Europe/Bucharest')).toBe('2026-10-19');
    expect(await todayWith('America/New_York')).toBe('2026-10-18');
  });

  it("falls back to the browser's date for a zone it does not know", async () => {
    const browser = new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(lateEvening);
    expect(await todayWith('Mars/Olympus_Mons')).toBe(browser);
  });
});
