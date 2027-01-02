import { zValidator } from '@hono/zod-validator';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { guardSessionOrKey } from '../lib/admin-guard.js';
import {
  type RequestUser,
  rowAuthorId,
  STORAGE_SCOPE,
  unitNotWritable,
} from '../lib/data/index.js';
import type { Database } from '../db/index.js';
import {
  applyFileVisibility,
  applyOwnFiles,
  FILE_VISIBILITIES,
  type FileVisibility,
  mayDeleteFile,
} from '../lib/media-visibility.js';
import { checkStorageQuota } from '../lib/storage-quota.js';
import { writeRateLimit } from '../middleware/rate-limit.js';
import { getStorage } from '../lib/storage/index.js';
import { reqDb, tenantId } from '../lib/route-db.js';
import { inWriteUnit } from '../lib/tenancy/index.js';
import { auditLog } from '../lib/audit.js';
import {
  actorInUnit,
  storeForRefusal,
  type FileActor,
  fileActorOf,
  fileUnitOf,
  folderVisible,
  maxRequestUploadBytes,
  readableFile,
  removeFile,
  servedAs,
  removeFolder,
  changeFile,
  changeFolder,
  storeFileInUnit,
  uploadCollection,
  tooLarge,
} from '../lib/stored-files.js';
import { fieldError, fieldErrorText, problem } from '../lib/problem.js';
import { fileTypeRefusal } from '../lib/service-settings.js';
import { paging } from '../lib/utils.js';

// The checks every stored file passes live in lib/stored-files.ts, which a
// job's `host.files` shares (ADR 0032).
export { sanitizeSvgString } from '../lib/stored-files.js';

const side = z.coerce.number().int().min(1).max(4096).optional();
const TransformQuery = z.object({
  w: side,
  h: side,
  fit: z.enum(['contain', 'stretch']).default('contain'),
  format: z.enum(['png', 'jpeg', 'webp']).optional(),
  quality: z.coerce.number().int().min(1).max(100).default(80),
});
/** A 48-megapixel photo passes; decoded, it takes about 200 MB. */
const MAX_TRANSFORM_PIXELS = 50_000_000;
/** An image keeps its own format when Bun writes it on every platform. */
const KEEPS_FORMAT: Record<string, 'png' | 'jpeg' | 'webp' | undefined> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/webp': 'webp',
};

/** A folder's name as stored, or null for one that is no name. */
const folderName = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() && v.length <= 255 ? v.trim() : null;

