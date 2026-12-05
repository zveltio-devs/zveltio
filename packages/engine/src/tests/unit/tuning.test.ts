import { afterEach, describe, expect, it } from 'bun:test';
import type { Database } from '../../db/index.js';
import { parseTuning, refreshTuning, tuning } from '../../lib/tuning.js';

/** A db whose zv_settings read returns `rows`. */
function dbWith(rows: { key: string; value: unknown }[]): Database {
  const q = {
    select: () => q,
    where: () => q,
    execute: async () => rows,
  };
  return { selectFrom: () => q } as unknown as Database;
}

afterEach(() => refreshTuning(dbWith([])));

describe('tuning (ADR 0067)', () => {
  it('refuses what is out of range, fractional for a whole number, or not a number', () => {
    expect(parseTuning('max_upload_size_mb', 0)).toBeNull();
    expect(parseTuning('max_upload_size_mb', 10241)).toBeNull();
    expect(parseTuning('max_upload_size_mb', 1.5)).toBeNull();
    expect(parseTuning('max_upload_size_mb', '1e3')).toBe(1000);
    expect(parseTuning('max_upload_size_mb', '')).toBeNull();
    expect(parseTuning('max_upload_size_mb', null)).toBeNull();
    expect(parseTuning('max_upload_size_mb', true)).toBeNull();
    expect(parseTuning('request_log_sample_rate', 0.25)).toBe(0.25);
    expect(parseTuning('request_log_sample_rate', 1.01)).toBeNull();
    expect(parseTuning('slow_query_threshold_ms', 0)).toBe(0);
  });

  it('reads the stored value, and the default for a missing or bad row', async () => {
    expect(tuning('query_cache_ttl_seconds')).toBe(10);
    await refreshTuning(
      dbWith([
        { key: 'query_cache_ttl_seconds', value: 0 },
        { key: 'max_upload_size_mb', value: -1 },
      ]),
    );
    expect(tuning('query_cache_ttl_seconds')).toBe(0);
    expect(tuning('max_upload_size_mb')).toBe(50);
    await refreshTuning(dbWith([]));
    expect(tuning('query_cache_ttl_seconds')).toBe(10);
  });
});
