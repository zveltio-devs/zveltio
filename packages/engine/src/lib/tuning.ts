/**
 * Live instance tuning (ADR 0067): knobs, six of them environment variables
 * once, that are `zv_settings` rows, written by an instance administrator through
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
import { toJsonb } from './jsonb.js';

interface Knob {
  default: number;
  min: number;
  max: number;
  integer: boolean;
}

export const TUNING = {
  /** The largest file, by any route. */
  max_upload_size_mb: { default: 50, min: 1, max: 10240, integer: true },
  /**
   * The largest file sent in one request (`POST /api/storage/upload`), which
   * the engine holds in memory whole; a resumable upload costs one part
   * whatever its size (ADR 0083 d11). `max_upload_size_mb` applies too.
   */
  max_request_upload_size_mb: { default: 50, min: 1, max: 10240, integer: true },
  max_ext_body_size_mb: { default: 100, min: 1, max: 10240, integer: true },
  query_cache_ttl_seconds: { default: 10, min: 0, max: 3600, integer: true },
  /** Finished flow runs and their dead letters; 0 keeps every one. */
  flow_run_retention_days: { default: 0, min: 0, max: 36500, integer: true },
  /**
   * How long a session lives without use (lib/session-expiry.ts). The default is
   * the maximum: longer would weaken a guarantee (ADR 0067 decision 2), and
   * better-auth keeps a user's "revoked before" mark for 7 days only.
   */
  session_expiry_hours: { default: 168, min: 1, max: 168, integer: true },
  /** 0 keeps every row. */
  request_log_retention_days: { default: 30, min: 0, max: 36500, integer: true },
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

const MB = 1024 * 1024;

/** The variable each setting replaced, and how its value converts. */
const REPLACED: Partial<Record<TuningKey, [string, (raw: string) => number]>> = {
  max_upload_size_mb: ['MAX_UPLOAD_BYTES', (r) => Math.ceil(Number(r) / MB)],
  max_ext_body_size_mb: ['MAX_EXT_BODY_BYTES', (r) => Math.ceil(Number(r) / MB)],
  query_cache_ttl_seconds: ['QUERY_CACHE_TTL_SECONDS', Number],
  request_log_retention_days: ['REQUEST_LOG_RETENTION_DAYS', Number],
  request_log_sample_rate: ['REQUEST_LOG_SAMPLE_RATE', Number],
  slow_query_threshold_ms: ['SLOW_QUERY_THRESHOLD_MS', Number],
};

/**
 * An upgrade must not change what an operator configured: a variable still set
 * becomes the setting once, when no row exists yet. Without it a
 * `REQUEST_LOG_RETENTION_DAYS=0` (keep) fell to the default 30 and the next GC
 * purged the history. A value out of range is not carried; the boot warning
 * still names the variable either way.
 */
export async function seedTuningFromEnv(
  db: Database,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  for (const [key, [name, convert]] of Object.entries(REPLACED) as [
    TuningKey,
    [string, (raw: string) => number],
  ][]) {
    const raw = env[name]?.trim();
    if (!raw) continue;
    const value = parseTuning(key, convert(raw));
    if (value === null) {
      console.warn(
        `[tuning] ${name}=${JSON.stringify(raw)} is out of range for \`${key}\`; not carried.`,
      );
      continue;
    }
    await db
      .insertInto('zv_settings')
      .values({ key, value: toJsonb(value), updated_at: new Date() })
      .onConflict((oc) => oc.column('key').doNothing())
      .execute();
  }
}

/** At boot: carry the old variables, load once, then every 30 s. A failed reload keeps the last values. */
export async function startTuningRefresh(db: Database): Promise<void> {
  await seedTuningFromEnv(db);
  await refreshTuning(db);
  setInterval(() => {
    refreshTuning(db).catch((err) =>
      console.warn(`[tuning] reload failed, keeping the last values: ${String(err)}`),
    );
  }, 30_000).unref();
}
