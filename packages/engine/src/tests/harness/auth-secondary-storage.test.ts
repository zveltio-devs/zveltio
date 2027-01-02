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

import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { _internalForTests as authTesting, getAuth, initAuth } from '../../lib/auth.js';
import { stillAuthenticated } from '../../lib/data/index.js';
import { _setCacheForTests, getCache } from '../../lib/runtime/cache.js';
import { refreshServiceSettings } from '../../lib/service-settings.js';
import { forgetAttempts, reserveAttempt } from '../../lib/sign-in-attempts.js';
import { _setTuningForTests } from '../../lib/tuning.js';
import {
  createMemberSession,
  getTestApp,
  harnessAvailable,
  plantMagicLink,
} from '../../testing/app-harness.js';
import { totpCode } from '../../testing/step-up.js';

const VALKEY = process.env.HARNESS_VALKEY_URL;
const d = harnessAvailable() && VALKEY ? describe : describe.skip;

d('auth single-use tokens on Valkey secondary storage', () => {
  let app: Hono;
  let db: Database;
  let appAuth: ReturnType<typeof getAuth>;
  let auth: NonNullable<Awaited<ReturnType<typeof initAuth>>>;
  const savedValkey = process.env.VALKEY_URL;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    appAuth = getAuth();
    process.env.VALKEY_URL = VALKEY;
    const built = await initAuth(db);
    if (!built) throw new Error('initAuth returned no instance');
    auth = built;
    expect(getCache()).not.toBeNull();
  });

  afterAll(async () => {
    authTesting.setAuthForTests(appAuth);
    await getCache()?.quit();
    _setCacheForTests(null);
    if (savedValkey === undefined) delete process.env.VALKEY_URL;
    else process.env.VALKEY_URL = savedValkey;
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

  // ADR 0087, amendment 2026-12-29; the whole of it is in squatted-address.test.ts.
  it('a reset on an address nobody confirmed ends what signs in from the cache', async () => {
    const { userId, email } = await createMemberSession(app, db);
    await sql`UPDATE "user" SET "emailVerified" = false WHERE id = ${userId}`.execute(db);
    const { internalAdapter: store, baseURL } = await auth.$context;
    const session = await store.createSession(userId);
    const put = async (identifier: string, value: string) => {
      const expiresAt = new Date(Date.now() + 60_000);
      await store.createVerificationValue({ identifier, value, expiresAt });
      return async () => (await store.findVerificationValue(identifier)) !== null;
    };
    const id = crypto.randomUUID();
    const mine = [
      await put(`trust-device-${id}`, userId),
      await put(`state-${id}`, JSON.stringify({ callbackURL: '/', link: { email, userId } })),
      await put(`magic-${id}`, JSON.stringify({ email })),
      await put(`sign-in-otp-${email}`, '123456:0'),
    ];
    const another = await put(`trust-device-other-${id}`, crypto.randomUUID());
    const token = id.replaceAll('-', '');
    await put(`reset-password:${token}`, userId);

    const res = await auth.handler(
      new Request(new URL('/api/auth/reset-password', baseURL), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, newPassword: 'ResetByValkey123!' }),
      }),
    );
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await Promise.all(mine.map((there) => there()))).toEqual([false, false, false, false]);
    expect(await another()).toBe(true);
    expect(await store.findSession(session.token)).toBeNull();
    const user = await store.findUserById(userId);
    expect(user?.emailVerified).toBe(true);
  });

  // ADR 0087. The rows, the gate and every way of signing in are in
  // mandatory-second-factor.test.ts; here is the proof where a session has no row.
  it('the proof of a second factor lives, survives a replacement and is withdrawn in the cache', async () => {
    const { userId, email } = await createMemberSession(app, db);
    const ctx = await auth.$context;
    const call = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
      const res = await auth.handler(
        new Request(new URL(`/api/auth${path}`, ctx.baseURL), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify(body),
        }),
      );
      expect(res.status, `${path}: ${await res.clone().text()}`).toBe(200);
      const cookie = res.headers
        .getSetCookie()
        .map((c) => c.split(';')[0]!)
        .filter((c) => !c.endsWith('='))
        .join('; ');
      return { cookie, body: (await res.json()) as Record<string, unknown> };
    };
    const token = (cookie: string) =>
      decodeURIComponent(/session_token=([^;]+)/.exec(cookie)![1]!).split('.')[0]!;
    const proof = async (cookie: string) =>
      (
        (await ctx.internalAdapter.findSession(token(cookie)))!.session as {
          secondFactor?: boolean | null;
        }
      ).secondFactor === true;
    const password = 'HarnessMember123!';
    const signIn = () => call('/sign-in/email', { email, password });

    const first = (await signIn()).cookie;
    const other = (await signIn()).cookie;
    expect(await proof(first)).toBe(false);
    const stored = (await ctx.internalAdapter.findSession(token(other)))!.session;

    const on = await call('/two-factor/enable', { password }, { cookie: first });
    const code = totpCode(on.body.totpURI as string);
    const enrolled = (await call('/two-factor/verify-totp', { code }, { cookie: first })).cookie;
    expect(await proof(enrolled)).toBe(true);
    expect(await proof(other)).toBe(false);

    const { confirmSecondFactor } = await import('../../lib/second-factor.js');
    await confirmSecondFactor(userId, stored.id);
    const confirmed = (await ctx.internalAdapter.findSession(token(other)))!.session;
    expect(await proof(other)).toBe(true);
    expect(confirmed.updatedAt).toEqual(stored.updatedAt);
    expect(confirmed.expiresAt).toEqual(stored.expiresAt);

    const changed = await call(
      '/change-password',
      { currentPassword: password, newPassword: password, revokeOtherSessions: false },
      { cookie: enrolled },
    );
    const kept = changed.cookie.includes('session_token') ? changed.cookie : enrolled;
    expect(await proof(kept)).toBe(true);

    const socket = (cookie: string) => ({ kind: 'session' as const, token: token(cookie), userId });
    const plain = (await ctx.internalAdapter.createSession(userId)).token;
    const bare = { kind: 'session' as const, token: plain, userId };
    try {
      await sql`INSERT INTO zv_settings (key, value) VALUES ('two_factor_enabled', 'true')
                ON CONFLICT (key) DO UPDATE SET value = 'true'`.execute(db);
      await refreshServiceSettings(db);
      const proven = socket(kept);
      expect([...(await stillAuthenticated(db, [proven, bare])).live]).toEqual([proven]);
    } finally {
      await sql`DELETE FROM zv_settings WHERE key = 'two_factor_enabled'`.execute(db);
      await refreshServiceSettings(db);
    }

    const off = (await call('/two-factor/disable', { password }, { cookie: kept })).cookie;
    expect(await proof(off)).toBe(false);
    expect(await proof(other)).toBe(false);
  });

  it('two changes of one session at once are both kept, and an ended one stays ended', async () => {
    const { userId } = await createMemberSession(app, db);
    const { internalAdapter: store } = await auth.$context;
    const cache = getCache()!;
    const { token } = await store.createSession(userId);
    const held = async () => (await store.findSession(token))?.session as Record<string, unknown>;

    /** `write` runs whole between the other's read of the session and its write. */
    const between = async (write: () => Promise<unknown>, other: () => Promise<unknown>) => {
      const real = cache.eval.bind(cache) as (...a: unknown[]) => Promise<unknown>;
      let ran = false;
      const spy = spyOn(cache, 'eval').mockImplementation((async (...args: unknown[]) => {
        if (!ran) {
          ran = true;
          await write();
        }
        return real(...args);
      }) as never);
      await other();
      spy.mockRestore();
      expect(ran).toBe(true);
    };

    const later = new Date(Date.now() + 9 * 864e5);
    await between(
      () => store.updateSession(token, { secondFactor: true }),
      () => store.updateSession(token, { expiresAt: later }),
    );
    expect(await held()).toMatchObject({ secondFactor: true, expiresAt: later });

    // A sign-in, while another one reads the list and writes it back.
    let first = '';
    let second = '';
    await between(
      async () => {
        first = (await store.createSession(userId)).token;
      },
      async () => {
        second = (await store.createSession(userId)).token;
      },
    );
    const listed = (await store.listSessions(userId)).map((s) => s.token);
    expect(listed).toEqual(expect.arrayContaining([token, first, second]));

    await between(
      () => store.deleteSession(token),
      () => store.updateSession(token, { secondFactor: false }),
    );
    expect(await held()).toBeUndefined();

    // One that signs in while the account is being signed out goes with the rest.
    const { revokeAllUserSessions } = await import('../../lib/auth.js');
    let late = '';
    await between(
      async () => {
        late = (await store.createSession(userId)).token;
      },
      () => revokeAllUserSessions(db, userId),
    );
    for (const gone of [first, second, late]) expect(await store.findSession(gone)).toBeNull();
    expect(await cache.exists(`active-sessions-${userId}`)).toBe(0);
  });

  it('an address confirmed by hand is confirmed in the sessions the cache holds', async () => {
    const { userId } = await createMemberSession(app, db);
    const { internalAdapter } = await auth.$context;
    const { token } = await internalAdapter.createSession(userId);
    const confirmed = async () => (await internalAdapter.findSession(token))!.user.emailVerified;
    expect(await confirmed()).toBe(false);
    const { markConfirmed } = await import('../../lib/address-proof.js');
    await markConfirmed(userId);
    expect(await confirmed()).toBe(true);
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

  // The count is a script on Valkey there, and a map in the process everywhere else.
  it('guesses at one account are counted together, across instances', async () => {
    const key = `signin:account:harness-${crypto.randomUUID()}`;
    const together = await Promise.all(Array.from({ length: 12 }, () => reserveAttempt(key)));
    expect(together.filter((wait) => wait === 0)).toHaveLength(5);
    expect(Math.max(...together)).toBe(1);
    expect(await getCache()?.pttl(key)).toBeGreaterThan(3_000_000);
    await Bun.sleep(1050);
    expect(await reserveAttempt(key)).toBe(0);
    expect(await reserveAttempt(key)).toBe(2);
    await forgetAttempts(key);
    expect(await reserveAttempt(key)).toBe(0);
    await forgetAttempts(key);
  });
});
