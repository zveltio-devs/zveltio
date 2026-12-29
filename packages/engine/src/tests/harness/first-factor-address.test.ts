/**
 * A first factor waits for a confirmed address (ADR 0087, amendment 2026-12-29,
 * points 4 to 6): where a mail server is set, nobody puts their own passkey or
 * authenticator app on another person's address. And the ways around a wait that
 * would never end: an invitation, an administrator's word, the first administrator.
 */

import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { _settleAuditWrites } from '../../lib/audit.js';
import { passkeyRelyingParty } from '../../lib/auth.js';
import { _internalForTests as emailInternals } from '../../lib/email.js';
import { hashInvitationToken } from '../../lib/security/index.js';
import { refreshServiceSettings } from '../../lib/service-settings.js';
import {
  DEFAULT_TENANT_ID,
  getEnforcer,
  invalidateUserPermCache,
} from '../../lib/tenancy/index.js';
import {
  createMemberSession,
  createSteppedUpGod,
  getTestApp,
  harnessAvailable,
  recoverGod,
} from '../../testing/app-harness.js';
import {
  enrollTotp,
  newSoftPasskey,
  passkeyStepUp,
  registerSoftPasskey,
  type SoftPasskey,
  totpCode,
} from '../../testing/step-up.js';

type Sent = { to: string; text: string; html: string };
const mails: Sent[] = [];
let dead = false;
mock.module('nodemailer', () => ({
  createTransport: () => ({
    sendMail: async (m: Sent) => {
      if (dead) throw new Error('connect ECONNREFUSED 127.0.0.1:587');
      mails.push(m);
      return { messageId: 'x' };
    },
    close: () => {},
  }),
}));

const d = harnessAvailable() ? describe : describe.skip;
const PASSWORD = 'Heron-9134-lantern';
const ENROLL = 'second_factor_enrollment_required';
const NOT_CONFIRMED = '403 address_not_confirmed';
const ENGINE = join(import.meta.dir, '../../index.ts');

