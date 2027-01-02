/**
 * POST /api/users/:id/ban and /unban (ADR 0066 decision 3). Before, no route let
 * an administrator bar a user: the answers to a compromised account were erasing
 * it or an IdP over SCIM, and nothing but raw SQL lifted an imported ban.
 *
 * An instance administrator, by session, with a step-up bound to the act and the
 * user; never god, never the caller. A ban ends the user's sessions and keys at
 * commit and is the administrator's (`ban_source = 'admin'`); unban lifts a ban
 * whoever placed it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { generateApiKey, hashApiKey } from '../../lib/security/index.js';
import {
  DEFAULT_TENANT_ID,
  getEnforcer,
  invalidateUserPermCache,
  withTenantIsolation,
} from '../../lib/tenancy/index.js';
import {
  asEveryTenant,
  asKeyIssuer,
  createMemberSession,
  createSteppedUpGod,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';
import { identityAs } from '../../testing/identity-as.js';

const d = harnessAvailable() ? describe : describe.skip;
const PASSWORD = 'HarnessMember123!';
const KEY_NAME = `ban-${crypto.randomUUID().slice(0, 8)}`;
const DAY = 24 * 3600_000;

d('administrator ban and unban', () => {
  let app: Hono;
  let db: Database;
  let god: Awaited<ReturnType<typeof createSteppedUpGod>>;
  let godId: string;
  const req = (path: string, init?: RequestInit) => app.request(path, init);

  const send = (
    verb: 'ban' | 'unban',
    id: string,
    headers: Record<string, string>,
    body?: unknown,
  ) =>
    req(`/api/users/${id}/${verb}`, {
      method: 'POST',
      // No body at all is a ban for good: no Content-Type, nothing to parse.
      headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const asGod = async (verb: 'ban' | 'unban', id: string, body?: unknown) =>
    send(verb, id, { cookie: god.cookie, ...(await god.stepUp(`user.${verb}:${id}`)) }, body);

  const signIn = async (email: string) =>
    (
      await req('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: PASSWORD }),
      })
    ).status;
  const me = async (cookie: string) => (await req('/api/me', { headers: { cookie } })).status;

  const row = async (id: string) =>
    (
      await sql<{
        banned: boolean | null;
        ban_source: string | null;
        banned_until: Date | null;
        sessions: number;
      }>`SELECT banned, ban_source, banned_until,
                (SELECT count(*)::int FROM session WHERE "userId" = u.id) AS sessions
           FROM "user" u WHERE id = ${id}`.execute(db)
    ).rows[0]!;

  const addDevices = async (userId: string) => {
    await sql`INSERT INTO zv_push_subscriptions (user_id, endpoint, p256dh, auth)
              VALUES (${userId}, ${`https://push.example.com/${crypto.randomUUID()}`}, 'x', 'x')`.execute(
      db,
    );
    await sql`INSERT INTO zvd_push_tokens (user_id, token, platform)
              VALUES (${userId}, ${crypto.randomUUID()}, 'fcm')`.execute(db);
  };
  const devicesOf = async (userId: string) =>
    (
      await sql<{ n: number }>`
        SELECT ((SELECT count(*) FROM zv_push_subscriptions WHERE user_id = ${userId})
              + (SELECT count(*) FROM zvd_push_tokens WHERE user_id = ${userId}))::int AS n`.execute(
        db,
      )
    ).rows[0]?.n;

  const audit = async (type: string, id: string) =>
    (
      await asEveryTenant(
        db,
        sql<{ user_id: string; metadata: Record<string, unknown> }>`
        SELECT user_id, metadata FROM zv_audit_log
         WHERE event_type = ${type} AND resource_id = ${id} ORDER BY created_at`,
      )
    ).rows;

  /** A member who has issued an API key; `keyStatus` is what the key gets now. */
  const memberWithKey = async () => {
    const m = await createMemberSession(app, db);
    await asKeyIssuer(m.userId);
    const key = generateApiKey();
    await db
      .insertInto('zv_api_keys')
      .values({
        name: KEY_NAME,
        key_hash: await hashApiKey(key),
        key_prefix: key.substring(0, 12),
        scopes: sql`${JSON.stringify([{ collection: '$schema', actions: ['read'] }])}::jsonb`,
        created_by: m.userId,
        is_active: true,
        tenant_id: DEFAULT_TENANT_ID,
      } as never)
      .execute();
    const keyStatus = async () =>
      (await req('/api/collections', { headers: { 'X-API-Key': key } })).status;
    expect(await keyStatus()).toBe(200);
    return { ...m, key, keyStatus };
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createSteppedUpGod(app, db);
    const res = await req('/api/me', { headers: { cookie: god.cookie } });
    godId = ((await res.json()) as { user: { id: string } }).user.id;
  });

  afterAll(async () => {
    if (db) await sql`DELETE FROM zv_api_keys WHERE name = ${KEY_NAME}`.execute(db);
  });

  it('a ban bars sign-in, ends the sessions and the keys, and is audited', async () => {
    const m = await memberWithKey();
    const res = await asGod('ban', m.userId, { reason: 'stolen laptop' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, banned_until: null });
    expect(await row(m.userId)).toMatchObject({
      banned: true,
      ban_source: 'admin',
      banned_until: null,
      sessions: 0,
    });
    expect(await me(m.cookie)).toBe(401);
    expect(await signIn(m.email)).toBe(403);
    expect(await m.keyStatus()).toBe(401);

    const rows = await audit('user.banned', m.userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.user_id).toBe(godId);
    expect(rows[0]!.metadata).toMatchObject({
      until: null,
      reason: 'stolen laptop',
      confirmed_by: 'passkey',
    });

    // Lifting the ban does not bring back what it ended.
    expect((await asGod('unban', m.userId)).status).toBe(200);
    expect(await me(m.cookie)).toBe(401);
    expect(await m.keyStatus()).toBe(401);
    expect(await signIn(m.email)).toBe(200);
    const lifted = await audit('user.unbanned', m.userId);
    expect(lifted).toHaveLength(1);
    expect(lifted[0]!.user_id).toBe(godId);
    expect(lifted[0]!.metadata).toMatchObject({ ban_source: 'admin', confirmed_by: 'passkey' });
  });

  it('a ban stops push on every device of the account only, and lifting it brings none back', async () => {
    const m = await createMemberSession(app, db);
    const other = await createMemberSession(app, db);
    await addDevices(m.userId);
    await addDevices(other.userId);
    expect((await asGod('ban', m.userId)).status).toBe(200);
    expect(await devicesOf(m.userId)).toBe(0);
    expect(await devicesOf(other.userId)).toBe(2);

    expect((await asGod('unban', m.userId)).status).toBe(200);
    expect(await devicesOf(m.userId)).toBe(0);
    // The person signs in and turns it on again.
    const signedIn = await req('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: m.email, password: PASSWORD }),
    });
    const cookie = signedIn.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    const phone = await req('/api/notifications/push-tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ token: crypto.randomUUID(), platform: 'fcm' }),
    });
    expect(phone.status).toBe(200);
    expect(await devicesOf(m.userId)).toBe(1);
  });

  it('a ban with an end bars until then, and not after', async () => {
    const m = await createMemberSession(app, db);
    const until = new Date(Date.now() + DAY).toISOString();
    const res = await asGod('ban', m.userId, { until });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { banned_until: string }).banned_until).toBe(until);
    expect((await row(m.userId)).banned_until?.toISOString()).toBe(until);
    expect(await signIn(m.email)).toBe(403);
    expect((await audit('user.banned', m.userId))[0]!.metadata).toMatchObject({ until });

    await sql`UPDATE "user" SET banned_until = now() - interval '1 second'
               WHERE id = ${m.userId}`.execute(db);
    expect(await signIn(m.email)).toBe(200);
  });

  it('refuses an end that is past, has no zone, or a reason too long', async () => {
    const m = await createMemberSession(app, db);
    for (const body of [
      { until: new Date(Date.now() - 60_000).toISOString() },
      { until: '2999-01-01T00:00:00' },
      { reason: 'x'.repeat(501) },
      { banned: true },
    ]) {
      const res = await asGod('ban', m.userId, body);
      expect(res.status).toBe(400);
    }
    expect((await row(m.userId)).banned).not.toBe(true);
    expect(await me(m.cookie)).toBe(200);
  });

  it("a ban over another's becomes the administrator's, with the new end", async () => {
    const m = await createMemberSession(app, db);
    const scim = identityAs('ext:auth/scim');
    await withTenantIsolation(DEFAULT_TENANT_ID, (trx) => scim.setUserActive(trx, m.userId, false));
    expect((await row(m.userId)).ban_source).toBe('ext:auth/scim');
    const until = new Date(Date.now() + DAY).toISOString();
    expect((await asGod('ban', m.userId, { until })).status).toBe(200);
    expect(await row(m.userId)).toMatchObject({ banned: true, ban_source: 'admin' });
    expect((await row(m.userId)).banned_until?.toISOString()).toBe(until);
    // The extension can no longer lift it.
    expect(
      await withTenantIsolation(DEFAULT_TENANT_ID, (trx) => scim.liftOwnBan(trx, m.userId)),
    ).toBe(false);
    // Banning again replaces the end: for good now.
    expect((await asGod('ban', m.userId)).status).toBe(200);
    expect((await row(m.userId)).banned_until).toBeNull();
  });

  it("unban lifts an import's ban and an extension's", async () => {
    const imported = await createMemberSession(app, db);
    await sql`UPDATE "user" SET banned = true, ban_source = 'users.import'
               WHERE id = ${imported.userId}`.execute(db);
    expect(await signIn(imported.email)).toBe(403);
    expect((await asGod('unban', imported.userId)).status).toBe(200);
    expect(await row(imported.userId)).toMatchObject({ banned: false, ban_source: null });
    expect(await signIn(imported.email)).toBe(200);
    expect((await audit('user.unbanned', imported.userId))[0]!.metadata).toMatchObject({
      ban_source: 'users.import',
    });

    const byExt = await createMemberSession(app, db);
    await withTenantIsolation(DEFAULT_TENANT_ID, (trx) =>
      identityAs('ext:auth/scim').setUserActive(trx, byExt.userId, false),
    );
    expect(await signIn(byExt.email)).toBe(403);
    expect((await asGod('unban', byExt.userId)).status).toBe(200);
    expect(await signIn(byExt.email)).toBe(200);
  });

  it('never god, never the caller', async () => {
    for (const verb of ['ban', 'unban'] as const) {
      const self = await asGod(verb, godId);
      expect(self.status).toBe(403);
    }
    const admin = await createMemberSession(app, db, { configWindow: true });
    await (await getEnforcer()).addRoleForUser(admin.userId, 'admin', DEFAULT_TENANT_ID);
    await invalidateUserPermCache(admin.userId);
    for (const verb of ['ban', 'unban'] as const) {
      const onGod = await send(verb, godId, {
        cookie: admin.cookie,
        ...(await admin.stepUp!(`user.${verb}:${godId}`)),
      });
      expect(onGod.status).toBe(403);
      const self = await send(verb, admin.userId, {
        cookie: admin.cookie,
        ...(await admin.stepUp!(`user.${verb}:${admin.userId}`)),
      });
      expect(self.status).toBe(403);
    }
    expect((await row(godId)).banned).not.toBe(true);
    expect((await row(admin.userId)).banned).not.toBe(true);
    expect(await me(god.cookie)).toBe(200);
    expect(await me(admin.cookie)).toBe(200);

    // An instance administrator bans an ordinary user.
    const m = await createMemberSession(app, db);
    const res = await send('ban', m.userId, {
      cookie: admin.cookie,
      ...(await admin.stepUp!(`user.ban:${m.userId}`)),
    });
    expect(res.status).toBe(200);
    expect((await audit('user.banned', m.userId))[0]!.user_id).toBe(admin.userId);
  });

  it('an API key is refused; no step-up, or one for another act, bans nobody', async () => {
    const issuer = await memberWithKey();
    const m = await createMemberSession(app, db);
    const byKey = await send('ban', m.userId, { 'X-API-Key': issuer.key }, {});
    expect(byKey.status).toBe(403);

    const none = await send('ban', m.userId, { cookie: god.cookie }, {});
    expect(none.status).toBe(403);
    expect(((await none.json()) as { code: string }).code).toBe('step_up_required');
    const wrong = await send('ban', m.userId, {
      cookie: god.cookie,
      ...(await god.stepUp(`user.unban:${m.userId}`)),
    });
    expect(wrong.status).toBe(403);
    expect(((await wrong.json()) as { code: string }).code).toBe('step_up_required');
    expect((await row(m.userId)).banned).not.toBe(true);
    expect(await me(m.cookie)).toBe(200);
  });

  it('an unknown user is 404', async () => {
    for (const verb of ['ban', 'unban'] as const) {
      expect((await asGod(verb, 'no-such-user')).status).toBe(404);
    }
  });
});