const FileChangeBody = z
  .strictObject({
    visibility: z.enum(FILE_VISIBILITIES).optional(),
    folder_id: z.string().nullable().optional(),
    original_name: z.string().trim().min(1).max(255).optional(),
  })
  .refine((b) => Object.keys(b).length > 0, 'Nothing to change');

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function storageRoutes(db: Database, auth: any): Hono {
  const app = new Hono();

  // `:id` params feed uuid columns. A non-uuid (e.g. a guessed path like
  // /api/storage/files) must 404 cleanly, not bubble a Postgres 22P02 cast
  // error as a 500. Checked per-handler — a `/:id` middleware would also
  // swallow the real /folders and /upload routes.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  const badId = (c: any) => !UUID_RE.test(c.req.param('id'));
  // A session, or an API key holding `$storage` for what the method does: the
  // verb every engine route derives from it. A PATCH (who sees a file) is
  // `update`, not `delete`: sharing a file is not destroying it, and a key
  // trusted to clean up should not be one that can publish to the firm.
  app.use('*', async (c, next) => {
    const m = c.req.method;
    const action =
      m === 'GET' || m === 'HEAD'
        ? 'read'
        : m === 'DELETE'
          ? 'delete'
          : m === 'PATCH'
            ? 'update'
            : 'create';
    const user = await guardSessionOrKey(c, auth, db, STORAGE_SCOPE, action);
    if (user instanceof Response) return user;
    c.set('user', user);
    await next();
  });

  // The request's user, as `lib/stored-files.ts` takes them.
  const actorOf = (c: Context): Promise<FileActor> =>
    fileActorOf(c.get('user') as RequestUser, tenantId(c));

  // ADR 0075 d9: `tenant_id` names the unit a file is uploaded into, listed,
  // read or deleted in (`fileUnitOf`, the rule `host.files.put` shares): `unit`
  // null for the request's own; another unit of the person's write set, where
  // the actor acts as no tenant admin of it (`actorInUnit`); any other unit,
  // whoever asks: 403 `unit_not_writable`. `collection` beside it also opens the
  // unit that shares that collection with the request's to write (`uploadCollection`).
  const targetOf = async (
    c: Context,
    named: unknown = c.req.query('tenant_id'),
    forRowsOf: string | null | undefined = c.req.query('collection'),
  ): Promise<{ unit: string | null; actor: FileActor; collection: string | null } | Response> => {
    const collection = named
      ? await uploadCollection(reqDb(c, db), c.get('user') as RequestUser, forRowsOf)
      : null;
    const unit = fileUnitOf(tenantId(c), named, collection);
    if (unit === false) {
      const refusal = unitNotWritable();
      return c.json({ error: fieldErrorText([refusal]), errors: [refusal] }, 403);
    }
    return { unit, actor: actorInUnit(await actorOf(c), unit), collection };
  };

  // GET / — List files
  app.get('/', async (c) => {
    const effectiveDb = (c.get('tenantTrx') as Database | null) ?? db;
    const { folder_id, limit = '50', page = '1' } = c.req.query();
    const { limit: parsedLimit, offset } = paging(page, limit, 50, 200);

    // Only what this user may read in this tenant — see lib/media-visibility.ts.
    // In another unit of the write set, their own uploads there alone.
    const target = await targetOf(c);
    if (target instanceof Response) return target;
    const { unit, actor, collection } = target;
    const all = effectiveDb.selectFrom('zv_media_files').selectAll().orderBy('created_at', 'desc');
    let query = unit
      ? applyOwnFiles(all, actor.principalId, unit)
      : applyFileVisibility(all, actor.principalId, actor.seesAll, tenantId(c));

    if (folder_id) query = query.where('folder_id', '=', folder_id);
    else query = query.where('folder_id', 'is', null);

    // In that unit's window: a share's owner unit is not in the request's reach.
    const files = await inWriteUnit(reqDb(c, db), tenantId(c), unit, collection, () =>
      query.offset(offset).limit(parsedLimit).execute(),
    );
    return c.json({ files });
  });

  // POST /upload — Upload a file
  // F1 FIX: Rate-limit uploads to 60/min per user (same as writeRateLimit) to prevent
  // disk/storage quota exhaustion from rapid automated uploads.
  app.post('/upload', writeRateLimit, async (c) => {
    const formData = await c.req.formData().catch(() => null);
    if (!formData) return c.json({ error: 'Send the file as multipart/form-data' }, 400);
    const file = formData.get('file') as File | null;
    if (!file) return c.json({ error: 'No file provided' }, 400);

    // Another unit of the write set gets the file, its bytes and their quota
    // count, so that unit's rows can own it (`targetOf`); any other unit is
    // refused before a byte is stored.
    // Named in the form or the query, as the other storage routes take it; two
    // different units are refused rather than one silently picked.
    const inForm = formData.get('tenant_id');
    const inQuery = c.req.query('tenant_id');
    if (inForm && inQuery && String(inForm).toLowerCase() !== inQuery.toLowerCase()) {
      return c.json({ error: 'tenant_id differs between the form and the query' }, 400);
    }
    const forRowsOf = formData.get('collection');
    const target = await targetOf(
      c,
      inForm || inQuery || null,
      forRowsOf === null ? undefined : String(forRowsOf),
    );
    if (target instanceof Response) return target;
    const { unit, actor, collection } = target;

    const typeRefused = fileTypeRefusal(file.name);
    if (typeRefused) return c.json({ error: typeRefused }, 415);
    // Refused before its bytes are read; `storeFile` asks again of the bytes.
    // A larger file goes in parts, to `/uploads` (ADR 0083).
    const maxBytes = maxRequestUploadBytes();
    if (file.size > maxBytes) return c.json(tooLarge(maxBytes).body, 413);

    // Files are private by default (served only via a signed, expiring URL). Pass
    // `public=true` to store under the public namespace and get a bare public URL
    // (e.g. a company logo shown on the site). Business documents stay private.
    // `owner`: recorded as that user's, by an instance administrator (`storeForRefusal`).
    const owner = formData.get('owner') === null ? undefined : String(formData.get('owner'));
    const user = c.get('user') as RequestUser;
    if (owner !== undefined && unit) {
      throw problem(
        'owner_with_target_unit',
        400,
        "owner cannot be combined with tenant_id: a file stored on a user's behalf lands in the signed-in unit",
        [fieldError(['owner'], 'cannot be combined with tenant_id', 'owner_with_target_unit')],
      );
    }
    if (owner !== undefined) {
      const refused = await storeForRefusal(reqDb(c, db), user, actor, owner);
      if (refused) return c.json(refused.body, refused.status);
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    // In the target unit's window: its folder, its quota count, its row.
    const input = {
      name: file.name,
      bytes,
      folderId: formData.get('folder_id') as string | null,
      isPublic: formData.get('public') === 'true',
      typeHint: file.type,
      owner,
    };
    const stored = await storeFileInUnit(reqDb(c, db), tenantId(c), unit, actor, input, collection);
    if (!('file' in stored)) return c.json(stored.body, stored.status);
    if (owner !== undefined) {
      await auditLog(reqDb(c, db), {
        type: 'storage.file_stored_for_user',
        tenantId: tenantId(c),
        userId: rowAuthorId(user) ?? undefined,
        resourceId: stored.file.id,
        resourceType: 'file',
        metadata: { owner },
      });
    }
    return c.json({ file: stored.file }, 201);
  });

  // GET /folders — List folders (must be before GET /:id to prevent route conflict)
  app.get('/folders', async (c) => {
    const foldersDb = (c.get('tenantTrx') as Database | null) ?? db;
    const folders = await foldersDb
      .selectFrom('zv_media_folders')
      .selectAll()
      .where('tenant_id', '=', tenantId(c))
      .orderBy('name')
      .execute();
    return c.json({ folders });
  });

  // POST /folders — Create folder (must be before GET /:id to prevent route conflict)
  app.post('/folders', async (c) => {
    const user = c.get('user') as RequestUser;
    const foldersWriteDb = (c.get('tenantTrx') as Database | null) ?? db;
    const { name: named, parent_id } = await c.req.json();
    const name = folderName(named);

    if (!name) return c.json({ error: 'A folder needs a name, of at most 255 characters' }, 400);
    if (parent_id && !(await folderVisible(foldersWriteDb, tenantId(c), parent_id))) {
      return c.json({ error: 'Folder not found' }, 404);
    }

    try {
      const folder = await foldersWriteDb
        .insertInto('zv_media_folders')
        .values({
          name,
          parent_id: parent_id || null,
          created_by: rowAuthorId(user),
          tenant_id: tenantId(c),
        })
        .returningAll()
        .executeTakeFirst();

      return c.json({ folder }, 201);
    } catch (err) {
      console.error('[Storage] POST /folders error:', err);
      return c.json({ error: 'Failed to create folder' }, 503);
    }
  });

  // PATCH /folders/:id — rename a folder (`name`) or move it (`parent_id`, null
  // for the top level): whoever made it, or a tenant admin (`changeFolder`).
  app.patch('/folders/:id', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const { name: named, parent_id: parentId } = (body ?? {}) as Record<string, unknown>;
    const name = named === undefined ? undefined : folderName(named);
    if (name === null) {
      return c.json({ error: 'A folder needs a name, of at most 255 characters' }, 400);
    }
    if (parentId !== undefined && parentId !== null && typeof parentId !== 'string') {
      return c.json({ error: 'parent_id must be a folder id or null' }, 400);
    }
    if (name === undefined && parentId === undefined) {
      return c.json({ error: 'Send name, parent_id or both' }, 400);
    }
    const changed = await changeFolder(reqDb(c, db), await actorOf(c), c.req.param('id'), {
      name,
      parentId,
    });
    if (!('folder' in changed)) return c.json(changed.body, changed.status);
    return c.json({ folder: changed.folder });
  });

  // DELETE /folders/:id — under the same rule; what is in it moves to the top level.
  app.delete('/folders/:id', async (c) => {
    const removed = await removeFolder(reqDb(c, db), await actorOf(c), c.req.param('id'));
    if (!('ok' in removed)) return c.json(removed.body, removed.status);
    return c.json({ success: true });
  });

  // GET /quota — the caller's own usage and allowance (lib/storage-quota.ts), as
  // an upload counts them: a key's are its issuer's. Before GET /:id.
  app.get('/quota', async (c) => {
    const actor = await actorOf(c);
    const q = await checkStorageQuota(reqDb(c, db), actor.tenantId, actor.author, 0);
    return c.json({ used_bytes: q.usedBytes, quota_bytes: q.quotaBytes });
  });

  // The file `:id` the caller reads, in the unit `?tenant_id=` names
  // (`targetOf`); in another unit of the write set, their own upload there alone,
  // as listed. A refusal or a 404 is the Response.
  const fileOf = async (c: Context) => {
    if (badId(c)) return c.json({ error: 'File not found' }, 404);
    const target = await targetOf(c);
    if (target instanceof Response) return target;
    const { unit, actor, collection } = target;
    const trx = reqDb(c, db);
    const file = await inWriteUnit(trx, tenantId(c), unit, collection, () =>
      readableFile(trx, actor, c.req.param('id') ?? ''),
    );
    if (!file || (unit && !mayDeleteFile(file, actor.principalId, false, unit))) {
      return c.json({ error: 'File not found' }, 404);
    }
    return file;
  };

  // GET /:id — Get file metadata
  app.get('/:id', async (c) => {
    const file = await fileOf(c);
    if (file instanceof Response) return file;
    return c.json({ file });
  });

  // GET /:id/signed-url — Get a temporary signed URL
  app.get('/:id/signed-url', async (c) => {
    const file = await fileOf(c);
    if (file instanceof Response) return file;
    const storage = getStorage();
    if (!storage.isConfigured()) return c.json({ error: 'Storage not configured' }, 503);

    // Time-limited URL: S3 → aws4fetch presigned GET; local → HMAC-signed
    // /files URL. Both honour the 1h expiry, and serve the file as `servedAs`.
    const signedUrl = await storage.signedUrl(
      file.storage_path,
      3600,
      servedAs(file.original_name, file.mimetype),
    );

    return c.json({ url: signedUrl, expires_in: 3600 });
  });

  // GET /:id/transform — an image resized or converted by `Bun.Image`, off the
  // event loop. It turns a photo by its EXIF orientation, and refuses one over
  // the limit by its header, before it allocates a pixel.
  app.get('/:id/transform', zValidator('query', TransformQuery), async (c) => {
    const file = await fileOf(c);
    if (file instanceof Response) return file;
    if (!file.mimetype?.startsWith('image/')) return c.json({ error: 'Not an image' }, 400);
    const { w, h, fit, quality, format: asked } = c.req.valid('query');
    if (!w && !h && !asked) {
      return c.json({ error: 'Provide at least one of: w, h, format' }, 400);
    }

    const storage = getStorage();
    if (!storage.isConfigured()) return c.json({ error: 'Storage not configured' }, 503);
    const source = await storage.get(file.storage_path).catch(() => null);
    if (!source) return c.json({ error: 'Failed to fetch source file' }, 502);

    const image = new Bun.Image(source.bytes, { maxPixels: MAX_TRANSFORM_PIXELS });
    if (w && h) image.resize(w, h, { fit: fit === 'stretch' ? 'fill' : 'inside' });
    else if (w) image.resize(w);
    // A height comes only beside a width: this one leaves the height to decide.
    else if (h) image.resize(16_383, h, { fit: 'inside' });

    const format = asked ?? KEEPS_FORMAT[file.mimetype] ?? 'png';
    if (format === 'png') image.png();
    else image[format]({ quality });

    let bytes: Uint8Array;
    try {
      bytes = await image.bytes();
    } catch (err) {
      const code = String((err as { code?: unknown }).code);
      if (code === 'ERR_IMAGE_TOO_MANY_PIXELS') {
        return c.json({ error: 'The image is too large to transform' }, 413);
      }
      if (!code.startsWith('ERR_IMAGE_')) throw err;
      return c.json({ error: `An image of type ${file.mimetype} cannot be transformed` }, 415);
    }
    return new Response(bytes as unknown as BodyInit, {
      headers: {
        'Content-Type': `image/${format}`,
        // `private`: the caller's own right to the file was checked, and a
        // shared cache would hand the image to whoever asks next.
        'Cache-Control': 'private, max-age=86400',
        'Content-Length': String(bytes.byteLength),
      },
    });
  });

  // PATCH /:id — change who sees a file, its folder or its name: whoever may
  // delete it (`changeFile`), with DELETE's 404 and 403.
  app.patch('/:id', async (c) => {
    if (badId(c)) return c.json({ error: 'File not found' }, 404);
    const parsed = FileChangeBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      const at = issue.path.join('.');
      return c.json({ error: at ? `${at}: ${issue.message}` : issue.message }, 400);
    }
    const { visibility, folder_id: folderId, original_name: name } = parsed.data;
    const target = await targetOf(c);
    if (target instanceof Response) return target;
    // In the file's unit window, as DELETE: another unit's row is skipped by
    // the own-node UPDATE policy outside it.
    const trx = reqDb(c, db);
    const changed = await inWriteUnit(trx, tenantId(c), target.unit, target.collection, () =>
      changeFile(trx, target.actor, c.req.param('id'), { visibility, folderId, name }),
    );
    if (!('file' in changed)) return c.json(changed.body, changed.status);
    return c.json({ file: changed.file });
  });

  // DELETE /:id — Delete file (owner or admin only)
  app.delete('/:id', async (c) => {
    if (badId(c)) return c.json({ error: 'File not found' }, 404);
    const target = await targetOf(c);
    if (target instanceof Response) return target;
    // In the file's unit window, as every write of another unit's row: the
    // own-node DELETE policy (`tenant_own_node_delete`, B09) skips a row of
    // another unit, and the boot reconcile puts it on this table.
    const trx = reqDb(c, db);
    const removed = await inWriteUnit(trx, tenantId(c), target.unit, target.collection, () =>
      removeFile(trx, target.actor, c.req.param('id')),
    );
    if (!('ok' in removed)) return c.json(removed.body, removed.status);
    return c.json({ success: true });
  });

  return app;
}
