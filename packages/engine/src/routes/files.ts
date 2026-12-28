/**
 * Public file-serving route: for the `local` storage driver, and for an object
 * store that only the engine reaches (`S3Driver.servedByEngine`).
 *
 * An S3 store with an address of its own hands out URLs the browser fetches
 * directly; the local driver stores bytes on disk, so the engine serves them here. Mounted at
 * `/files/*` on the GLOBAL app (public, like the page-builder CMS) — access is
 * either:
 *   - public-by-unguessable-path (a random UUID key), mirroring the S3
 *     public-bucket URLs the engine already emits, or
 *   - HMAC-signed (`?exp=…&sig=…`) for the private/time-limited case, verified
 *     here (the local equivalent of an S3 presigned GET).
 *
 * Serves HTTP Range requests (`Range: bytes=…`) with `206 Partial Content` +
 * `Accept-Ranges: bytes`, so audio/video can seek and large downloads resume —
 * the S3 driver gets this for free from the object store. Bytes are streamed
 * from disk via `Bun.file` (no full read into memory), so serving a 5-second
 * seek into a 2 GB video reads only the requested slice.
 */

import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { Hono } from 'hono';
import {
  getStorage,
  isPublicKey,
  LocalDriver,
  readLocalMeta,
  S3Driver,
  safeLocalPath,
  verifySignedKey,
} from '../lib/storage/index.js';
import { decodeRequestPath } from '../lib/request-path.js';
import { servedAs } from '../lib/stored-files.js';

/**
 * The inclusive `[start, end]` a `Range` header asks of a file of `size` bytes, or
 * `'invalid'` when the file has none of them (416). Null serves the whole file: no
 * header, or one this route does not take (several ranges, another unit, an end
 * before its start), which RFC 9110 §14.2 says to ignore.
 */
function parseRange(header: string | undefined, size: number): [number, number] | null | 'invalid' {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] === '') {
    // The last N bytes.
    const n = Number(m[2]);
    return n === 0 || size === 0 ? 'invalid' : [Math.max(0, size - n), size - 1];
  }
  const start = Number(m[1]);
  const end = m[2] === '' ? Number.POSITIVE_INFINITY : Number(m[2]);
  if (end < start) return null;
  return start >= size ? 'invalid' : [start, Math.min(end, size - 1)];
}

/** An object of a store no browser reaches, streamed on. What it is served as is decided here, as for a file on disk. */
async function relay(store: S3Driver, key: string, range?: string): Promise<Response> {
  const res = await store.open(key, range).catch((err) => {
    console.error(
      '[files] the object store does not answer:',
      err instanceof Error ? err.message : err,
    );
    return new Response(null, { status: 502 });
  });
  if (res.status !== 200 && res.status !== 206 && res.status !== 416) {
    await res.body?.cancel();
    return res.status === 404
      ? Response.json({ error: 'Not found' }, { status: 404 })
      : Response.json({ error: 'Failed to fetch the file' }, { status: 502 });
  }
  const served = servedAs(
    basename(key),
    res.headers.get('content-type') || 'application/octet-stream',
  );
  const disposition = served.disposition && res.headers.get('content-disposition');
  const headers = new Headers({
    ...served.headers,
    ...(disposition ? { 'Content-Disposition': disposition } : {}),
    'Cache-Control': 'private, max-age=3600',
    'Accept-Ranges': 'bytes',
  });
  const size = res.headers.get('content-range');
  if (size) headers.set('Content-Range', size);
  if (res.status === 416) {
    await res.body?.cancel();
    return new Response(null, { status: 416, headers });
  }
  const length = res.headers.get('content-length');
  if (length) headers.set('Content-Length', length);
  return new Response(res.body, { status: res.status, headers });
}

export function filesRoutes(): Hono {
  const app = new Hono();

  app.get('/*', async (c) => {
    const storage = getStorage();
    const store = storage instanceof S3Driver && storage.servedByEngine() ? storage : null;
    // With any other S3 the URLs point at the object store, so nothing is served here.
    if (!store && !(storage instanceof LocalDriver)) return c.json({ error: 'Not found' }, 404);

    // Strip the leading "/files/" to recover the object key.
    const key = decodeRequestPath(c.req.path.replace(/^\/files\//, ''));
    if (!key || key.endsWith('/') || key.includes('..')) return c.json({ error: 'Not found' }, 404);
    // Never serve the internal sidecars/temp files the driver writes alongside
    // objects (`.meta` = content-type, `.tmp-…` = in-flight atomic writes).
    if (key.endsWith('.meta') || /\.tmp-[0-9a-f]+$/.test(key)) {
      return c.json({ error: 'Not found' }, 404);
    }

    // Private by default: only keys in an explicit public namespace (media/,
    // public/) are served without a signature. Every other key REQUIRES a valid,
    // unexpired HMAC signature — stripping `?exp&sig` from a private link now
    // yields 403, not permanent unauthenticated access.
    const sig = c.req.query('sig');
    const exp = c.req.query('exp');
    const sigValid = Boolean(sig && exp && verifySignedKey(key, Number(exp), sig));
    if (!isPublicKey(key)) {
      if (!sigValid) {
        return c.json({ error: 'A valid, unexpired signature is required' }, 403);
      }
    } else if ((sig || exp) && !sigValid) {
      // Public key but a signature was supplied — reject if it's tampered/expired.
      return c.json({ error: 'Invalid or expired signature' }, 403);
    }

    if (store) {
      const range = c.req.header('range');
      // One that says nothing (an end before its start) is ignored, as for a file on disk.
      return relay(store, key, parseRange(range, Number.POSITIVE_INFINITY) ? range : undefined);
    }

    let full: string;
    try {
      full = safeLocalPath(key);
    } catch {
      return c.json({ error: 'Not found' }, 404);
    }
    const st = await stat(full).catch(() => null);
    if (!st || !st.isFile()) return c.json({ error: 'Not found' }, 404);

    const size = st.size;
    // Decided here for every response, by the stored name (`<uuid>.<ext>`) and
    // type (ADR 0033): bytes written before the rule, or by another path, are
    // served by it too. The sidecar's disposition carries the original name.
    const meta = await readLocalMeta(full);
    const served = servedAs(basename(key), meta.contentType);
    const headers: Record<string, string> = {
      ...served.headers,
      ...(served.disposition && meta.contentDisposition
        ? { 'Content-Disposition': meta.contentDisposition }
        : {}),
      'Cache-Control': 'private, max-age=3600',
      'Accept-Ranges': 'bytes',
    };

    const range = parseRange(c.req.header('range'), size);
    if (range === 'invalid') {
      return new Response(null, {
        status: 416,
        headers: { ...headers, 'Content-Range': `bytes */${size}` },
      });
    }

    if (range) {
      const [start, end] = range;
      // Bun.file(...).slice() is a lazy, disk-backed Blob — only the requested
      // bytes are read when the Response body streams.
      const chunk = Bun.file(full).slice(start, end + 1);
      return new Response(chunk, {
        status: 206,
        headers: {
          ...headers,
          'Content-Range': `bytes ${start}-${end}/${size}`,
          'Content-Length': String(end - start + 1),
        },
      });
    }

    return new Response(Bun.file(full), {
      headers: { ...headers, 'Content-Length': String(size) },
    });
  });

  return app;
}
