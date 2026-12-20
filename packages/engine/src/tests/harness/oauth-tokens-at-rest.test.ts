/**
 * OAuth access and refresh tokens are sealed at rest.
 *
 * They were stored in the clear in `account` (`encryptOAuthTokens` unset), so a
 * read of one table was every user's standing access to their provider account.
 * A sign-in now stores ciphertext; Better Auth's readers (`/get-access-token`,
 * and the refresh it does there) still get the token; rows stored before the
 * switch are sealed by the boot pass, once, and moved to the current secret
 * version on rotation.
 */

import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';
import { github } from 'better-auth/social-providers';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { getAuth } from '../../lib/auth.js';
import { betterAuthKey } from '../../lib/security/auth-secret.js';
import {
  reencryptOAuthTokens,
  reencryptOAuthTokensAtBoot,
} from '../../lib/security/oauth-token-reencrypt.js';
import { getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const RUN = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const HOUR = 3_600_000;
type Providers = { socialProviders: { id: string }[] };
type Tokens = { accessToken: string | null; refreshToken: string | null };

d('OAuth tokens at rest', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';
  let userId = '';
  let accountId = '';
  const idp = { email: `oauth-rest-${RUN}@test.local`, refreshedWith: '' };
  const ACCESS = `gho_access_${RUN}`;
  const REFRESH = `ghr_refresh_${RUN}`;
  const cookieOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
  const stored = async () =>
    (
      await sql<Tokens>`SELECT "accessToken", "refreshToken" FROM account
                         WHERE "userId" = ${userId} AND "providerId" = 'github'`.execute(db)
    ).rows[0]!;
  const open = (data: string) => symmetricDecrypt({ key: betterAuthKey().key, data });
  const getAccessToken = () =>
    app.request('/api/auth/get-access-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ accountId }),
    });

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    // Better Auth's GitHub provider with the network half replaced.
    const fake = Object.assign(github({ clientId: 'harness', clientSecret: 'harness' }), {
      validateAuthorizationCode: async () => ({
        accessToken: ACCESS,
        refreshToken: REFRESH,
        accessTokenExpiresAt: new Date(Date.now() + HOUR),
        tokenType: 'bearer',
      }),
      refreshAccessToken: async (refreshToken: string) => {
        idp.refreshedWith = refreshToken;
        return {
          accessToken: `${ACCESS}-2`,
          refreshToken: `${REFRESH}-2`,
          accessTokenExpiresAt: new Date(Date.now() + HOUR),
        };
      },
      getUserInfo: async () => ({
        user: { id: idp.email, email: idp.email, name: 'OAuth Rest', emailVerified: true },
        data: { id: idp.email },
      }),
    });
    const ctx = (await getAuth().$context) as unknown as Providers;
    ctx.socialProviders = [...ctx.socialProviders.filter((p) => p.id !== 'github'), fake];

    const start = await app.request('/api/auth/sign-in/social', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'github', callbackURL: '/admin', disableRedirect: true }),
    });
    const { url } = (await start.json()) as { url: string };
    const state = new URL(url).searchParams.get('state') ?? '';
    const cb = await app.request(
      `/api/auth/callback/github?code=harness&state=${encodeURIComponent(state)}`,
      { headers: { cookie: cookieOf(start) } },
    );
    expect(cb.status).toBe(302);
    cookie = cookieOf(cb);
    ({ userId, accountId } = (
      await sql<{ userId: string; accountId: string }>`
        SELECT a."userId", a.id AS "accountId" FROM account a JOIN "user" u ON u.id = a."userId"
         WHERE u.email = ${idp.email} AND a."providerId" = 'github'`.execute(db)
    ).rows[0]!);
  });

  afterAll(async () => {
    const ctx = (await getAuth().$context) as unknown as Providers;
    ctx.socialProviders = ctx.socialProviders.filter((p) => p.id !== 'github');
    // Its tokens end under secrets nobody else holds: leave no row for a later boot to warn about.
    await sql`DELETE FROM account WHERE "userId" = ${userId}`.execute(db);
  });

  it('a social sign-in stores ciphertext; /get-access-token returns the token', async () => {
    const row = await stored();
    expect(row.accessToken).not.toContain(ACCESS);
    expect(row.refreshToken).not.toContain(REFRESH);
    expect(await open(row.accessToken!)).toBe(ACCESS);
    expect(await open(row.refreshToken!)).toBe(REFRESH);

    const res = await getAccessToken();
    expect(res.status).toBe(200);
    expect(((await res.json()) as { accessToken: string }).accessToken).toBe(ACCESS);
  });

  it('an expired token is refreshed with the plaintext refresh token; the new pair is sealed', async () => {
    await sql`UPDATE account SET "accessTokenExpiresAt" = now() - interval '1 hour'
               WHERE "userId" = ${userId}`.execute(db);
    const res = await getAccessToken();
    expect(res.status).toBe(200);
    expect(((await res.json()) as { accessToken: string }).accessToken).toBe(`${ACCESS}-2`);
    expect(idp.refreshedWith).toBe(REFRESH);
    const row = await stored();
    expect(row.accessToken).not.toContain(ACCESS);
    expect(await open(row.accessToken!)).toBe(`${ACCESS}-2`);
    expect(await open(row.refreshToken!)).toBe(`${REFRESH}-2`);
  });

  it('tokens stored in the clear before the switch are sealed once, and still read', async () => {
    // GitHub's old token format: 40 hex digits, which Better Auth's reader takes
    // for ciphertext and fails on until the pass seals it.
    const hexToken = 'ab12'.repeat(10);
    const plainRefresh = `legacy-refresh-${RUN}`;
    await sql`UPDATE account SET "accessToken" = ${hexToken}, "refreshToken" = ${plainRefresh},
                                 "accessTokenExpiresAt" = now() + interval '1 hour'
               WHERE "userId" = ${userId}`.execute(db);
    expect((await getAccessToken()).status).toBe(400);

    await reencryptOAuthTokens(db);
    const row = await stored();
    expect(row.accessToken).not.toBe(hexToken);
    expect(row.refreshToken).not.toContain(plainRefresh);
    expect(await open(row.accessToken!)).toBe(hexToken);
    expect(await open(row.refreshToken!)).toBe(plainRefresh);
    const res = await getAccessToken();
    expect(res.status).toBe(200);
    expect(((await res.json()) as { accessToken: string }).accessToken).toBe(hexToken);

    // A rerun leaves sealed values alone.
    await reencryptOAuthTokens(db);
    expect(await stored()).toEqual(row);
  });

  it('rotation moves a token to the current version; one under an unheld version is left', async () => {
    const saved = process.env.BETTER_AUTH_SECRETS;
    const NEW = `new-${'n'.repeat(40)}`;
    try {
      // Under the one secret (bare hex), and under a version nobody here holds.
      const underLegacy = await symmetricEncrypt({ key: betterAuthKey().key, data: ACCESS });
      const unheld = `$ba$9$${'0'.repeat(82)}`;
      await sql`UPDATE account SET "accessToken" = ${underLegacy}, "refreshToken" = ${unheld}
                 WHERE "userId" = ${userId}`.execute(db);
      process.env.BETTER_AUTH_SECRETS = `2:${NEW}`;
      const result = await reencryptOAuthTokens(db);
      expect(result.unheld[9]).toBeGreaterThanOrEqual(1);
      const row = await stored();
      expect(row.accessToken).toStartWith('$ba$2$');
      expect(row.refreshToken).toBe(unheld);
      const newOnly = { keys: new Map([[2, NEW]]), currentVersion: 2 };
      expect(await symmetricDecrypt({ key: newOnly, data: row.accessToken! })).toBe(ACCESS);
    } finally {
      if (saved === undefined) delete process.env.BETTER_AUTH_SECRETS;
      else process.env.BETTER_AUTH_SECRETS = saved;
    }
  });

  /** Run with these auth variables (undefined: unset), then put the harness's back. */
  async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<unknown>) {
    const set = (v: Record<string, string | undefined>) => {
      for (const [k, x] of Object.entries(v)) {
        if (x === undefined) delete process.env[k];
        else process.env[k] = x;
      }
    };
    const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    set(vars);
    try {
      await fn();
    } finally {
      set(saved);
    }
  }
  const setTokens = (access: string | null, refresh: string | null) =>
    sql`UPDATE account SET "accessToken" = ${access}, "refreshToken" = ${refresh}
         WHERE "userId" = ${userId}`.execute(db);
  const V1 = `one-${'1'.repeat(40)}`;
  const V2 = `two-${'2'.repeat(40)}`;
  const under = (version: number, secret: string, data: string) =>
    symmetricEncrypt({
      key: { keys: new Map([[version, secret]]), currentVersion: version },
      data,
    });
  /** The database, with `before` run ahead of each query whose SQL matches. */
  const intercepted = (match: RegExp, before: () => Promise<unknown>) => {
    const executor = db.getExecutor();
    const proxy = new Proxy(executor, {
      get(target, prop) {
        if (prop === 'executeQuery') {
          return async (query: { sql: string }, ...rest: unknown[]) => {
            if (match.test(query.sql)) await before();
            return (target.executeQuery as (...a: unknown[]) => unknown)(query, ...rest);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    return { getExecutor: () => proxy } as unknown as Database;
  };

  it('with the old secret dropped, a bare-hex token is reported lost and never wrapped again', async () => {
    const underOld = await symmetricEncrypt({ key: process.env.BETTER_AUTH_SECRET!, data: ACCESS });
    await setTokens(underOld, null);
    await withEnv({ BETTER_AUTH_SECRETS: `2:${V2}`, BETTER_AUTH_SECRET: undefined }, async () => {
      const result = await reencryptOAuthTokens(db);
      expect(result.undecryptable).toBeGreaterThanOrEqual(1);
    });
    expect((await stored()).accessToken).toBe(underOld);
  });

  it('a token under an older held version that does not decrypt is reported lost and left', async () => {
    // Under version 1, which is held but did not write it (a corrupt or substituted value).
    const garbage = `$ba$1$${'0'.repeat(82)}`;
    await setTokens(garbage, null);
    await withEnv({ BETTER_AUTH_SECRETS: `2:${V2},1:${V1}` }, async () => {
      expect((await reencryptOAuthTokens(db)).undecryptable).toBeGreaterThanOrEqual(1);
    });
    expect((await stored()).accessToken).toBe(garbage);
  });

  it('rotation only moves forward: replicas on different current versions do not flip a row', async () => {
    const v1 = await under(1, V1, ACCESS);
    const v2 = await under(2, V2, REFRESH);
    await setTokens(v1, v2);
    // Rotation step 1: a replica still on version 1 that already holds 2.
    const onOne = { BETTER_AUTH_SECRETS: `1:${V1},2:${V2}` };
    await withEnv(onOne, () => reencryptOAuthTokens(db));
    expect(await stored()).toEqual({ accessToken: v1, refreshToken: v2 });
    // A replica on version 2 moves the version-1 token forward and nothing back.
    await withEnv({ BETTER_AUTH_SECRETS: `2:${V2},1:${V1}` }, () => reencryptOAuthTokens(db));
    const moved = await stored();
    expect(moved.accessToken).toStartWith('$ba$2$');
    expect(moved.refreshToken).toBe(v2);
    // The replica on version 1 leaves it there.
    await withEnv(onOne, () => reencryptOAuthTokens(db));
    expect(await stored()).toEqual(moved);
  });

  it('a row changed between the read and the write is skipped, not overwritten', async () => {
    await setTokens(`plain-${RUN}`, null);
    const raced = `raced-${RUN}`;
    // A sign-in writes the row after the pass read it and before it writes.
    const racing = intercepted(/^\s*UPDATE account/, () => setTokens(raced, null));
    expect((await reencryptOAuthTokens(racing)).skipped).toBeGreaterThanOrEqual(1);
    expect((await stored()).accessToken).toBe(raced);
  });

  it('a failing pass warns with the rows left, carries no token, and lets the boot go on', async () => {
    const plain = `plain-${RUN}`;
    await setTokens(plain, null);
    const broken = intercepted(/ORDER BY id LIMIT/, async () => {
      throw new Error('connection reset');
    });
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(reencryptOAuthTokensAtBoot(broken)).resolves.toBeUndefined();
      const lines = warn.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(lines).toContain('could not seal OAuth tokens (connection reset)');
      expect(
        Number(/(\d+) account row\(s\) may still hold/.exec(lines)?.[1]),
      ).toBeGreaterThanOrEqual(1);
      expect(lines).not.toContain(plain);
    } finally {
      warn.mockRestore();
    }
    expect((await stored()).accessToken).toBe(plain);
  });
});
