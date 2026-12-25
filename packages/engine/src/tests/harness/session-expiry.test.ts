/**
 * `session_expiry_hours` decides how long a session lives. It was accepted and
 * read by nothing: every session lived 7 days whatever it said. Valkey's half,
 * where a session has no row, is in `auth-secondary-storage.test.ts`.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { parseMigrationFile } from '../../db/migrations/index.js';
import { stillAuthenticated } from '../../lib/data/index.js';
import { refreshTuning } from '../../lib/tuning.js';
import { createBetterAuthSession } from '../../lib/users.js';
import {
  createGodSession,
  createMemberSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const HOUR = 3_600_000;
const TOKEN_COOKIE = 'better-auth.session_token=';

d('session_expiry_hours', () => {
  let app: Hono;
  let db: Database;
  let god: string;
  let member: { cookie: string; userId: string; email: string };

  const put = (value: unknown, key = 'session_expiry_hours') =>
    app.request(`/api/settings/${key}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: JSON.stringify({ value }),
    });
  const unset = async () => {
    await sql`DELETE FROM zv_settings WHERE key = 'session_expiry_hours'`.execute(db);
    await refreshTuning(db);
  };
  const signIn = async (extra: object = {}) => {
    const res = await app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: member.email, password: 'HarnessMember123!', ...extra }),
    });
    expect(res.status).toBe(200);
    const cookies = res.headers.getSetCookie();
    return {
      cookie: cookies.map((c) => c.split(';')[0]).join('; '),
      sessionCookie: cookies.find((c) => c.startsWith(TOKEN_COOKIE)) ?? '',
      bearer: res.headers.get('set-auth-token') ?? '',
      token: ((await res.json()) as { token: string }).token,
    };
  };
  const me = (headers: Record<string, string>) => app.request('/api/me', { headers });
  const hoursLeft = async (token: string) => {
    const { rows } = await sql<{ h: number }>`
      SELECT (extract(epoch FROM "expiresAt" - now()) / 3600)::float8 AS h
        FROM session WHERE token = ${token}`.execute(db);
    return rows[0]?.h ?? null;
  };
  /** As if the session had been signed in, or last renewed, `minutes` ago. */
  const age = (token: string, minutes: number) =>
    sql`UPDATE session SET "createdAt" = "createdAt" - make_interval(mins => ${minutes}),
                           "updatedAt" = "updatedAt" - make_interval(mins => ${minutes}),
                           "expiresAt" = "expiresAt" - make_interval(mins => ${minutes})
         WHERE token = ${token}`.execute(db);

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    member = await createMemberSession(app, db);
  });
  afterEach(unset);
  afterAll(async () => {
    if (db) await unset();
  });

  it('is 7 days, renewed after one, where nobody set it', async () => {
    const s = await signIn();
    expect(await hoursLeft(s.token)).toBeCloseTo(168, 1);
    expect(s.sessionCookie).toContain('Max-Age=604800');
    await age(s.token, 23 * 60);
    expect((await me({ cookie: s.cookie })).headers.getSetCookie()).toEqual([]);
    expect(await hoursLeft(s.token)).toBeCloseTo(145, 1);
    await age(s.token, 2 * 60);
    const [renewed] = (await me({ cookie: s.cookie })).headers.getSetCookie();
    expect(renewed).toContain('Max-Age=604800');
    expect(await hoursLeft(s.token)).toBeCloseTo(168, 1);
  });

  it('is the length of a new session and of its cookie', async () => {
    expect((await put(2)).status).toBe(200);
    const s = await signIn();
    expect(await hoursLeft(s.token)).toBeCloseTo(2, 1);
    expect(s.sessionCookie).toContain('Max-Age=7200');

    // The CLI's session and a sign-in provider's.
    const own = await createBetterAuthSession(db, db, member.userId);
    expect(await hoursLeft(own.token)).toBeCloseTo(2, 1);
    expect(own.setCookie).toContain('Max-Age=7200');
    // A caller's own length holds only while it is the shorter one.
    const long = await createBetterAuthSession(db, db, member.userId, { ttlSeconds: 86_400 });
    expect(await hoursLeft(long.token)).toBeCloseTo(2, 1);
    expect(long.setCookie).toContain('Max-Age=7200');
  });

  it('is renewed as it is used, and the browser is given the new cookie', async () => {
    await put(2);
    const s = await signIn();
    await age(s.token, 10);
    expect((await me({ cookie: s.cookie })).headers.getSetCookie()).toEqual([]);
    expect(await hoursLeft(s.token)).toBeCloseTo(2 - 1 / 6, 1);

    await age(s.token, 30);
    const res = await me({ cookie: s.cookie });
    expect(res.status).toBe(200);
    const [renewed, ...rest] = res.headers.getSetCookie();
    expect(rest).toEqual([]);
    expect(renewed).toStartWith(TOKEN_COOKIE);
    expect(renewed).toContain('Max-Age=7200');
    expect(await hoursLeft(s.token)).toBeCloseTo(2, 1);
  });

  it('renews a bearer session without handing it a cookie', async () => {
    await put(2);
    const s = await signIn();
    await age(s.token, 30);
    const res = await me({ authorization: `Bearer ${s.bearer}` });
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await hoursLeft(s.token)).toBeCloseTo(2, 1);
  });

  it('a renewal does not put back the cookie a sign-out clears', async () => {
    await put(2);
    const s = await signIn();
    await age(s.token, 30);
    const res = await app.request('/api/auth/sign-out', {
      method: 'POST',
      headers: { cookie: s.cookie, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    const set = res.headers.getSetCookie().filter((c) => c.startsWith(TOKEN_COOKIE));
    expect(set).toHaveLength(1);
    expect(set[0]).toContain('Max-Age=0');
  });

  it('never lengthens a session that is not to be remembered', async () => {
    const day = await signIn({ rememberMe: false });
    expect(await hoursLeft(day.token)).toBeCloseTo(24, 1);
    expect(day.sessionCookie).not.toContain('Max-Age');

    await put(2);
    const short = await signIn({ rememberMe: false });
    expect(await hoursLeft(short.token)).toBeCloseTo(2, 1);
    await age(short.token, 60);
    expect((await me({ cookie: short.cookie })).status).toBe(200);
    expect(await hoursLeft(short.token)).toBeCloseTo(1, 1);
  });

  it('ends an open session when it is shortened, on a socket too', async () => {
    const used = await signIn();
    const idle = await signIn();
    await age(used.token, 60);
    await age(idle.token, 3 * 60);
    const sockets = [used, idle].map((s) => ({
      kind: 'session' as const,
      token: s.token,
      userId: member.userId,
    }));
    expect((await stillAuthenticated(db, sockets)).live.size).toBe(2);
    expect((await me({ cookie: idle.cookie })).status).toBe(200);

    expect((await put(2)).status).toBe(200);
    expect([...(await stillAuthenticated(db, sockets)).live]).toEqual([sockets[0]!]);
    const list = await app.request('/api/auth/list-sessions', {
      headers: { cookie: (await signIn()).cookie },
    });
    const listed = ((await list.json()) as { token: string; expiresAt: string }[]).filter((s) =>
      [used.token, idle.token].includes(s.token),
    );
    expect(listed.map((s) => s.token)).toEqual([used.token]);
    expect((Date.parse(listed[0]!.expiresAt) - Date.now()) / HOUR).toBeCloseTo(1, 1);

    expect((await me({ cookie: idle.cookie })).status).toBe(401);
    expect((await me({ authorization: `Bearer ${idle.bearer}` })).status).toBe(401);
    expect((await me({ cookie: used.cookie })).status).toBe(200);
    // Lengthened again, one that ended stays ended.
    await unset();
    expect((await me({ cookie: idle.cookie })).status).toBe(401);
  });

  it('takes whole hours from 1 to 168', async () => {
    for (const bad of [0, 169, 8760, 1.5, 'a day', null]) {
      expect((await put(bad)).status, String(bad)).toBe(400);
    }
    const bulk = await app.request('/api/settings/bulk', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: JSON.stringify({ session_expiry_hours: 169 }),
    });
    expect(bulk.status).toBe(400);
    for (const ok of [1, 168]) expect((await put(ok)).status).toBe(200);
  });

  it('migration 154 forgets the value nobody chose and the two dead keys', async () => {
    const { up } = parseMigrationFile(
      await Bun.file(
        new URL('../../db/migrations/sql/154_session_expiry_setting.sql', import.meta.url),
      ).text(),
    );
    await sql`INSERT INTO zv_settings (key, value) VALUES
      ('session_expiry_hours', '24'), ('session_max_age_days', '7'),
      ('default_collection_permissions', '{}'), ('app_name', '"Kept"')
      ON CONFLICT (key) DO UPDATE SET value = excluded.value`.execute(db);
    await sql.raw(up).execute(db);
    const { rows } = await sql<{ key: string }>`SELECT key FROM zv_settings WHERE key IN
      ('session_expiry_hours', 'session_max_age_days', 'default_collection_permissions', 'app_name')`.execute(
      db,
    );
    expect(rows).toEqual([{ key: 'app_name' }]);
    await sql`DELETE FROM zv_settings WHERE key = 'app_name'`.execute(db);
  });
});
