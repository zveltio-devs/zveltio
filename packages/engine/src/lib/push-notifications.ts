/**
 * Mobile push notifications: FCM (Android/Web) and APNS (iOS).
 *
 * Env vars:
 *   FCM_SERVICE_ACCOUNT  the JSON key of a Google service account of the Firebase
 *                        project, as downloaded (FCM_SERVICE_ACCOUNT_FILE names it)
 *   APNS_KEY             PEM-encoded APNS auth key (ES256, p8 format)
 *   APNS_KEY_ID          10-char key ID from the Apple Developer console
 *   APNS_TEAM_ID         10-char Apple Developer team ID
 *   APNS_BUNDLE_ID       App bundle ID (e.g. com.example.app)
 *   APNS_PRODUCTION      'true' for production APNS, default is sandbox
 */

import type { Database } from '../db/index.js';
import { tracedCall } from './runtime/index.js';

export interface PushPayload {
  title: string;
  body: string;
  data?: Record<string, string>;
  badge?: number;
  sound?: string;
}

/** A POST to a push provider, seen in a trace by its host: APNS has the device token in the path. */
const post = (url: string, init: Omit<BunFetchRequestInit, 'method'>) =>
  tracedCall('POST', url, () => fetch(url, { ...init, method: 'POST' }));

/**
 * What the provider said, not merely whether it worked.
 *
 * `sendPushToUser` deletes the device's `zvd_push_tokens` row when a send
 * fails. A boolean cannot say WHY it failed, so every reason collapsed into
 * "delete the token": an FCM 5xx, an expired credential, a network blip, each
 * one permanently unsubscribed every device it touched.
 *
 * Only the provider saying the TOKEN is dead may remove it. `unavailable` is a
 * provider that cannot take it now: the same push may land a moment later.
 */
type PushVerdict = 'sent' | 'invalid-token' | 'unavailable' | 'failed';

/** Waits before the second and the third try. */
let _retryDelays: readonly number[] = [2_000, 15_000];

/**
 * Send, and again while the service is unavailable. In this process only: a push
 * is a hint beside the stored notification, so one lost to a restart is not owed.
 */
export async function sendWithRetries<V extends string>(
  send: () => Promise<V | 'unavailable'>,
): Promise<V | 'unavailable'> {
  let verdict = await send();
  for (const ms of _retryDelays) {
    if (verdict !== 'unavailable') break;
    await Bun.sleep(ms);
    verdict = await send();
  }
  return verdict;
}

/** An HTTP answer that says "later": throttled, or the service is broken. */
export const isUnavailable = (status: number): boolean => status === 429 || status >= 500;

/**
 * A request that got no answer. A connection that failed, which carries a code
 * (`ConnectionRefused`), may go again. One that timed out may have landed, and a
 * second would show twice; a key that does not sign never will.
 */
export const unanswered = (err: unknown): 'unavailable' | 'failed' =>
  typeof (err as { code?: unknown })?.code === 'string' ? 'unavailable' : 'failed';

// ── Signed tokens (JWT), for both providers ──────────────────────────────────

const JWT_KEYS = {
  ES256: {
    key: { name: 'ECDSA', namedCurve: 'P-256' },
    sign: { name: 'ECDSA', hash: 'SHA-256' },
  },
  RS256: {
    key: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    sign: { name: 'RSASSA-PKCS1-v1_5' },
  },
} as const;

async function signJwt(
  header: { alg: keyof typeof JWT_KEYS; kid?: string },
  claims: Record<string, unknown>,
  pem: string,
): Promise<string> {
  const encode = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const input = `${encode(header)}.${encode(claims)}`;
  // An env file keeps a PEM on one line, its breaks written as `\n`.
  const der = Uint8Array.from(
    atob(pem.replace(/-----(BEGIN|END) PRIVATE KEY-----|\\n|\s/g, '')),
    (c) => c.charCodeAt(0),
  );
  const { key: algorithm, sign } = JWT_KEYS[header.alg];
  const key = await crypto.subtle.importKey('pkcs8', der, algorithm, false, ['sign']);
  const signature = await crypto.subtle.sign(sign, key, new TextEncoder().encode(input));
  return `${input}.${Buffer.from(signature).toString('base64url')}`;
}

// ── FCM (Firebase Cloud Messaging, HTTP v1) ──────────────────────────────────

/** Google cannot answer now, which says nothing about the credential. */
class BusyError extends Error {}

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

