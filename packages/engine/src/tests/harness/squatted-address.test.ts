/**
 * An address somebody else registered first (ADR 0087, amendment 2026-12-29):
 * the owner of the mailbox gets the account, and whoever made it is out of it.
 * The other person holds everything an account can hold: a password, a session, a
 * passkey, TOTP with a trusted device, an API key, a linked provider. Its factors
 * date from before a mail server was set: with one, an unconfirmed account adds
 * none (first-factor-address.test.ts).
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test';
import { github } from 'better-auth/social-providers';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { parseMigrationFile } from '../../db/migrations/index.js';
import { MAIL_LANGUAGES, VERIFY_LINK_PAGE } from '../../lib/account-mail-texts.js';
import { _settleAuditWrites } from '../../lib/audit.js';
import { getAuth, passkeyRelyingParty } from '../../lib/auth.js';
import { _internalForTests as emailInternals } from '../../lib/email.js';
import { refreshServiceSettings } from '../../lib/service-settings.js';
import { _setTuningForTests } from '../../lib/tuning.js';
import { DEFAULT_TENANT_ID } from '../../lib/tenancy/index.js';
import { getTestApp, harnessAvailable } from '../../testing/app-harness.js';
import {
  enrollTotp,
  newSoftPasskey,
  passkeyStepUp,
  registerSoftPasskey,
  type SoftPasskey,
  softAssertion,
  totpCode,
} from '../../testing/step-up.js';

type Sent = { to: string; subject: string; text: string };
const mails: Sent[] = [];
mock.module('nodemailer', () => ({
  createTransport: () => ({
    sendMail: async (m: Sent) => {
      mails.push(m);
      return { messageId: 'x' };
    },
    close: () => {},
  }),
}));

const d = harnessAvailable() ? describe : describe.skip;
const STRANGER = 'Heron-9134-lantern';
const OWNER = 'Pear-4821-orchard';
const OUT = '401 unauthorized';
const OWED = '403 second_factor_required';
type Providers = { socialProviders: { id: string }[] };

d('an address somebody else registered first', () => {
  let app: Hono;
  let db: Database;
  let realProviders: Providers['socialProviders'];
  /** Who the fake GitHub says is signing in. */
  const idp = { id: '', email: '' };
  const savedHost = process.env.SMTP_HOST;
  const { origin, rpID } = passkeyRelyingParty();
  const users: string[] = [];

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
  const door = async (headers: Record<string, string>) => {
    const res = await req('/api/me', { headers });
    if (res.status === 200) return 'in';
    return `${res.status} ${((await res.json()) as { code?: string }).code ?? ''}`.trim();
  };
  const byCookie = (cookie: string) => door({ cookie });

  interface State {
    id: string;
    verified: boolean;
    passkeys: number;
    totp: number;
    links: number;
    passwords: number;
    sessions: number;
    keys: number;
    devices: number;
  }
  const state = async (email: string): Promise<State> =>
    (
      await sql<State>`
        SELECT u.id, u."emailVerified" AS verified,
               (SELECT count(*)::int FROM passkey p WHERE p."userId" = u.id) AS passkeys,
               (SELECT count(*)::int FROM "twoFactor" t WHERE t."userId" = u.id) AS totp,
               (SELECT count(*)::int FROM account a WHERE a."userId" = u.id
                  AND a."providerId" <> 'credential') AS links,
               (SELECT count(*)::int FROM account a WHERE a."userId" = u.id
                  AND a."providerId" = 'credential') AS passwords,
               (SELECT count(*)::int FROM session s WHERE s."userId" = u.id) AS sessions,
               (SELECT count(*)::int FROM zv_api_keys k WHERE k.created_by = u.id AND k.is_active) AS keys,
               ((SELECT count(*) FROM zv_push_subscriptions s WHERE s.user_id = u.id)
                + (SELECT count(*) FROM zvd_push_tokens t WHERE t.user_id = u.id))::int AS devices
          FROM "user" u WHERE u.email = ${email}`.execute(db)
    ).rows[0]!;

  /** The path of the link holding `part` in the last such mail to `email`. */
  const linkIn = async (email: string, part: string) => {
    const find = () => mails.findLast((m) => m.to === email && m.text.includes(part));
    for (let i = 0; i < 200 && !find(); i++) await Bun.sleep(10);
    const link = new RegExp(`http\\S+?${part}[^\\s"<]*`).exec(find()?.text ?? '')?.[0];
    if (!link) throw new Error(`no ${part} mail for ${email}`);
    const url = new URL(link);
    return url.pathname + url.search;
  };

  const signUp = async () => {
    const email = `squat-${crypto.randomUUID()}@test.local`;
    const res = await post('/api/auth/sign-up/email', { email, password: STRANGER, name: 'S' });
    expect(res.status, await res.clone().text()).toBe(200);
    const { id } = await state(email);
    users.push(id);
    return { email, id, cookie: cookieOf(res), bearer: res.headers.get('set-auth-token') ?? '' };
  };
  const beforeMail = async <T>(enroll: () => Promise<T>): Promise<T> => {
    delete process.env.SMTP_HOST;
    try {
      return await enroll();
    } finally {
      process.env.SMTP_HOST = '127.0.0.1';
    }
  };
  const addPasskey = async (cookie: string, password = STRANGER) => {
    const pk = await newSoftPasskey();
    const res = await beforeMail(() => registerSoftPasskey(req, cookie, pk, origin, { password }));
    expect(res.status, await res.clone().text()).toBe(200);
    return pk;
  };
  const byPasskey = async (pk: SoftPasskey) => {
    const opts = await req('/api/auth/passkey/generate-authenticate-options');
    const { challenge } = (await opts.json()) as { challenge: string };
    const res = await post(
      '/api/auth/passkey/verify-authentication',
      { response: await softAssertion(pk, challenge, rpID, origin, { uv: true }) },
      { Origin: origin, cookie: cookieOf(opts) },
    );
    return res.status === 200 ? byCookie(cookieOf(res)) : 'refused';
  };
  const byPassword = async (email: string, password: string, cookie = '') => {
    const res = await post('/api/auth/sign-in/email', { email, password }, { cookie });
    if (res.status !== 200) return 'refused';
    if (((await res.clone().json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect) {
      return 'asked for TOTP';
    }
    return byCookie(cookieOf(res));
  };
  const mintKey = async (cookie: string, pk: SoftPasskey) => {
    const res = await post(
      '/api/me/api-keys',
      {
        name: 'k',
        scopes: [{ collection: 'x', actions: ['read'] }],
        expires_at: new Date(Date.now() + 864e5).toISOString(),
      },
      {
        cookie,
        'X-Zveltio-Step-Up': await passkeyStepUp(req, cookie, pk, 'api_key.create', origin),
      },
    );
    expect(res.status, await res.clone().text()).toBe(200);
  };
  /** A browser and a phone this session has its notifications pushed to. */
  const addDevices = async (cookie: string) => {
    const bytes = (n: number, first = 1) =>
      Buffer.from([first, ...new Array(n - 1).fill(1)]).toString('base64url');
    const browser = await post(
      '/api/notifications/push/subscribe',
      {
        endpoint: `https://93.184.216.34/${crypto.randomUUID()}`,
        p256dh: bytes(65, 4),
        auth: bytes(16),
      },
      { cookie },
    );
    expect(browser.status, await browser.clone().text()).toBe(201);
    const phone = await post(
      '/api/notifications/push-tokens',
      { token: crypto.randomUUID(), platform: 'fcm' },
      { cookie },
    );
    expect(phone.status, await phone.clone().text()).toBe(200);
  };
  /** Through the fake GitHub: sign in, or with a session link it to that account. */
  const github_ = async (who: { id: string; email: string }, cookie = '') => {
    Object.assign(idp, who);
    const start = await post(
      cookie ? '/api/auth/link-social' : '/api/auth/sign-in/social',
      { provider: 'github', callbackURL: '/after', disableRedirect: true },
      { cookie },
    );
    const { url } = (await start.json()) as { url: string };
    const s = new URL(url).searchParams.get('state') ?? '';
    const back = await req(`/api/auth/callback/github?code=x&state=${encodeURIComponent(s)}`, {
      headers: { cookie: [cookie, cookieOf(start)].filter(Boolean).join('; ') },
    });
    return { location: back.headers.get('location') ?? '', cookie: cookieOf(back) };
  };

  const resetToken = async (email: string) => {
    mails.length = 0;
    await post('/api/auth/request-password-reset', { email, redirectTo: '/r' });
    const path = await linkIn(email, '/api/auth/reset-password/');
    return path.split('/reset-password/')[1]!.split('?')[0]!;
  };
  const reset = async (email: string) =>
    post('/api/auth/reset-password', { token: await resetToken(email), newPassword: OWNER });
  const magic = async (email: string) => {
    await post('/api/auth/sign-in/magic-link', { email });
    return cookieOf(await req(await linkIn(email, '/api/auth/magic-link/verify')));
  };
  const setting = async (key: string, on: boolean) => {
    await db.deleteFrom('zv_settings').where('key', '=', key).execute();
    if (on) {
      await db
        .insertInto('zv_settings')
        .values({ key, value: true as never })
        .execute();
    }
    await refreshServiceSettings(db);
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    process.env.SMTP_HOST = '127.0.0.1';
    emailInternals.resetSmtpCacheForTests();
    await setting('email_code_sign_in', true);
    await setting('member_api_keys', true);
    const ctx = (await getAuth().$context) as unknown as Providers;
    realProviders = ctx.socialProviders;
    ctx.socialProviders = [
      ...realProviders.filter((p) => p.id !== 'github'),
      Object.assign(github({ clientId: 'harness', clientSecret: 'harness' }), {
        validateAuthorizationCode: async () => ({ accessToken: 'x', tokenType: 'bearer' }),
        getUserInfo: async () => ({
          user: { id: idp.id, email: idp.email, name: 'G', emailVerified: true },
          data: { id: idp.id },
        }),
      }),
    ];
  });

  afterEach(() => {
    mock.restore();
  });

  afterAll(async () => {
    if (!db) return;
    ((await getAuth().$context) as unknown as Providers).socialProviders = realProviders;
    await setting('email_code_sign_in', false);
    await setting('member_api_keys', false);
    if (savedHost === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = savedHost;
    emailInternals.resetSmtpCacheForTests();
    await sql`DELETE FROM zv_api_keys WHERE created_by = ANY(${users}::text[])`.execute(db);
    await sql`DELETE FROM zv_invitations WHERE accepted_by = ANY(${users}::text[])`.execute(db);
    await sql`DELETE FROM "user" WHERE id = ANY(${users}::text[])`.execute(db);
  });

  describe('the verification link', () => {
    const mailed = async (callbackURL?: string) => {
      const who = await signUp();
      await post(
        '/api/auth/send-verification-email',
        { email: who.email, ...(callbackURL ? { callbackURL } : {}) },
        { cookie: who.cookie },
      );
      const path = await linkIn(who.email, '/api/auth/verify-email');
      // Better Auth writes `callbackURL=/` when none was asked for.
      return { ...who, path: callbackURL ? path : path.replace(/&callbackURL=[^&]*/, '') };
    };

    for (const callbackURL of ['/after', undefined]) {
      const how = callbackURL ? 'with a callbackURL' : 'without one';

      it(`confirms nothing signed out or in another account, ${how}`, async () => {
        const v = await mailed(callbackURL);
        const other = await signUp();
        for (const cookie of ['', other.cookie]) {
          const res = await req(v.path, { headers: { cookie } });
          expect(res.status).toBe(403);
          expect(((await res.json()) as { code: string }).code).toBe('sign_in_to_verify');
          expect((await state(v.email)).verified).toBe(false);
        }
        // So the owner who then signs in by mail shares the account with nobody.
        expect(await byCookie(await magic(v.email))).toBe('in');
        expect(await byCookie(v.cookie)).toBe(OUT);
        expect(await byPassword(v.email, STRANGER)).toBe('refused');
      });

      it(`confirms it where the account is signed in, ${how}`, async () => {
        const v = await mailed(callbackURL);
        const res = await req(v.path, { headers: { cookie: v.cookie } });
        if (callbackURL) expect(res.headers.get('location')).toBe(callbackURL);
        else expect(await res.json()).toEqual({ status: true, user: null });
        expect((await state(v.email)).verified).toBe(true);
      });

      it(`takes a native client's bearer token for signed in, ${how}`, async () => {
        const v = await mailed(callbackURL);
        const res = await req(v.path, { headers: { authorization: `Bearer ${v.bearer}` } });
        expect(res.status).toBeLessThan(400);
        expect((await state(v.email)).verified).toBe(true);
      });
    }

    it('tells a person in a browser what to do, in their language', async () => {
      for (const path of [(await mailed('/after')).path, (await mailed()).path]) {
        for (const language of MAIL_LANGUAGES) {
          const res = await req(path, {
            headers: {
              accept: 'text/html,*/*;q=0.8',
              'accept-language': `xx,${language}-ZZ;q=0.9`,
            },
          });
          expect(res.status).toBe(403);
          expect(res.headers.get('content-type')).toContain('text/html');
          expect(res.headers.get('referrer-policy')).toBe('no-referrer');
          const page = await res.text();
          expect(page).toContain(`<html lang="${language}">`);
          expect(page).toContain(Bun.escapeHTML(VERIFY_LINK_PAGE[language].subject));
          expect(page).toMatch(/<a href="http[^"]+">/);
          expect(page).not.toMatch(/\{\w+\}/);
        }
      }
    });

    it('is not opened by a sign-in that still owes a factor', async () => {
      const v = await mailed('/after');
      await addPasskey(v.cookie);
      const owner = await magic(v.email);
      expect(await byCookie(owner)).toBe(OWED);
      expect((await req(v.path, { headers: { cookie: owner } })).status).toBe(403);
      expect((await state(v.email)).verified).toBe(false);
    });
  });

  describe('a password reset by mail', () => {
    it('gives the account to the owner of the mailbox, and nothing of the stranger stays', async () => {
      const s = await signUp();
      // TOTP first: its enrollment is what replaces the session.
      const { cookie, totpURI } = await beforeMail(() => enrollTotp(req, s.cookie, STRANGER));
      const held = await post('/api/auth/sign-in/email', { email: s.email, password: STRANGER });
      const trusted = await post(
        '/api/auth/two-factor/verify-totp',
        { code: totpCode(totpURI, 1), trustDevice: true },
        { cookie: cookieOf(held) },
      );
      expect(trusted.status).toBe(200);
      const device = cookieOf(trusted);
      expect(device).toContain('trust_device');
      const stepUp = await post(
        '/api/auth/step-up/verify',
        { action: 'factor.passkey.add', code: totpCode(totpURI, -1) },
        { cookie },
      );
      const { token } = (await stepUp.json()) as { token: string };
      const pk = await newSoftPasskey();
      const added = await registerSoftPasskey(req, cookie, pk, origin, {
        headers: { 'X-Zveltio-Step-Up': token },
      });
      expect(added.status, await added.clone().text()).toBe(200);
      await mintKey(cookie, pk);
      const hub = { id: `gh-${s.id}`, email: s.email };
      expect((await github_(hub, cookie)).location).toBe('/after');
      await addDevices(cookie);
      expect((await state(s.email)).verified).toBe(false);
      // Links and codes under way: another reset, a provider being linked.
      const pending = await post(
        '/api/auth/link-social',
        { provider: 'github', callbackURL: '/after', disableRedirect: true },
        { cookie },
      );
      const linking = new URL(((await pending.json()) as { url: string }).url).searchParams.get(
        'state',
      )!;
      expect(await state(s.email)).toMatchObject({
        passkeys: 1,
        totp: 1,
        links: 1,
        keys: 1,
        devices: 2,
      });
      expect(await byCookie(cookie)).toBe('in');
      expect(await byPassword(s.email, STRANGER, device)).toBe('in');

      expect((await reset(s.email)).status).toBe(200);

      expect(await state(s.email)).toEqual({
        id: s.id,
        verified: true,
        passkeys: 0,
        totp: 0,
        links: 0,
        passwords: 1,
        sessions: 0,
        keys: 0,
        devices: 0,
      });
      expect(await byCookie(cookie)).toBe(OUT);
      expect(await byCookie(device)).toBe(OUT);
      expect(await byPassword(s.email, STRANGER, device)).toBe('refused');
      expect(await byPasskey(pk)).toBe('refused');
      const signedIn = await post('/api/auth/sign-in/email', { email: s.email, password: OWNER });
      const owner = cookieOf(signedIn);
      expect(await byCookie(owner)).toBe('in');
      // The provider being linked would have let the stranger back in.
      await req(`/api/auth/callback/github?code=x&state=${encodeURIComponent(linking)}`, {
        headers: { cookie: cookieOf(pending) },
      });
      expect((await state(s.email)).links).toBe(0);

      // In control: the owner's own factor, and nothing the reset left behind in its way.
      const mine = await addPasskey(owner, OWNER);
      expect(await byPasskey(mine)).toBe('in');

      await _settleAuditWrites();
      const audit = await sql<{ metadata: unknown }>`
        SELECT metadata FROM zv_audit_log
         WHERE event_type = 'user.recovered_by_mail' AND resource_id = ${s.id}`.execute(db);
      expect(audit.rows.map((r) => r.metadata)).toEqual([
        { passkeys: 1, totp: 1, api_keys: 1, external_accounts: 1, push_devices: 2 },
      ]);
    });

    it('ends a bearer session too', async () => {
      const s = await signUp();
      const headers = { authorization: `Bearer ${s.bearer}` };
      expect(await door(headers)).toBe('in');
      await reset(s.email);
      expect(await door(headers)).toBe(OUT);
    });

    it('of a confirmed account takes out its push devices, and nothing else that opens it', async () => {
      const s = await signUp();
      const pk = await addPasskey(s.cookie);
      expect((await github_({ id: `gh-${s.id}`, email: s.email }, s.cookie)).location).toBe(
        '/after',
      );
      await addDevices(s.cookie);
      await sql`UPDATE "user" SET "emailVerified" = true WHERE id = ${s.id}`.execute(db);
      await reset(s.email);
      expect(await state(s.email)).toMatchObject({
        passkeys: 1,
        links: 1,
        sessions: 0,
        devices: 0,
      });
      expect(await byPassword(s.email, OWNER)).toBe(OWED);
      expect(await byPasskey(pk)).toBe('in');
    });

    it('leaves the devices of others, and the account turns its own on again', async () => {
      const s = await signUp();
      const other = await signUp();
      await addDevices(s.cookie);
      await addDevices(other.cookie);
      await sql`UPDATE "user" SET "emailVerified" = true WHERE id = ${s.id}`.execute(db);
      await reset(s.email);
      expect((await state(s.email)).devices).toBe(0);
      expect((await state(other.email)).devices).toBe(2);
      const again = await post('/api/auth/sign-in/email', { email: s.email, password: OWNER });
      await addDevices(cookieOf(again));
      expect((await state(s.email)).devices).toBe(2);
    });

    it('what is added between its two halves goes as well', async () => {
      const s = await signUp();
      const token = await resetToken(s.email);
      const hash = Bun.password.hash;
      const spy = spyOn(Bun.password, 'hash').mockImplementation((async (
        ...args: Parameters<typeof hash>
      ) => {
        spy.mockRestore();
        // Emptied, and the new password not written yet.
        expect(await state(s.email)).toMatchObject({ passwords: 0, sessions: 0, verified: false });
        await sql`INSERT INTO passkey (id, "publicKey", "userId", "credentialID", counter, "deviceType", "backedUp")
                  VALUES (${crypto.randomUUID()}, 'x', ${s.id}, ${crypto.randomUUID()}, 0, 'singleDevice', false)`.execute(
          db,
        );
        await sql`INSERT INTO zv_api_keys (name, key_hash, key_prefix, created_by, tenant_id)
                  VALUES ('late', ${crypto.randomUUID()}, 'zvk_late', ${s.id}, ${DEFAULT_TENANT_ID})`.execute(
          db,
        );
        await sql`INSERT INTO session (id, "expiresAt", token, "userId")
                  VALUES (${crypto.randomUUID()}, now() + interval '1 day', ${crypto.randomUUID()}, ${s.id})`.execute(
          db,
        );
        return hash(...args);
      }) as typeof hash);
      const res = await post('/api/auth/reset-password', { token, newPassword: OWNER });
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await state(s.email)).toMatchObject({
        verified: true,
        passkeys: 0,
        keys: 0,
        sessions: 0,
      });
      expect(await byPassword(s.email, OWNER)).toBe('in');
    });

    it('one that fails half-way leaves the address unconfirmed, and the next one recovers', async () => {
      const s = await signUp();
      const pk = await addPasskey(s.cookie);
      const token = await resetToken(s.email);
      const store = (await getAuth().$context).internalAdapter;
      const spy = spyOn(store, 'deleteVerificationByIdentifier').mockRejectedValue(
        new Error('down'),
      );
      expect((await post('/api/auth/reset-password', { token, newPassword: OWNER })).status).toBe(
        500,
      );
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
      expect((await state(s.email)).verified).toBe(false);
      expect(await byPasskey(pk)).toBe('refused');
      expect(await byCookie(s.cookie)).toBe(OUT);

      expect((await reset(s.email)).status).toBe(200);
      expect((await state(s.email)).verified).toBe(true);
      expect(await byPassword(s.email, OWNER)).toBe('in');
    });

    // The old password is checked, the owner's reset runs whole, then the request goes on.
    const overtakenByReset = async (s: { email: string }) => {
      const token = await resetToken(s.email);
      const verify = Bun.password.verify;
      let done = false;
      spyOn(Bun.password, 'verify').mockImplementation((async (
        ...args: Parameters<typeof verify>
      ) => {
        const ok = await verify(...args);
        if (!done) {
          done = true;
          const res = await post('/api/auth/reset-password', { token, newPassword: OWNER });
          expect(res.status).toBe(200);
        }
        return ok;
      }) as typeof verify);
      return () => expect(done).toBe(true);
    };

    it('a sign-in with the old password that it overtakes gets no session', async () => {
      const s = await signUp();
      const ran = await overtakenByReset(s);
      expect(await byPassword(s.email, STRANGER)).toBe('refused');
      ran();
      expect((await state(s.email)).sessions).toBe(0);
      expect(await byPassword(s.email, OWNER)).toBe('in');
    });

    it('nor does a change of password that it overtakes, and the new password stays', async () => {
      const s = await signUp();
      const ran = await overtakenByReset(s);
      const res = await post(
        '/api/auth/change-password',
        { currentPassword: STRANGER, newPassword: 'Quince-7315-meadow' },
        { cookie: s.cookie },
      );
      ran();
      expect(res.status).toBe(401);
      expect((await state(s.email)).sessions).toBe(0);
      expect(await byPassword(s.email, 'Quince-7315-meadow')).toBe('refused');
      expect(await byPassword(s.email, OWNER)).toBe('in');
    });

    // The session was checked, the reset runs whole, then the request writes its factor.
    const overtakenAt = async (
      s: { email: string },
      method: 'create' | 'findOne',
      model: string,
    ) => {
      const token = await resetToken(s.email);
      const { adapter } = await getAuth().$context;
      const real = adapter[method].bind(adapter) as (q: { model: string }) => Promise<unknown>;
      let ran = false;
      spyOn(adapter, method).mockImplementation((async (q: { model: string }) => {
        const found = method === 'findOne' ? await real(q) : undefined;
        if (!ran && q.model === model) {
          ran = true;
          const res = await post('/api/auth/reset-password', { token, newPassword: OWNER });
          expect(res.status, await res.clone().text()).toBe(200);
        }
        return method === 'findOne' ? found : real(q);
      }) as never);
      return () => expect(ran).toBe(true);
    };
    const nothingOf = async (s: { email: string }) => {
      expect(await state(s.email)).toMatchObject({ passkeys: 0, totp: 0, keys: 0, sessions: 0 });
      expect(await byPassword(s.email, OWNER)).toBe('in');
    };

    it('nor does a passkey stay that it overtakes', async () => {
      const s = await signUp();
      const ran = await overtakenAt(s, 'create', 'passkey');
      const pk = await newSoftPasskey();
      const res = await beforeMail(async () =>
        registerSoftPasskey(req, s.cookie, pk, origin, { password: STRANGER }),
      );
      ran();
      expect(res.status).toBe(401);
      await nothingOf(s);
      expect(await byPasskey(pk)).toBe('refused');
    });

    it('nor an authenticator being set up, or being confirmed', async () => {
      const s = await signUp();
      const setUp = () =>
        beforeMail(async () =>
          post('/api/auth/two-factor/enable', { password: STRANGER }, { cookie: s.cookie }),
        );
      const ran = await overtakenAt(s, 'create', 'twoFactor');
      expect((await setUp()).status).toBe(401);
      ran();
      mock.restore();
      await nothingOf(s);

      const other = await signUp();
      const on = await beforeMail(async () =>
        post('/api/auth/two-factor/enable', { password: STRANGER }, { cookie: other.cookie }),
      );
      const { totpURI } = (await on.json()) as { totpURI: string };
      const ranToo = await overtakenAt(other, 'findOne', 'twoFactor');
      const res = await beforeMail(async () =>
        post(
          '/api/auth/two-factor/verify-totp',
          { code: totpCode(totpURI) },
          { cookie: other.cookie },
        ),
      );
      ranToo();
      expect(res.status).toBe(401);
      expect(res.headers.getSetCookie().some((c) => /session_token=[^;]/.test(c))).toBe(false);
      await nothingOf(other);
    });

    it('nor an API key, of a confirmed account too', async () => {
      const s = await signUp();
      const pk = await addPasskey(s.cookie);
      await sql`UPDATE "user" SET "emailVerified" = true WHERE id = ${s.id}`.execute(db);
      const token = await resetToken(s.email);
      let minting: Promise<void> | undefined;
      // The mint waits for this lock, its session checked.
      await db.transaction().execute(async (trx) => {
        const lock = `zveltio:member-api-keys:${s.id}`;
        await sql`SELECT pg_advisory_xact_lock(hashtext(${lock}))`.execute(trx);
        minting = mintKey(s.cookie, pk);
        const waiting = sql<{ n: number }>`
          SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
             AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
        const waits = async () => (await waiting.execute(trx)).rows[0]!.n > 0;
        for (let i = 0; i < 200 && !(await waits()); i++) await Bun.sleep(10);
        expect(await waits()).toBe(true);
        const res = await post('/api/auth/reset-password', { token, newPassword: OWNER });
        expect(res.status).toBe(200);
      });
      await minting;
      for (let i = 0; i < 100 && (await state(s.email)).keys > 0; i++) await Bun.sleep(10);
      expect((await state(s.email)).keys).toBe(0);
    });
  });

  describe('a sign-in by mail', () => {
    const code = async (email: string) => {
      const from = mails.length;
      await post('/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' });
      const find = () =>
        mails.slice(from).find((m) => m.to === email && /^\d{6}$/m.test(m.text))?.text;
      for (let i = 0; i < 200 && !find(); i++) await Bun.sleep(10);
      const otp = /^\d{6}$/m.exec(find() ?? '')?.[0];
      return cookieOf(await post('/api/auth/sign-in/email-otp', { email, otp }));
    };

    for (const [how, enter] of [
      ['a sign-in link', magic],
      ['an e-mailed code', code],
    ] as const) {
      it(`${how} ends the API keys and the push devices, and the factor stays owed`, async () => {
        const s = await signUp();
        const pk = await addPasskey(s.cookie);
        await mintKey(s.cookie, pk);
        await addDevices(s.cookie);
        const owner = await enter(s.email);
        expect(await byCookie(owner)).toBe(OWED);
        expect(await state(s.email)).toMatchObject({
          keys: 0,
          devices: 0,
          passkeys: 1,
          passwords: 0,
        });
        expect(await byCookie(s.cookie)).toBe(OUT);

        // Not confirmed beside a factor nobody proved: the reset still finds a way out.
        expect((await state(s.email)).verified).toBe(false);
        await reset(s.email);
        expect(await byPasskey(pk)).toBe('refused');
        expect(await byPassword(s.email, OWNER)).toBe('in');
      });

      it(`${how} confirms the address of an account without a factor`, async () => {
        const s = await signUp();
        expect(await byCookie(await enter(s.email))).toBe('in');
        expect(await state(s.email)).toMatchObject({ verified: true, passwords: 0, sessions: 1 });
      });
    }

    it('whoever proves the factor has the address confirmed', async () => {
      const s = await signUp();
      const pk = await addPasskey(s.cookie);
      const owner = await magic(s.email);
      await passkeyStepUp(req, owner, pk, 'session.confirm', origin);
      expect(await byCookie(owner)).toBe('in');
      expect((await state(s.email)).verified).toBe(true);
    });
  });

  // Migration 170. Up to beta.156 an invitation confirmed nothing, so nearly every
  // account made by one was taken for a stranger's: its reset deleted the factors.
  describe('an account from before the update', () => {
    const update = async (on: Database = db) => {
      const { up } = parseMigrationFile(
        await Bun.file(
          new URL('../../db/migrations/sql/170_confirm_invited_addresses.sql', import.meta.url),
        ).text(),
      );
      return Number((await sql.raw(up).execute(on)).numAffectedRows ?? 0);
    };
    /** What beta.156 left behind when `id` accepted: the spelling is as it was typed. */
    const accepted = (s: { id: string; email: string }, on: Database = db) =>
      sql`INSERT INTO zv_invitations (email, role, token, expires_at, tenant_id, accepted_at, accepted_by)
          VALUES (${s.email.replace('squat', 'Squat')}, 'admin', ${crypto.randomUUID()}, now(),
                  ${DEFAULT_TENANT_ID}::uuid, now(), ${s.id})`.execute(on);

    it('made by an invitation keeps its factor at a reset, and owes it; a self-registered one is emptied', async () => {
      const invited = await signUp();
      await accepted(invited);
      const itself = await signUp();
      const [mine, strangers] = [await addPasskey(invited.cookie), await addPasskey(itself.cookie)];
      await update();
      expect((await state(invited.email)).verified).toBe(true);
      expect((await state(itself.email)).verified).toBe(false);
      for (const s of [invited, itself]) expect((await reset(s.email)).status).toBe(200);
      expect(await state(invited.email)).toMatchObject({ passkeys: 1, sessions: 0 });
      expect(await byPassword(invited.email, OWNER)).toBe(OWED);
      expect(await byPasskey(mine)).toBe('in');
      expect(await state(itself.email)).toMatchObject({ passkeys: 0, verified: true });
      expect(await byPasskey(strangers)).toBe('refused');
      expect(await byPassword(itself.email, OWNER)).toBe('in');
    });

    it('is confirmed when an invitation made it or it is god, and never otherwise', async () => {
      const ROLLBACK = new Error('rollback');
      let confirmed: string[] = [];
      let again = -1;
      const run = db.transaction().execute(async (trx) => {
        const account = async (id: string, createdAgo = '0', role = 'member') => {
          const s = { id: `m170-${id}`, email: `squat-${id}-m170@test.local` };
          await sql`INSERT INTO "user" (id, name, email, role, "emailVerified", "createdAt")
                    VALUES (${s.id}, 'M', ${s.email}, ${role}, false,
                            now() - ${createdAgo}::interval)`.execute(trx);
          return s;
        };
        await accepted(await account('invited', '2 seconds'), trx);
        await sql`UPDATE "user" SET role = 'member' WHERE role = 'god'`.execute(trx);
        await account('god', '1 year', 'god');
        await account('self-registered');
        // One of the builds between beta.156 and this: it had an account, and accepted.
        await accepted(await account('existing', '10 minutes'), trx);
        // Its address changed after the invitation, which was for the one before.
        const moved = await account('moved');
        await accepted(moved, trx);
        await sql`UPDATE "user" SET email = 'squat-elsewhere-m170@test.local'
                   WHERE id = ${moved.id}`.execute(trx);
        // Registered by somebody while the invitation for the address waits.
        const waiting = await account('waiting');
        await accepted(waiting, trx);
        await sql`UPDATE zv_invitations SET accepted_at = NULL, accepted_by = NULL
                   WHERE accepted_by = ${waiting.id}`.execute(trx);
        await update(trx);
        confirmed = (
          await sql<{ id: string }>`
            SELECT id FROM "user" WHERE id LIKE 'm170-%' AND "emailVerified" ORDER BY id`.execute(
            trx,
          )
        ).rows.map((r) => r.id);
        again = await update(trx);
        throw ROLLBACK;
      });
      await expect(run).rejects.toBe(ROLLBACK);
      expect(confirmed).toEqual(['m170-god', 'm170-invited']);
      expect(again).toBe(0);
    });
  });

  it('every way of signing in opens a session of the length that is set', async () => {
    const s = await signUp();
    const pk = await addPasskey(s.cookie);
    await sql`UPDATE "user" SET "emailVerified" = true WHERE id = ${s.id}`.execute(db);
    await github_({ id: `gh-${s.id}`, email: s.email }, s.cookie);
    await sql`DELETE FROM session WHERE "userId" = ${s.id}`.execute(db);
    _setTuningForTests({ session_expiry_hours: 2 });
    try {
      for (const [how, enter] of [
        ['password', () => byPassword(s.email, STRANGER)],
        ['passkey', () => byPasskey(pk)],
        ['sign-in link', () => magic(s.email)],
        ['social', () => github_({ id: `gh-${s.id}`, email: s.email })],
      ] as const) {
        await enter();
        const { rows } = await sql<{ h: number }>`
          DELETE FROM session WHERE "userId" = ${s.id}
          RETURNING (extract(epoch FROM "expiresAt" - now()) / 3600)::float8 AS h`.execute(db);
        expect({ how, hours: rows.map((r) => Math.round(r.h * 10) / 10) }).toEqual({
          how,
          hours: [2],
        });
      }
    } finally {
      _setTuningForTests({});
    }
  });

  it('a social sign-in does not join the account until its address is confirmed', async () => {
    const s = await signUp();
    const hub = { id: `gh-${s.id}`, email: s.email };
    const refused = await github_(hub);
    expect(refused.location).toContain('error=account_not_linked');
    expect(refused.cookie).not.toContain('session_token');
    expect(await state(s.email)).toMatchObject({ verified: false, links: 0 });
    // Once the owner has recovered it, the provider and the account are one person's.
    await reset(s.email);
    expect(await byCookie((await github_(hub)).cookie)).toBe('in');
  });
});
