/**
 * `/api/storage/uploads`: a large file in parts that survive a lost connection
 * (ADR 0083), over tus 1.0.0 with `creation`, `expiration` and `termination`
 * (https://tus.io/protocols/resumable-upload). The work is in
 * `lib/resumable-uploads.ts`; here is the protocol.
 *
 * No request transaction (`TXN_SKIP_PREFIXES`): a part travels for as long as
 * the client's link takes.
 */

import { type Context, Hono } from 'hono';
import type { Database } from '../db/index.js';
import { guardSessionOrKey, type SessionSource } from '../lib/admin-guard.js';
import { type RequestUser, STORAGE_SCOPE } from '../lib/data/index.js';
import {
  BUSY,
  claimUpload,
  dropUpload,
  findUpload,
  finishUpload,
  type NewUpload,
  openUpload,
  PART_BYTES,
  receiveUpload,
  releaseUpload,
  shortPart,
  type Upload,
  type Uploader,
  uploaderOf,
} from '../lib/resumable-uploads.js';
import { tenantId } from '../lib/route-db.js';
import { type FileRefusal, maxUploadBytes } from '../lib/stored-files.js';
import { writeRateLimit } from '../middleware/rate-limit.js';

const TUS_VERSION = '1.0.0';

/** What a browser on another origin must be let send and read (CORS). */
export const TUS_REQUEST_HEADERS = [
  'Tus-Resumable',
  'Upload-Length',
  'Upload-Metadata',
  'Upload-Offset',
];
export const TUS_RESPONSE_HEADERS = [
  'Location',
  'Tus-Extension',
  'Tus-Max-Size',
  'Tus-Resumable',
  'Tus-Version',
  'Upload-Expires',
  'Upload-Length',
  'Upload-Metadata',
  'Upload-Offset',
];

/** `Upload-Metadata`: comma-separated `key base64(value)`. Null when it is not that. */
function parseMetadata(header: string | undefined): Map<string, string> | null {
  const out = new Map<string, string>();
  for (const pair of (header ?? '').split(',')) {
    if (pair.trim() === '') continue;
    const [key, value = '', extra] = pair.trim().split(/ +/);
    if (!key || extra !== undefined || out.has(key) || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
      return null;
    }
    out.set(key, Buffer.from(value, 'base64').toString('utf8'));
  }
  return out;
}

/** What the client named at creation, as `HEAD` must repeat it. */
const metadataOf = (u: Upload): string =>
  Object.entries({
    filename: u.original_name,
    filetype: u.type_hint,
    folder_id: u.folder_id,
    public: u.is_public ? 'true' : null,
    owner: u.owner,
  })
    .filter((e): e is [string, string] => e[1] !== null)
    .map(([k, v]) => `${k} ${Buffer.from(v, 'utf8').toString('base64')}`)
    .join(',');

/** A header holding a whole number of bytes, or null. */
const bytesIn = (value: string | undefined): number | null =>
  value !== undefined && /^\d{1,15}$/.test(value) ? Number(value) : null;

