/**
 * An unfinished upload is its uploader's alone, and holds its declared size of
 * the quota from the start (ADR 0083 decisions 3 and 5, migration 153).
 *
 * `zv_uploads` carries the tenant policy and one RESTRICTIVE uploader rule
 * that, unlike `zv_media_files`' (115), has no exemption for whoever sees every
 * file: a tenant administrator, a colleague, another unit see nothing. The
 * engine's own work, which names no actor, keeps every row of every unit: the
 * expiry sweep. `zveltio_media_used_bytes` adds the open uploads' `size`, so
 * the existing upload door already refuses past the reserved quota.
 *
 * The probe is a handler that forgot every rule, in the request transaction.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { getAuth } from '../../lib/auth.js';
import { withEveryTenant } from '../../lib/tenancy/tenant-manager.js';
import { sessionPrefetch } from '../../middleware/session-prefetch.js';
import { tenantMiddleware } from '../../middleware/tenant.js';
import {
  asEveryTenant,
  asKeyIssuer,
  asTenant,
  createMemberSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const ROOT = '00000000-0000-0000-0000-000000000001';
const OTHER = crypto.randomUUID();
const SLUG = `upl-${OTHER.slice(0, 8)}`;
const STAMP = `upl-${Date.now()}`;
const PROBE = `/api/${STAMP}`;

type Outcome = string[] | { errno: string };
type Probe = {
  seen: string[];
  updated: Outcome;
  deleted: Outcome;
  inserted: Outcome;
  used: string;
};

async function undone(trx: Database, run: () => Promise<{ id: string }[]>): Promise<Outcome> {
  await sql`SAVEPOINT probe`.execute(trx);
  try {
    return (await run()).map((r) => r.id);
  } catch (err) {
    return { errno: String((err as { errno?: string }).errno ?? err) };
  } finally {
    await sql`ROLLBACK TO SAVEPOINT probe`.execute(trx);
  }
}

d('zv_uploads: only the uploader, and the quota reserved', () => {
  let app: Hono;
  let db: Database;
  const probeApp = new Hono();
  const owner = { cookie: '', userId: '' };
  const colleague = { cookie: '', userId: '' };
  const admin = { cookie: '', userId: '' };
  let mine = '';
  let mineElsewhere = '';
  let imported = '';

  const seed = (tenant: string, createdBy: string, size: number, forUser: string | null = null) =>
    asTenant(db, tenant, (trx) =>
      sql<{ id: string }>`
        INSERT INTO zv_uploads (tenant_id, created_by, owner, original_name, size, expires_at)
        VALUES (${tenant}::uuid, ${createdBy}, ${forUser}, ${STAMP}, ${size}, now() + interval '1 day')
        RETURNING id::text AS id`.execute(trx),
    ).then((r) => r.rows[0]!.id);

  const probe = async (cookie: string, tenantSlug?: string): Promise<Probe> => {
    const res = await probeApp.request(PROBE, {
      headers: { cookie, ...(tenantSlug ? { 'X-Tenant-Slug': tenantSlug } : {}) },
    });
    expect(res.status).toBe(200);
    return (await res.json()) as Probe;
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    Object.assign(owner, await createMemberSession(app, db));
    Object.assign(colleague, await createMemberSession(app, db));
    Object.assign(admin, await createMemberSession(app, db));
    await asKeyIssuer(admin.userId);
    await sql`INSERT INTO zv_tenants (id, slug, name, status)
              VALUES (${OTHER}::uuid, ${SLUG}, ${SLUG}, 'active')`.execute(db);
    await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role)
              VALUES (${OTHER}::uuid, ${owner.userId}, 'member')`.execute(db);
    mine = await seed(ROOT, owner.userId, 5000);
    mineElsewhere = await seed(OTHER, owner.userId, 7);
    // An administrator importing for the colleague (ADR 0054): the colleague's bytes.
    imported = await seed(ROOT, admin.userId, 300, colleague.userId);

    probeApp.use('/api/*', sessionPrefetch(getAuth(), db));
    probeApp.use('/api/*', tenantMiddleware);
    probeApp.get(PROBE, async (c) => {
      const trx = c.get('tenantTrx') as Database;
      const seen = await sql<{ id: string }>`
        SELECT id::text AS id FROM zv_uploads WHERE original_name = ${STAMP} ORDER BY id`.execute(
        trx,
      );
      const updated = await undone(trx, async () =>
        (
          await sql<{ id: string }>`UPDATE zv_uploads SET received = 1
            WHERE original_name = ${STAMP} RETURNING id::text AS id`.execute(trx)
        ).rows.sort((a, b) => a.id.localeCompare(b.id)),
      );
      const deleted = await undone(trx, async () =>
        (
          await sql<{ id: string }>`DELETE FROM zv_uploads
            WHERE original_name = ${STAMP} RETURNING id::text AS id`.execute(trx)
        ).rows.sort((a, b) => a.id.localeCompare(b.id)),
      );
      // A row recorded as the owner's upload, whoever asks.
      const inserted = await undone(
        trx,
        async () =>
          (
            await sql<{ id: string }>`
            INSERT INTO zv_uploads (tenant_id, created_by, original_name, size, expires_at)
            VALUES (${ROOT}::uuid, ${owner.userId}, ${STAMP}, 1, now())
            RETURNING id::text AS id`.execute(trx)
          ).rows,
      );
      const used = await sql<{ n: string }>`
        SELECT zveltio_media_used_bytes(${ROOT}::uuid, ${owner.userId}) AS n`.execute(trx);
      return c.json({
        seen: seen.rows.map((r) => r.id),
        updated,
        deleted,
        inserted,
        used: used.rows[0]?.n,
      });
    });
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    await asEveryTenant(db, sql`DELETE FROM zv_uploads WHERE original_name = ${STAMP}`);
    await asEveryTenant(db, sql`DELETE FROM zv_media_files WHERE filename LIKE ${`${STAMP}%`}`);
    await sql`DELETE FROM zv_storage_quotas WHERE user_id = ${owner.userId}`.execute(db);
    await sql`DELETE FROM zv_tenants WHERE id = ${OTHER}::uuid`.execute(db);
  });

  it('leaves the uploader their upload, to read, move and give up', async () => {
    const p = await probe(owner.cookie);
    expect(p.seen).toEqual([mine]);
    expect(p.updated).toEqual([mine]);
    expect(p.deleted).toEqual([mine]);
    expect((p.inserted as string[]).length).toBe(1);
  });

  it('hides it from a colleague, who cannot record one as the uploader’s either', async () => {
    // Not even the import stored for them: who started it sees it (decision 3).
    const p = await probe(colleague.cookie);
    expect(p.seen).toEqual([]);
    expect(p.updated).toEqual([]);
    expect(p.deleted).toEqual([]);
    expect(p.inserted).toEqual({ errno: '42501' });
  });

  it('hides it from a tenant administrator: no exemption for who sees every file', async () => {
    // The administrator started only the import, which the colleague owns.
    const p = await probe(admin.cookie);
    expect(p.seen).toEqual([imported]);
    expect(p.updated).toEqual([imported]);
    expect(p.deleted).toEqual([imported]);
    expect(p.inserted).toEqual({ errno: '42501' });
  });

  it('hides it from another unit, the uploader in it included', async () => {
    const p = await probe(owner.cookie, SLUG);
    expect(p.seen).toEqual([mineElsewhere]);
  });

  it("leaves the engine's own work every unit's uploads (the expiry sweep)", async () => {
    const n = await withEveryTenant(db, async (trx) => {
      const r = await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM zv_uploads WHERE original_name = ${STAMP}`.execute(trx);
      return r.rows[0]!.n;
    });
    expect(n).toBe(3);
  });

  it('reserves the declared size against the quota of coalesce(owner, created_by), per unit', async () => {
    // Asked from inside the unit it counts, as `lib/storage-quota.ts` is: a
    // non-superuser owner's RLS hides another unit's rows from the sum.
    const used = (tenant: string, user: string) =>
      asTenant(db, tenant, (trx) =>
        sql<{ n: string }>`SELECT zveltio_media_used_bytes(${tenant}::uuid, ${user}) AS n`.execute(
          trx,
        ),
      ).then((r) => Number(r.rows[0]!.n));
    expect((await probe(owner.cookie)).used).toBe('5000');
    expect(await used(OTHER, owner.userId)).toBe(7);
    expect(await used(ROOT, colleague.userId)).toBe(300);
    expect(await used(ROOT, admin.userId)).toBe(0);
  });

  it('refuses a small upload past the space an open upload reserved', async () => {
    await sql`INSERT INTO zv_storage_quotas (user_id, quota_bytes)
              VALUES (${owner.userId}, 5010)`.execute(db);
    const fd = new FormData();
    fd.set('file', new File(['x'.repeat(64)], `${STAMP}.txt`, { type: 'text/plain' }));
    const res = await app.request('/api/storage/upload', {
      method: 'POST',
      headers: { cookie: owner.cookie },
      body: fd,
    });
    expect(res.status).toBe(413);
  });

  it('refuses an empty declared size and an offset past it', async () => {
    const insert = (size: number, received: number) =>
      asTenant(db, ROOT, (trx) =>
        sql`INSERT INTO zv_uploads (tenant_id, created_by, original_name, size, received, expires_at)
            VALUES (${ROOT}::uuid, ${owner.userId}, ${STAMP}, ${size}, ${received}, now())`.execute(
          trx,
        ),
      ).then(
        () => 'ok',
        (err) => String((err as { errno?: string }).errno),
      );
    expect(await insert(0, 0)).toBe('23514');
    expect(await insert(10, 11)).toBe('23514');
    expect(await insert(10, -1)).toBe('23514');
    expect(await insert(10, 10)).toBe('ok');
  });
});
