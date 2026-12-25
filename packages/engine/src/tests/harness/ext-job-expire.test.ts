/**
 * ADR 0091: a job deletes a tenant's stored files by folder and age.
 *
 * `host.files.expire` through the engine's queue, job runner and storage driver,
 * enqueued as a schedule's tick writes it: no user, no `$files`. It reaches every
 * uploader's file directly in the named folder, of the job's own tenant, and
 * nothing else; a failed run deletes no row and no byte; without
 * `files:expire`, holding `files` is not enough.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager, jobQueue } from '../../lib/data/index.js';
import { invalidateActivationCache } from '../../lib/extensions/activation.js';
import { jobQueueName } from '../../lib/extensions/jobs.js';
import { getStorage } from '../../lib/storage/index.js';
import { storeFile } from '../../lib/stored-files.js';
import { DEFAULT_TENANT_ID } from '../../lib/tenancy/index.js';
import {
  asAuditOwner,
  asDefaultTenant,
  asEveryTenant,
  asTenant,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';
import { type WorkerFixtures, workerFixtures } from '../../testing/worker-fixture.js';

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = Date.now();
const C = `jobexpire_${STAMP}`;
const EXT = `jobexpire-ext-${STAMP}`;
const NOCAP = `jobexpire-nocap-${STAMP}`;
const OTHER = crypto.randomUUID();
const SLUG = `jobexpire-${OTHER.slice(0, 8)}`;

const JOBS_JS = `
export default {
  sweep: async (input, host) => {
    let out;
    try {
      out = JSON.stringify(await host.files.expire(input.rule));
    } catch (e) {
      out = 'E' + (e.status ?? '') + ':' + (e.code ?? e.message);
    }
    if (input.fail) throw new Error('after the expire');
    await host.collections.insert(${JSON.stringify(C)}, { label: input.tag + '|' + out });
  },
};`;

d('host.files.expire', () => {
  let db: Database;
  let fx: WorkerFixtures;
  const users: string[] = [];
  const folder: Record<string, string> = {};

  const until = async <T>(probe: () => Promise<T>, ok: (r: T) => boolean): Promise<T> => {
    for (let i = 0; i < 300; i++) {
      const r = await probe();
      if (ok(r)) return r;
      await Bun.sleep(100);
    }
    return probe();
  };
  const makeFolder = async (tenantId: string, name: string, parent: string | null = null) =>
    (
      await asTenant(db, tenantId, (t) =>
        sql<{ id: string }>`INSERT INTO zv_media_folders (name, parent_id, tenant_id)
          VALUES (${name}, ${parent}::uuid, ${tenantId}::uuid) RETURNING id`.execute(t),
      )
    ).rows[0]!.id;
  /** A private file of `user`, stored `days` days ago. */
  const make = async (o: {
    folder: string | null;
    days: number;
    name?: string;
    user?: string;
    tenantId?: string;
  }) => {
    const tenantId = o.tenantId ?? DEFAULT_TENANT_ID;
    const user = o.user ?? users[0]!;
    const r = await asTenant(db, tenantId, (trx) =>
      storeFile(
        trx,
        { tenantId, principalId: user, author: user, apiKeyRow: null, seesAll: false },
        { name: o.name ?? 'a.txt', bytes: new Uint8Array(4).fill(65), folderId: o.folder },
      ),
    );
    if (!('file' in r)) throw new Error(`fixture refused: ${r.body.error}`);
    await asEveryTenant(db, async (t) => {
      await sql`SELECT set_config('zveltio.current_tenant', ${tenantId}, true)`.execute(t);
      await sql`UPDATE zv_media_files SET created_at = now() - make_interval(days => ${o.days}::int)
                 WHERE id = ${r.file.id}`.execute(t);
    });
    return { id: r.file.id, path: r.file.storage_path };
  };
  const left = async (ids: string[]) =>
    (
      await asEveryTenant(db, (t) =>
        t.selectFrom('zv_media_files').select('id').where('id', 'in', ids).execute(),
      )
    ).map((r) => r.id);
  const bytes = async (path: string) => Boolean(await getStorage().get(path));

  const send = (ext: string, input: object) =>
    jobQueue()!.send(
      jobQueueName(ext, 'sweep'),
      {
        tenantId: DEFAULT_TENANT_ID,
        enqueuedBy: `ext:${ext}:schedule`,
        author: null,
        input,
      },
      { retryLimit: 0, expireInSeconds: 60 },
    ) as Promise<string>;
  let n = 0;
  /** What the job recorded after `host.files.expire(rule)`. */
  const sweep = async (rule: object, ext = EXT) => {
    const tag = `t${++n}`;
    await send(ext, { tag, rule });
    const rows = await until(
      async () =>
        (
          await asDefaultTenant(
            db,
            sql<{ label: string }>`SELECT label FROM ${sql.table(`zvd_${C}`)}
              WHERE label LIKE ${`${tag}|%`}`,
          )
        ).rows,
      (r) => r.length > 0,
    );
    return rows[0]?.label.slice(tag.length + 1) ?? '(no result)';
  };

  beforeAll(async () => {
    const got = await getTestApp();
    db = got.db;
    await DDLManager.createCollection(db, {
      name: C,
      fields: [{ name: 'label', type: 'text', required: false, unique: false, indexed: false }],
    } as never);
    await until(
      async () =>
        (
          await asDefaultTenant(
            db,
            sql<{ t: string | null }>`SELECT to_regclass(${`zvd_${C}`}) AS t`,
          )
        ).rows[0]?.t,
      Boolean,
    );
    for (let i = 0; i < 2; i++) {
      users.push((await createMemberSession(got.app, db, { grants: [] })).userId);
    }
    await sql`INSERT INTO zv_tenants (id, slug, name, status)
              VALUES (${OTHER}::uuid, ${SLUG}, ${SLUG}, 'active')`.execute(db);
    folder.scans = await makeFolder(DEFAULT_TENANT_ID, `scans-${STAMP}`);
    folder.old = await makeFolder(DEFAULT_TENANT_ID, 'old', folder.scans);
    folder.other = await makeFolder(OTHER, `scans-${STAMP}`);
    folder.theirs = await makeFolder(OTHER, `theirs-${STAMP}`);

    fx = workerFixtures(db, new Hono());
    for (const [name, permissions] of [
      [EXT, ['data:system', 'files:expire']],
      [NOCAP, ['data:system', 'files']],
    ] as const) {
      await fx.load(
        name,
        `export default { name: '${name}', async register() {} };`,
        {
          permissions: [...permissions],
          jobs: [
            {
              name: 'sweep',
              input: { type: 'object' },
              reads: [C],
              writes: [C],
              retry: { limit: 0 },
            },
          ],
        },
        { files: { 'engine/jobs.js': JOBS_JS } },
      );
    }
    invalidateActivationCache();
    await until(
      async () =>
        Number(
          (
            await sql<{ n: string }>`SELECT count(*) AS n FROM pgboss.queue
              WHERE name LIKE ${'ext.jobexpire-%'}`.execute(db)
          ).rows[0]?.n,
        ),
      (c) => c === 2,
    );
  }, 180_000);

  afterAll(async () => {
    invalidateActivationCache();
    await fx?.stop();
    if (!db) return;
    const files = await asEveryTenant(db, (t) =>
      t
        .selectFrom('zv_media_files')
        .select('storage_path')
        .where('created_by', 'in', users)
        .execute(),
    );
    for (const f of files) {
      await getStorage()
        .delete(f.storage_path)
        .catch(() => undefined);
    }
    await asEveryTenant(db, async (t) => {
      await t.deleteFrom('zv_media_files').where('created_by', 'in', users).execute();
      await sql`DELETE FROM zv_media_folders WHERE id = ANY(${Object.values(folder)}::uuid[])`.execute(
        t,
      );
      await sql`DELETE FROM zv_revisions WHERE collection = ${C}`.execute(t);
    });
    await sql`DELETE FROM pgboss.job WHERE name LIKE ${'ext.jobexpire-%'}`.execute(db);
    await sql`DELETE FROM zv_extension_registry WHERE name IN (${EXT}, ${NOCAP})`.execute(db);
    await asAuditOwner(db, (t) =>
      sql`DELETE FROM zv_audit_log WHERE resource_id LIKE ${'jobexpire-%'}`.execute(t),
    );
    await dropTestCollection(db, C);
    await sql`DELETE FROM zv_tenants WHERE id = ${OTHER}::uuid`.execute(db);
  });

  it("deletes every uploader's old files of the folder, rows and bytes, and nothing else", async () => {
    const scans = folder.scans!;
    const mine = await make({ folder: scans, days: 31 });
    const theirs = await make({ folder: scans, days: 400, user: users[1]! });
    const kept = await Promise.all([
      make({ folder: scans, days: 29 }),
      make({ folder: folder.old!, days: 400 }),
      make({ folder: null, days: 400 }),
      make({ folder: folder.other!, days: 400, tenantId: OTHER }),
    ]);
    const out = JSON.parse(await sweep({ folder: `/scans-${STAMP}/`, olderThanDays: 30 }));
    expect(out.ids.sort()).toEqual([mine.id, theirs.id].sort());
    expect(out.more).toBe(false);
    expect(await left([mine.id, theirs.id])).toEqual([]);
    await until(
      () => bytes(theirs.path),
      (b) => !b,
    );
    expect([await bytes(mine.path), await bytes(theirs.path)]).toEqual([false, false]);
    expect((await left(kept.map((f) => f.id))).length).toBe(4);
    for (const f of kept) expect(await bytes(f.path)).toBe(true);
  }, 60_000);

  it('reaches a subfolder by its path, and one kind of file by its extension', async () => {
    const pdf = await make({ folder: folder.old!, days: 10, name: 'Scan.PDF' });
    const txt = await make({ folder: folder.old!, days: 10, name: 'pdf.txt' });
    const rule = { folder: `scans-${STAMP}/old`, olderThanDays: 5, extension: 'pdf' };
    expect(JSON.parse(await sweep(rule)).ids).toEqual([pdf.id]);
    expect(await left([pdf.id, txt.id])).toEqual([txt.id]);
  }, 60_000);

  it('keeps the rows and the bytes when the run fails afterwards', async () => {
    const f = await make({ folder: folder.scans!, days: 90 });
    const job = await send(EXT, {
      tag: 'fails',
      fail: true,
      rule: { folder: `scans-${STAMP}`, olderThanDays: 60 },
    });
    const state = await until(
      async () =>
        (await sql<{ state: string }>`SELECT state FROM pgboss.job WHERE id = ${job}`.execute(db))
          .rows[0]?.state,
      (s) => s === 'failed',
    );
    expect(state).toBe('failed');
    expect(await left([f.id])).toEqual([f.id]);
    expect(await bytes(f.path)).toBe(true);
  }, 60_000);

  it('refuses a folder the tenant has not, a rule that would empty one, and an extension without the capability', async () => {
    const f = await make({ folder: folder.scans!, days: 90 });
    const good = { folder: `scans-${STAMP}`, olderThanDays: 60 };
    expect(await sweep({ ...good, folder: `theirs-${STAMP}` })).toBe('E404:folder_not_found');
    for (const bad of [
      { ...good, olderThanDays: 0 },
      { olderThanDays: 60 },
      { ...good, extension: '%' },
      { ...good, folders: 'x' },
    ]) {
      expect(await sweep(bad)).toBe('E400:invalid_rule');
    }
    expect(await sweep({ ...good, folder: '/' })).toBe('E404:folder_not_found');
    expect(await sweep(good, NOCAP)).toBe('E403:capability_required');
    expect(await left([f.id])).toEqual([f.id]);
  }, 90_000);
});
