/**
 * The notification sender — rows in `zv_notifications`, then push.
 *
 * ONE writer, deliberately. There were two: this file, reached by every
 * extension through `ctx.internals.sendNotification`, and a second copy in
 * `routes/notifications.ts` that grew the mobile-push call and later the
 * Web Push one. So an extension's notification was written to the database and
 * never left it, while the same notification raised by a flow reached a phone —
 * a difference nothing reported, because both paths "succeeded".
 *
 * `routes/notifications.ts` re-exports what is here.
 */

import { sql } from 'kysely';
import { type Database, getDb } from '../db/index.js';
import { toJsonb } from './jsonb.js';
import { sendPushToUsers } from './push-notifications.js';
import { getCurrentTenantTrx, onAfterCommit } from './tenancy/index.js';
import { isWebPushConfigured, sendWebPushToUsers } from './web-push.js';

export interface NotificationInput {
  user_id: string;
  title: string;
  message: string;
  type?: 'info' | 'success' | 'warning' | 'error';
  action_url?: string;
  source?: string;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  metadata?: Record<string, any>;
}

/**
 * Push deliveries dispatched by `sendNotification`, still running.
 *
 * `sendNotification` returns as soon as the rows are written and does not wait
 * on FCM, APNS or a browser push service — the right behaviour, since a caller
 * writing a notification must not block on somebody else's HTTP endpoint. It
 * leaves a test with nothing to await, and `webhooks.ts` records where that
 * road goes: a 50ms sleep that failed at 52.27ms, then a 2s deadline that
 * failed at 2007ms. Each fix widened the window and kept the race.
 */
const _pushesInFlight = new Set<Promise<unknown>>();

/** Resolve once every push started so far has finished. Test-only. */
export async function _settleNotificationPushes(): Promise<void> {
  // A loop rather than one `Promise.all`: a send can start another, and
  // awaiting the first snapshot would return with the second still running.
  while (_pushesInFlight.size > 0) {
    await Promise.all([..._pushesInFlight]);
  }
}

/**
 * Where a notification's link may point: an http(s) URL, or a path on this
 * origin.
 *
 * The link becomes a click target — the push service worker navigates to it —
 * so `javascript:` and `data:` would be click-to-execute, and `//host` or
 * `/\host` (which browsers read as `//host`) an off-site redirect dressed as an
 * in-app path. Exported so the HTTP route and every in-process sender share it.
 */
export function isSafeActionUrl(url: string): boolean {
  if (url.startsWith('/')) return !url.startsWith('//') && !url.startsWith('/\\');
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

/** Track a fire-and-forget push so `_settleNotificationPushes` can await it. */
function track(p: Promise<unknown>): void {
  _pushesInFlight.add(p);
  void p.finally(() => _pushesInFlight.delete(p));
}

/**
 * FCM, APNS and the browser push services all refuse a payload over 4 KB, so a
 * long message is cut in the push; the whole of it is in the notification row.
 */
function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).toWellFormed()}…`;
}

/**
 * Send a notification to one or more users. Answers the ids it was stored for: one that
 * names no user is left out. Each was inserted on its own and a failure logged, but
 * inside a transaction one failure undoes every insert, so a list with a deleted
 * account in it reached nobody, and the caller was told that it had.
 */
export async function sendNotification(
  // biome-ignore lint/suspicious/noExplicitAny: extensions pass their scoped db handle
  db: any,
  opts: {
    user_id: string | string[];
    title: string;
    /** Extensions may leave it out. */
    message?: string;
    type?: 'info' | 'success' | 'warning' | 'error';
    action_url?: string;
    source?: string;
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    metadata?: Record<string, any>;
  },
): Promise<string[]> {
  // Flows and extensions reach this without the route's schema; an unsafe link
  // is dropped rather than stored, and the notification still goes out.
  let actionUrl = opts.action_url ?? null;
  if (actionUrl !== null && !isSafeActionUrl(actionUrl)) {
    console.warn(`[notifications] dropping an unsafe action_url: ${actionUrl.slice(0, 80)}`);
    actionUrl = null;
  }
  // See lib/jsonb.ts. Measured on a live database before this: 12 of 12 rows held a
  // jsonb string, so `metadata ? 'key'` was false and `metadata->>'key'` NULL for every
  // notification ever written.
  const { rows } = await sql<{ user_id: string }>`
    INSERT INTO zv_notifications (user_id, title, message, type, action_url, source, metadata)
    SELECT id, ${opts.title}, ${opts.message ?? ''}, ${opts.type ?? 'info'}, ${actionUrl},
           ${opts.source ?? null}, ${toJsonb(opts.metadata ?? {})}
      FROM "user" WHERE id = ANY(${[opts.user_id].flat()}::text[])
    RETURNING user_id
  `.execute(db);
  const userIds = rows.map((r) => r.user_id);
  if (userIds.length === 0) return [];

  const push = {
    title: clip(opts.title, 200),
    body: clip(opts.message ?? '', 800),
    data: actionUrl ? { url: actionUrl } : undefined,
  };

  // After the commit, on the pool: the request's transaction ends with its answer,
  // while a push is still on its way, so a dead device could not be removed through
  // it; and a notification that is rolled back must not reach a phone.
  const pushDb: Database = getCurrentTenantTrx() ? getDb() : db;
  onAfterCommit(() => {
    // Nobody waits for a push, so a failure is only logged.
    if (process.env.FCM_SERVICE_ACCOUNT || process.env.APNS_KEY) {
      track(
        sendPushToUsers(pushDb, userIds, push).catch((err: Error) => {
          console.warn(`[notifications] push to ${userIds.length} user(s) failed:`, err.message);
        }),
      );
    }

    // Browser push needs no third-party account, so its own VAPID keys alone decide.
    if (isWebPushConfigured()) {
      track(
        sendWebPushToUsers(pushDb, userIds, push).catch((err: Error) => {
          console.warn(
            `[notifications] web push to ${userIds.length} user(s) failed:`,
            err.message,
          );
        }),
      );
    }
  });
  return userIds;
}
