/**
 * `/api/storage/uploads` (ADR 0083): a file sent in parts over tus, through the
 * in-process app and the local store. What a cut connection, a second client, a
 * full quota, an expiry or a purged tenant leaves behind. The S3 store runs the
 * same journey in `storage-s3.test.ts`; who sees the row in the database is
 * `uploads-rls.test.ts`.
 */

import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { PART_BYTES, sweepExpiredUploads } from '../../lib/resumable-uploads.js';
import { generateApiKey, hashApiKey } from '../../lib/security/index.js';
import { getStorage } from '../../lib/storage/index.js';
import { _setTuningForTests } from '../../lib/tuning.js';
import {
  asEveryTenant,
  asTenant,
  createGodSession,
  createMemberSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = `${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 1e3)}`;
const unit = (k: string) => ({ id: crypto.randomUUID(), slug: `rup-${k}-${SFX}` });
const HQ = unit('hq');
const A = unit('a');
const S = unit('s');
const ROOT = '00000000-0000-0000-0000-000000000001';
const PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  ),
  (c) => c.charCodeAt(0),
);

const meta = (m: Record<string, string>) =>
  Object.entries(m)
    .map(([k, v]) => `${k} ${Buffer.from(v).toString('base64')}`)
    .join(',');

/** `n` bytes that are not all alike, so a misplaced part shows; `head` first. */
function bytesOf(n: number, head = new Uint8Array()): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 31 + (i >> 16)) & 0xff;
  out.set(head.subarray(0, n));
  return out;
}

