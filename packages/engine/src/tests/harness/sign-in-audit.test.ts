/**
 * Better Auth's own sign-in methods leave `auth.login_success` and
 * `auth.login_failed`, as SSO (lib/auth-sso.ts) and extension providers
 * (lib/extensions/sign-in.ts) always did. Before, a password, passkey, TOTP,
 * backup-code or magic-link sign-in wrote nothing: the trail could not answer
 * who signed in, or how many times a password was guessed.
 *
 * Ids and keyed hashes only (ADR 0060 decision 2): an address typed into the
 * form is never stored, known or not. A sign-in held at the second-factor
 * challenge is no success until the factor passes.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { _settleAuditWrites } from '../../lib/audit.js';
import {
  _internalForTests as authTesting,
  getAuth,
  initAuth,
  passkeyRelyingParty,
} from '../../lib/auth.js';
import { idpIdentifierHash } from '../../lib/extensions/sign-in.js';
import { DEFAULT_TENANT_ID } from '../../lib/tenancy/tenant-manager.js';
import {
  asEveryTenant,
  createMemberSession,
  getTestApp,
  harnessAvailable,
  plantMagicLink,
} from '../../testing/app-harness.js';
import {
  newSoftPasskey,
  registerSoftPasskey,
  softAssertion,
  totpCode,
} from '../../testing/step-up.js';

const d = harnessAvailable() ? describe : describe.skip;
const PASSWORD = 'HarnessMember123!';

type Row = {
  event_type: string;
  user_id: string | null;
  tenant_id: string | null;
  provider: string | null;
  reason: string | null;
  identifier_hash: string | null;
  sign_up: string | null;
  metadata: string;
};

d('sign-in audit for Better Auth methods', () => {
  let app: Hono;
  let db: Database;
  const since = new Date();

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
  });

  const rows = async (where: { userId?: string; hash?: string }): Promise<Row[]> => {
    await _settleAuditWrites();
    return asEveryTenant(
      db,
      async (trx) =>
        (
          await sql<Row>`
            SELECT event_type, user_id, tenant_id::text AS tenant_id,
                   metadata->>'provider' AS provider, metadata->>'reason' AS reason,
                   metadata->>'identifier_hash' AS identifier_hash,
                   metadata->>'sign_up' AS sign_up, metadata::text AS metadata
              FROM zv_audit_log
             WHERE event_type IN ('auth.login_success', 'auth.login_failed')
               AND created_at >= ${since}
               AND (user_id = ${where.userId ?? null}
                    OR metadata->>'identifier_hash' = ${where.hash ?? null})
             ORDER BY created_at, id`.execute(trx)
        ).rows,
    );
  };

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const cookieOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0]!.trim())
      .filter((c) => !c.endsWith('='))
      .join('; ');

  it('a sign-up and a password sign-in are audited once each, in the tenant, with no address', async () => {
    // createMemberSession signs up (which signs in) and then signs in with the password.
    const { userId, email } = await createMemberSession(app, db);
    const r = await rows({ userId });
    expect(r.map((x) => [x.event_type, x.provider, x.sign_up, x.tenant_id])).toEqual([
      ['auth.login_success', 'password', 'true', DEFAULT_TENANT_ID],
      ['auth.login_success', 'password', null, DEFAULT_TENANT_ID],
    ]);
    expect(r.map((x) => x.metadata).join()).not.toContain(email);

    // A refused sign-up (the address is taken) is no sign-in attempt.
    const again = await post('/api/auth/sign-up/email', { email, password: PASSWORD, name: 'x' });
    expect(again.ok).toBe(false);
    expect(await rows({ userId })).toHaveLength(2);
  });

  it('a wrong password is audited against the account, the address only as a keyed hash', async () => {
    const { userId, email } = await createMemberSession(app, db);
    const res = await post('/api/auth/sign-in/email', { email, password: 'wrong-password-1' });
    expect(res.status).toBe(401);
    const failed = (await rows({ userId })).filter((x) => x.event_type === 'auth.login_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      provider: 'password',
      reason: 'INVALID_EMAIL_OR_PASSWORD',
      tenant_id: DEFAULT_TENANT_ID,
      identifier_hash: idpIdentifierHash(email, DEFAULT_TENANT_ID),
    });
    expect(failed[0]!.metadata).not.toContain(email);
  });

  it('an unknown address is audited with no account and no address', async () => {
    const email = `Nobody-${Date.now()}@Test.Local`;
    const res = await post('/api/auth/sign-in/email', { email, password: 'whatever-123' });
    expect(res.status).toBe(401);
    const hash = idpIdentifierHash(email.toLowerCase(), DEFAULT_TENANT_ID);
    const r = await rows({ hash });
    expect(r.map((x) => [x.event_type, x.user_id, x.reason])).toEqual([
      ['auth.login_failed', null, 'INVALID_EMAIL_OR_PASSWORD'],
    ]);
    expect(r[0]!.metadata.toLowerCase()).not.toContain(email.toLowerCase());
  });

  it('a disabled account is refused and audited', async () => {
    const { userId, email } = await createMemberSession(app, db);
    await sql`UPDATE "user" SET banned = true WHERE id = ${userId}`.execute(db);
    const res = await post('/api/auth/sign-in/email', { email, password: PASSWORD });
    expect(res.status).toBe(403);
    const failed = (await rows({ userId })).filter((x) => x.event_type === 'auth.login_failed');
    expect(failed.map((x) => x.reason)).toEqual(['account_disabled']);
  });

  // A bearer caller has no cookie: Better Auth's bearer plugin turns the token
  // into one for the endpoint, but not for the other plugins' before hooks.
  for (const carrier of ['cookie', 'bearer'] as const) {
    it(`a sign-out by ${carrier} is audited as auth.logout, once, for its session`, async () => {
      const { userId, email } = await createMemberSession(app, db);
      const signIn = await post('/api/auth/sign-in/email', { email, password: PASSWORD });
      const headers: Record<string, string> =
        carrier === 'cookie'
          ? { Cookie: cookieOf(signIn) }
          : { Authorization: `Bearer ${signIn.headers.get('set-auth-token')}` };
      const live = async () =>
        (await (await app.request('/api/auth/get-session', { headers })).json()) as {
          session: { id: string };
        } | null;
      const sessionId = (await live())!.session.id;

      expect((await post('/api/auth/sign-out', {}, headers)).ok).toBe(true);
      expect(await live()).toBeNull();
      // A second sign-out carries no live session: nothing to audit.
      await post('/api/auth/sign-out', {}, headers);
      await _settleAuditWrites();
      const out = await asEveryTenant(
        db,
        async (trx) =>
          (
            await sql<{ resource_id: string | null; tenant_id: string }>`
              SELECT resource_id, tenant_id::text AS tenant_id FROM zv_audit_log
               WHERE event_type = 'auth.logout' AND user_id = ${userId}`.execute(trx)
          ).rows,
      );
      expect(out).toEqual([{ resource_id: sessionId, tenant_id: DEFAULT_TENANT_ID }]);
    });
  }

  it('changing the password writes no sign-in row', async () => {
    const { userId, cookie } = await createMemberSession(app, db);
    const before = (await rows({ userId })).length;
    const res = await post(
      '/api/auth/change-password',
      { currentPassword: PASSWORD, newPassword: 'Pear-4821-orchard', revokeOtherSessions: true },
      { Cookie: cookie },
    );
    expect(res.ok, await res.clone().text()).toBe(true);
    expect(await rows({ userId })).toHaveLength(before);
  });

  it('resetting the password writes no sign-in row', async () => {
    const { userId } = await createMemberSession(app, db);
    const before = (await rows({ userId })).length;
    const token = crypto.randomUUID().replaceAll('-', '');
    await (await getAuth().$context).internalAdapter.createVerificationValue({
      identifier: `reset-password:${token}`,
      value: userId,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const res = await post('/api/auth/reset-password', {
      newPassword: 'Quince-4821-orchard',
      token,
    });
    expect(res.status).toBe(200);
    expect(await rows({ userId })).toHaveLength(before);
  });

  it('TOTP: the challenge is no success; a wrong code fails, the right one succeeds', async () => {
    const { userId, email, cookie } = await createMemberSession(app, db);
    const en = await post('/api/auth/two-factor/enable', { password: PASSWORD }, { cookie });
    expect(en.status).toBe(200);
    const { totpURI, backupCodes } = (await en.json()) as {
      totpURI: string;
      backupCodes: string[];
    };
    // Confirming the factor with a session is enrollment, not a sign-in.
    const enrolled = (await rows({ userId })).length;
    const confirm = await post(
      '/api/auth/two-factor/verify-totp',
      { code: totpCode(totpURI) },
      { cookie },
    );
    expect(confirm.status).toBe(200);
    const before = (await rows({ userId })).length;
    expect(before).toBe(enrolled);

    const challenge = async () => {
      const res = await post('/api/auth/sign-in/email', { email, password: PASSWORD });
      expect(((await res.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect).toBe(true);
      return cookieOf(res);
    };
    let pending = await challenge();
    expect((await rows({ userId })).length).toBe(before);

    const wrong = await post(
      '/api/auth/two-factor/verify-totp',
      { code: totpCode(totpURI) === '000000' ? '111111' : '000000' },
      { cookie: pending },
    );
    expect(wrong.status).toBe(401);
    const ok = await post(
      '/api/auth/two-factor/verify-totp',
      { code: totpCode(totpURI) },
      { cookie: pending },
    );
    expect(ok.status).toBe(200);

    // This account's challenge cookie, left in a browser where another account
    // is signed in and enrolls TOTP: the plugin verifies that session, spends no
    // challenge, and nobody signs in.
    pending = await challenge();
    const other = await createMemberSession(app, db);
    const otherEn = await post(
      '/api/auth/two-factor/enable',
      { password: PASSWORD },
      {
        cookie: other.cookie,
      },
    );
    const otherUri = ((await otherEn.json()) as { totpURI: string }).totpURI;
    const otherBefore = (await rows({ userId: other.userId })).length;
    const stale = await post(
      '/api/auth/two-factor/verify-totp',
      { code: totpCode(otherUri) },
      { cookie: `${other.cookie}; ${pending}` },
    );
    expect(stale.status).toBe(200);
    expect((await rows({ userId: other.userId })).length).toBe(otherBefore);
    expect((await rows({ userId })).length).toBe(before + 2);

    // The same challenge, unspent, signs in on its own.
    const backup = await post(
      '/api/auth/two-factor/verify-backup-code',
      { code: backupCodes[0] },
      { cookie: pending },
    );
    expect(backup.status).toBe(200);

    expect((await rows({ userId })).slice(before).map((x) => [x.event_type, x.provider])).toEqual([
      ['auth.login_failed', 'two_factor:totp'],
      ['auth.login_success', 'two_factor:totp'],
      ['auth.login_success', 'two_factor:backup_code'],
    ]);
  });

  it('a passkey sign-in is audited', async () => {
    const { userId, cookie } = await createMemberSession(app, db);
    const { origin, rpID } = passkeyRelyingParty();
    const pk = await newSoftPasskey();
    const reg = await registerSoftPasskey(app.request.bind(app), cookie, pk, origin, {
      password: PASSWORD,
    });
    expect(reg.ok).toBe(true);
    const before = (await rows({ userId })).length;

    const opts = await app.request('/api/auth/passkey/generate-authenticate-options');
    const { challenge } = (await opts.json()) as { challenge: string };
    const response = await softAssertion(pk, challenge, rpID, origin);
    const res = await post(
      '/api/auth/passkey/verify-authentication',
      { response },
      { Origin: origin, cookie: cookieOf(opts) },
    );
    expect(res.status).toBe(200);
    expect((await rows({ userId })).slice(before).map((x) => [x.event_type, x.provider])).toEqual([
      ['auth.login_success', 'passkey'],
    ]);
  });

  it('an OAuth callback that fails is audited with the provider and the reason', async () => {
    const res = await app.request('/api/auth/callback/github');
    expect(res.headers.get('location') ?? '').toContain('error=state_not_found');
    await _settleAuditWrites();
    const n = await asEveryTenant(
      db,
      async (trx) =>
        (
          await sql<{ n: number }>`
            SELECT count(*)::int AS n FROM zv_audit_log
             WHERE event_type = 'auth.login_failed' AND created_at >= ${since}
               AND metadata->>'provider' = 'oauth:github'
               AND metadata->>'reason' = 'state_not_found'`.execute(trx)
        ).rows[0]!.n,
    );
    expect(n).toBe(1);
  });

  describe('with GitHub configured', () => {
    const ENV = ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'] as const;
    const saved = ENV.map((k) => process.env[k]);
    const realFetch = globalThis.fetch;
    let appAuth: ReturnType<typeof getAuth>;
    let auth: NonNullable<Awaited<ReturnType<typeof initAuth>>>;
    // The address GitHub answers for the signed-in person.
    let githubEmail = '';
    // Its account id: one per person, or a later run signs in as an earlier one.
    let githubId = 0;

    beforeAll(async () => {
      appAuth = getAuth();
      // A client id is what turns GitHub sign-in on.
      process.env.GITHUB_CLIENT_ID = 'harness-client';
      process.env.GITHUB_CLIENT_SECRET = 'harness-secret';
      const built = await initAuth(db);
      if (!built) throw new Error('initAuth returned no instance');
      auth = built;
      // GitHub's token and user endpoints, answered here; everything else goes out.
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.startsWith('https://github.com/login/oauth/access_token')) {
          return Response.json({
            access_token: 'gh-token',
            token_type: 'bearer',
            scope: 'user:email',
          });
        }
        if (url === 'https://api.github.com/user') {
          return Response.json({ id: githubId, login: 'octo', name: 'Octo', email: githubEmail });
        }
        if (url === 'https://api.github.com/user/emails') {
          return Response.json([{ email: githubEmail, primary: true, verified: true }]);
        }
        return realFetch(input, init);
      }) as typeof fetch;
    });

    afterAll(() => {
      globalThis.fetch = realFetch;
      authTesting.setAuthForTests(appAuth);
      ENV.forEach((k, i) => {
        if (saved[i] === undefined) delete process.env[k];
        else process.env[k] = saved[i];
      });
    });

    /** Start a GitHub flow at `path` and come back to the callback with a code. */
    const githubRoundTrip = async (path: string, cookie = '') => {
      const base = (await auth.$context).baseURL;
      const start = await auth.handler(
        new Request(new URL(path, base), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie },
          body: JSON.stringify({ provider: 'github', callbackURL: '/' }),
        }),
      );
      const { url } = (await start.json()) as { url: string };
      const state = new URL(url).searchParams.get('state');
      return auth.handler(
        new Request(new URL(`/api/auth/callback/github?code=c1&state=${state}`, base), {
          headers: { cookie: [cookie, cookieOf(start)].filter(Boolean).join('; ') },
        }),
      );
    };

    it('a GitHub sign-in is audited as oauth:github', async () => {
      githubId = Date.now();
      githubEmail = `octo-${githubId}@test.local`;
      const cb = await githubRoundTrip('/api/auth/sign-in/social');
      expect(cb.headers.get('location') ?? '').not.toContain('error=');
      const id = (
        await sql<{ id: string }>`SELECT id FROM "user" WHERE email = ${githubEmail}`.execute(db)
      ).rows[0]?.id;
      expect(id).toBeDefined();
      expect((await rows({ userId: id! })).map((x) => [x.event_type, x.provider])).toEqual([
        ['auth.login_success', 'oauth:github'],
      ]);
      // GitHub does not say how it checked the person: no second factor (ADR 0087).
      const proof = await sql<{ secondFactor: boolean | null }>`
        SELECT "secondFactor" FROM session WHERE "userId" = ${id!}`.execute(db);
      expect(proof.rows).toEqual([{ secondFactor: null }]);
    });

    it('linking GitHub to a signed-in account writes no sign-in row, even when it fails', async () => {
      const { userId, cookie } = await createMemberSession(app, db);
      const t0 = new Date();
      // GitHub answers another address than the account's: the link is refused.
      githubId = Date.now() + 1;
      githubEmail = `someone-else-${githubId}@test.local`;
      const cb = await githubRoundTrip('/api/auth/link-social', cookie);
      expect(cb.headers.get('location') ?? '').toContain('error=');
      await _settleAuditWrites();
      const n = await asEveryTenant(
        db,
        async (trx) =>
          (
            await sql<{ n: number }>`
              SELECT count(*)::int AS n FROM zv_audit_log
               WHERE event_type IN ('auth.login_success', 'auth.login_failed')
                 AND created_at >= ${t0}
                 AND (user_id = ${userId} OR metadata->>'provider' = 'oauth:github')`.execute(trx)
          ).rows[0]!.n,
      );
      expect(n).toBe(0);
    });

    it('a magic link signs in audited once; a spent one is a failure', async () => {
      const { userId, email } = await createMemberSession(app, db);
      await sql`UPDATE "user" SET "emailVerified" = true WHERE id = ${userId}`.execute(db);
      const before = (await rows({ userId })).length;
      const url = await plantMagicLink(await auth.$context, email);
      expect((await auth.handler(new Request(url))).status).toBeLessThan(400);
      const again = await auth.handler(new Request(url));
      expect(again.headers.get('location') ?? '').toContain('error=INVALID_TOKEN');
      const r = (await rows({ userId })).slice(before);
      expect(r.map((x) => [x.event_type, x.provider])).toEqual([
        ['auth.login_success', 'magic_link'],
      ]);
      // No account named by a spent token: the failure carries no user.
      const failed = await asEveryTenant(
        db,
        async (trx) =>
          (
            await sql<{ n: number }>`
              SELECT count(*)::int AS n FROM zv_audit_log
               WHERE event_type = 'auth.login_failed' AND created_at >= ${since}
                 AND metadata->>'provider' = 'magic_link'
                 AND metadata->>'reason' = 'INVALID_TOKEN'`.execute(trx)
          ).rows[0]!.n,
      );
      expect(failed).toBeGreaterThanOrEqual(1);
    });
  });
});
