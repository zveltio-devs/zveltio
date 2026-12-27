/**
 * Phase C — storage S3 object path: the real upload → object-in-bucket →
 * record → delete round-trip through aws4fetch. Exercises the routes/storage.ts
 * S3 branch that the DB-only tests can't reach. Gated on S3_ENDPOINT (a SeaweedFS
 * service in CI; a local SeaweedFS binary in dev) — skips cleanly without it.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { PART_BYTES } from '../../lib/resumable-uploads.js';
import { S3Driver } from '../../lib/storage/index.js';
import {
  asEveryTenant,
  createGodSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const hasS3 = Boolean(process.env.S3_ENDPOINT);
const d = harnessAvailable() && hasS3 ? describe : describe.skip;

// A 1x1 transparent PNG.
const PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  ),
  (c) => c.charCodeAt(0),
);

d('storage S3 upload round-trip (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;
  let fileId = '';

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
  });

  afterAll(async () => {
    if (db && fileId)
      await asEveryTenant(db, sql`DELETE FROM zv_media_files WHERE id = ${fileId}`).catch(() => {});
  });

  it('uploads a file to S3 (POST /upload)', async () => {
    const fd = new FormData();
    fd.set('file', new File([PNG], 'pixel.png', { type: 'image/png' }));
    fd.set('title', 'Harness Pixel');
    const res = await app.request('/api/storage/upload', {
      method: 'POST',
      headers: { cookie },
      body: fd,
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { file: { id: string; url?: string } };
    fileId = body.file.id;
    expect(fileId).toBeTruthy();
  });

  it('reads the uploaded file record (GET /:id)', async () => {
    const res = await app.request(`/api/storage/${fileId}`, { headers: { cookie } });
    expect(res.status).toBe(200);
  });

  it('lists the file (GET /)', async () => {
    const res = await app.request('/api/storage', { headers: { cookie } });
    expect(res.status).toBe(200);
    const files = ((await res.json()) as { files: Array<{ id: string }> }).files;
    expect(files.some((f) => f.id === fileId)).toBe(true);
  });

  it('deletes the file + its S3 object (DELETE /:id)', async () => {
    const res = await app.request(`/api/storage/${fileId}`, {
      method: 'DELETE',
      headers: { cookie },
    });
    expect([200, 204]).toContain(res.status);
    fileId = '';
  });

  // ADR 0033: a type off the inline allowlist is stored, and the object itself
  // says "download", so whoever reads it from the store gets one. The store here
  // is on this machine, so the engine's own link is served by the engine.
  it('stores an .html file whose object is served only as a download', async () => {
    const fd = new FormData();
    fd.set('file', new File(['<script>parent.x=1</script>'], 'page.html', { type: 'text/html' }));
    const res = await app.request('/api/storage/upload', {
      method: 'POST',
      headers: { cookie },
      body: fd,
    });
    expect(res.status).toBe(201);
    const { file } = (await res.json()) as { file: { id: string; storage_path: string } };
    try {
      const signedRes = await app.request(`/api/storage/${file.id}/signed-url`, {
        headers: { cookie },
      });
      const { url } = (await signedRes.json()) as { url: string };
      expect(new URL(url).pathname).toBe(`/files/${file.storage_path}`);
      const { pathname, search } = new URL(url);
      expect((await app.request(pathname)).status).toBe(403);
      for (const got of [
        await app.request(pathname + search),
        await new S3Driver().open(file.storage_path),
      ]) {
        expect(got.status).toBe(200);
        expect(got.headers.get('content-type')).toBe('application/octet-stream');
        expect(got.headers.get('content-disposition')).toBe(
          `attachment; filename="page.html"; filename*=UTF-8''page.html`,
        );
      }
    } finally {
      await app.request(`/api/storage/${file.id}`, { method: 'DELETE', headers: { cookie } });
    }
  });

  // ADR 0083: the store's own multipart upload, through `/api/storage/uploads`.
  it('assembles a resumable upload from its parts, and leaves nothing of one given up', async () => {
    const bytes = new Uint8Array(PART_BYTES + 777).map((_, i) => (i * 7 + (i >> 15)) & 0xff);
    const tus = { cookie, 'Tus-Resumable': '1.0.0' };
    const open = async () => {
      const res = await app.request('/api/storage/uploads', {
        method: 'POST',
        headers: {
          ...tus,
          'Upload-Length': String(bytes.length),
          'Upload-Metadata': `filename ${btoa('film.html')}`,
        },
      });
      expect(res.status).toBe(201);
      return res.headers.get('location')!;
    };
    const patch = async (path: string, at: number, end: number) => {
      const res = await app.request(path, {
        method: 'PATCH',
        headers: {
          ...tus,
          'Upload-Offset': String(at),
          'Content-Type': 'application/offset+octet-stream',
        },
        body: bytes.slice(at, end),
      });
      expect(res.status).toBe(204);
    };
    const path = await open();
    await patch(path, 0, PART_BYTES);
    await patch(path, PART_BYTES, bytes.length);
    fileId = path.split('/').pop()!;
    const { file } = (await (
      await app.request(`/api/storage/${fileId}`, { headers: { cookie } })
    ).json()) as { file: { storage_path: string } };
    const got = await new S3Driver().open(file.storage_path);
    // The object itself is no document, however it is reached. SeaweedFS drops
    // the Content-Disposition of a multipart upload, so that one is asked of
    // the link the engine signs.
    expect(got.headers.get('content-type')).toBe('application/octet-stream');
    const link = await app.request(`/api/storage/${fileId}/signed-url`, { headers: { cookie } });
    const { pathname, search } = new URL(((await link.json()) as { url: string }).url);
    const signed = await app.request(pathname + search);
    expect(signed.headers.get('content-disposition')).toStartWith('attachment');
    await signed.body?.cancel();
    const part = await app.request(pathname + search, {
      headers: { range: `bytes=${PART_BYTES}-${PART_BYTES + 9}` },
    });
    expect(part.status).toBe(206);
    expect(Buffer.compare(await part.bytes(), bytes.slice(PART_BYTES, PART_BYTES + 10))).toBe(0);
    expect(Buffer.compare(new Uint8Array(await got.arrayBuffer()), bytes)).toBe(0);
    await app.request(`/api/storage/${fileId}`, { method: 'DELETE', headers: { cookie } });

    const dropped = await open();
    await patch(dropped, 0, PART_BYTES);
    const row = await asEveryTenant(db, (trx) =>
      trx
        .selectFrom('zv_uploads')
        .select(['storage_path', 'store_upload_id', 'parts'])
        .where('id', '=', dropped.split('/').pop()!)
        .executeTakeFirstOrThrow(),
    );
    const gone = await app.request(dropped, { method: 'DELETE', headers: tus });
    expect(gone.status).toBe(204);
    const s3 = new S3Driver();
    expect(await s3.get(row.storage_path!)).toBeNull();
    // Its parts are gone with it: there is nothing left to complete.
    await expect(
      s3.completeParts(row.storage_path!, row.store_upload_id, row.parts as string[], PART_BYTES),
    ).rejects.toThrow();
    // Repeating an abort or a completion is harmless (decision 9).
    await s3.abortParts(row.storage_path!, row.store_upload_id);
    const key = `uploads/repeat-${crypto.randomUUID()}`;
    const up = await s3.beginParts(key);
    const tag = await s3.putPart(key, up, 0, 0, PNG);
    await s3.completeParts(key, up, [tag], PNG.length);
    await s3.completeParts(key, up, [tag], PNG.length);
    expect((await s3.get(key))?.size).toBe(PNG.length);
    await s3.delete(key);
  }, 30_000);
});
