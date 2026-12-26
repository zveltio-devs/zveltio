/**
 * Guesses at one account are slowed whatever address they come from
 * (lib/sign-in-attempts.ts), and the owner's own browser is not slowed with them.
 * The `auth` rate limit is off under NODE_ENV=test, so what refuses here is this.
 */

import { beforeAll, describe, expect, it, setSystemTime } from 'bun:test';
import type { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import { createMemberSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';
import { enrollTotp, totpCode } from '../../testing/step-up.js';

const d = harnessAvailable() ? describe : describe.skip;
const PASSWORD = 'Plum-4821-orchard';

d('attempts per account', () => {
  let app: Hono;
  let db: Database;
  beforeAll(async () => {
    ({ app, db } = await getTestApp());
  });

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const signIn = (email: string, password: string, cookie = '') =>
    post('/api/auth/sign-in/email', { email, password }, cookie ? { cookie } : {});
  const cookiesOf = (res: Response) =>
    res.headers.getSetCookie().map((c) => c.split(';')[0]!.trim());
  const browserOf = (res: Response) => cookiesOf(res).find((c) => c.includes('browser_')) ?? '';
  const guess = async (email: string, times: number, cookie = '') => {
    const statuses: number[] = [];
    for (let i = 0; i < times; i++) {
      statuses.push((await signIn(email, `wrong-guess-${i}`, cookie)).status);
    }
    return statuses;
  };

  it('answers five, then makes the next wait, the right password included', async () => {
    const { email } = await createMemberSession(app, db);
    expect(await guess(email, 6)).toEqual([401, 401, 401, 401, 401, 429]);
    const held = await signIn(email.toUpperCase(), PASSWORD);
    expect(held.status).toBe(429);
    expect(held.headers.get('retry-after')).toBe('1');
    expect(await held.json()).toMatchObject({ code: 'too_many_attempts' });
  });

  it('is a delay and not a lock: the wait passes, doubles, and a sign-in forgets it', async () => {
    const { email } = await createMemberSession(app, db);
    const at = Date.now();
    try {
      setSystemTime(at);
      expect(await guess(email, 5)).toEqual([401, 401, 401, 401, 401]);
      setSystemTime(at + 1100);
      expect(await guess(email, 2)).toEqual([401, 429]);
      expect((await signIn(email, 'x')).headers.get('retry-after')).toBe('2');
      setSystemTime(at + 3200);
      expect((await signIn(email, PASSWORD)).status).toBe(200);
      expect(await guess(email, 5)).toEqual([401, 401, 401, 401, 401]);
    } finally {
      setSystemTime();
    }
  });

  it('counts attempts that arrive together', async () => {
    const { email } = await createMemberSession(app, db);
    const all = await Promise.all(
      Array.from({ length: 20 }, (_, i) => signIn(email, `wrong-guess-${i}`)),
    );
    expect(all.filter((r) => r.status === 401)).toHaveLength(5);
  });

  it('answers an address with no account the same', async () => {
    const email = `nobody-${Date.now()}@example.com`;
    expect(await guess(email, 6)).toEqual([401, 401, 401, 401, 401, 429]);
  });

  it('a browser that signed in before is counted apart, and only for its own account', async () => {
    const { email } = await createMemberSession(app, db);
    const other = await createMemberSession(app, db);
    const known = browserOf(await signIn(email, PASSWORD));
    expect(known).toContain('.');
    await guess(email, 6);
    expect((await signIn(email, PASSWORD)).status).toBe(429);
    expect((await signIn(email, PASSWORD, known)).status).toBe(200);
    // Its own guesses are slowed too.
    expect(await guess(email, 6, known)).toEqual([401, 401, 401, 401, 401, 429]);

    // Another account's proof under this account's name opens nothing.
    const foreign = browserOf(await signIn(other.email, PASSWORD));
    const forged = `${known.split('=')[0]}=${foreign.split('=')[1]}`;
    expect((await signIn(email, PASSWORD, forged)).status).toBe(429);
  });

  it('a right password still owing its code forgets nothing, and codes are counted with it', async () => {
    const { email, cookie } = await createMemberSession(app, db);
    const { totpURI } = await enrollTotp((p, i) => app.request(p, i), cookie, PASSWORD);
    const first = await signIn(email, PASSWORD);
    expect(await first.clone().json()).toMatchObject({ twoFactorRedirect: true });
    expect(browserOf(first)).toBe('');
    const challenge = cookiesOf(first).join('; ');
    const code = (value: string) =>
      post('/api/auth/two-factor/verify-totp', { code: value }, { cookie: challenge });
    const wrong = totpCode(totpURI) === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) expect((await code(wrong)).status).toBe(401);
    expect((await code(totpCode(totpURI))).status).toBe(429);
    expect((await signIn(email, PASSWORD)).status).toBe(429);
  });

  it("a session is no place to guess its owner's password", async () => {
    const { email, cookie } = await createMemberSession(app, db);
    const check = (password: string) =>
      post('/api/auth/step-up/check-password', { password }, { cookie });
    for (let i = 0; i < 5; i++) expect((await check(`wrong-guess-${i}`)).status).toBe(403);
    const held = await check(PASSWORD);
    expect(held.status).toBe(429);
    expect(held.headers.get('retry-after')).toBe('1');
    // The same count as the sign-in form's.
    expect((await signIn(email, PASSWORD, cookie)).status).toBe(429);
  });
});
