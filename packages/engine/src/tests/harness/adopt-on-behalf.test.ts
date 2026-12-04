/**
 * ADR 0054 slice 2: the two administrator paths `zveltio adopt` writes through.
 *
 * - `POST /api/users/import` creates accounts that keep the password hash the
 *   old system stored (bcrypt from Supabase/Auth0, argon2 from Directus), so the
 *   person signs in with the password they had; the first sign-in rehashes it
 *   to argon2id. No public path took a hash before: sign-up hashes whatever it
 *   is given, and an invitation carries no password.
 * - `POST /api/storage/upload` with `owner` records a file as that user's, as an
 *   import must for files the old system attributed to someone. Without it the
 *   file was the administrator's, and its owner could not see their own file.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { _setConnectionTracing, tracedAcquisitionSite } from '../../db/connection-trace.js';
import { _internalForTests as authTesting, getAuth, initAuth } from '../../lib/auth.js';
import { generateApiKey, hashApiKey, hashInvitationToken } from '../../lib/security/index.js';
import { getEnforcer, invalidateUserPermCache } from '../../lib/tenancy/index.js';
import { createBetterAuthSession } from '../../lib/users.js';
import {
  asEveryTenant,
  createGodSession,
  createMemberSession,
  getTestApp,
  harnessAvailable,
  plantMagicLink,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const TMP = mkdtempSync(join(tmpdir(), 'zv-adopt-'));
const STAMP = `adopt${Date.now()}`;
const ROOT = '00000000-0000-0000-0000-000000000001';
const TENANT = crypto.randomUUID();
const SLUG = `adopt-${TENANT.slice(0, 8)}`;
const email = (n: string) => `${STAMP}-${n}@Test.Local`;
// The argon2 reference implementation's README example (argon2i, p=4): what a
// Directus export holds is argon2 in this PHC form.
// The CLI's own upload code, loaded at run time: the engine's tsconfig cannot include CLI sources.
const CLI_FILES = join(import.meta.dir, '../../../../cli/src/commands/adopt-files.ts');
type CliFiles = {
  dirBytes: (dir: string) => (path: string) => Promise<Blob | null>;
  makeUpload: (
    url: string,
    key: string,
  ) => (blob: Blob, name: string, owner?: string) => Promise<{ status: number; json: unknown }>;
};
const ARGON2I_REF = '$argon2i$v=19$m=65536,t=2,p=4$c29tZXNhbHQ$RdescudvJCsgt3ub+b+dWRWJTmaaJObG';

d('adopt: administrator paths for users and files (ADR 0054 slice 2)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let member = { cookie: '', userId: '', email: '' };
  // TENANT's own administrator, no instance role.
  let tenantAdmin = { cookie: '', userId: '', email: '' };
  let bcryptHash = '';
  const rawKey: Record<string, string> = {};

  const json = (
    cookie: string,
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie, ...headers },
      body: JSON.stringify(body),
    });
  const importUsers = (users: unknown[], cookie = god) =>
    json(cookie, '/api/users/import', { users });
  const signIn = (address: string, password: string) =>
    app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: address, password }),
    });
  const accountHash = async (address: string) =>
    (
      await sql<{ password: string | null }>`
        SELECT a.password FROM account a JOIN "user" u ON u.id = a."userId"
         WHERE lower(u.email) = lower(${address}) AND a."providerId" = 'credential'`.execute(db)
    ).rows[0]?.password ?? null;
  const userCount = async (...addresses: string[]) =>
    Number(
      (
        await sql<{ n: number }>`SELECT count(*)::int AS n FROM "user"
          WHERE lower(email) = ANY(${addresses.map((a) => a.toLowerCase())}::text[])`.execute(db)
      ).rows[0]?.n,
    );

  beforeAll(async () => {
    process.env.STORAGE_LOCAL_DIR = TMP;
    delete process.env.STORAGE_DRIVER;
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    member = await createMemberSession(app, db);
    tenantAdmin = await createMemberSession(app, db);
    // Supabase (GoTrue, Go's bcrypt) writes `$2a$`.
    bcryptHash = (
      await Bun.password.hash('old-supabase-pw', { algorithm: 'bcrypt', cost: 4 })
    ).replace(/^\$2b\$/, '$2a$');
    await sql`INSERT INTO zv_tenants (id, slug, name, status)
              VALUES (${TENANT}::uuid, ${SLUG}, ${SLUG}, 'active')`.execute(db);
    await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role)
              VALUES (${TENANT}::uuid, ${tenantAdmin.userId}, 'admin')`.execute(db);
    await (await getEnforcer()).addRoleForUser(tenantAdmin.userId, 'tenant_admin', TENANT);
    await invalidateUserPermCache(tenantAdmin.userId);
    const godId = (
      await sql<{ id: string }>`SELECT id FROM "user" WHERE role = 'god' LIMIT 1`.execute(db)
    ).rows[0]!.id;
    for (const [name, createdBy, bypass] of [
      ['god', godId, true],
      // A plain member's key: rls_bypass, but its issuer administers nothing.
      ['member', member.userId, true],
    ] as const) {
      rawKey[name] = generateApiKey();
      await sql`
        INSERT INTO zv_api_keys
          (name, key_hash, key_prefix, scopes, is_active, rls_bypass, tenant_id, created_by)
        VALUES (${`${STAMP}-${name}`}, ${await hashApiKey(rawKey[name]!)},
                ${rawKey[name]!.slice(0, 12)},
                ${JSON.stringify([{ collection: '$storage', actions: ['read', 'create'] }])}::jsonb,
                true, ${bypass}, ${ROOT}::uuid, ${createdBy})`.execute(db);
    }
  }, 60_000);

  afterAll(async () => {
    rmSync(TMP, { recursive: true, force: true });
    if (!db) return;
    await asEveryTenant(db, (trx) =>
      sql`DELETE FROM zv_media_files WHERE original_name LIKE ${`${STAMP}%`}`.execute(trx),
    );
    await sql`DELETE FROM zv_api_keys WHERE name LIKE ${`${STAMP}-%`}`.execute(db);
    await sql`DELETE FROM "user" WHERE email LIKE ${`${STAMP.toLowerCase()}-%`}`.execute(db);
    await (await getEnforcer()).removeGroupingPolicy(tenantAdmin.userId, 'tenant_admin', TENANT);
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ${TENANT}::uuid`.execute(db);
    await sql`DELETE FROM zv_tenants WHERE id = ${TENANT}::uuid`.execute(db);
  });

  it('keeps a bcrypt hash: the person signs in with the old password, rehashed to argon2id', async () => {
    const res = await importUsers([
      {
        email: email('bcrypt'),
        name: 'Old Supabase',
        email_verified: true,
        password_hash: bcryptHash,
      },
    ]);
    expect(res.status).toBe(201);
    const body = (await res.json()) as { users: { id: string; email: string }[] };
    expect(body.users).toHaveLength(1);
    expect(body.users[0]!.email).toBe(email('bcrypt').toLowerCase());
    expect(JSON.stringify(body)).not.toContain(bcryptHash);

    const row = (
      await sql<{ role: string; verified: boolean }>`
        SELECT role, "emailVerified" AS verified FROM "user" WHERE id = ${body.users[0]!.id}`.execute(
        db,
      )
    ).rows[0]!;
    expect(row).toEqual({ role: 'member', verified: true });
    // Lands in no tenant: membership is the tenants route's (POST /api/tenants/:id/members).
    const memberships =
      await sql`SELECT 1 FROM zv_tenant_users WHERE user_id = ${body.users[0]!.id}`.execute(db);
    expect(memberships.rows).toHaveLength(0);

    expect((await signIn(email('bcrypt'), 'wrong-password')).status).toBe(401);
    const ok = await signIn(email('bcrypt'), 'old-supabase-pw');
    expect(ok.status).toBe(200);
    let rehashed = '';
    for (let i = 0; i < 40 && !rehashed.startsWith('$argon2id$'); i++) {
      rehashed = (await accountHash(email('bcrypt'))) ?? '';
      if (!rehashed.startsWith('$argon2id$')) await Bun.sleep(50);
    }
    expect(rehashed.startsWith('$argon2id$')).toBe(true);
    expect((await signIn(email('bcrypt'), 'old-supabase-pw')).status).toBe(200);
  });

  it('keeps an argon2 hash (Directus) and creates a passwordless account', async () => {
    const res = await importUsers([
      { email: email('argon'), password_hash: ARGON2I_REF },
      { email: email('nopw'), name: 'OAuth only' },
    ]);
    expect(res.status).toBe(201);
    expect((await signIn(email('argon'), 'password')).status).toBe(200);
    expect(await accountHash(email('nopw'))).toBeNull();
    expect((await signIn(email('nopw'), '')).status).not.toBe(200);
  });

  // A user the old system barred (Supabase banned, Directus suspended) comes in
  // so that rows referencing them map, and is refused by every way in.
  it('imports a barred user as banned: no sign-in by any method, no reset or invitation back in', async () => {
    const address = email('barred');
    const res = await importUsers([
      { email: address, email_verified: true, password_hash: bcryptHash, banned: true },
    ]);
    expect(res.status).toBe(201);
    const id = ((await res.json()) as { users: { id: string }[] }).users[0]!.id;
    const row = await sql<{ banned: boolean | null; ban_source: string | null }>`
      SELECT banned, ban_source FROM "user" WHERE id = ${id}`.execute(db);
    expect(row.rows[0]).toEqual({ banned: true, ban_source: 'users.import' });
    const audit = await asEveryTenant(db, (trx) =>
      sql<{ metadata: Record<string, unknown> }>`SELECT metadata FROM zv_audit_log
        WHERE event_type = 'user.created' AND resource_id = ${id}`.execute(trx),
    );
    expect(audit.rows.map((r) => r.metadata)).toEqual([
      { reason: 'users.import', password: 'kept', banned: true },
    ]);

    // The right password is refused.
    expect((await signIn(address, 'old-supabase-pw')).status).toBe(403);
    // A reset sets a password and still lets nobody in.
    const token = crypto.randomUUID().replaceAll('-', '');
    await (await getAuth().$context).internalAdapter.createVerificationValue({
      identifier: `reset-password:${token}`,
      value: id,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const reset = await app.request('/api/auth/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ newPassword: 'HarnessReset123!', token }),
    });
    expect(reset.status).toBe(200);
    expect((await signIn(address, 'HarnessReset123!')).status).toBe(403);
    // An invitation to the address cannot hand it a second, unbarred account.
    const invite = crypto.randomUUID();
    await sql`INSERT INTO zv_invitations (email, name, role, token, expires_at, tenant_id)
              VALUES (${address.toLowerCase()}, 'Barred', 'member', ${hashInvitationToken(invite)},
                      NOW() + INTERVAL '1 day', ${ROOT}::uuid)`.execute(db);
    try {
      const accept = await app.request('/api/invitations/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: invite, password: 'HarnessInvite123!' }),
      });
      expect(accept.status).toBe(409);
    } finally {
      await sql`DELETE FROM zv_invitations WHERE token = ${hashInvitationToken(invite)}`.execute(
        db,
      );
    }

    // Mail configured turns on the magic-link plugin; put back below.
    const smtp = process.env.SMTP_HOST;
    const appAuth = getAuth();
    process.env.SMTP_HOST = '127.0.0.1';
    try {
      const auth = await initAuth(db);
      if (!auth) throw new Error('initAuth returned no instance');
      const ctx = await auth.$context;
      expect((await auth.handler(new Request(await plantMagicLink(ctx, address)))).status).toBe(
        403,
      );
      // Passkey, OAuth and an account linked by its address end in this same call.
      await expect(ctx.internalAdapter.createSession(id)).rejects.toThrow(
        'This account is disabled.',
      );
      // The SSO bridge.
      await expect(createBetterAuthSession(db, db, id)).rejects.toThrow(
        'This account is disabled.',
      );
    } finally {
      if (smtp === undefined) delete process.env.SMTP_HOST;
      else process.env.SMTP_HOST = smtp;
      authTesting.setAuthForTests(appAuth);
    }
    const sessions = await sql`SELECT 1 FROM session WHERE "userId" = ${id}`.execute(db);
    expect(sessions.rows).toHaveLength(0);
  });

  // ADR 0066: a ban the source set to end (Supabase `banned_until`) ends here
  // too — no job lifts it; every way in asks whether it is still running.
  it('imports a ban with an end: refused until then, let in after, by password and by API key', async () => {
    const address = email('until');
    const until = new Date(Date.now() + 3_600_000);
    const res = await importUsers([
      {
        email: address,
        email_verified: true,
        password_hash: bcryptHash,
        banned: true,
        banned_until: until.toISOString(),
      },
    ]);
    expect(res.status).toBe(201);
    const id = ((await res.json()) as { users: { id: string }[] }).users[0]!.id;
    const row = await sql<{ banned: boolean; ban_source: string; banned_until: Date }>`
      SELECT banned, ban_source, banned_until FROM "user" WHERE id = ${id}`.execute(db);
    expect(row.rows[0]).toEqual({ banned: true, ban_source: 'users.import', banned_until: until });
    const audit = await asEveryTenant(db, (trx) =>
      sql<{ metadata: Record<string, unknown> }>`SELECT metadata FROM zv_audit_log
        WHERE event_type = 'user.created' AND resource_id = ${id}`.execute(trx),
    );
    expect(audit.rows.map((r) => r.metadata)).toEqual([
      { reason: 'users.import', password: 'kept', banned: true, banned_until: until.toISOString() },
    ]);

    const key = generateApiKey();
    await sql`
      INSERT INTO zv_api_keys
        (name, key_hash, key_prefix, scopes, is_active, rls_bypass, tenant_id, created_by)
      VALUES (${`${STAMP}-until`}, ${await hashApiKey(key)}, ${key.slice(0, 12)},
              ${JSON.stringify([{ collection: '$storage', actions: ['read'] }])}::jsonb,
              true, false, ${ROOT}::uuid, ${id})`.execute(db);
    const byKey = async () =>
      (await app.request('/api/storage', { headers: { 'X-API-Key': key } })).status;

    expect((await signIn(address, 'old-supabase-pw')).status).toBe(403);
    expect(await byKey()).toBe(401);

    // The end passes. Nothing lifts the ban; it stops counting.
    await sql`UPDATE "user" SET banned_until = now() - interval '1 second'
               WHERE id = ${id}`.execute(db);
    expect((await signIn(address, 'old-supabase-pw')).status).toBe(200);
    expect(await byKey()).not.toBe(401);
  });

  it('writes one audit row per account and never the hash, in audit or revisions', async () => {
    const audit = await asEveryTenant(db, (trx) =>
      sql<{ metadata: unknown }>`SELECT metadata FROM zv_audit_log
        WHERE event_type = 'user.created' AND resource_id IN
          (SELECT id FROM "user" WHERE email LIKE ${`${STAMP.toLowerCase()}-%`})`.execute(trx),
    );
    expect(audit.rows.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(audit.rows)).toContain('users.import');
    const leaks = await asEveryTenant(db, (trx) =>
      sql<{ n: number }>`SELECT
          (SELECT count(*) FROM zv_audit_log WHERE metadata::text LIKE ${`%${bcryptHash.slice(7, 30)}%`})
        + (SELECT count(*) FROM zv_revisions WHERE data::text LIKE ${`%${bcryptHash.slice(7, 30)}%`})
          AS n`.execute(trx),
    );
    expect(Number(leaks.rows[0]!.n)).toBe(0);
  });

  it('refuses what is not a hash it can verify, and fields that grant anything', async () => {
    const bad: Array<[string, Record<string, unknown>]> = [
      ['plaintext', { password_hash: 'hunter2hunter2' }],
      ['sha512-crypt', { password_hash: '$6$rounds=5000$salt$abc' }],
      ['pbkdf2', { password_hash: '$pbkdf2-sha256$29000$abc$def' }],
      ['argon2 v=16', { password_hash: ARGON2I_REF.replace('v=19', 'v=16') }],
      ['argon2 4 GiB', { password_hash: ARGON2I_REF.replace('m=65536', 'm=4194304') }],
      ['bcrypt cost 31', { password_hash: bcryptHash.replace(/^\$2a\$04\$/, '$2a$31$') }],
      ['truncated bcrypt', { password_hash: bcryptHash.slice(0, 40) }],
      ['a god', { role: 'god' }],
      ['a tenant', { tenant_id: ROOT }],
      ['a ban that is not a boolean', { banned: 'yes' }],
      ['an end without a ban', { banned_until: '2999-01-01T00:00:00Z' }],
      ['an end with banned: false', { banned: false, banned_until: '2999-01-01T00:00:00Z' }],
      ['an end already past', { banned: true, banned_until: '2001-01-01T00:00:00Z' }],
      ['an end that is not a timestamp', { banned: true, banned_until: 'tomorrow' }],
      ['not an email', { email: 'nobody' }],
    ];
    for (const [label, extra] of bad) {
      const res = await importUsers([
        { email: email(`bad-${label.replace(/\W/g, '')}`), ...extra },
      ]);
      expect({ label, status: res.status }).toEqual({ label, status: 400 });
    }
    const tooMany = Array.from({ length: 101 }, (_, i) => ({ email: email(`many${i}`) }));
    expect((await importUsers(tooMany)).status).toBe(400);
    expect(await userCount(email('many0'))).toBe(0);
  });

  it('refuses an address that exists, in any case, and writes none of the batch', async () => {
    const taken = await importUsers([
      { email: email('fresh1') },
      { email: email('bcrypt').toUpperCase() },
    ]);
    expect(taken.status).toBe(409);
    expect(JSON.stringify(await taken.json())).toContain(email('bcrypt').toLowerCase());
    const twice = await importUsers([{ email: email('fresh2') }, { email: email('FRESH2') }]);
    expect(twice.status).toBe(409);
    expect(await userCount(email('fresh1'), email('fresh2'))).toBe(0);
  });

  it('is the instance administrator’s, by session: not a member’s, not a key’s', async () => {
    expect((await importUsers([{ email: email('m') }], member.cookie)).status).toBe(403);
    const byKey = await app.request('/api/users/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': rawKey.god! },
      body: JSON.stringify({ users: [{ email: email('k') }] }),
    });
    expect(byKey.status).toBe(403);
    // A tenant's own administrator, in that tenant: accounts are instance-wide.
    const byTenantAdmin = await json(
      tenantAdmin.cookie,
      '/api/users/import',
      { users: [{ email: email('ta') }] },
      {
        'X-Tenant-Slug': SLUG,
      },
    );
    expect(byTenantAdmin.status).toBe(403);
    expect((await importUsers([{ email: email('anon') }], '')).status).toBe(401);
    expect(await userCount(email('m'), email('k'), email('ta'), email('anon'))).toBe(0);
  });

  const upload = (headers: Record<string, string>, owner?: string, name = `${STAMP}.txt`) => {
    const fd = new FormData();
    fd.set('file', new File(['hello'], name, { type: 'text/plain' }));
    if (owner !== undefined) fd.set('owner', owner);
    return app.request('/api/storage/upload', { method: 'POST', headers, body: fd });
  };
  const fileRow = (id: string) =>
    asEveryTenant(db, (trx) =>
      trx
        .selectFrom('zv_media_files')
        .select(['created_by', 'created_by_api_key', 'tenant_id'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow(),
    );

  it('stores a file as its owner’s when the instance administrator names one', async () => {
    const res = await upload({ cookie: god }, member.userId);
    expect(res.status).toBe(201);
    const { file } = (await res.json()) as { file: { id: string } };
    expect(await fileRow(file.id)).toMatchObject({
      created_by: member.userId,
      created_by_api_key: null,
    });
    // The owner sees their private file; before, only the administrator did.
    const listed = await app.request('/api/storage', { headers: { cookie: member.cookie } });
    const ids = ((await listed.json()) as { files: { id: string }[] }).files.map((f) => f.id);
    expect(ids).toContain(file.id);
    const audit = await asEveryTenant(db, (trx) =>
      sql`SELECT 1 FROM zv_audit_log WHERE event_type = 'storage.file_stored_for_user'
            AND resource_id = ${file.id}`.execute(trx),
    );
    expect(audit.rows).toHaveLength(1);

    // An instance administrator's key with rls_bypass does the same.
    const byKey = await upload({ 'X-API-Key': rawKey.god! }, member.userId);
    expect(byKey.status).toBe(201);
    const keyed = ((await byKey.json()) as { file: { id: string } }).file.id;
    expect(await fileRow(keyed)).toMatchObject({
      created_by: member.userId,
      created_by_api_key: null,
    });
  });

  it('refuses an owner from anyone else, and an owner who is no one here', async () => {
    expect((await upload({ cookie: member.cookie }, member.userId)).status).toBe(403);
    expect((await upload({ 'X-API-Key': rawKey.member! }, member.userId)).status).toBe(403);
    expect((await upload({ cookie: god }, 'no-such-user')).status).toBe(422);
    expect((await upload({ cookie: god }, `apikey:${crypto.randomUUID()}`)).status).toBe(422);
    // The member holds no membership in TENANT, so no file there is theirs.
    const elsewhere = await upload({ cookie: god, 'X-Tenant-Slug': SLUG }, member.userId);
    expect(elsewhere.status).toBe(422);
    // TENANT's administrator sees every file there, and still may not attribute
    // one, not even to themself: an import is the instance administrator's.
    const byTenantAdmin = await upload(
      { cookie: tenantAdmin.cookie, 'X-Tenant-Slug': SLUG },
      tenantAdmin.userId,
    );
    expect(byTenantAdmin.status).toBe(403);
    // No owner: the uploader's, as always.
    const plain = await upload({ cookie: member.cookie });
    expect(plain.status).toBe(201);
    const { file } = (await plain.json()) as { file: { id: string } };
    expect((await fileRow(file.id)).created_by).toBe(member.userId);
  });

  it('takes no connection beyond the request transaction', async () => {
    const extra = async (send: () => Response | Promise<Response>) => {
      _setConnectionTracing(true);
      const res = await send();
      _setConnectionTracing(false);
      const n = res.headers.get('x-zveltio-extra-connections') ?? '0';
      return `${res.status} ${n}${n === '0' ? '' : ` — ${tracedAcquisitionSite()}`}`;
    };
    expect(
      await extra(() => importUsers([{ email: email('conn'), password_hash: ARGON2I_REF }])),
    ).toBe('201 0');
    expect(
      await extra(() => upload({ cookie: god, 'X-Tenant-Slug': SLUG }, tenantAdmin.userId)),
    ).toBe('201 0');
    expect(await extra(() => upload({ 'X-API-Key': rawKey.god! }, member.userId))).toBe('201 0');
  });

  // `zveltio adopt files` sends through a real socket, not app.request: the multipart body a
  // real fetch writes from a `Bun.file` (directory) and from a streamed Blob (S3) must arrive whole.
  it('adopt files stores the exact bytes over HTTP, from a directory and from a streamed object', async () => {
    const { dirBytes, makeUpload } = (await import(CLI_FILES)) as CliFiles;
    const server = Bun.serve({ port: 0, fetch: app.fetch });
    try {
      const src = join(TMP, 'src');
      mkdirSync(src, { recursive: true });
      const bytes = crypto.getRandomValues(new Uint8Array(200_000));
      writeFileSync(join(src, 'a.bin'), bytes);
      const send = makeUpload(`http://127.0.0.1:${server.port}`, rawKey.god!);
      const fromDir = (await dirBytes(src)('a.bin'))!;
      const fromS3 = await new Response(Bun.file(join(src, 'a.bin')).stream()).blob();
      for (const blob of [fromDir, fromS3]) {
        const res = await send(blob, 'a.bin', member.userId);
        expect(res.status).toBe(201);
        const id = (res.json as { file: { id: string } }).file.id;
        const row = await asEveryTenant(db, (trx) =>
          trx
            .selectFrom('zv_media_files')
            .select(['storage_path', 'size', 'created_by'])
            .where('id', '=', id)
            .executeTakeFirstOrThrow(),
        );
        expect(row.created_by).toBe(member.userId);
        expect(Number(row.size)).toBe(bytes.length);
        expect(
          Buffer.from(readFileSync(join(TMP, row.storage_path!))).equals(Buffer.from(bytes)),
        ).toBe(true);
      }
    } finally {
      server.stop(true);
    }
  });
});