function serviceAccount(): ServiceAccount | null {
  const raw = process.env.FCM_SERVICE_ACCOUNT;
  if (!raw) return null;
  try {
    const a = JSON.parse(raw) as Partial<ServiceAccount> | null;
    if (a?.project_id && a.client_email && a.private_key) return a as ServiceAccount;
  } catch {
    /* said below, without the parser's message: it may quote the key */
  }
  console.warn(
    '[push:fcm] FCM_SERVICE_ACCOUNT is not a service account key: it must be the JSON file ' +
      'Google gives, with project_id, client_email and private_key',
  );
  return null;
}

/** Shared by the sends of a burst: the first one asks Google, the others wait for it. */
let _fcmToken: { account: string; token: Promise<string>; until: number } | null = null;

/** The access token of a service account; kept until five minutes before it expires. */
function fcmAccessToken(account: ServiceAccount): Promise<string> {
  const id = `${account.client_email} ${account.private_key}`;
  if (_fcmToken && _fcmToken.account === id && Date.now() < _fcmToken.until) {
    return _fcmToken.token;
  }
  const entry = { account: id, token: requestToken(), until: Number.POSITIVE_INFINITY };
  _fcmToken = entry;
  entry.token.catch(() => {
    if (_fcmToken === entry) _fcmToken = null;
  });
  return entry.token;

  async function requestToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const assertion = await signJwt(
      { alg: 'RS256' },
      {
        iss: account.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: GOOGLE_TOKEN_URL,
        iat: now,
        exp: now + 3600,
      },
      account.private_key,
    );
    const res = await post(GOOGLE_TOKEN_URL, {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const text = `Google refused the service account: ${await res.text()}`;
      throw isUnavailable(res.status) ? new BusyError(text) : new Error(text);
    }
    const { access_token, expires_in } = (await res.json()) as {
      access_token: string;
      expires_in: number;
    };
    entry.until = Date.now() + (expires_in - 300) * 1000;
    return access_token;
  }
}

/** The parts of an FCM error answer that say whether the token is dead. */
interface FcmError {
  error?: {
    details?: { errorCode?: string; fieldViolations?: { field?: string }[] }[];
  };
}

/** FCM's `UNREGISTERED`, or a 400 that names the token itself as malformed. */
const fcmTokenIsDead = (body: FcmError | null): boolean =>
  (body?.error?.details ?? []).some(
    (d) =>
      d.errorCode === 'UNREGISTERED' ||
      d.fieldViolations?.some((v) => v.field === 'message.token') === true,
  );

async function sendFcm(token: string, payload: PushPayload): Promise<PushVerdict> {
  const account = serviceAccount();
  if (!account) return 'failed';

  try {
    let access: string;
    try {
      access = await fcmAccessToken(account);
    } catch (err) {
      console.warn('[push:fcm] no access token:', err);
      return err instanceof BusyError ? 'unavailable' : unanswered(err);
    }
    const sound = payload.sound ?? 'default';
    const res = await post(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.project_id)}/messages:send`,
      {
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${access}` },
        body: JSON.stringify({
          message: {
            token,
            notification: { title: payload.title, body: payload.body },
            data: payload.data,
            android: { notification: { sound } },
            // An iOS app that registers through Firebase.
            apns: { payload: { aps: { sound, badge: payload.badge } } },
          },
        }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (res.ok) return 'sent';
    const text = await res.text();
    console.warn(`[push:fcm] HTTP ${res.status}: ${text}`);
    // The access token was refused (the key was revoked): ask for another next time.
    if (res.status === 401) _fcmToken = null;
    let body: FcmError | null = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* a proxy's page: says nothing about this token */
    }
    if (fcmTokenIsDead(body)) return 'invalid-token';
    return isUnavailable(res.status) ? 'unavailable' : 'failed';
  } catch (err) {
    console.warn('[push:fcm] request failed:', err);
    return unanswered(err);
  }
}

// ── APNS (Apple Push Notification Service), token-based auth ─────────────────

/**
 * APNS `reason` values that mean the device token itself is gone. Not
 * `BadDeviceToken` or `DeviceTokenNotForTopic`: a good token gets those from the
 * wrong server (`APNS_PRODUCTION`) or the wrong `APNS_BUNDLE_ID`, and one wrong
 * setting would unsubscribe every iPhone.
 */
const APNS_DEAD_TOKEN = new Set(['Unregistered', 'ExpiredToken']);

let _apnsJwt: { token: string; issuedAt: number } | null = null;

async function getApnsJwt(): Promise<string | null> {
  const keyPem = process.env.APNS_KEY;
  const keyId = process.env.APNS_KEY_ID;
  const teamId = process.env.APNS_TEAM_ID;
  if (!keyPem || !keyId || !teamId) return null;

  const now = Math.floor(Date.now() / 1000);
  // Reuse token for up to 55 minutes (APNS tokens valid for 1 hour)
  if (_apnsJwt && now - _apnsJwt.issuedAt < 55 * 60) return _apnsJwt.token;

  try {
    const token = await signJwt({ alg: 'ES256', kid: keyId }, { iss: teamId, iat: now }, keyPem);
    _apnsJwt = { token, issuedAt: now };
    return token;
  } catch (err) {
    console.warn('[push:apns] JWT generation failed:', err);
    return null;
  }
}