d('a first factor waits for a confirmed address', () => {
  let app: Hono;
  let db: Database;
  let god: Awaited<ReturnType<typeof createSteppedUpGod>>;
  const savedHost = process.env.SMTP_HOST;
  const { origin } = passkeyRelyingParty();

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
  /** `200`, or the status and the code of the refusal. */
  const said = async (res: Response | Promise<Response>) => {
    const r = await res;
    if (r.ok) return '200';
    return `${r.status} ${((await r.json()) as { code: string }).code}`;
  };
  const mailServer = (set: boolean) => {
    if (set) process.env.SMTP_HOST = '127.0.0.1';
    else delete process.env.SMTP_HOST;
    emailInternals.resetSmtpCacheForTests();
  };
  const withoutMail = async <T>(run: () => Promise<T>): Promise<T> => {
    mailServer(false);
    try {
      return await run();
    } finally {
      mailServer(true);
    }
  };
  const demand = async (on: boolean) => {
    await db.deleteFrom('zv_settings').where('key', '=', 'two_factor_enabled').execute();
    if (on) {
      await sql`INSERT INTO zv_settings (key, value) VALUES ('two_factor_enabled', 'true')`.execute(
        db,
      );
    }
    await refreshServiceSettings(db);
  };
  /** A second factor demanded of everybody, for the length of `run`. */
  const demanded = async (run: () => Promise<void>) => {
    await demand(true);
    try {
      await run();
    } finally {
      await demand(false);
    }
  };

  const newAddress = () => `ffa-${crypto.randomUUID()}@test.local`;
  const signUp = async (email = newAddress()) => {
    const res = await post('/api/auth/sign-up/email', { email, password: PASSWORD, name: 'S' });
    expect(res.status, await res.clone().text()).toBe(200);
    const { user } = (await res.json()) as { user: { id: string } };
    return { email, id: user.id, cookie: cookieOf(res) };
  };
  const signIn = async (email: string, password = PASSWORD) =>
    cookieOf(await post('/api/auth/sign-in/email', { email, password }));
  const verified = async (email: string) =>
    (
      await sql<{ yes: boolean }>`
        SELECT "emailVerified" AS yes FROM "user" WHERE email = ${email}`.execute(db)
    ).rows[0]!.yes;
  const firstPasskey = async (cookie: string, password = PASSWORD) => {
    const pk = await newSoftPasskey();
    expect(await said(registerSoftPasskey(req, cookie, pk, origin, { password }))).toBe('200');
    return pk;
  };
  const askMail = (cookie: string, email: string) =>
    post('/api/auth/send-verification-email', { email, callbackURL: '/after' }, { cookie });
  /** The first `pattern` in a mail to `email`. */
  const mailed = async (email: string, pattern: RegExp) => {
    const find = () =>
      mails
        .filter((m) => m.to === email)
        .map((m) => pattern.exec(m.text)?.[1])
        .findLast(Boolean);
    for (let i = 0; i < 200 && !find(); i++) await Bun.sleep(10);
    return find() ?? '';
  };
  const openLink = async (cookie: string, email: string) => {
    const url = new URL(await mailed(email, /(http\S+\/api\/auth\/verify-email[^\s"<]*)/));
    return req(url.pathname + url.search, { headers: { cookie } });
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createSteppedUpGod(app, db);
    mailServer(true);
    await demand(false);
  });
  afterAll(async () => {
    if (!db) return;
    await demand(false);
    if (savedHost === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = savedHost;
    emailInternals.resetSmtpCacheForTests();
    await sql`DELETE FROM zv_api_keys WHERE name LIKE 'ffa-%'`.execute(db);
    await sql`DELETE FROM zv_invitations WHERE email LIKE 'ffa-%'`.execute(db);
    await sql`DELETE FROM "user" WHERE email LIKE 'ffa-%'`.execute(db);
  });

  describe('every door that adds one', () => {
    const doors: [string, (cookie: string) => Response | Promise<Response>][] = [
      [
        'passkey options',
        (cookie) => req('/api/auth/passkey/generate-register-options', { headers: { cookie } }),
      ],
      [
        'check-password',
        (cookie) =>
          post(
            '/api/auth/step-up/check-password',
            { password: PASSWORD },
            { cookie, Origin: origin },
          ),
      ],
      [
        'two-factor/enable',
        (cookie) => post('/api/auth/two-factor/enable', { password: PASSWORD }, { cookie }),
      ],
    ];
    for (const [name, knock] of doors) {
      it(`${name}: refused until the address is confirmed, open without a mail server`, async () => {
        const s = await signUp();
        expect(await said(knock(s.cookie))).toBe(NOT_CONFIRMED);
        expect(await withoutMail(() => said(knock(s.cookie)))).toBe('200');
        const t = await signUp();
        await askMail(t.cookie, t.email);
        expect((await openLink(t.cookie, t.email)).headers.get('location')).toBe('/after');
        expect(await said(knock(t.cookie))).toBe('200');
      });
    }

    it('passkey verify: a ceremony begun before the mail server was set', async () => {
      const s = await signUp();
      const pk = await newSoftPasskey();
      const begun: typeof req = (path, init) => {
        if (path.includes('generate-register-options'))
          return withoutMail(async () => req(path, init));
        return req(path, init);
      };
      const res = registerSoftPasskey(begun, s.cookie, pk, origin, { password: PASSWORD });
      expect(await said(res)).toBe(NOT_CONFIRMED);
    });

    it('TOTP begun before the mail server was set: neither its code nor a backup code finishes it', async () => {
      const s = await signUp();
      const { totpURI, backupCodes } = await withoutMail(
        async () =>
          (await (
            await post('/api/auth/two-factor/enable', { password: PASSWORD }, { cookie: s.cookie })
          ).json()) as { totpURI: string; backupCodes: string[] },
      );
      const code = { code: totpCode(totpURI) };
      expect(await said(post('/api/auth/two-factor/verify-totp', code, { cookie: s.cookie }))).toBe(
        NOT_CONFIRMED,
      );
      await demanded(async () => {
        await post(
          '/api/auth/two-factor/verify-backup-code',
          { code: backupCodes[0] },
          { cookie: s.cookie },
        );
        expect(await said(req('/api/me', { headers: { cookie: s.cookie } }))).toBe(`403 ${ENROLL}`);
      });
    });

    it('the step-up says it before anything is typed', async () => {
      const s = await signUp();
      const first = async (action = 'factor.passkey.add') => {
        const res = await post(
          '/api/auth/step-up/options',
          { action },
          { cookie: s.cookie, Origin: origin },
        );
        return ((await res.json()) as { errors: { first_factor: string } }).errors.first_factor;
      };
      expect(await first()).toBe('confirm_address');
      expect(await withoutMail(() => first())).toBe('password');
      // Erasing the account adds no factor.
      expect(await first('account.delete')).toBe('password');
    });

    it('an account that has a factor adds another as before', async () => {
      const s = await signUp();
      const pk = await withoutMail(() => firstPasskey(s.cookie));
      const more = await registerSoftPasskey(req, s.cookie, await newSoftPasskey(), origin, {
        headers: {
          'X-Zveltio-Step-Up': await passkeyStepUp(req, s.cookie, pk, 'factor.passkey.add', origin),
        },
      });
      expect(await said(more)).toBe('200');
      expect(await verified(s.email)).toBe(false);
    });

    it('erasing the account asks for the password as before', async () => {
      const s = await signUp();
      const res = await app.request('/api/me', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', cookie: s.cookie },
        body: JSON.stringify({ password: PASSWORD }),
      });
      expect(await said(res)).toBe('200');
    });
  });

  describe('with a second factor demanded of everybody', () => {
    const refusal = async (cookie: string) => {
      const res = await req('/api/me', { headers: { cookie } });
      const { code, errors } = (await res.json()) as {
        code: string;
        errors?: { first_factor?: string };
      };
      return [res.status, code, errors?.first_factor];
    };

    it('the person is told, asks for the mail, opens it in this browser, enrolls and is in', async () => {
      await demanded(async () => {
        const s = await signUp();
        expect(await refusal(s.cookie)).toEqual([403, ENROLL, 'confirm_address']);
        const session = await req('/api/auth/get-session', { headers: { cookie: s.cookie } });
        const { user } = (await session.json()) as { user: { emailVerified: boolean } };
        expect(user.emailVerified).toBe(false);

        expect(await said(askMail(s.cookie, s.email))).toBe('200');
        expect((await openLink(s.cookie, s.email)).headers.get('location')).toBe('/after');
        expect(await refusal(s.cookie)).toEqual([403, ENROLL, undefined]);
        await firstPasskey(s.cookie);
        expect((await req('/api/me', { headers: { cookie: s.cookie } })).status).toBe(200);
      });
    });

    it('without a mail server the person enrolls at once', async () => {
      await demanded(() =>
        withoutMail(async () => {
          const s = await signUp();
          expect(await refusal(s.cookie)).toEqual([403, ENROLL, undefined]);
          await firstPasskey(s.cookie);
          expect((await req('/api/me', { headers: { cookie: s.cookie } })).status).toBe(200);
        }),
      );
    });

    it('the mail goes to the signed-in account only, and says nothing of another address', async () => {
      await demanded(async () => {
        const s = await signUp();
        const other = await signUp();
        mails.length = 0;
        const answers = [];
        for (const email of [other.email, newAddress()]) {
          const res = await askMail(s.cookie, email);
          const { status, code } = (await res.json()) as { status: number; code: string };
          answers.push(`${status} ${code}`);
        }
        expect(answers[0]).toBe(answers[1]!);
        expect(answers[0]).toStartWith('400 ');
        await Bun.sleep(50);
        expect(mails).toEqual([]);
      });
    });

    it('a mail server that does not answer: an administrator confirms, and the person enrolls', async () => {
      dead = true;
      try {
        await demanded(async () => {
          const s = await signUp();
          expect(await said(askMail(s.cookie, s.email))).toBe('200');
          expect(
            await said(
              post('/api/auth/two-factor/enable', { password: PASSWORD }, { cookie: s.cookie }),
            ),
          ).toBe(NOT_CONFIRMED);
          expect(await said(confirm(s.id))).toBe('200');
          await enrollTotp(req, s.cookie, PASSWORD);
        });
      } finally {
        dead = false;
      }
    });
  });

  const confirm = async (id: string, headers?: Record<string, string>) =>
    post(
      `/api/users/${id}/confirm-address`,
      {},
      headers ?? { cookie: god.cookie, ...(await god.stepUp(`user.confirm_address:${id}`)) },
    );

  describe('an administrator confirms an address by hand', () => {
    const audited = async (id: string) => {
      await _settleAuditWrites();
      const r = await sql<{ user_id: string; metadata: Record<string, unknown> }>`
        SELECT user_id, metadata FROM zv_audit_log
         WHERE event_type = 'user.address_confirmed' AND resource_id = ${id}`.execute(db);
      return r.rows;
    };

    it('told what the account holds, before and after; written down once', async () => {
      const s = await signUp();
      await withoutMail(() => firstPasskey(s.cookie));
      await sql`INSERT INTO account (id, "accountId", "providerId", "userId")
                VALUES (${crypto.randomUUID()}, ${s.id}, 'github', ${s.id})`.execute(db);
      // One that works, one revoked and one expired.
      for (const [active, days] of [
        [true, 1],
        [false, 1],
        [true, -1],
      ]) {
        await sql`INSERT INTO zv_api_keys (name, key_hash, key_prefix, created_by, tenant_id, is_active, expires_at)
                  VALUES (${`ffa-${s.id}`}, ${crypto.randomUUID()}, 'zvk_x', ${s.id}, ${DEFAULT_TENANT_ID},
                          ${active}, now() + ${days} * interval '1 day')`.execute(db);
      }
      const holds = {
        password: true,
        passkeys: 1,
        totp: false,
        api_keys: 1,
        external_accounts: ['github'],
      };

      const before = await god.app.request(`/api/users/${s.id}`, {
        headers: { cookie: god.cookie },
      });
      expect(((await before.json()) as { user: unknown }).user).toMatchObject({
        emailVerified: false,
        holds,
      });
      for (let i = 0; i < 2; i++) {
        const res = await confirm(s.id);
        expect(res.status, await res.clone().text()).toBe(200);
        expect(await res.json()).toEqual({ success: true, email_verified: true, holds });
      }
      expect(await verified(s.email)).toBe(true);
      const list = await god.app.request(`/api/users?search=${s.email}`, {
        headers: { cookie: god.cookie },
      });
      expect(((await list.json()) as { users: unknown[] }).users).toMatchObject([
        { id: s.id, emailVerified: true },
      ]);

      const rows = await audited(s.id);
      expect(rows).toHaveLength(1);
      const me = await req('/api/me', { headers: { cookie: god.cookie } });
      expect(rows[0]!.user_id).toBe(((await me.json()) as { user: { id: string } }).user.id);
      expect(rows[0]!.metadata).toEqual({ confirmed_by: 'passkey', holds });
    });

    it('refused without the step-up for it, to a member, to an API key, and of nobody', async () => {
      const s = await signUp();
      expect(await said(confirm(s.id, { cookie: god.cookie }))).toBe('403 step_up_required');
      const other = await god.stepUp(`user.unban:${s.id}`);
      expect(await said(confirm(s.id, { cookie: god.cookie, ...other }))).toBe(
        '403 step_up_required',
      );
      const m = await createMemberSession(app, db, { configWindow: true });
      const mine = { cookie: m.cookie, ...(await m.stepUp!(`user.confirm_address:${s.id}`)) };
      expect((await confirm(s.id, mine)).status).toBe(403);
      // The administrator's own key: known (an unknown one is a 401), and refused.
      const made = await god.app.request('/api/admin/api-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: god.cookie },
        body: JSON.stringify({ name: `ffa-${s.id}` }),
      });
      const { key } = (await made.json()) as { key: string };
      expect((await confirm(s.id, { 'X-API-Key': `${key}x` })).status).toBe(401);
      expect((await confirm(s.id, { 'X-API-Key': key })).status).toBe(403);
      expect(await verified(s.email)).toBe(false);
      expect(await audited(s.id)).toEqual([]);
      expect((await confirm('no-such-user')).status).toBe(404);
    });
  });

  describe('accepting an invitation', () => {
    const invite = async (email: string) => {
      const res = await god.app.request('/api/users/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: god.cookie },
        body: JSON.stringify({ email }),
      });
      const { invite_url } = (await res.json()) as { invite_url: string };
      return new URL(invite_url).searchParams.get('token')!;
    };
    const mailedToken = (email: string) => mailed(email, /accept-invite\?token=([0-9a-f]{64})/);
    const accept = (token: string, cookie = '') =>
      post(
        '/api/invitations/accept',
        cookie ? { token } : { token, password: PASSWORD },
        cookie ? { cookie } : {},
      );

    it('with the link from the mail confirms the new account, which enrolls at once', async () => {
      const email = newAddress();
      await invite(email);
      expect((await accept(await mailedToken(email))).status).toBe(201);
      expect(await verified(email)).toBe(true);
      await firstPasskey(await signIn(email));
    });

    it('with the link the administrator hands over does not: nobody read the mailbox', async () => {
      const email = newAddress();
      expect((await accept(await invite(email))).status).toBe(201);
      expect(await verified(email)).toBe(false);
    });

    it('confirms the account signed in, and no other: a stranger holding the address gains nothing', async () => {
      const email = newAddress();
      await invite(email);
      const token = await mailedToken(email);
      const stranger = await signUp(email);
      const elsewhere = await signUp();
      expect(await said(accept(token))).toBe('409 email_taken');
      expect(await said(accept(token, elsewhere.cookie))).toBe('409 wrong_account');
      expect(await verified(email)).toBe(false);
      expect((await accept(token, stranger.cookie)).status).toBe(201);
      expect(await verified(email)).toBe(true);
    });

    it('waits for a factor this session has not proved', async () => {
      const email = newAddress();
      await invite(email);
      const s = await signUp(email);
      await withoutMail(() => firstPasskey(s.cookie));
      const byPassword = await signIn(email);
      expect((await accept(await mailedToken(email), byPassword)).status).toBe(201);
      expect(await verified(email)).toBe(false);
    });

    it('one sent before the two links were told apart opens as it did, and confirms nothing', async () => {
      const email = newAddress();
      const token = crypto.randomUUID().replaceAll('-', '').repeat(2);
      const me = await req('/api/me', { headers: { cookie: god.cookie } });
      const by = ((await me.json()) as { user: { id: string } }).user.id;
      await sql`INSERT INTO zv_invitations (email, role, token, expires_at, tenant_id, invited_by)
                VALUES (${email}, 'member', ${hashInvitationToken(token)}, now() + interval '1 day',
                        ${DEFAULT_TENANT_ID}::uuid, ${by})`.execute(db);
      expect((await accept(token)).status).toBe(201);
      expect(await verified(email)).toBe(false);
    });
  });

  // A mail server is set and does not answer, and a second factor is demanded:
  // whoever installs the instance has nobody to confirm them.
  describe('the first administrator is never shut out', () => {
    const standGodDown = () =>
      sql`UPDATE "user" SET role = 'member' WHERE role = 'god'`.execute(db);
    const enters = async (email: string) => {
      const cookie = await signIn(email);
      expect(await said(req('/api/users', { headers: { cookie } }))).toBe(`403 ${ENROLL}`);
      const pk: SoftPasskey = await firstPasskey(cookie);
      expect(await said(req('/api/users', { headers: { cookie } }))).toBe('200');
      // And repairs the mail server, which needs the factor.
      await passkeyStepUp(req, cookie, pk, 'config', origin);
      const saved = await app.request('/api/settings/smtp_host', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ value: '' }),
      });
      expect(await said(saved)).toBe('200');
    };
    const dark = async (run: () => Promise<void>) => {
      const was = (
        await sql<{ email: string }>`SELECT email FROM "user" WHERE role = 'god'`.execute(db)
      ).rows[0]!.email;
      dead = true;
      try {
        await demanded(run);
      } finally {
        dead = false;
        await recoverGod(app, was);
      }
    };

    it('create-god, as both installers run it', async () => {
      await dark(async () => {
        await standGodDown();
        const email = newAddress();
        const made = Bun.spawnSync(
          ['bun', ENGINE, 'create-god', '--email', email, '--password', PASSWORD],
          { env: { ...process.env, NATIVE_DATABASE_URL: '', SMTP_PORT: '1' } },
        );
        expect(made.exitCode, made.stderr.toString()).toBe(0);
        await enters(email);
      });
    }, 60_000);

    it('a sign-up, then the recovery token (`zveltio create-god` over HTTP)', async () => {
      await dark(async () => {
        const { email } = await signUp();
        expect((await recoverGod(app, email)).status).toBe(200);
        expect(await verified(email)).toBe(true);
        await enters(email);
      });
    });

    it('one made before the recovery confirmed the address', async () => {
      await dark(async () => {
        const { email } = await signUp();
        expect((await recoverGod(app, email)).status).toBe(200);
        await sql`UPDATE "user" SET "emailVerified" = false WHERE email = ${email}`.execute(db);
        await enters(email);
      });
    });

    it('an administrator not confirmed turns the demand on, with the factor they have', async () => {
      const s = await signUp();
      await (await getEnforcer()).addRoleForUser(s.id, 'admin', '*');
      await invalidateUserPermCache(s.id);
      const turnOn = () =>
        app.request('/api/settings/two_factor_enabled', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', cookie: s.cookie },
          body: JSON.stringify({ value: true }),
        });
      expect(await said(turnOn())).toBe('403 step_up_enrollment_required');
      const pk = await withoutMail(() => firstPasskey(s.cookie));
      await passkeyStepUp(req, s.cookie, pk, 'config', origin);
      try {
        expect(await said(turnOn())).toBe('200');
        expect(await said(req('/api/users', { headers: { cookie: s.cookie } }))).toBe('200');
        // Signed in again they confirm with it, address confirmed or not.
        const again = await signIn(s.email);
        await passkeyStepUp(req, again, pk, 'session.confirm', origin);
        expect(await said(req('/api/users', { headers: { cookie: again } }))).toBe('200');
      } finally {
        await demand(false);
      }
    });
  });
});
