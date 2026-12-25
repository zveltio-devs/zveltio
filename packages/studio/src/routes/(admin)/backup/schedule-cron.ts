/** The two schedules the form offers by name; any other expression is `custom`. */
export interface When {
  every: 'day' | 'week' | 'custom';
  /** `HH:MM`, on the server's clock. */
  time: string;
  /** 0 is Sunday, as in cron. */
  weekday: number;
  cron: string;
}

export function cronOf(w: When): string {
  if (w.every === 'custom') return w.cron.trim();
  const [h, min] = w.time.split(':').map(Number);
  return `${min} ${h} * * ${w.every === 'week' ? w.weekday : '*'}`;
}

export function whenOf(cron: string): When {
  const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[0-7])$/.exec(cron.trim());
  if (!m || Number(m[1]) > 59 || Number(m[2]) > 23)
    return { every: 'custom', time: '03:00', weekday: 1, cron };
  return {
    every: m[3] === '*' ? 'day' : 'week',
    time: `${m[2]!.padStart(2, '0')}:${m[1]!.padStart(2, '0')}`,
    weekday: m[3] === '*' ? 1 : Number(m[3]) % 7,
    cron,
  };
}
