/**
 * `two_factor_enabled` (ADR 0087): a session proves a second factor by how it was
 * signed in or by confirming one since, and an instance that demands it refuses
 * every session that has not. The setting was saved and read by nothing.
 *
 * Every door is asked over HTTP with real codes and real assertions. What the
 * proof looks like in Valkey is in auth-secondary-storage.test.ts; the SAML/OIDC
 * and extension sign-ins assert theirs in their own suites.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { getAuth, passkeyRelyingParty } from '../../lib/auth.js';
import { stillAuthenticated } from '../../lib/data/auth.js';
import { DDLManager } from '../../lib/data/index.js';
import {
  registerSignInProviders,
  unregisterSignInProviders,
} from '../../lib/extensions/sign-in.js';
import { problemOnError } from '../../lib/problem.js';
import { refreshServiceSettings } from '../../lib/service-settings.js';
import { resetUserFactors } from '../../lib/users.js';
import { __sweepIdle } from '../../lib/tenancy/index.js';
import {
  extensionAuthGate,
  registerExtensionPublicRoutes,
  unregisterExtensionPublicRoutes,
} from '../../middleware/extension-auth-gate.js';
import { secondFactorGate } from '../../middleware/second-factor.js';
import { _sseConnectionsForTests } from '../../routes/realtime.js';
import { _wsPermCacheForTests, websocketHandler } from '../../routes/ws.js';
import {
  createMemberSession,
  createSteppedUpGod,
  dropTestCollection,
  forgetInstalled,
  getTestApp,
  harnessAvailable,
  markInstalled,
  plantMagicLink,
  recoverGod,
  wsUpgradeData,
} from '../../testing/app-harness.js';
import {
  enrollTotp,
  newSoftPasskey,
  passkeyStepUp,
  registerSoftPasskey,
  type SoftPasskey,
  softAssertion,
  totpCode,
} from '../../testing/step-up.js';

const d = harnessAvailable() ? describe : describe.skip;
const PASSWORD = 'HarnessMember123!';
const COLLECTION = `mfa_${Date.now()}`;
const ENROLL = 'second_factor_enrollment_required';
const CONFIRM = 'second_factor_required';

d('a second factor the instance demands (ADR 0087)', () => {
  let app: Hono;
  let db: Database;
  let god: Awaited<ReturnType<typeof createSteppedUpGod>>;
  const keyIds: string[] = [];

  /** The row as an administrator's save leaves it, read as this replica's refresh does. */
  const demand = async (on: boolean) => {
    await db.deleteFrom('zv_settings').where('key', '=', 'two_factor_enabled').execute();
    if (on) {
      await sql`INSERT INTO zv_settings (key, value) VALUES ('two_factor_enabled', 'true')`.execute(
        db,
      );
    }
    await refreshServiceSettings(db);
  };
  const demanded = async (run: () => Promise<void>) => {
    await demand(true);
    try {
      await run();
    } finally {
      await demand(false);
    }
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createSteppedUpGod(app, db);
    await demand(false);
    await DDLManager.createCollection(db, {
      name: COLLECTION,
      fields: [{ name: 'title', type: 'text', required: false, unique: false, indexed: false }],
    } as never);
  });
  afterAll(async () => {
    if (!db) return;
    await demand(false);
    if (keyIds.length > 0) await db.deleteFrom('zv_api_keys').where('id', 'in', keyIds).execute();
    await dropTestCollection(db, COLLECTION).catch(() => {});
  });

  const req = (path: string, init?: RequestInit) => app.request(path, init);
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
  const get = (path: string, cookie?: string) =>
    app.request(path, { headers: cookie ? { cookie } : {} });
  /** What the gate says of a session: `in`, or the code it is refused with. */
  const door = async (cookie: string, path = '/api/me'): Promise<string> => {
    const res = await get(path, cookie);
    if (res.status === 200) return 'in';
    expect(res.status).toBe(403);
    return ((await res.json()) as { code: string }).code;
  };
  const proof = async (cookie: string) =>
    (
      (await (await get('/api/auth/get-session', cookie)).json()) as {
        session: { secondFactor?: boolean | null };
      }
    ).session.secondFactor === true;

  const member = () =>
    createMemberSession(app, db, { grants: [{ collection: COLLECTION, actions: ['read'] }] });
  const signIn = (email: string, cookie = '') =>
    post('/api/auth/sign-in/email', { email, password: PASSWORD }, cookie ? { cookie } : {});
  const enableTotp = async (cookie: string) => {
    const en = await post('/api/auth/two-factor/enable', { password: PASSWORD }, { cookie });
    const on = (await en.json()) as { totpURI: string; backupCodes: string[] };
    const code = totpCode(on.totpURI);
    expect((await post('/api/auth/two-factor/verify-totp', { code }, { cookie })).status).toBe(200);
    return on;
  };
  const withPasskey = async () => {
    const m = await member();
    const pk = await newSoftPasskey();
    const { origin } = passkeyRelyingParty();
    const reg = await registerSoftPasskey(req, m.cookie, pk, origin, { password: PASSWORD });
    expect(reg.status, await reg.clone().text()).toBe(200);
    return { ...m, pk };
  };
  const passkeySignIn = async (pk: SoftPasskey, uv: boolean) => {
    const { origin, rpID } = passkeyRelyingParty();
    const opts = await req('/api/auth/passkey/generate-authenticate-options');
    const { challenge } = (await opts.json()) as { challenge: string };
    const res = await post(
      '/api/auth/passkey/verify-authentication',
      { response: await softAssertion(pk, challenge, rpID, origin, { uv }) },
      { Origin: origin, cookie: cookieOf(opts) },
    );
    expect(res.status, await res.clone().text()).toBe(200);
    return cookieOf(res);
  };
  const magicLink = async (email: string, userId: string) => {
    await sql`UPDATE "user" SET "emailVerified" = true WHERE id = ${userId}`.execute(db);
    const url = await plantMagicLink(await getAuth().$context, email);
    const res = await req(url.pathname + url.search);
    expect(res.status).toBe(200);
    return cookieOf(res);
  };

  describe('what proves one, by how the session was signed in', () => {
    it('a password alone, with no factor on the account: enroll', async () => {
      const { cookie } = await member();
      expect(await proof(cookie)).toBe(false);
      await demanded(async () => expect(await door(cookie)).toBe(ENROLL));
      expect(await door(cookie)).toBe('in');
    });

    it('a password, then TOTP or a backup code; then the trusted device', async () => {
      const { email, cookie } = await member();
      const { totpURI, backupCodes } = await enableTotp(cookie);
      const signedIn = async (path: string, body: Record<string, unknown>) => {
        const held = await signIn(email);
        expect(((await held.json()) as { twoFactorRedirect: boolean }).twoFactorRedirect).toBe(
          true,
        );
        const res = await post(`/api/auth/two-factor/${path}`, body, { cookie: cookieOf(held) });
        expect(res.status, await res.clone().text()).toBe(200);
        return cookieOf(res);
      };
      const byCode = await signedIn('verify-totp', {
        code: totpCode(totpURI),
        trustDevice: true,
      });
      // The device's own cookie, without the session's: the next password there is not held.
      const device = byCode
        .split('; ')
        .filter((c) => c.includes('trust_device'))
        .join('; ');
      expect(device).not.toBe('');
      const trusted = await signIn(email, device);
      expect(((await trusted.clone().json()) as { user?: unknown }).user).toBeDefined();

      const byBackup = await signedIn('verify-backup-code', { code: backupCodes[0] });

      await demanded(async () => {
        expect(await door(byCode)).toBe('in');
        expect(await door(byBackup)).toBe('in');
        expect(await door(cookieOf(trusted))).toBe('in');
      });

      // The authenticator is taken out and another set up: the device gave no code of it.
      const { user } = (await trusted.clone().json()) as { user: { id: string } };
      await resetUserFactors(db, db, user.id);
      const plain = (await (await signIn(email, device)).json()) as { user?: unknown };
      expect(plain.user).toBeDefined();
      await enableTotp(cookieOf(await signIn(email)));
      for (const kept of [device, cookieOf(trusted)]) {
        const held = (await (await signIn(email, kept)).json()) as { twoFactorRedirect?: boolean };
        expect(held.twoFactorRedirect).toBe(true);
      }
    });

    it('a passkey that verified its user; one that only felt a touch does not', async () => {
      const { pk } = await withPasskey();
      const verified = await passkeySignIn(pk, true);
      const touched = await passkeySignIn(pk, false);
      await demanded(async () => {
        expect(await door(verified)).toBe('in');
        expect(await door(touched)).toBe(CONFIRM);
        const { origin } = passkeyRelyingParty();
        await passkeyStepUp(req, touched, pk, 'session.confirm', origin);
        expect(await door(touched)).toBe('in');
      });
    });

    it('a password on an account with a passkey only: confirm it', async () => {
      const { email, pk } = await withPasskey();
      const cookie = cookieOf(await signIn(email));
      await demanded(async () => {
        expect(await door(cookie)).toBe(CONFIRM);
        const { origin } = passkeyRelyingParty();
        await passkeyStepUp(req, cookie, pk, 'session.confirm', origin);
        expect(await door(cookie)).toBe('in');
      });
    });

    it('a magic link on an account with TOTP: confirm with the code, or a backup code', async () => {
      const { email, userId, cookie } = await member();
      const { totpURI, backupCodes } = await enableTotp(cookie);
      const byLink = await magicLink(email, userId);
      const lostPhone = await magicLink(email, userId);
      await demanded(async () => {
        expect(await door(byLink)).toBe(CONFIRM);
        const v = await post(
          '/api/auth/step-up/verify',
          { action: 'session.confirm', code: totpCode(totpURI) },
          { cookie: byLink },
        );
        expect(v.status, await v.clone().text()).toBe(200);
        expect(await door(byLink)).toBe('in');

        const wrong = await post(
          '/api/auth/two-factor/verify-backup-code',
          { code: 'aaaaa-bbbbb' },
          { cookie: lostPhone },
        );
        expect(wrong.status).toBe(401);
        expect(await door(lostPhone)).toBe(CONFIRM);
        const backup = await post(
          '/api/auth/two-factor/verify-backup-code',
          { code: backupCodes[0] },
          { cookie: lostPhone },
        );
        expect(backup.status).toBe(200);
        expect(await door(lostPhone)).toBe('in');
      });
    });

    it("a magic link asks for the account's own factor on an instance that demands none", async () => {
      const none = await member();
      expect(await door(await magicLink(none.email, none.userId))).toBe('in');

      const { email, userId, pk } = await withPasskey();
      const byLink = await magicLink(email, userId);
      expect(await door(byLink)).toBe(CONFIRM);
      expect(await door(byLink, `/api/data/${COLLECTION}`)).toBe(CONFIRM);
      // Its password alone is the owner's own choice, as before.
      expect(await door(cookieOf(await signIn(email)))).toBe('in');
      const { origin } = passkeyRelyingParty();
      await passkeyStepUp(req, byLink, pk, 'session.confirm', origin);
      expect(await door(byLink)).toBe('in');
    });

    it('a password set by a mailed link owes the factor the account had, until it is changed inside', async () => {
      const reset = async (userId: string, newPassword: string) => {
        const token = `mfa-reset-${crypto.randomUUID()}`;
        await (await getAuth().$context).internalAdapter.createVerificationValue({
          identifier: `reset-password:${token}`,
          value: userId,
          expiresAt: new Date(Date.now() + 60_000),
        });
        const res = await post('/api/auth/reset-password', { newPassword, token });
        expect(res.status, await res.clone().text()).toBe(200);
      };
      const enter = async (email: string, password: string) =>
        cookieOf(await post('/api/auth/sign-in/email', { email, password }));
      const { origin } = passkeyRelyingParty();
      const mailed = 'Pear-4821-orchard';

      const { email, userId, pk } = await withPasskey();
      // An address nobody confirmed is another case (squatted-address.test.ts).
      await sql`UPDATE "user" SET "emailVerified" = true WHERE id = ${userId}`.execute(db);
      await reset(userId, mailed);
      const byPassword = await enter(email, mailed);
      expect(await door(byPassword)).toBe(CONFIRM);
      // The owner's own sign-in with the key says nothing of who set the password.
      const owner = await passkeySignIn(pk, true);
      expect(await door(owner)).toBe('in');
      expect(await door(await enter(email, mailed))).toBe(CONFIRM);
      await passkeyStepUp(req, byPassword, pk, 'session.confirm', origin);
      expect(await door(byPassword)).toBe('in');

      const own = 'Quince-7315-meadow';
      const changed = await post(
        '/api/auth/change-password',
        { currentPassword: mailed, newPassword: own },
        { cookie: byPassword },
      );
      expect(changed.status, await changed.clone().text()).toBe(200);
      expect(await door(await enter(email, own))).toBe('in');

      // Without a factor there is none to owe, and one added later is added with the password.
      const none = await member();
      await reset(none.userId, mailed);
      const plain = await enter(none.email, mailed);
      expect(await door(plain)).toBe('in');
      const added = await registerSoftPasskey(req, plain, await newSoftPasskey(), origin, {
        password: mailed,
      });
      expect(added.status).toBe(200);
      expect(await door(await enter(none.email, mailed))).toBe('in');
    });

    it('a live connection of such a session is not kept', async () => {
      const { email, userId } = await withPasskey();
      const tokenOf = async (cookie: string) =>
        (
          (await (await get('/api/auth/get-session', cookie)).json()) as {
            session: { token: string };
          }
        ).session.token;
      const owed = {
        kind: 'session' as const,
        userId,
        token: await tokenOf(await magicLink(email, userId)),
      };
      const plain = {
        kind: 'session' as const,
        userId,
        token: await tokenOf(cookieOf(await signIn(email))),
      };
      const { live } = await stillAuthenticated(db, [owed, plain]);
      expect([live.has(owed), live.has(plain)]).toEqual([false, true]);
    });

    it('a passkey that only felt a touch is refused when it is added', async () => {
      const m = await member();
      const pk = await newSoftPasskey();
      const { origin } = passkeyRelyingParty();
      const opts = await get('/api/auth/passkey/generate-register-options', m.cookie);
      const asked = (await opts.json()) as { authenticatorSelection: { userVerification: string } };
      expect(asked.authenticatorSelection.userVerification).toBe('required');

      const add = (uv: boolean) =>
        registerSoftPasskey(req, m.cookie, pk, origin, { password: PASSWORD, uv });
      const touched = await add(false);
      expect(touched.status).toBe(403);
      expect(((await touched.json()) as { code: string }).code).toBe(
        'step_up_user_verification_required',
      );
      expect(await proof(m.cookie)).toBe(false);
      expect((await add(true)).status).toBe(200);
      expect(await proof(m.cookie)).toBe(true);
    });

    it('a CLI session, by the step-up that approved it', async () => {
      const start = await post('/api/auth/cli/start', { kind: 'login' });
      const { device_code, user_code } = (await start.json()) as Record<string, string>;
      const ok = await post(
        '/api/auth/cli/approve',
        { code: user_code },
        { cookie: god.cookie, ...(await god.stepUp(`cli.approve:${user_code}`)) },
      );
      expect(ok.status).toBe(200);
      const { token } = (await (await post('/api/auth/cli/poll', { device_code })).json()) as {
        token: string;
      };
      await demanded(async () => {
        const res = await req('/api/me', { headers: { Authorization: `Bearer ${token}` } });
        expect(res.status).toBe(200);
      });
    });
  });

  it('enrolling the first factor lets the session in: TOTP and passkey', async () => {
    const totp = await member();
    const key = await member();
    await demanded(async () => {
      expect(await door(totp.cookie)).toBe(ENROLL);
      const { cookie } = await enrollTotp(req, totp.cookie, PASSWORD);
      expect(await door(cookie)).toBe('in');

      const checked = await post(
        '/api/auth/step-up/check-password',
        { password: PASSWORD },
        { cookie: key.cookie },
      );
      expect(checked.status).toBe(204);
      const { origin } = passkeyRelyingParty();
      const reg = await registerSoftPasskey(req, key.cookie, await newSoftPasskey(), origin, {
        password: PASSWORD,
      });
      expect(reg.status).toBe(200);
      expect(await door(key.cookie)).toBe('in');
    });
  });

  it('a change of password keeps the proof of the session that made it', async () => {
    const { cookie } = await withPasskey();
    const change = (c: string, currentPassword: string, newPassword: string) =>
      post('/api/auth/change-password', { currentPassword, newPassword }, { cookie: c });
    const res = await change(cookie, PASSWORD, 'Pear-4821-orchard');
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await proof(cookieOf(res))).toBe(true);

    const bare = await member();
    const other = await change(bare.cookie, PASSWORD, 'Pear-4821-orchard');
    expect(await proof(cookieOf(other))).toBe(false);
  });

  describe('without the last factor the proof is gone, on every session', () => {
    it('TOTP disabled', async () => {
      const { email, cookie } = await member();
      const { cookie: own, totpURI } = await enrollTotp(req, cookie, PASSWORD);
      const v = await post(
        '/api/auth/step-up/verify',
        { action: 'factor.totp.disable', code: totpCode(totpURI) },
        { cookie: own },
      );
      const { token } = (await v.json()) as { token: string };
      expect(await proof(own)).toBe(true);
      const off = await post(
        '/api/auth/two-factor/disable',
        { password: PASSWORD },
        { cookie: own, 'X-Zveltio-Step-Up': token },
      );
      expect(off.status, await off.clone().text()).toBe(200);
      expect(await proof(cookieOf(off))).toBe(false);
      await demanded(async () => {
        expect(await door(cookieOf(off))).toBe(ENROLL);
        expect(await door(cookieOf(await signIn(email)))).toBe(ENROLL);
      });
    });

    it('a passkey deleted: only the last one counts, and it does for every session', async () => {
      const { cookie, pk } = await withPasskey();
      const { origin } = passkeyRelyingParty();
      const elsewhere = await passkeySignIn(pk, true);
      const second = await newSoftPasskey();
      const added = await registerSoftPasskey(req, cookie, second, origin, {
        headers: {
          'X-Zveltio-Step-Up': await passkeyStepUp(req, cookie, pk, 'factor.passkey.add', origin),
        },
      });
      expect(added.status).toBe(200);
      // By credential: the list comes in no order.
      const list = (await (await get('/api/auth/passkey/list-user-passkeys', cookie)).json()) as {
        id: string;
        credentialID: string;
      }[];
      const idOf = (key: SoftPasskey) => {
        const wanted = Buffer.from(key.credentialId).toString('base64url');
        return list.find((p) => p.credentialID === wanted)!.id;
      };
      const before = await sql<{ id: string; updatedAt: Date }>`
        SELECT id, "updatedAt" FROM session WHERE "secondFactor" ORDER BY id`.execute(db);
      const remove = async (id: string, key: SoftPasskey) => {
        const res = await post(
          '/api/auth/passkey/delete-passkey',
          { id },
          {
            cookie,
            'X-Zveltio-Step-Up': await passkeyStepUp(
              req,
              cookie,
              key,
              'factor.passkey.remove',
              origin,
            ),
          },
        );
        expect(res.status, await res.clone().text()).toBe(200);
      };
      await remove(idOf(pk), pk);
      expect(await proof(cookie)).toBe(true);
      expect(await proof(elsewhere)).toBe(true);
      await remove(idOf(second), second);
      expect(await proof(cookie)).toBe(false);
      expect(await proof(elsewhere)).toBe(false);
      // Taking the proof back is no use of the session: its life is not renewed.
      const after = await sql<{ id: string; updatedAt: Date }>`
        SELECT id, "updatedAt" FROM session WHERE "secondFactor" = false`.execute(db);
      for (const s of after.rows) {
        const was = before.rows.find((r) => r.id === s.id);
        if (was) expect(s.updatedAt).toEqual(was.updatedAt);
      }
      expect(after.rows.length).toBeGreaterThanOrEqual(2);
    });

    it('god recovery with clear_factors ends the sessions, and the new one enrolls', async () => {
      const m = await withPasskey();
      await demanded(async () => {
        expect(await door(m.cookie)).toBe('in');
        // Refused as a promotion here (a god exists); the recovery of this very god works.
        const { email } = (
          (await (await get('/api/auth/get-session', god.cookie)).json()) as {
            user: { email: string };
          }
        ).user;
        const res = await recoverGod(app, email, { clear_factors: true });
        expect(res.status, await res.clone().text()).toBe(200);
        expect((await get('/api/me', god.cookie)).status).toBe(401);
        const again = cookieOf(
          await post('/api/auth/sign-in/email', { email, password: 'Plum-4821-orchard' }),
        );
        expect(await door(again)).toBe(ENROLL);
        const { origin } = passkeyRelyingParty();
        const pk = await newSoftPasskey();
        const reg = await registerSoftPasskey(req, again, pk, origin, {
          password: 'Plum-4821-orchard',
        });
        expect(reg.status).toBe(200);
        expect(await door(again)).toBe('in');
      });
      god = await createSteppedUpGod(app, db);
    });
  });

  it('no request sets the field', async () => {
    const { cookie, email } = await member();
    for (const body of [{ secondFactor: true }, { secondFactor: 1, userAgent: 'x' }]) {
      const res = await post('/api/auth/update-session', body, { cookie });
      expect(res.status).toBe(400);
    }
    await post('/api/auth/update-user', { name: 'x', secondFactor: true }, { cookie });
    const again = await post('/api/auth/sign-in/email', {
      email,
      password: PASSWORD,
      secondFactor: true,
    });
    expect(await proof(cookieOf(again))).toBe(false);
    expect(await proof(cookie)).toBe(false);
  });

  it('refuses every door but the listed ones', async () => {
    const { cookie } = await member();
    const { origin } = passkeyRelyingParty();
    await demanded(async () => {
      for (const path of [
        '/api/me',
        `/api/data/${COLLECTION}`,
        '/api/collections',
        '/api/settings',
        '/api/health/version',
        '/api/nothing-here',
        '/ext/nothing/here',
        '/files/private/report.pdf',
        '/files/private/report.pdf?exp=1&sig=x',
        `/api/realtime/stream?collection=${COLLECTION}`,
        '/api/auth/list-sessions',
        '/api/auth/list-accounts',
        '/api/auth/cli/request?code=BCDF-GHJK',
        '/api/auth/sso/providers',
        '/api/auth/get-session/../list-sessions',
      ]) {
        expect(await door(cookie, path), path).toBe(ENROLL);
      }
      for (const path of [
        '/api/auth/update-user',
        '/api/auth/change-email',
        '/api/auth/change-password',
        '/api/auth/delete-user',
        '/api/auth/link-social',
        '/api/auth/two-factor/generate-backup-codes',
        '/api/auth/two-factor/verify-otp',
        '/api/auth/cli/approve',
        '/api/auth/sign-in/email/x',
        `/api/data/${COLLECTION}`,
      ]) {
        const res = await post(path, {}, { cookie, Origin: origin });
        expect(res.status, path).toBe(403);
        expect(((await res.json()) as { code: string }).code, path).toBe(ENROLL);
      }
      expect(await wsUpgradeData(app, { cookie })).toBeUndefined();

      for (const path of [
        '/api/auth/get-session',
        '/api/settings/public',
        '/api/sign-in/providers',
        '/api/health',
        '/health',
        '/api/auth/passkey/list-user-passkeys',
      ]) {
        expect((await get(path, cookie)).status, path).toBe(200);
      }
      // A public file is anyone's; there is none of this name.
      expect((await get('/files/public/logo.png', cookie)).status).toBe(404);
      expect((await post('/api/auth/sign-out', {}, { cookie })).status).toBe(200);
      // A visitor is judged as before.
      expect((await get('/api/me')).status).toBe(401);
    });
  });

  it("an extension's routes: a caller's and a public one closed, its sign-in steps open", async () => {
    const { cookie } = await member();
    const auth = getAuth();
    const ext = new Hono();
    ext.onError(problemOnError);
    ext.use('/ext/*', extensionAuthGate(auth as never, db), secondFactorGate(auth));
    ext.all('/ext/*', (c) => c.text('in'));
    const names = ['test/mfasso', 'test/mfashop'];
    await markInstalled(db, ...names);
    for (const name of names)
      registerExtensionPublicRoutes(name, [{ method: 'GET', path: '/open/*', access: 'public' }]);
    registerSignInProviders('test/mfasso', [
      { id: 'sso', label: 'SSO', kind: 'redirect', route: '/open/start' },
    ]);
    try {
      await demanded(async () => {
        const as = async (path: string, c?: string) =>
          (await ext.request(path, { headers: c ? { cookie: c } : {} })).status;
        expect(await as('/ext/test/mfasso/open/callback', cookie)).toBe(200);
        expect(await as('/ext/test/mfasso/mine', cookie)).toBe(403);
        expect(await as('/ext/test/mfashop/open/cart', cookie)).toBe(403);
        expect(await as('/ext/test/mfashop/open/cart')).toBe(200);
        expect(await as('/ext/test/mfashop/open/cart', god.cookie)).toBe(200);
      });
    } finally {
      unregisterSignInProviders('test/mfasso');
      await forgetInstalled(db, ...names);
      for (const name of names) unregisterExtensionPublicRoutes(name);
    }
  });

  it('an API key is not asked; one sent beside a session is that session', async () => {
    const made = await post(
      '/api/api-keys',
      { name: `mfa ${Date.now()}`, scopes: [{ collection: COLLECTION, actions: ['read'] }] },
      { cookie: god.cookie },
    );
    expect(made.status, await made.clone().text()).toBe(200);
    const { id, key } = (await made.json()) as { id: string; key: string };
    keyIds.push(id);
    const { cookie } = await member();
    await demanded(async () => {
      const list = async (headers: Record<string, string>) =>
        (await req(`/api/data/${COLLECTION}`, { headers })).status;
      expect(await list({ 'X-API-Key': key })).toBe(200);
      expect(await list({ 'X-API-Key': key, cookie })).toBe(403);
    });
  });

  it('turning it on closes the live connections of sessions without the proof', async () => {
    const without = await member();
    const proven = await withPasskey();
    const openWs = async (cookie: string) => {
      const data = await wsUpgradeData(app, { cookie });
      expect(data).toBeDefined();
      const id = `ws_mfa_${crypto.randomUUID()}`;
      let code = 0;
      websocketHandler.open({
        data: { ...data, id },
        send: () => 0,
        close: (c: number) => {
          code = c;
        },
      } as never);
      return { id, closed: () => code };
    };
    const openSse = async (cookie: string) => {
      const res = await get(`/api/realtime/stream?collection=${COLLECTION}`, cookie);
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      await reader.read();
      return reader;
    };
    const gone = await openWs(without.cookie);
    const kept = await openWs(proven.cookie);
    const sse = [await openSse(without.cookie), await openSse(proven.cookie)];
    try {
      // `demand` is the refresh, so this is also the replica that did not take the write.
      await demanded(async () => {
        for (let i = 0; i < 150 && !gone.closed(); i++) await Bun.sleep(20);
        await __sweepIdle();
        expect(gone.closed()).toBe(4001);
        expect(_sseConnectionsForTests().has(without.userId)).toBe(false);
        expect(kept.closed()).toBe(0);
        expect(_sseConnectionsForTests().has(proven.userId)).toBe(true);
      });
    } finally {
      for (const r of sse) await r.cancel().catch(() => {});
      for (const s of [gone, kept]) _wsPermCacheForTests().connections.delete(s.id);
    }
  });

  describe('the switch', () => {
    const put = (value: unknown, cookie = god.cookie) =>
      app.request('/api/settings/two_factor_enabled', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ value }),
      });
    const patch = (body: unknown) =>
      app.request('/api/settings/bulk', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', cookie: god.cookie },
        body: JSON.stringify(body),
      });

    it('takes true, false or null', async () => {
      for (const value of ['true', 1, 'yes', {}]) {
        expect((await put(value)).status, String(value)).toBe(400);
        expect((await patch({ two_factor_enabled: value })).status).toBe(400);
      }
    });

    it('is turned on only by a session that proved a factor, on both write paths', async () => {
      const { cookie } = await member();
      const mark = (v: boolean) =>
        sql`UPDATE session SET "secondFactor" = ${v} WHERE "userId" =
              (SELECT id FROM "user" WHERE role = 'god')`.execute(db);
      try {
        // Its configuration window is open; the proof is what is missing.
        await mark(false);
        for (const res of [await put(true), await patch({ two_factor_enabled: true })]) {
          expect(res.status).toBe(403);
          expect(((await res.json()) as { code: string }).code).toBe(CONFIRM);
        }
        expect((await patch({ two_factor_enabled: false })).status).toBe(200);
        expect(await door(cookie)).toBe('in');

        await mark(true);
        expect((await patch({ two_factor_enabled: true })).status).toBe(200);
        expect(await door(cookie)).toBe(ENROLL);
        expect(await door(god.cookie)).toBe('in');
        expect((await put(false)).status).toBe(200);
        expect(await door(cookie)).toBe('in');
      } finally {
        await mark(true);
        await demand(false);
      }
    });
  });
});