async function sendApns(token: string, payload: PushPayload): Promise<PushVerdict> {
  const jwt = await getApnsJwt();
  // Our configuration, not the device's token: never a reason to unsubscribe it.
  if (!jwt) return 'failed';

  const bundleId = process.env.APNS_BUNDLE_ID;
  if (!bundleId) {
    console.warn('[push:apns] APNS_BUNDLE_ID not set');
    return 'failed';
  }

  const host =
    process.env.APNS_PRODUCTION === 'true' ? 'api.push.apple.com' : 'api.sandbox.push.apple.com';

  try {
    const res = await post(`https://${host}/3/device/${token}`, {
      // APNS speaks HTTP/2 only; without this the TLS handshake fails.
      protocol: 'http2',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `bearer ${jwt}`,
        'apns-topic': bundleId,
        'apns-push-type': 'alert',
      },
      body: JSON.stringify({
        aps: {
          alert: { title: payload.title, body: payload.body },
          badge: payload.badge,
          sound: payload.sound ?? 'default',
        },
        ...payload.data,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status !== 200) {
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const err = (await res.json().catch(() => ({}))) as any;
      const reason = err.reason as string | undefined;
      console.warn(`[push:apns] HTTP ${res.status}: ${reason ?? 'unknown'}`);
      // 410 is Apple's "this token is gone". Everything else (5xx, throttling, a
      // bad JWT, a wrong setting) is about us.
      if (res.status === 410 || (reason !== undefined && APNS_DEAD_TOKEN.has(reason))) {
        return 'invalid-token';
      }
      return isUnavailable(res.status) ? 'unavailable' : 'failed';
    }
    return 'sent';
  } catch (err) {
    console.warn('[push:apns] request failed:', err);
    return unanswered(err);
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

export async function sendPushToUser(
  db: Database,
  userId: string,
  payload: PushPayload,
): Promise<{ sent: number; failed: number }> {
  const tokens = (await db
    .selectFrom('zvd_push_tokens')
    .select(['id', 'token', 'platform'])
    .where('user_id', '=', userId)
    .execute()) as { id: string; token: string; platform: string }[];

  if (tokens.length === 0) return { sent: 0, failed: 0 };

  let sent = 0;
  let failed = 0;
  const staleTokens: string[] = [];

  await Promise.allSettled(
    tokens.map(async ({ id, token, platform }) => {
      let verdict: PushVerdict = 'failed';
      if (platform === 'fcm' || platform === 'web') {
        verdict = await sendWithRetries(() => sendFcm(token, payload));
      } else if (platform === 'apns') {
        verdict = await sendWithRetries(() => sendApns(token, payload));
      }
      if (verdict === 'sent') {
        sent++;
      } else {
        failed++;
        // Only when the provider says the TOKEN is dead. The comment here used
        // to claim this, while the code deleted on every failure — so an FCM
        // 5xx, an expired server key or a network blip unsubscribed every
        // device it touched, permanently.
        if (verdict === 'invalid-token') staleTokens.push(id);
      }
    }),
  );

  // Remove stale tokens (e.g. app uninstalled) — non-blocking.
  // Repeated failure here means we keep re-sending to dead tokens,
  // burning FCM/APNS quota — log so the trend is visible.
  if (staleTokens.length > 0) {
    db.deleteFrom('zvd_push_tokens')
      .where('id', 'in', staleTokens)
      .execute()
      .catch((err: Error) => {
        console.warn(
          `[push-notifications] stale-token cleanup (${staleTokens.length}) failed:`,
          err.message,
        );
      });
  }

  return { sent, failed };
}

export async function sendPushToUsers(
  db: Database,
  userIds: string[],
  payload: PushPayload,
): Promise<{ sent: number; failed: number }> {
  const results = await Promise.allSettled(userIds.map((uid) => sendPushToUser(db, uid, payload)));
  return results.reduce(
    (acc, r) => {
      if (r.status === 'fulfilled') {
        acc.sent += r.value.sent;
        acc.failed += r.value.failed;
      }
      return acc;
    },
    { sent: 0, failed: 0 },
  );
}

/** Test-only — never import outside src/tests/. */
export function _setPushRetryDelaysForTests(ms: readonly number[]): void {
  _retryDelays = ms;
}

/** Test-only — never import outside src/tests/. */
export function _resetPushTokensForTests(): void {
  _apnsJwt = null;
  _fcmToken = null;
}
