/**
 * Full storage round-trip through the LOCAL driver (no S3): upload → stored on
 * disk → served by the engine's /files route → signed URL → transform → delete.
 * This is the path a self-hosted single-node install uses out of the box, and
 * the coverage the S3-only tests couldn't give without external infra.
 *
 * STORAGE_LOCAL_DIR is pointed at a temp dir before the app touches storage; the
 * driver reads it lazily per call, so the shared harness app picks it up.
 */

import { chmodSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import {
  asDefaultTenant,
  createGodSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const TMP = mkdtempSync(join(tmpdir(), 'zv-local-store-'));
const d = harnessAvailable() ? describe : describe.skip;

d('storage local-driver round-trip (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;
  let fileId = '';
  let storagePath = '';

  beforeAll(async () => {
    process.env.STORAGE_LOCAL_DIR = TMP;
    delete process.env.STORAGE_DRIVER; // default → local (no S3_ENDPOINT in harness)
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
  });

  afterAll(() => {
    rmSync(TMP, { recursive: true, force: true });
  });

  it('POST /api/storage/upload stores the bytes on local disk', async () => {
    const fd = new FormData();
    fd.append(
      'file',
      new File([new TextEncoder().encode('local-bytes-123')], 'note.txt', { type: 'text/plain' }),
    );
    // Public upload → served over /files/* without a signature (the display-asset
    // path the range/serving assertions below exercise).
    fd.append('public', 'true');
    const res = await app.request('/api/storage/upload', {
      method: 'POST',
      headers: { cookie },
      body: fd,
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { file: { id: string; storage_path: string; url?: string } };
    fileId = body.file.id;
    storagePath = body.file.storage_path;
    expect(fileId).toBeTruthy();
    // Public upload lands under the public namespace and gets a bare /files URL.
    expect(storagePath.startsWith('public/')).toBe(true);
    expect(body.file.url).toContain('/files/');
  });

  it('GET /files/<key> serves the stored bytes', async () => {
    const res = await app.request(`/files/${storagePath}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('local-bytes-123');
    expect(res.headers.get('content-type')).toContain('text/plain');
  });

  it('GET /files/<key> 404s an unknown object (public namespace)', async () => {
    const res = await app.request('/files/media/does-not-exist.txt');
    expect(res.status).toBe(404);
  });

  it('GET /files/<key> advertises Accept-Ranges on the full response', async () => {
    const res = await app.request(`/files/${storagePath}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('accept-ranges')).toBe('bytes');
  });

  it('GET /files/<key> serves a byte range as 206 Partial Content', async () => {
    // 'local-bytes-123' → bytes 0-4 = 'local'
    const res = await app.request(`/files/${storagePath}`, { headers: { range: 'bytes=0-4' } });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 0-4/15');
    expect(res.headers.get('content-length')).toBe('5');
    expect(await res.text()).toBe('local');
  });

  it('GET /files/<key> honours an open-ended and a suffix range', async () => {
    const open = await app.request(`/files/${storagePath}`, { headers: { range: 'bytes=6-' } });
    expect(open.status).toBe(206);
    expect(await open.text()).toBe('bytes-123'); // bytes 6..end
    const suffix = await app.request(`/files/${storagePath}`, { headers: { range: 'bytes=-3' } });
    expect(suffix.status).toBe(206);
    expect(await suffix.text()).toBe('123'); // last 3 bytes
  });

  it('GET /files/<key> rejects an unsatisfiable range with 416', async () => {
    const res = await app.request(`/files/${storagePath}`, {
      headers: { range: 'bytes=999-1000' },
    });
    expect(res.status).toBe(416);
    expect(res.headers.get('content-range')).toBe('bytes */15');
  });

  it('GET /files/<key> serves the whole file for a Range it does not take', async () => {
    for (const range of ['bytes=0-1,5-6', 'items=0-1', 'bytes=5-2', 'bytes=-']) {
      const res = await app.request(`/files/${storagePath}`, { headers: { range } });
      expect(`${range} ${res.status}`).toBe(`${range} 200`);
      expect(await res.text()).toBe('local-bytes-123');
    }
  });

  it('GET /files/<key>.meta is never served (internal sidecar)', async () => {
    const res = await app.request(`/files/${storagePath}.meta`);
    expect(res.status).toBe(404);
  });

  it('GET /:id/signed-url yields an HMAC URL that /files accepts', async () => {
    const res = await app.request(`/api/storage/${fileId}/signed-url`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const { url } = (await res.json()) as { url: string };
    expect(url).toContain('sig=');
    // The signed URL must actually serve (strip origin → request path+query).
    const rel = url.replace(/^https?:\/\/[^/]+/, '');
    const served = await app.request(rel);
    expect(served.status).toBe(200);
    // A tampered signature is rejected.
    const bad = await app.request(rel.replace(/sig=([0-9a-f]+)/, 'sig=$1deadbeef'));
    expect(bad.status).toBe(403);
  });

  it('GET /:id/transform resizes as asked and is kept out of shared caches', async () => {
    const pixel = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    const blank = () => new Bun.Image(pixel).resize(40, 20);
    const upload = async (name: string, type: string, bytes: Uint8Array) => {
      const form = new FormData();
      form.append('file', new File([bytes as BlobPart], name, { type }));
      const res = await app.request('/api/storage/upload', {
        method: 'POST',
        headers: { cookie },
        body: form,
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { file: { id: string; width: number; height: number } }).file;
    };
    const png = await upload('t.png', 'image/png', await blank().png().bytes());
    const get = (id: string, q: string) =>
      app.request(`/api/storage/${id}/transform?${q}`, { headers: { cookie } });
    const answers = async (
      id: string,
      q: string,
      width: number,
      height: number,
      format: string,
    ) => {
      const res = await get(id, q);
      expect([q, res.status]).toEqual([q, 200]);
      expect(res.headers.get('cache-control')).toStartWith('private');
      expect(res.headers.get('content-type')).toBe(`image/${format}`);
      const out = await new Bun.Image(await res.arrayBuffer()).metadata();
      expect([q, { ...out }]).toEqual([q, { width, height, format: format as 'png' }]);
    };
    await answers(png.id, 'w=10', 10, 5, 'png');
    await answers(png.id, 'h=40', 80, 40, 'png');
    await answers(png.id, 'w=1', 1, 1, 'png');
    await answers(png.id, 'w=10&h=10', 10, 5, 'png');
    await answers(png.id, 'w=10&h=10&fit=stretch', 10, 10, 'png');
    await answers(png.id, 'format=jpeg&quality=50', 40, 20, 'jpeg');
    await answers(png.id, 'w=20&format=webp', 20, 10, 'webp');
    for (const q of [
      '',
      'w=-5',
      'w=0',
      'w=abc',
      'w=5000',
      'format=gif',
      'fit=cover',
      'w=1&quality=0',
    ]) {
      expect([q, (await get(png.id, q)).status]).toEqual([q, 400]);
    }

    // 7 x 5, lossy: the size was read one pixel too large.
    const webp = await upload(
      't.webp',
      'image/webp',
      Buffer.from(
        'UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoHAAUAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=',
        'base64',
      ),
    );
    expect([webp.width, webp.height]).toEqual([7, 5]);
    await answers(webp.id, 'h=10', 14, 10, 'webp');

    // A phone stores the picture on its side and says so in EXIF (6: turn right).
    const jpeg = await blank().jpeg().bytes();
    const exif = Buffer.from(
      'ffe1002245786966000049492a00080000000100120103000100000006000000000000000000',
      'hex',
    ).subarray(0, 36);
    const photo = await upload(
      't.jpg',
      'image/jpeg',
      Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]),
    );
    await answers(photo.id, 'w=10', 10, 20, 'jpeg');

    // 20 000 pixels a side, by its header: a few bytes asking for 1.6 GB.
    const header = Buffer.from('4948445200004e2000004e200800000000', 'hex');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(Bun.hash.crc32(header));
    const huge = await upload(
      'h.png',
      'image/png',
      Buffer.concat([
        Buffer.from('89504e470d0a1a0a0000000d', 'hex'),
        header,
        crc,
        pixel.subarray(33),
      ]),
    );
    expect((await get(huge.id, 'w=10')).status).toBe(413);

    const svg = await upload(
      't.svg',
      'image/svg+xml',
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>'),
    );
    expect((await get(svg.id, 'w=3')).status).toBe(415);

    for (const f of [png, webp, photo, huge, svg])
      await app.request(`/api/storage/${f.id}`, { method: 'DELETE', headers: { cookie } });
  });

  it('DELETE /:id reports 500 and KEEPS the row when the bytes cannot be removed', async () => {
    // A read-only parent directory makes unlink fail with EACCES. `force: true`
    // only ignores ENOENT, so this is a real failure — and the route used to
    // swallow it, answer 200 and drop the row while the bytes stayed on disk,
    // still served by the signed URL issued at upload.
    const onDisk = join(TMP, storagePath);
    chmodSync(dirname(onDisk), 0o555);
    try {
      const res = await app.request(`/api/storage/${fileId}`, {
        method: 'DELETE',
        headers: { cookie },
      });
      expect(res.status).toBe(500);
      expect(existsSync(onDisk)).toBe(true);
      const row = await asDefaultTenant(db, (t) =>
        t.selectFrom('zv_media_files').select('id').where('id', '=', fileId).executeTakeFirst(),
      );
      expect(row).toBeTruthy();
    } finally {
      chmodSync(dirname(onDisk), 0o755);
    }
  });

  it('DELETE /:id removes the record and the on-disk object', async () => {
    const onDisk = join(TMP, storagePath);
    expect(existsSync(onDisk)).toBe(true);
    const res = await app.request(`/api/storage/${fileId}`, {
      method: 'DELETE',
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    expect(existsSync(onDisk)).toBe(false);
    const gone = await app.request(`/files/${storagePath}`);
    expect(gone.status).toBe(404);
  });
});

d('storage local-driver — private files require a signature (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;
  let privatePath = '';
  let signedRel = '';

  beforeAll(async () => {
    process.env.STORAGE_LOCAL_DIR = TMP;
    delete process.env.STORAGE_DRIVER;
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    const fd = new FormData();
    fd.append(
      'file',
      new File([new TextEncoder().encode('secret-hr-doc')], 'contract.txt', { type: 'text/plain' }),
    );
    // No `public` flag → private by default.
    const res = await app.request('/api/storage/upload', {
      method: 'POST',
      headers: { cookie },
      body: fd,
    });
    const { file } = (await res.json()) as {
      file: { id: string; storage_path: string; url: string | null };
    };
    privatePath = file.storage_path;
    // A link that expires is not a value to store: the row holds none.
    expect(file.url).toBeNull();
    const link = await app.request(`/api/storage/${file.id}/signed-url`, { headers: { cookie } });
    signedRel = ((await link.json()) as { url: string }).url.replace(/^https?:\/\/[^/]+/, '');
  });

  it('private upload is not under the public namespace and is reached by a signed URL', () => {
    expect(privatePath.startsWith('public/')).toBe(false);
    expect(privatePath.startsWith('media/')).toBe(false);
    expect(signedRel).toContain('sig=');
    expect(signedRel).toContain('exp=');
  });

  it('serving a private key WITHOUT a signature is 403 (P0: no bare-path access)', async () => {
    const res = await app.request(`/files/${privatePath}`);
    expect(res.status).toBe(403);
  });

  it('stripping ?exp&sig from the signed link is 403 (expiry cannot be bypassed)', async () => {
    const bare = signedRel.split('?')[0];
    const res = await app.request(bare);
    expect(res.status).toBe(403);
  });

  it('the signed link itself serves the bytes (200)', async () => {
    const res = await app.request(signedRel);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('secret-hr-doc');
  });
});