d('resumable uploads (in-process, local store)', () => {
  let app: Hono;
  let db: Database;
  let dir = '';
  const before = process.env.STORAGE_LOCAL_DIR;
  const users: string[] = [];
  let me: { cookie: string; userId: string };
  let other: { cookie: string; userId: string };
  let admin = '';
  const keys = { create: generateApiKey(), read: generateApiKey() };

  type Who = Record<string, string>;
  const as = (cookie: string, tenant?: string): Who => ({
    cookie,
    ...(tenant ? { 'x-tenant-slug': tenant } : {}),
  });
  const call = (method: string, path: string, who: Who, headers: Who = {}, body?: BodyInit) =>
    app.request(`/api/storage/uploads${path}`, {
      method,
      headers: { 'Tus-Resumable': '1.0.0', ...who, ...headers },
      body,
    });
  const create = (who: Who, size: number, m: Record<string, string>) =>
    call('POST', '', who, { 'Upload-Length': String(size), 'Upload-Metadata': meta(m) });
  const open = async (
    who: Who,
    size: number,
    m: Record<string, string> = { filename: 'x.bin' },
  ) => {
    const res = await create(who, size, m);
    expect(res.status).toBe(201);
    return res.headers.get('location')!.split('/').pop()!;
  };
  const patch = (who: Who, id: string, at: number, body: Uint8Array | ReadableStream) =>
    call(
      'PATCH',
      `/${id}`,
      who,
      {
        'Upload-Offset': String(at),
        'Content-Type': 'application/offset+octet-stream',
        ...(body instanceof Uint8Array ? { 'Content-Length': String(body.length) } : {}),
      },
      body as BodyInit,
    );
  const offset = async (who: Who, id: string) => {
    const res = await call('HEAD', `/${id}`, who);
    return res.status === 200 ? Number(res.headers.get('upload-offset')) : res.status;
  };
  const session = (id: string) =>
    asEveryTenant(db, (trx) =>
      trx.selectFrom('zv_uploads').selectAll().where('id', '=', id).executeTakeFirst(),
    );
  const fileRow = (id: string) =>
    asEveryTenant(db, (trx) =>
      trx.selectFrom('zv_media_files').selectAll().where('id', '=', id).executeTakeFirst(),
    );
  const onDisk = async () =>
    (await readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).length;
  const used = async (cookie: string) =>
    (
      (await (await app.request('/api/storage/quota', { headers: { cookie } })).json()) as {
        used_bytes: number;
      }
    ).used_bytes;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'zv-uploads-'));
    process.env.STORAGE_LOCAL_DIR = dir;
    ({ app, db } = await getTestApp());
    admin = await createGodSession(app, db);
    me = await createMemberSession(app, db);
    other = await createMemberSession(app, db);
    users.push(me.userId, other.userId);
    for (const [t, parent] of [
      [HQ, null],
      [S, null],
      [A, HQ.id],
    ] as const) {
      await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
                VALUES (${t.id}::uuid, ${t.slug}, ${t.slug}, 'active', ${parent}::uuid)`.execute(
        db,
      );
    }
    await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope, write_scope)
              VALUES (${HQ.id}::uuid, ${me.userId}, 'member', 'subtree', 'subtree')`.execute(db);
    for (const [name, scope] of [
      ['create', 'create'],
      ['read', 'read'],
    ] as const) {
      await sql`INSERT INTO zv_api_keys
                  (name, key_hash, key_prefix, scopes, is_active, tenant_id, created_by)
                VALUES (${`rup-${name}-${SFX}`}, ${await hashApiKey(keys[name])},
                        ${keys[name].slice(0, 12)},
                        ${JSON.stringify([{ collection: '$storage', actions: [scope] }])}::jsonb,
                        true, ${ROOT}::uuid, ${me.userId})`.execute(db);
    }
  }, 120_000);

  afterAll(async () => {
    _setTuningForTests({});
    if (before === undefined) delete process.env.STORAGE_LOCAL_DIR;
    else process.env.STORAGE_LOCAL_DIR = before;
    await rm(dir, { recursive: true, force: true });
    if (!db) return;
    await asEveryTenant(db, async (trx) => {
      await trx.deleteFrom('zv_uploads').where('created_by', 'in', users).execute();
      await trx.deleteFrom('zv_media_files').where('created_by', 'in', users).execute();
    });
    await sql`DELETE FROM zv_api_keys WHERE created_by = ANY(${users})`.execute(db);
    await sql`DELETE FROM zv_storage_quotas WHERE user_id = ANY(${users})`.execute(db);
    const ids = [A.id, S.id, HQ.id];
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ANY(${ids}::uuid[])`.execute(db);
    for (const id of ids) await sql`DELETE FROM zv_tenants WHERE id = ${id}::uuid`.execute(db);
  });

  it('is a file, byte for byte, once its parts are in, under the upload’s own id', async () => {
    const bytes = bytesOf(PART_BYTES * 2 + 1234, PNG);
    const res = await create(as(me.cookie), bytes.length, {
      filename: 'poză.png',
      filetype: 'image/png',
    });
    expect(res.status).toBe(201);
    expect(Date.parse(res.headers.get('upload-expires')!)).toBeGreaterThan(Date.now() + 23 * 36e5);
    const id = res.headers.get('location')!.split('/').pop()!;

    const first = await patch(as(me.cookie), id, 0, bytes.subarray(0, PART_BYTES));
    expect(first.status).toBe(204);
    expect(first.headers.get('upload-offset')).toBe(String(PART_BYTES));
    // Not a file yet: nobody lists or reads it.
    expect((await app.request(`/api/storage/${id}`, { headers: as(me.cookie) })).status).toBe(404);
    const head = await call('HEAD', `/${id}`, as(me.cookie));
    expect(head.headers.get('upload-offset')).toBe(String(PART_BYTES));
    expect(head.headers.get('upload-length')).toBe(String(bytes.length));
    expect(head.headers.get('cache-control')).toBe('no-store');
    expect(head.headers.get('upload-metadata')).toBe(
      meta({ filename: 'poză.png', filetype: 'image/png' }),
    );

    const last = await patch(as(me.cookie), id, PART_BYTES, bytes.subarray(PART_BYTES));
    expect(last.status).toBe(204);
    expect(last.headers.get('upload-offset')).toBe(String(bytes.length));

    const got = await app.request(`/api/storage/${id}`, { headers: as(me.cookie) });
    expect(got.status).toBe(200);
    const row = (await fileRow(id))!;
    expect(row).toMatchObject({
      url: null,
      original_name: 'poză.png',
      mimetype: 'image/png',
      width: 1,
      height: 1,
      created_by: me.userId,
      visibility: 'personal',
    });
    expect(Number(row.size)).toBe(bytes.length);
    const stored = (await getStorage().get(row.storage_path))!;
    expect(stored.contentType).toBe('image/png');
    expect(Buffer.compare(stored.bytes, bytes)).toBe(0);
    // Its answer may have been lost: the client learns it is done.
    expect(await session(id)).toBeUndefined();
    expect(await offset(as(me.cookie), id)).toBe(bytes.length);
    expect((await patch(as(me.cookie), id, 0, bytes.subarray(0, PART_BYTES))).status).toBe(409);
  });

  it('keeps the whole parts of a request that was cut, and goes on from them', async () => {
    const bytes = bytesOf(PART_BYTES + 5000);
    const id = await open(as(me.cookie), bytes.length);
    let sent = 0;
    const cut = new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (sent >= PART_BYTES + 1000) return ctl.error(new Error('link dropped'));
        const next = bytes.subarray(sent, Math.min(sent + 1_000_000, PART_BYTES + 1000));
        sent += next.length;
        ctl.enqueue(next);
      },
    });
    expect((await patch(as(me.cookie), id, 0, cut)).status).toBe(400);
    expect(await offset(as(me.cookie), id)).toBe(PART_BYTES);
    // Not kept waiting for the lease of the request that died.
    expect((await patch(as(me.cookie), id, PART_BYTES, bytes.subarray(PART_BYTES))).status).toBe(
      204,
    );
    const stored = await getStorage().get((await fileRow(id))!.storage_path);
    expect(Buffer.compare(stored!.bytes, bytes)).toBe(0);
  });

  it('refuses a wrong offset, too many bytes and a part too small, and stays where it was', async () => {
    const size = PART_BYTES + 10;
    const id = await open(as(me.cookie), size);
    const wrong = await patch(as(me.cookie), id, 5, bytesOf(PART_BYTES));
    expect(wrong.status).toBe(409);
    expect(wrong.headers.get('upload-offset')).toBe('0');
    expect((await patch(as(me.cookie), id, 0, bytesOf(100))).status).toBe(400);
    expect((await patch(as(me.cookie), id, 0, bytesOf(size + 1))).status).toBe(413);
    const over = new Blob([bytesOf(size + 1)]).stream();
    expect((await patch(as(me.cookie), id, 0, over)).status).toBe(413);
    expect(await fileRow(id)).toBeUndefined();
    expect(await offset(as(me.cookie), id)).toBe(PART_BYTES);
    const plain = await call('PATCH', `/${id}`, as(me.cookie), {
      'Upload-Offset': '0',
      'Content-Type': 'application/octet-stream',
    });
    expect(plain.status).toBe(415);
    expect((await call('DELETE', `/${id}`, as(me.cookie))).status).toBe(204);
  });

  it('lets one request write at a time: a second is 423', async () => {
    const bytes = bytesOf(PART_BYTES);
    const id = await open(as(me.cookie), bytes.length);
    let go = () => {};
    const held = new Promise<void>((r) => {
      go = r;
    });
    let reading = () => {};
    const started = new Promise<void>((r) => {
      reading = r;
    });
    const slow = new ReadableStream<Uint8Array>(
      {
        async pull(ctl) {
          reading();
          await held;
          ctl.enqueue(bytes);
          ctl.close();
        },
      },
      { highWaterMark: 0 },
    );
    const first = patch(as(me.cookie), id, 0, slow);
    await started;
    expect((await patch(as(me.cookie), id, 0, bytes)).status).toBe(423);
    expect((await call('DELETE', `/${id}`, as(me.cookie))).status).toBe(423);
    go();
    expect((await first).status).toBe(204);
    expect(await fileRow(id)).toBeDefined();
  });

  it('does not exist for anyone but who started it', async () => {
    const id = await open(as(me.cookie), 10);
    for (const who of [as(other.cookie), as(admin), { 'X-API-Key': keys.create }]) {
      expect((await call('HEAD', `/${id}`, who)).status).toBe(404);
      expect((await patch(who, id, 0, bytesOf(10))).status).toBe(404);
      expect((await call('DELETE', `/${id}`, who)).status).toBe(404);
    }
    expect((await call('HEAD', `/${id}`, {})).status).toBe(401);
    expect((await call('DELETE', `/${id}`, as(me.cookie))).status).toBe(204);
    expect(await session(id)).toBeUndefined();
  });

  it('takes a key with `create` on $storage through every step, and no other key', async () => {
    const key = { 'X-API-Key': keys.create };
    expect((await create({ 'X-API-Key': keys.read }, 10, { filename: 'k' })).status).toBe(403);
    const id = await open(key, 10);
    // The issuer did not start it; the key did.
    expect(await offset(as(me.cookie), id)).toBe(404);
    expect((await patch(key, id, 0, bytesOf(10))).status).toBe(204);
    expect(await fileRow(id)).toMatchObject({ created_by: me.userId });
    expect((await fileRow(id))!.created_by_api_key).toBeTruthy();
    const dropped = await open(key, 10);
    expect((await call('DELETE', `/${dropped}`, key)).status).toBe(204);
  });

  it('refuses at creation: size, name, folder, unit, owner, protocol', async () => {
    const who = as(me.cookie);
    _setTuningForTests({ max_upload_size_mb: 1 });
    const large = await create(who, 1024 * 1024 + 1, { filename: 'x' });
    expect(large.status).toBe(413);
    expect(large.headers.get('tus-max-size')).toBe(String(1024 * 1024));
    _setTuningForTests({});
    expect((await create(who, 0, { filename: 'x' })).status).toBe(400);
    expect((await create(who, 10, {})).status).toBe(400);
    expect((await create(who, PART_BYTES + 1, { filename: 'logo.svg' })).status).toBe(413);
    const folder = { filename: 'x', folder_id: crypto.randomUUID() };
    expect((await create(who, 10, folder)).status).toBe(404);
    expect((await create(who, 10, { filename: 'x', owner: other.userId })).status).toBe(403);
    const sibling = await create(as(me.cookie, HQ.slug), 10, { filename: 'x', tenant_id: S.id });
    expect(sibling.status).toBe(403);
    const both = { filename: 'x', tenant_id: A.id, owner: other.userId };
    expect((await create(as(me.cookie, HQ.slug), 10, both)).status).toBe(400);
    const old = await app.request('/api/storage/uploads', {
      method: 'POST',
      headers: { ...who, 'Upload-Length': '10', 'Upload-Metadata': meta({ filename: 'x' }) },
    });
    expect(old.status).toBe(412);
    expect(old.headers.get('tus-version')).toBe('1.0.0');
  });

  it('holds its size of the quota from the start: two opened at once cannot both take the last of it', async () => {
    const quota = (await used(other.cookie)) + 1500;
    await sql`INSERT INTO zv_storage_quotas (user_id, quota_bytes) VALUES (${other.userId}, ${quota})`.execute(
      db,
    );
    const both = await Promise.all(
      [1, 2].map(() => create(as(other.cookie), 1000, { filename: 'q' })),
    );
    expect(both.map((r) => r.status).sort()).toEqual([201, 413]);
    const id = both
      .find((r) => r.status === 201)!
      .headers.get('location')!
      .split('/')
      .pop()!;
    const at = await used(other.cookie);
    // Finished, it counts once, as before.
    expect((await patch(as(other.cookie), id, 0, bytesOf(1000))).status).toBe(204);
    expect(await used(other.cookie)).toBe(at);
  });

  it('stores into another unit of the write set, and not once the membership is narrowed', async () => {
    const hq = as(me.cookie, HQ.slug);
    const id = await open(hq, 10, { filename: 'a.bin', tenant_id: A.id });
    expect((await session(id))!.tenant_id).toBe(A.id);
    expect(await offset(hq, id)).toBe(0);
    expect((await patch(hq, id, 0, bytesOf(10))).status).toBe(204);
    expect(await fileRow(id)).toMatchObject({ tenant_id: A.id, created_by: me.userId });
    expect(await offset(hq, id)).toBe(10);

    const late = await open(hq, 10, { filename: 'b.bin', tenant_id: A.id });
    await sql`UPDATE zv_tenant_users SET write_scope = 'self'
               WHERE tenant_id = ${HQ.id}::uuid AND user_id = ${me.userId}`.execute(db);
    expect((await patch(hq, late, 0, bytesOf(10))).status).toBe(403);
    expect(await fileRow(late)).toBeUndefined();
  });

  it('is reached from no other tenant: open or finished, by its uploader or an administrator', async () => {
    const hq = as(me.cookie, HQ.slug);
    const openId = await open(hq, 10);
    const done = await open(hq, 10);
    expect((await patch(hq, done, 0, bytesOf(10))).status).toBe(204);
    expect((await session(openId))!.tenant_id).toBe(HQ.id);
    expect((await fileRow(done))!.tenant_id).toBe(HQ.id);
    // The uploader standing in the root tenant, and an administrator in S.
    for (const who of [as(me.cookie), as(admin, S.slug)]) {
      for (const id of [openId, done]) {
        expect((await call('HEAD', `/${id}`, who)).status).toBe(404);
        expect((await patch(who, id, 0, bytesOf(10))).status).toBe(404);
        expect((await call('DELETE', `/${id}`, who)).status).toBe(404);
      }
    }
    expect(Number((await session(openId))!.received)).toBe(0);
    // Nor does one land under another tenant's folder.
    const made = await app.request('/api/storage/folders', {
      method: 'POST',
      headers: { ...hq, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: `rup-${SFX}` }),
    });
    const { folder } = (await made.json()) as { folder: { id: string } };
    const foreign = { filename: 'x', folder_id: folder.id };
    expect((await create(as(me.cookie), 10, foreign)).status).toBe(404);
    expect((await create(hq, 10, foreign)).status).toBe(201);
  });

  it('cleans an SVG, and stores what is left of it', async () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><g/></svg>',
    );
    const id = await open(as(me.cookie), svg.length, { filename: 'logo.svg', public: 'true' });
    const res = await patch(as(me.cookie), id, 0, svg);
    expect(res.status).toBe(204);
    expect(res.headers.get('upload-offset')).toBe(String(svg.length));
    const row = (await fileRow(id))!;
    const text = Buffer.from((await getStorage().get(row.storage_path))!.bytes).toString();
    expect(text).toBe('<svg xmlns="http://www.w3.org/2000/svg"><g/></svg>');
    expect(Number(row.size)).toBe(text.length);
    expect(row).toMatchObject({ visibility: 'tenant', mimetype: 'image/svg+xml' });
    expect(row.storage_path).toStartWith('public/uploads/');
    expect(row.url).toEndWith(row.storage_path);
  });

  it('finishes on the next HEAD what stopped between the store and the database', async () => {
    const id = await open(as(me.cookie), 10);
    const store = getStorage();
    const real = store.completeParts.bind(store);
    // The object is made, and the engine dies before the row.
    const crash = spyOn(store, 'completeParts').mockImplementation(async (...a) => {
      await real(...a);
      throw new Error('crash');
    });
    try {
      expect((await patch(as(me.cookie), id, 0, bytesOf(10))).status).toBe(502);
    } finally {
      crash.mockRestore();
    }
    expect(await fileRow(id)).toBeUndefined();
    expect(await offset(as(me.cookie), id)).toBe(10);
    expect(await fileRow(id)).toBeDefined();
    expect(await session(id)).toBeUndefined();
  });

  it('is stored as the user an instance administrator names, on their quota', async () => {
    const before = await used(other.cookie);
    const id = await open(as(admin), 10, { filename: 'theirs.bin', owner: other.userId });
    expect(await used(other.cookie)).toBe(before + 10);
    // Theirs once it is a file; until then whoever sends it holds it.
    expect(await offset(as(other.cookie), id)).toBe(404);
    expect((await patch(as(admin), id, 0, bytesOf(10))).status).toBe(204);
    expect(await fileRow(id)).toMatchObject({ created_by: other.userId, visibility: 'personal' });
    expect(await used(other.cookie)).toBe(before + 10);
    const audit = await asEveryTenant(db, (trx) =>
      sql`SELECT 1 FROM zv_audit_log WHERE event_type = 'storage.file_stored_for_user'
            AND resource_id = ${id}`.execute(trx),
    );
    expect(audit.rows).toHaveLength(1);
  });

  it('takes a part again after the store refused it, and leaves no object of the first try', async () => {
    const id = await open(as(me.cookie), 10);
    const down = spyOn(getStorage(), 'putPart').mockRejectedValueOnce(new Error('store down'));
    try {
      expect((await patch(as(me.cookie), id, 0, bytesOf(10))).status).toBe(502);
    } finally {
      down.mockRestore();
    }
    expect(await offset(as(me.cookie), id)).toBe(0);
    expect((await session(id))!.leased_until).toBeNull();
    const first = (await session(id))!.storage_path!;
    const parts = () => Bun.file(join(dir, `${first}.parts`)).exists();
    expect(await parts()).toBe(true);
    expect((await patch(as(me.cookie), id, 0, bytesOf(10))).status).toBe(204);
    expect((await fileRow(id))!.storage_path).not.toBe(first);
    expect(await parts()).toBe(false);
  });

  it('records nothing for a step that lost its lease while the store took the part', async () => {
    const id = await open(as(me.cookie), 10);
    const store = getStorage();
    const steal = () =>
      asTenant(db, ROOT, (trx) =>
        sql`UPDATE zv_uploads SET leased_until = now() + interval '5 seconds'
             WHERE id = ${id}::uuid`.execute(trx),
      );
    const free = () =>
      asTenant(db, ROOT, (trx) =>
        sql`UPDATE zv_uploads SET leased_until = NULL WHERE id = ${id}::uuid`.execute(trx),
      );
    // Lost as the object was opened: what was opened goes.
    const begin = store.beginParts.bind(store);
    const gone = spyOn(store, 'abortParts');
    const opening = spyOn(store, 'beginParts').mockImplementationOnce(async (...a) => {
      const opened = await begin(...a);
      await steal();
      return opened;
    });
    const put = store.putPart.bind(store);
    try {
      expect((await patch(as(me.cookie), id, 0, bytesOf(10))).status).toBe(423);
      expect(gone).toHaveBeenCalledTimes(1);
      expect((await session(id))!.storage_path).toBeNull();
      await free();
      // Lost as the bytes were stored: the offset stays.
      const storing = spyOn(store, 'putPart').mockImplementationOnce(async (...a) => {
        const tag = await put(...a);
        await steal();
        return tag;
      });
      try {
        expect((await patch(as(me.cookie), id, 0, bytesOf(10))).status).toBe(423);
      } finally {
        storing.mockRestore();
      }
    } finally {
      opening.mockRestore();
      gone.mockRestore();
    }
    expect(Number((await session(id))!.received)).toBe(0);
    expect(await fileRow(id)).toBeUndefined();
    await free();
    expect((await patch(as(me.cookie), id, 0, bytesOf(10))).status).toBe(204);
  });

  it('keeps an upload given up while the store refuses, to be given up again', async () => {
    const id = await open(as(me.cookie), PART_BYTES + 1);
    expect((await patch(as(me.cookie), id, 0, bytesOf(PART_BYTES))).status).toBe(204);
    const down = spyOn(getStorage(), 'abortParts').mockRejectedValueOnce(new Error('store down'));
    try {
      expect((await call('DELETE', `/${id}`, as(me.cookie))).status).toBe(502);
    } finally {
      down.mockRestore();
    }
    expect(await offset(as(me.cookie), id)).toBe(PART_BYTES);
    expect((await call('DELETE', `/${id}`, as(me.cookie))).status).toBe(204);
    expect(await session(id)).toBeUndefined();
  });

  it('sweeps an expired upload: the parts first, and the row only if the store let them go', async () => {
    const id = await open(as(me.cookie), PART_BYTES + 1);
    expect((await patch(as(me.cookie), id, 0, bytesOf(PART_BYTES))).status).toBe(204);
    const files = await onDisk();
    await sweepExpiredUploads(db);
    expect(await session(id)).toBeDefined();
    const expire = () =>
      asTenant(db, ROOT, (trx) =>
        sql`UPDATE zv_uploads SET expires_at = now() - interval '1 minute', leased_until = NULL
             WHERE id = ${id}::uuid`.execute(trx),
      );
    await expire();
    expect(await offset(as(me.cookie), id)).toBe(404);
    const refuses = spyOn(getStorage(), 'abortParts').mockRejectedValue(new Error('store down'));
    try {
      await sweepExpiredUploads(db);
    } finally {
      refuses.mockRestore();
    }
    expect(await session(id)).toBeDefined();
    await expire();
    await sweepExpiredUploads(db);
    expect(await session(id)).toBeUndefined();
    expect(await onDisk()).toBe(files - 1);
  });

  it('holds a single request to its own limit, whatever a resumable upload may be', async () => {
    _setTuningForTests({ max_upload_size_mb: 100, max_request_upload_size_mb: 1 });
    try {
      const fd = new FormData();
      fd.set('file', new File([bytesOf(1024 * 1024 + 1)], 'big.bin'));
      const res = await app.request('/api/storage/upload', {
        method: 'POST',
        headers: as(me.cookie),
        body: fd,
      });
      expect(res.status).toBe(413);
      const id = await open(as(me.cookie), 60 * 1024 * 1024);
      expect((await call('DELETE', `/${id}`, as(me.cookie))).status).toBe(204);
    } finally {
      _setTuningForTests({});
    }
  });
});
