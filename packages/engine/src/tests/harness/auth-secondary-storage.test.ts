/**
 * Better-Auth single-use tokens with Valkey as secondary storage — the
 * configuration of every production install. The harness deletes VALKEY_URL,
 * so the rest of the suite runs auth on Postgres alone; that is how a
 * secondary storage without `getAndDelete` broke password reset, magic links
 * and every OTP for 13 betas while all tests stayed green.
 *
 * Runs only when HARNESS_VALKEY_URL names a reachable Valkey (the CI step
 * "Auth on Valkey", which fails on a skip, provides one); skipped otherwise.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { _internalForTests as authTesting, getAuth, initAuth } from '../../lib/auth.js';
import { stillAuthenticated } from '../../lib/data/index.js';
import { _setCacheForTests, getCache } from '../../lib/runtime/cache.js';
import { _setTuningForTests } from '../../lib/tuning.js';
import {
  createMemberSession,
  getTestApp,
  harnessAvailable,
  plantMagicLink,
} from '../../testing/app-harness.js';

const VALKEY = process.env.HARNESS_VALKEY_URL;
const d = harnessAvailable() && VALKEY ? describe : describe.skip;

d('auth single-use tokens on Valkey secondary storage', () => {
  let app: Hono;
  let db: Database;
  let appAuth: ReturnType<typeof getAuth>;
  let auth: NonNullable<Awaited<ReturnType<typeof initAuth>>>;
  const saved = { valkey: process.env.VALKEY_URL, smtp: process.env.SMTP_HOST };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    appAuth = getAuth();
    process.env.VALKEY_URL = VALKEY;
    // Mail configured is what turns on the magic-link plugin and reset mails.
    process.env.SMTP_HOST = '127.0.0.1';
    const built = await initAuth(db);
    if (!built) throw new Error('initAuth returned no instance');
    auth = built;
    expect(getCache()).not.toBeNull();
  });

  afterAll(async () => {
    authTesting.setAuthForTests(appAuth);
    await getCache()?.quit();
    _setCacheForTests(null);
    for (const [k, v] of [
      ['VALKEY_URL', saved.valkey],
      ['SMTP_HOST', saved.smtp],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('a magic link signs in once and is consumed', async () => {
    const { userId, email } = await createMemberSession(app, db);
    await sql`UPDATE "user" SET "emailVerified" = true WHERE id = ${userId}`.execute(db);
    const ctx = await auth.$context;
    const url = await plantMagicLink(ctx, email);

    const first = await auth.handler(new Request(url));
    expect(first.status).toBe(200);
    expect(first.headers.get('set-cookie') ?? '').toContain('session_token');
    const again = await auth.handler(new Request(url));
    expect(again.headers.get('set-cookie') ?? '').not.toContain('session_token');
  });

  // The SAML ACS reserves each assertion ID (replay protection, ADR 0064), which
  // better-auth refuses on secondary storage alone: SSO keeps verification in
  // the database too.
  it('with single sign-on on, an assertion ID is reserved once', async () => {
    const was = process.env.ZVELTIO_SSO_ENABLED;
    process.env.ZVELTIO_SSO_ENABLED = '1';
    try {
      const sso = await initAuth(db);
      if (!sso) throw new Error('initAuth returned no instance');
      const ctx = await sso.$context;
      const identifier = `saml-used-assertion:_harness-${crypto.randomUUID()}`;
      const once = () =>
        ctx.internalAdapter.reserveVerificationValue({
          identifier,
          value: '{}',
          expiresAt: new Date(Date.now() + 60_000),
        });
      expect(await once()).toBe(true);
      expect(await once()).toBe(false);
    } finally {
      if (was === undefined) delete process.env.ZVELTIO_SSO_ENABLED;
      else process.env.ZVELTIO_SSO_ENABLED = was;
      authTesting.setAuthForTests(auth);
    }
  });

  it('a password-reset token changes the password once and is consumed', async () => {
    const { userId, email } = await createMemberSession(app, db);
    const ctx = await auth.$context;
    const token = crypto.randomUUID().replaceAll('-', '');
    await ctx.internalAdapter.createVerificationValue({
      identifier: `reset-password:${token}`,
      value: userId,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const reset = (newPassword: string) =>
      auth.handler(
        new Request(new URL('/api/auth/reset-password', ctx.baseURL), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token, newPassword }),
        }),
      );

    expect((await reset('ResetByValkey123!')).status).toBe(200);
    expect((await reset('SecondUse123456!')).status).toBe(400);
    const signIn = await app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'ResetByValkey123!' }),
    });
    expect(signIn.status).toBe(200);
  });

  // Here a session has no row (`session-expiry.test.ts` reads those): only the
  // cache knows it, so shortening the setting has no table to update.
  it('session_expiry_hours bounds a session held in the cache, open ones too', async () => {
    const { userId, email } = await createMemberSession(app, db);
    const ctx = await auth.$context;
    const signIn = async () => {
      const res = await auth.handler(
        new Request(new URL('/api/auth/sign-in/email', ctx.baseURL), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password: 'HarnessMember123!' }),
        }),
      );
      const headers = new Headers({
        cookie: res.headers
          .getSetCookie()
          .map((c) => c.split(';')[0])
          .join('; '),
      });
      return { headers, token: ((await res.json()) as { token: string }).token };
    };
    const left = async (token: string) =>
      ((await ctx.internalAdapter.findSession(token))!.session.expiresAt.getTime() - Date.now()) /
      3_600_000;
    try {
      const open = await signIn();
      expect(await left(open.token)).toBeCloseTo(168, 1);
      const socket = { kind: 'session' as const, token: open.token, userId };

      _setTuningForTests({ session_expiry_hours: 2 });
      expect(await left((await signIn()).token)).toBeCloseTo(2, 1);
      expect(await left(open.token)).toBeCloseTo(2, 1);
      expect((await stillAuthenticated(db, [socket])).live.size).toBe(1);

      _setTuningForTests({ session_expiry_hours: 0.2 / 3600 });
      await Bun.sleep(300);
      expect((await stillAuthenticated(db, [socket])).live.size).toBe(0);
      expect(await auth.api.getSession({ headers: open.headers })).toBeNull();
      expect(await getCache()?.exists(open.token)).toBe(0);
    } finally {
      _setTuningForTests({});
    }
  });
});