export function uploadRoutes(db: Database, auth: SessionSource): Hono {
  const app = new Hono();

  const isRefusal = (x: object): x is FileRefusal => 'status' in x && 'body' in x;
  const refuse = (c: Context, r: FileRefusal) => c.json(r.body, r.status);
  const busy = (c: Context) =>
    c.json({ error: 'Another request is writing to this upload; try again shortly' }, 423);
  const notFound = (c: Context) => c.json({ error: 'Upload not found' }, 404);
  /** A file for a row another unit shares names that unit and the collection at every step. */
  const who = (
    c: Context,
    named = { unit: c.req.query('tenant_id'), collection: c.req.query('collection') },
  ): Promise<Uploader> => uploaderOf(c.get('user') as RequestUser, tenantId(c), named);
  const expiry = (c: Context, u: Upload) => c.header('Upload-Expires', u.expires_at.toUTCString());

  app.use('*', async (c, next) => {
    c.header('Tus-Resumable', TUS_VERSION);
    c.header('Cache-Control', 'no-store');
    if (c.req.header('Tus-Resumable') !== TUS_VERSION) {
      c.header('Tus-Version', TUS_VERSION);
      return c.json({ error: `Tus-Resumable must be ${TUS_VERSION}` }, 412);
    }
    // Every step of an upload is the storing of a file: `create`, whatever the
    // method (decision 1).
    const user = await guardSessionOrKey(c, auth, db, STORAGE_SCOPE, 'create');
    if (user instanceof Response) return user;
    c.set('user', user);
    await next();
  });

  // POST / — open an upload; its address is in Location
  app.post('/', writeRateLimit, async (c) => {
    const size = bytesIn(c.req.header('Upload-Length'));
    if (!size) {
      return c.json({ error: 'Upload-Length must be the size of the file, above 0' }, 400);
    }
    const meta = parseMetadata(c.req.header('Upload-Metadata'));
    if (!meta) return c.json({ error: 'Upload-Metadata is malformed' }, 400);
    const name = meta.get('filename');
    if (!name) return c.json({ error: 'Upload-Metadata must name the file (filename)' }, 400);
    const input: NewUpload = {
      name,
      size,
      typeHint: meta.get('filetype'),
      folderId: meta.get('folder_id') || undefined,
      isPublic: meta.get('public') === 'true',
      tenantId: meta.get('tenant_id'),
      owner: meta.get('owner'),
    };
    const named = { unit: input.tenantId, collection: meta.get('collection') };
    const uploader = await who(c, named);
    const upload = await openUpload(uploader, input);
    if (isRefusal(upload)) {
      if (upload.status === 413) c.header('Tus-Max-Size', String(maxUploadBytes()));
      return refuse(c, upload);
    }
    // A client follows this address as it is, so it carries what each step names.
    const { shared } = uploader;
    const query = shared
      ? `?${new URLSearchParams({ tenant_id: shared.unit, collection: shared.collection })}`
      : '';
    c.header('Location', `/api/storage/uploads/${upload.id}${query}`);
    expiry(c, upload);
    return c.body(null, 201);
  });

  // HEAD /:id — how far it got (Hono answers HEAD through the GET handler)
  app.get('/:id', async (c) => {
    const uploader = await who(c);
    const found = await findUpload(uploader, c.req.param('id'));
    if (!found) return notFound(c);
    let size: number;
    let offset: number;
    if ('finished' in found) {
      size = offset = found.finished;
    } else {
      const { upload } = found;
      size = upload.size;
      offset = upload.received;
      if (offset === size) {
        // Whole, and not yet a file: the engine stopped in between.
        const claimed = await claimUpload(uploader, upload.id);
        if (!claimed) return notFound(c);
        if (claimed === BUSY) return busy(c);
        if (isRefusal(claimed)) return refuse(c, claimed);
        const stopped = await finishUpload(uploader, claimed);
        if (stopped) return stopped === BUSY ? busy(c) : refuse(c, stopped);
      }
      c.header('Upload-Metadata', metadataOf(upload));
      expiry(c, upload);
    }
    c.header('Upload-Length', String(size));
    c.header('Upload-Offset', String(offset));
    return c.body(null, 200);
  });

  // PATCH /:id — the bytes from Upload-Offset on
  app.patch('/:id', async (c) => {
    if (c.req.header('Content-Type') !== 'application/offset+octet-stream') {
      return c.json({ error: 'Content-Type must be application/offset+octet-stream' }, 415);
    }
    const at = bytesIn(c.req.header('Upload-Offset'));
    if (at === null) return c.json({ error: 'Upload-Offset must be a whole number of bytes' }, 400);

    const uploader = await who(c);
    const found = await findUpload(uploader, c.req.param('id'));
    if (!found) return notFound(c);
    const wrongOffset = (offset: number) => {
      c.header('Upload-Offset', String(offset));
      return c.json({ error: `The upload is at ${offset}` }, 409);
    };
    if ('finished' in found) return wrongOffset(found.finished);
    const claimed = await claimUpload(uploader, found.upload.id);
    if (!claimed) return notFound(c);
    if (claimed === BUSY) return busy(c);
    if (isRefusal(claimed)) return refuse(c, claimed);

    const left = claimed.size - claimed.received;
    const length = bytesIn(c.req.header('Content-Length'));
    const early =
      at !== claimed.received
        ? wrongOffset(claimed.received)
        : length !== null && length > left
          ? c.json({ error: 'More bytes than Upload-Length declared' }, 413)
          : length !== null && length < Math.min(PART_BYTES, left)
            ? refuse(c, shortPart())
            : null;
    if (early) {
      await releaseUpload(uploader, claimed);
      return early;
    }

    const upload = await receiveUpload(uploader, claimed, c.req.raw.body);
    if (upload === BUSY) return busy(c);
    if (isRefusal(upload)) return refuse(c, upload);
    if (upload.received === upload.size) {
      const stopped = await finishUpload(uploader, upload);
      if (stopped) return stopped === BUSY ? busy(c) : refuse(c, stopped);
      // What the client sent, though a cleaned SVG is stored shorter.
      c.header('Upload-Offset', String(claimed.size));
    } else {
      await releaseUpload(uploader, upload);
      c.header('Upload-Offset', String(upload.received));
      expiry(c, upload);
    }
    return c.body(null, 204);
  });

  // DELETE /:id — give up
  app.delete('/:id', async (c) => {
    const uploader = await who(c);
    const found = await findUpload(uploader, c.req.param('id'));
    // A finished upload is a file, deleted as one.
    if (!found || 'finished' in found) return notFound(c);
    const claimed = await claimUpload(uploader, found.upload.id);
    if (!claimed) return notFound(c);
    if (claimed === BUSY) return busy(c);
    if (isRefusal(claimed)) return refuse(c, claimed);
    const stopped = await dropUpload(uploader, claimed);
    return stopped ? refuse(c, stopped) : c.body(null, 204);
  });

  return app;
}
