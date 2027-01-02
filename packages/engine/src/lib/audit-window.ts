/** How long each audit chain is kept: the operator's settings (ADR 0060 decision 4). */

/**
 * The longest window a knob may name: a hundred years. Postgres reads the window
 * as an int, and one past 2147483647 made every purge on it throw — caught and
 * only warned, so nothing was ever purged and nothing said why but a warning.
 */
const MAX_RETENTION_DAYS = 36500;

/** Whole days, 0 to a hundred years; anything else is not a window. */
const isRetentionDays = (raw: string) => /^\d+$/.test(raw) && Number(raw) <= MAX_RETENTION_DAYS;

/**
 * A retention knob in whole days; 0 keeps forever. Anything else purges
 * nothing: `parseInt('1y')` is 1, so a value written as a duration purged every
 * row older than a day. Deleting on a value nobody meant is the one wrong way to
 * fail.
 */
function retentionDaysFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  if (isRetentionDays(raw)) return Number(raw);
  console.warn(
    `[GC] ${name}=${JSON.stringify(raw)} is not a whole number of days up to ` +
      `${MAX_RETENTION_DAYS}; nothing is purged.`,
  );
  return 0;
}

const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * `AUDIT_LOG_RETENTION_TENANT_DAYS`: `<tenant id>=<days>,…`, each a whole
 * number of days up to `MAX_RETENTION_DAYS` (0 keeps that tenant's trail). A tenant id, not a slug: the
 * window must still hold for a purged tenant's rows, which outlive its slug.
 * null when any entry is malformed: an entry nobody can read may be the one
 * meant to keep a tenant's trail longer, so the audit purge does nothing.
 */
export function tenantRetentionDaysFromEnv(): Map<string, number> | null {
  const raw = process.env.AUDIT_LOG_RETENTION_TENANT_DAYS?.trim() ?? '';
  const out = new Map<string, number>();
  for (const entry of raw.split(',')) {
    if (entry.trim() === '') continue;
    const m = /^\s*([0-9a-fA-F-]{36})\s*=\s*(\d+)\s*$/.exec(entry);
    const id = m?.[1]?.toLowerCase();
    if (!m?.[2] || !id || !TENANT_ID.test(id) || !isRetentionDays(m[2]) || out.has(id)) {
      console.warn(
        `[GC] AUDIT_LOG_RETENTION_TENANT_DAYS entry ${JSON.stringify(entry.trim())} is not ` +
          `\`<tenant id>=<whole days up to ${MAX_RETENTION_DAYS}>\` (or names a tenant twice); ` +
          'no audit row is purged.',
      );
      return null;
    }
    out.set(id, Number(m[2]));
  }
  return out;
}

/**
 * A chain's retention window in days by the operator's settings, 0 keeping it
 * all; null when they cannot be read, and then nothing is purged.
 */
export function auditWindows(): ((tenantId: string | null) => number) | null {
  const instance = retentionDaysFromEnv('AUDIT_LOG_RETENTION_DAYS', 365);
  const tenants = tenantRetentionDaysFromEnv();
  return tenants && ((id) => (id === null ? undefined : tenants.get(id)) ?? instance);
}
