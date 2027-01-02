/**
 * SEC-07 — `POST /api/permissions/bootstrap` promotes a user to god without a
 * session, on a bearer token alone.
 *
 * It is a legitimate endpoint: it is what an operator has left when every admin
 * account is locked out. What it lacked was every property that makes such an
 * endpoint survivable — the grant was not recorded anywhere, the token could be
 * replayed forever, guesses were unlimited, and the comparison returned early
 * on the first differing byte.
 *
 * Against a real Postgres because "used once" has to mean the fact survives
 * somewhere durable. A mock would prove the code writes a row, not that the
 * second attempt reads it back.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { _settleAuditWrites } from '../../lib/audit.js';
import { ACCESS_RULES_CHANGED_EVENT, realtimeBus } from '../../lib/runtime/index.js';
import {
  asEveryTenant,
  createMemberSession,
  getTestApp,
  harnessAvailable,
  recoverGod,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const TOKEN = `recovery-test-${'x'.repeat(40)}`;
const EMAIL = `recovery-${Date.now()}@test.local`;

d('recovery bootstrap (in-process)', () => {
  let app: Hono;
  let db: Database;
  let userId: string;
  let savedToken: string | undefined;

  async function bootstrap(token: string | null, email = EMAIL) {
    const res = await app.request('/api/permissions/bootstrap', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ email }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  beforeAll(async () => {
    const ctx = await getTestApp();
    app = ctx.app;
    db = ctx.db;
    savedToken = process.env.RECOVERY_TOKEN;
    process.env.RECOVERY_TOKEN = TOKEN;

    userId = crypto.randomUUID();
    await sql`
      INSERT INTO "user" (id, name, email, "emailVerified", role, "createdAt", "updatedAt")
      VALUES (${userId}, 'Recovery Target', ${EMAIL}, false, 'member', now(), now())
    `.execute(db);
    // A previous run may have spent a token; this suite brings its own.
    await sql`DELETE FROM zv_settings WHERE key = 'security.recovery_token_used'`.execute(db);
  });

  afterAll(async () => {
    if (savedToken === undefined) delete process.env.RECOVERY_TOKEN;
    else process.env.RECOVERY_TOKEN = savedToken;
    await sql`DELETE FROM "user" WHERE id = ${userId}`.execute(db).catch(() => {});
    await sql`DELETE FROM zv_settings WHERE key = 'security.recovery_token_used'`
      .execute(db)
      .catch(() => {});
  });

  it('refuses a wrong token', async () => {
    const { status } = await bootstrap(`wrong-${'y'.repeat(40)}`);
    expect(status).toBe(401);
  });

  it('promotes, never creates: an unknown email is refused and no account appears', async () => {
    // ADR 0056 d4: a leaked RECOVERY_TOKEN alone must not be an instance takeover.
    const stranger = `recovery-stranger-${Date.now()}@test.local`;
    const { status } = await bootstrap(TOKEN, stranger);
    expect(status).toBe(404);
    const rows = await sql`SELECT 1 FROM "user" WHERE lower(email) = ${stranger}`.execute(db);
    expect(rows.rows).toHaveLength(0);
  });

  it('records the refusal, because a failed attempt here IS the attack', async () => {
    const rows = await db
      .selectFrom('zv_audit_log')
      .select(['event_type', 'metadata'])
      .where('resource_type', '=', 'recovery_bootstrap')
      .execute();
    expect(rows.length).toBeGreaterThan(0);
    expect(
      rows.some((r) => (r.metadata as { outcome?: string } | null)?.outcome === 'refused'),
    ).toBe(true);
  });

  it('grants god on the real token, and tells every instance to re-check the user', async () => {
    // The grant used to clear this instance's caches only, before the commit;
    // other replicas kept their cached answer and their open subscriptions.
    const bus = realtimeBus();
    const origPublish = bus.publish;
    const published: { event: string; data?: unknown }[] = [];
    bus.publish = async (payload) => {
      published.push(payload);
    };
    try {
      const { status, body } = await bootstrap(TOKEN);
      expect(status).toBe(200);
      expect((body.user as { role: string }).role).toBe('god');
    } finally {
      bus.publish = origPublish;
    }
    expect(
      published.some(
        (m) =>
          m.event === ACCESS_RULES_CHANGED_EVENT &&
          (m.data as { userId?: string } | undefined)?.userId === userId,
      ),
    ).toBe(true);
  });

  it('records the grant — the most privileged action wrote nothing at all before', async () => {
    const rows = await db
      .selectFrom('zv_audit_log')
      .select(['metadata'])
      .where('resource_type', '=', 'recovery_bootstrap')
      .execute();
    expect(
      rows.some((r) => (r.metadata as { outcome?: string } | null)?.outcome === 'granted'),
    ).toBe(true);
  });

  it('refuses the same token a second time', async () => {
    const { status, body } = await bootstrap(TOKEN);
    expect(status).toBe(409);
    // The message has to say what to do next. "Forbidden" would send an
    // operator who is already locked out looking for a bug.
    // The engine rewrites error bodies to RFC 7807, so the message arrives as
    // `detail`; accept either so the assertion survives that layer changing.
    expect(String(body.detail ?? body.error)).toMatch(/rotate RECOVERY_TOKEN/i);
  });

  it('accepts a rotated token', async () => {
    const rotated = `rotated-${'z'.repeat(40)}`;
    process.env.RECOVERY_TOKEN = rotated;
    const { status } = await bootstrap(rotated);
    expect(status).toBe(200);
    process.env.RECOVERY_TOKEN = TOKEN;
  });

  it('finds the account in whatever case the operator types it', async () => {
    // Stored the way an old install or an SSO insert wrote it; typed in lowercase.
    const id = crypto.randomUUID();
    const stored = `Recovery-Mixed-${Date.now()}@Test.Local`;
    await sql`
      INSERT INTO "user" (id, name, email, "emailVerified", role, "createdAt", "updatedAt")
      VALUES (${id}, 'Recovery Mixed', ${stored}, false, 'member', now(), now())
    `.execute(db);
    const rotated = `rotated-again-${'w'.repeat(40)}`;
    process.env.RECOVERY_TOKEN = rotated;
    try {
      const { status } = await bootstrap(rotated, stored.toLowerCase());
      expect(status).toBe(200);
      const row = await sql<{ role: string; email: string }>`
        SELECT role, email FROM "user" WHERE id = ${id}`.execute(db);
      expect(row.rows[0]).toEqual({ role: 'god', email: stored });
    } finally {
      process.env.RECOVERY_TOKEN = TOKEN;
      await sql`DELETE FROM "user" WHERE id = ${id}`.execute(db).catch(() => {});
    }
  });
});

d('recovery bootstrap ends the sessions of an account whose factors it clears', () => {
  let app: Hono;
  let db: Database;
  const me = (cookie: string) => app.request('/api/me', { headers: { cookie } });

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
  });

  // Factors are cleared because a device was lost or stolen; a session still
  // open on it would keep the god role the recovery just handed back.
  it('with clear_factors, every existing session of the account answers 401', async () => {
    const { cookie, email, userId } = await createMemberSession(app, db);
    expect((await me(cookie)).status).toBe(200);
    await sql`INSERT INTO zvd_push_tokens (user_id, token, platform)
              VALUES (${userId}, ${crypto.randomUUID()}, 'fcm')`.execute(db);
    expect((await recoverGod(app, email, { clear_factors: true })).status).toBe(200);
    expect((await me(cookie)).status).toBe(401);
    const left = await sql`SELECT 1 FROM zvd_push_tokens WHERE user_id = ${userId}`.execute(db);
    expect(left.rows).toHaveLength(0);
    await _settleAuditWrites();
    const row = await asEveryTenant(
      db,
      sql<{ metadata: { change: string; sessions_revoked?: boolean; push_devices?: number } }>`
      SELECT metadata FROM zv_audit_log
       WHERE event_type = 'auth.factor_changed'
         AND user_id = (SELECT id FROM "user" WHERE email = ${email})`,
    );
    expect(row.rows[0]?.metadata).toMatchObject({
      change: 'recovery.cleared',
      sessions_revoked: true,
      push_devices: 1,
    });
  });

  it('without clear_factors, the sessions are left alone', async () => {
    const { cookie, email } = await createMemberSession(app, db);
    expect((await recoverGod(app, email)).status).toBe(200);
    expect((await me(cookie)).status).toBe(200);
  });
});
