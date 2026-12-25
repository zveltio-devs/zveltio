import { fromWallClock } from '@zveltio/ui/dates';

/** Ban helpers for the users screen (ADR 0066): who counts as barred, what the dialog sends. */

export interface BanFields {
  banned?: boolean | null;
  banned_until?: string | null;
}

/** Barred = banned AND (no end OR the end is still ahead). A lapsed ban counts for nothing. */
export function isBarred(u: BanFields, now = Date.now()): boolean {
  if (!u.banned) return false;
  if (!u.banned_until) return true;
  return new Date(u.banned_until).getTime() > now;
}

/**
 * Body of `POST /api/users/:id/ban`. `localUntil` is the value of a
 * `datetime-local` input (no zone); it is read in `timezone`, the zone the
 * screen shows dates in, and sent as ISO.
 * Returns an error key when the end is unusable.
 */
export function banBody(
  permanent: boolean,
  localUntil: string,
  reason: string,
  timezone?: string,
  now = Date.now(),
): { body: { until?: string; reason?: string } } | { error: 'invalid' | 'past' } {
  const body: { until?: string; reason?: string } = {};
  if (!permanent) {
    const t = fromWallClock(localUntil, timezone)?.getTime();
    if (t === undefined) return { error: 'invalid' };
    if (t <= now) return { error: 'past' };
    body.until = new Date(t).toISOString();
  }
  const r = reason.trim();
  if (r) body.reason = r.slice(0, 500);
  return { body };
}
