/**
 * `createBetterAuthSession` — signing in a user an SSO extension verified, the
 * way `host.identity.signIn` calls it (ADR 0039): inside the request's tenant
 * transaction, as `zveltio_rls`, often on a user that transaction just created.
 *
 * It inserted the `session` row on that transaction, and `zveltio_rls` has had no
 * grant on `session` since migration 044: every single sign-on login answered 500
 * (`permission denied for table session`). The Valkey half — better-auth reads a
 * session only from its cache there — is `sso-session-valkey.integration.test.ts`.
 */

import { beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import { type Database, getDb } from '../../db/index.js';
import { gateInternals } from '../../lib/extensions/capabilities.js';
import { buildExtensionInternals } from '../../lib/extensions/internals.js';
import { type CreateSsoSessionOptions, createBetterAuthSession } from '../../lib/users.js';
import { createMemberSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';
import { identityAs } from '../../testing/identity-as.js';

const d = harnessAvailable() ? describe : describe.skip;
const TENANT = '00000000-0000-0000-0000-000000000001';

d('createBetterAuthSession (no cache)', () => {
  let app: Hono;
  let db: Database;
  // The engine's own SSO session writer: `host.identity.signIn` calls it (ADR 0039).
  const internals = {
    createBetterAuthSession: (trx: Database, userId: string, opts?: CreateSsoSessionOptions) =>
      createBetterAuthSession(trx, getDb(), userId, opts),
  };
  const asRequest = <T>(fn: (trx: Database) => Promise<T>) =>
    buildExtensionInternals().withTenantIsolation(TENANT, fn);
  const signedInAs = async (setCookie: string) => {
    const cookie = setCookie.split(';')[0] ?? '';
    const res = await app.request('/api/auth/get-session', { headers: { cookie } });
    return ((await res.json().catch(() => null)) as { user?: { id: string } } | null)?.user?.id;
  };
  // What both extensions do before signing in: `provisionUser` on the same
  // transaction (`zveltio_rls` writes no "user" row of its own).
  const identity = identityAs('ext:fixture/sso');
  const provision = async () =>
    (await identity.provisionUser({ email: `sso-${crypto.randomUUID()}@test.local`, name: 'SSO' }))
      .user.id;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
  });

  it('signs in an existing user from inside the request transaction', async () => {
    const { userId } = await createMemberSession(app, db);
    const { setCookie } = await asRequest((trx) =>
      internals.createBetterAuthSession(trx, userId, { userAgent: 'sso-test' }),
    );
    expect(await signedInAs(setCookie)).toBe(userId);
  });

  it('signs in a user the same transaction provisioned, once it commits', async () => {
    const { userId, setCookie } = await asRequest(async (trx) => {
      const id = await provision();
      return { userId: id, ...(await internals.createBetterAuthSession(trx, id)) };
    });
    expect(await signedInAs(setCookie)).toBe(userId);
  });

  it('leaves no session behind when that transaction rolls back', async () => {
    let userId = '';
    let setCookie = '';
    await expect(
      asRequest(async (trx) => {
        userId = await provision();
        ({ setCookie } = await internals.createBetterAuthSession(trx, userId));
        throw new Error('audit write failed');
      }),
    ).rejects.toThrow('audit write failed');
    expect(await signedInAs(setCookie)).toBeUndefined();
    const rows = await sql`SELECT 1 FROM session WHERE "userId" = ${userId}`.execute(db);
    expect(rows.rows).toHaveLength(0);
  });

  it('ttlSeconds bounds the session and the cookie; crossDomain makes it SameSite=None; Secure', async () => {
    const { userId } = await createMemberSession(app, db);
    const before = Date.now();
    const { token, setCookie } = await asRequest((trx) =>
      internals.createBetterAuthSession(trx, userId, { ttlSeconds: 600, crossDomain: true }),
    );
    const attrs = setCookie.split('; ').slice(1);
    expect(attrs).toContain('Max-Age=600');
    expect(attrs).toContain('SameSite=None');
    expect(attrs).toContain('Secure');
    const row = await sql<{ expiresAt: Date }>`
      SELECT "expiresAt" FROM session WHERE token = ${token}`.execute(db);
    const expires = new Date(row.rows[0]?.expiresAt as Date).getTime();
    expect(expires).toBeGreaterThanOrEqual(before + 600_000 - 1000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 600_000 + 1000);
  });

  it('replaceExisting ends the previous SSO session', async () => {
    const { userId } = await createMemberSession(app, db);
    const first = await asRequest((trx) => internals.createBetterAuthSession(trx, userId));
    const second = await asRequest((trx) =>
      internals.createBetterAuthSession(trx, userId, { replaceExisting: true }),
    );
    expect(await signedInAs(first.setCookie)).toBeUndefined();
    expect(await signedInAs(second.setCookie)).toBe(userId);
  });

  it('replaceExisting in a request that rolls back leaves the old session signed in', async () => {
    const { cookie, userId } = await createMemberSession(app, db);
    await expect(
      asRequest(async (trx) => {
        await internals.createBetterAuthSession(trx, userId, { replaceExisting: true });
        throw new Error('audit write failed');
      }),
    ).rejects.toThrow('audit write failed');
    expect(await signedInAs(cookie)).toBe(userId);
  });

  it('refuses a deactivated user with account_disabled and writes nothing', async () => {
    const { userId } = await createMemberSession(app, db);
    await sql`UPDATE "user" SET banned = true WHERE id = ${userId}`.execute(db);
    await sql`DELETE FROM session WHERE "userId" = ${userId}`.execute(db);
    await expect(
      asRequest((trx) => internals.createBetterAuthSession(trx, userId)),
    ).rejects.toMatchObject({ code: 'account_disabled' });
    const rows = await sql`SELECT 1 FROM session WHERE "userId" = ${userId}`.execute(db);
    expect(rows.rows).toHaveLength(0);
  });
});
