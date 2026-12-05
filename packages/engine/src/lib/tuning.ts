/**
 * Live instance tuning (ADR 0067): six knobs that were environment variables
 * and are now `zv_settings` rows, written by an instance administrator through
 * `PUT /api/settings/:key` and read on every instance without a restart.
 *
 * Readers call `tuning(key)` synchronously on hot paths, so the values live in
 * memory: loaded at boot, reloaded on every write here and every 30 s (another
 * instance's write lands within that). A row that fails its range is ignored,
 * so the default holds — the route refuses such a value before it is stored.
 *
 * Only values that are safe to change from the Console are here: one that
 * weakens a guarantee, or that is read before the database is, stays an
 * environment variable (ADR 0067 decision 2).
 */

import type { Database } from '../db/index.js';

interface Knob {
  default: number;
  min: number;
  max: number;
  integer: boolean;
}

export const TUNING = {
  max_upload_size_mb: { default: 50, min: 1, max: 10240, integer: true },
  max_ext_body_size_mb: { default: 100, min: 1, max: 10240, integer: true },
  query_cache_ttl_seconds: { default: 10, min: 0, max: 3600, integer: true },
  /** 0 keeps every row. */
  request_log_retention_days: { default: 30, min: 0, max: 3650, integer: true },
  /** Share of successful requests logged; errors always are. */
  request_log_sample_rate: { default: 1, min: 0, max: 1, integer: false },
  slow_query_threshold_ms: { default: 200, min: 0, max: 600000, integer: true },
} as const satisfies Record<string, Knob>;

export type TuningKey = keyof typeof TUNING;

let current: Partial<Record<TuningKey, number>> = {};
/** Tests only: wins over the stored values and survives a reload. */
let forTests: Partial<Record<TuningKey, number>> = {};

export function _setTuningForTests(values: Partial<Record<TuningKey, number>>): void {
  forTests = values;
}

export function isTuningKey(key: string): key is TuningKey {
  return Object.hasOwn(TUNING, key);
}

/** The value as stored and served, or null when it is out of range. */
export function parseTuning(key: TuningKey, value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  const knob: Knob = TUNING[key];
  if (knob.integer && !Number.isInteger(n)) return null;
  return n >= knob.min && n <= knob.max ? n : null;
}

export function tuning(key: TuningKey): number {
  return forTests[key] ?? current[key] ?? TUNING[key].default;
}

export async function refreshTuning(db: Database): Promise<void> {
  const rows = await db
    .selectFrom('zv_settings')
    .select(['key', 'value'])
    .where('key', 'in', Object.keys(TUNING))
    .execute();
  const next: Partial<Record<TuningKey, number>> = {};
  for (const row of rows) {
    if (!isTuningKey(row.key)) continue;
    const v = parseTuning(row.key, row.value);
    if (v !== null) next[row.key] = v;
  }
  current = next;
}

/** At boot: load once, then every 30 s. A failed reload keeps the last values. */
export async function startTuningRefresh(db: Database): Promise<void> {
  await refreshTuning(db);
  setInterval(() => {
    refreshTuning(db).catch((err) =>
      console.warn(`[tuning] reload failed, keeping the last values: ${String(err)}`),
    );
  }, 30_000).unref();
}
