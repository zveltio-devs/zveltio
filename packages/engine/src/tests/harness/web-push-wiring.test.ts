/**
 * That `sendNotification` is WIRED to the web push sender.
 *
 * `sendWebPush` and `encryptPayload` have their own unit coverage, and all of
 * it stays green while nothing calls them — which is the state this section
 * found: `zv_push_subscriptions` had a writer, a deleter, and no reader at all,
 * so a browser that subscribed was answered 201 and then heard nothing for the
 * life of the install. A unit test of the sender cannot notice that. This one
 * writes a subscription, sends a notification, and counts what left the process.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { createMemberSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';
import { _settleNotificationPushes, sendNotification } from '../../routes/notifications.js';
// The path extensions are handed through `ctx.internals` — a second copy for a
// long time, and the copy that sent nothing.
import { sendNotification as extensionSendNotification } from '../../lib/notifications.js';

import { _setPushRetryDelaysForTests } from '../../lib/push-notifications.js';
import { withTenantIsolation } from '../../lib/tenancy/index.js';

const d = harnessAvailable() ? describe : describe.skip;

// A real, matching P-256 pair: a mismatched one signs something a push service
// would reject, so the fixture has to be genuine even though fetch is stubbed.
const VAPID_PUBLIC =
  'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8';
const VAPID_PRIVATE = 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw';
const P256DH =
  'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4';
const AUTH_SECRET = 'BTBZMqHH6r4Tts7J_aSIgg';

const STAMP = Date.now();
const TENANT = '00000000-0000-0000-0000-000000000001';
const ENDPOINT = `https://93.184.216.34/wiring-${STAMP}`;

d('sendNotification delivers web push (in-process)', () => {
  let db: Database;
  let userId = '';
  let originalFetch: typeof fetch;
  let posted: string[] = [];
  let sizes: number[] = [];
  const envBefore = {
    pub: process.env.VAPID_PUBLIC_KEY,
    priv: process.env.VAPID_PRIVATE_KEY,
    sub: process.env.VAPID_SUBJECT,
  };

  /**
   * Resolve once the fire-and-forget send has finished — deterministically.
   *
   * A 50ms sleep here passed alone and failed in the full file, which is the
   * race `webhooks.ts` already paid for twice. Nothing is timed any more.
   */
  const settle = _settleNotificationPushes;

  beforeAll(async () => {
    const harness = await getTestApp();
    db = harness.db;
    // Its own user: borrowing the newest row in "user" made the file depend on
    // some earlier file having signed one up — on a fresh database there is
    // none and beforeAll threw.
    ({ userId } = await createMemberSession(harness.app, db));

    process.env.VAPID_PUBLIC_KEY = VAPID_PUBLIC;
    process.env.VAPID_PRIVATE_KEY = VAPID_PRIVATE;
    process.env.VAPID_SUBJECT = 'mailto:ops@example.com';

    await sql`
      INSERT INTO zv_push_subscriptions (user_id, endpoint, p256dh, auth)
      VALUES (${userId}, ${ENDPOINT}, ${P256DH}, ${AUTH_SECRET})
    `.execute(db);
  });

  afterEach(() => {
    if (originalFetch) globalThis.fetch = originalFetch;
  });

  afterAll(async () => {
    // Restore rather than delete: another file in this process may rely on it.
    if (envBefore.pub === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = envBefore.pub;
    if (envBefore.priv === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = envBefore.priv;
    if (envBefore.sub === undefined) delete process.env.VAPID_SUBJECT;
    else process.env.VAPID_SUBJECT = envBefore.sub;

    if (!db) return;
    await sql`DELETE FROM zv_push_subscriptions WHERE endpoint LIKE ${`https://93.184.216.34/wiring-${STAMP}%`}`
      .execute(db)
      .catch(() => {});
    await sql`DELETE FROM zv_notifications WHERE title = ${`wiring-${STAMP}`}`
      .execute(db)
      .catch(() => {});
  });

  function stub(status: number): void {
    originalFetch = globalThis.fetch;
    posted = [];
    sizes = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      posted.push(String(input));
      if (init?.body instanceof Uint8Array) sizes.push(init.body.length);
      return { status, ok: status < 400, headers: new Headers(), text: async () => '' } as Response;
    }) as unknown as typeof fetch;
  }

  it('posts to the subscriber’s endpoint', async () => {
    stub(201);
    await sendNotification(db, {
      user_id: userId,
      title: `wiring-${STAMP}`,
      message: 'hello',
      action_url: '/intranet/notifications',
    });
    await settle();
    expect(posted).toContain(ENDPOINT);
  });

  it('delivers for an extension too, through ctx.internals', async () => {
    // `ctx.internals.sendNotification` is `lib/notifications.ts`. While that was
    // a separate copy it wrote the row and sent nothing, so an extension's
    // notification never reached a phone or a browser and nothing said so.
    stub(201);
    await extensionSendNotification(db, {
      user_id: userId,
      title: `wiring-${STAMP}`,
      message: 'from an extension',
    });
    await settle();
    expect(posted).toContain(ENDPOINT);
  });

  it('cuts a long message to what a push service takes, and stores all of it', async () => {
    stub(201);
    const message = 'ș€'.repeat(1000);
    await sendNotification(db, { user_id: userId, title: `wiring-${STAMP}`, message });
    await settle();
    expect(posted).toContain(ENDPOINT);
    expect(sizes).toHaveLength(1);
    expect(sizes[0]).toBeLessThanOrEqual(4096);
    const row = await db
      .selectFrom('zv_notifications')
      .select('message')
      .where('user_id', '=', userId)
      .where('message', '=', message)
      .executeTakeFirst();
    expect(row?.message).toBe(message);
  });

  it('removes a subscription the push service says is gone', async () => {
    const gone = `${ENDPOINT}-gone`;
    await sql`
      INSERT INTO zv_push_subscriptions (user_id, endpoint, p256dh, auth)
      VALUES (${userId}, ${gone}, ${P256DH}, ${AUTH_SECRET})
    `.execute(db);

    stub(410); // "this subscription is gone"
    await sendNotification(db, { user_id: userId, title: `wiring-${STAMP}`, message: 'x' });
    await settle();

    expect(posted).toContain(gone); // else the assertion below passes for free

    const left = await sql<{ endpoint: string }>`
      SELECT endpoint FROM zv_push_subscriptions WHERE endpoint = ${gone}
    `.execute(db);
    expect(left.rows).toHaveLength(0);
  });

  it('keeps a subscription when the failure is not about it', async () => {
    const kept = `${ENDPOINT}-kept`;
    await sql`
      INSERT INTO zv_push_subscriptions (user_id, endpoint, p256dh, auth)
      VALUES (${userId}, ${kept}, ${P256DH}, ${AUTH_SECRET})
    `.execute(db);

    stub(500); // the push service is having a bad day; the browser is fine
    _setPushRetryDelaysForTests([]);
    try {
      await sendNotification(db, { user_id: userId, title: `wiring-${STAMP}`, message: 'x' });
      await settle();
    } finally {
      _setPushRetryDelaysForTests([2_000, 15_000]);
    }

    expect(posted).toContain(kept); // else the assertion below passes for free

    const left = await sql<{ endpoint: string }>`
      SELECT endpoint FROM zv_push_subscriptions WHERE endpoint = ${kept}
    `.execute(db);
    expect(left.rows).toHaveLength(1);
  });

  it('waits for the commit, and can still remove a dead subscription after it', async () => {
    const dead = `${ENDPOINT}-dead`;
    await sql`
      INSERT INTO zv_push_subscriptions (user_id, endpoint, p256dh, auth)
      VALUES (${userId}, ${dead}, ${P256DH}, ${AUTH_SECRET})
    `.execute(db);
    const note = { user_id: userId, title: `wiring-${STAMP}`, message: 'x' };
    stub(410);

    // Rolled back: there is no notification, so nothing reaches the phone.
    await expect(
      withTenantIsolation(TENANT, async (trx) => {
        await sendNotification(trx, note);
        throw new Error('undo');
      }),
    ).rejects.toThrow('undo');
    await settle();
    expect(posted).toEqual([]);

    let before = -1;
    await withTenantIsolation(TENANT, async (trx) => {
      await sendNotification(trx, note);
      before = posted.length;
    });
    await settle();
    expect(before).toBe(0);
    expect(posted).toContain(dead);
    const left = await sql`
      SELECT 1 FROM zv_push_subscriptions WHERE endpoint = ${dead}`.execute(db);
    expect(left.rows).toHaveLength(0);
  });
});
