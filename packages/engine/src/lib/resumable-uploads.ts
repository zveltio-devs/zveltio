/**
 * A file uploaded in parts, across requests (ADR 0083): what `/api/storage/uploads`
 * (routes/uploads.ts, which speaks tus) does with `zv_uploads` and the store.
 *
 * - No transaction is open while bytes travel (decision 8): each step opens a
 *   short one of its own, as the caller, and a lease on the row keeps a second
 *   writer out between them. The lease is also the fence: a step that no longer
 *   holds it records nothing.
 * - An upload is its starter's alone (decision 3), here and in the database
 *   (migration 153). To anyone else it does not exist.
 * - The file is made by the rules of `lib/stored-files.ts`: its size, quota,
 *   folder and unit, its type from its bytes, its row.
 */

import { sql } from 'kysely';
import { type Database, getDb } from '../db/index.js';
import type { DbSchema } from '../db/schema.js';
import { auditLog } from './audit.js';
import { apiKeyRowId, isApiKeyPrincipal, type RequestUser, unitNotWritable } from './data/index.js';
import { toJsonb } from './jsonb.js';
import { mayDeleteFile } from './media-visibility.js';
import { toNumber } from './numeric.js';
import { fieldError, fieldErrorText } from './problem.js';
import { fileTypeRefusal } from './service-settings.js';
import { getStorage } from './storage/index.js';
import { checkStorageQuota } from './storage-quota.js';
import {
  actorInUnit,
  type FileActor,
  fileActorOf,
  fileKind,
  type FileRefusal,
  fileUnitOf,
  uploadCollection,
  folderVisible,
  isSvgName,
  maxUploadBytes,
  recordFile,
  servedAs,
  storeForRefusal,
  tooLarge,
  UUID_RE,
} from './stored-files.js';
import { inWriteUnit, withEveryTenant, withTenantIsolation } from './tenancy/index.js';

/** What the store takes at a time, and all of a file the engine holds in memory (decision 6). */
export const PART_BYTES = 8 * 1024 * 1024;

/** How long an upload waits for its next part (decision 10). */
const EXPIRES = sql<Date>`now() + interval '24 hours'`;
/**
 * How long a step may hold the row: past storing one part, short enough that a
 * client whose connection died unseen is not kept out for long. Whole
 * milliseconds, so the value read back compares equal.
 */
const LEASE = sql<Date>`date_trunc('milliseconds', clock_timestamp() + interval '30 seconds')`;

type Row = import('kysely').Selectable<DbSchema['zv_uploads']>;

/** An open upload, its counts as numbers. */
export interface Upload extends Omit<Row, 'size' | 'received' | 'parts'> {
  size: number;
  received: number;
  parts: string[];
}

const uploadOf = (row: Row): Upload => ({
  ...row,
  size: toNumber(row.size),
  received: toNumber(row.received),
  parts: row.parts as string[],
});

/** Who uploads: the request's user, in the request's unit. */
export interface Uploader {
  user: RequestUser;
  actor: FileActor;
  /**
   * The unit and the collection every step names for a file of a shared row: the
   * request reads nothing else of that unit, so its upload is looked up there.
   */
  shared?: { unit: string; collection: string };
}

/** `named`: the request's `tenant_id` and `collection` (`uploadCollection`). */
export async function uploaderOf(
  user: RequestUser,
  tenantId: string,
  named: { unit?: string; collection?: string } = {},
): Promise<Uploader> {
  const collection = named.unit ? await uploadCollection(getDb(), user, named.collection) : null;
  return {
    user,
    actor: await fileActorOf(user, tenantId),
    ...(named.unit && collection ? { shared: { unit: named.unit, collection } } : {}),
  };
}

const unitFor = (who: Uploader, unit: unknown) =>
  fileUnitOf(who.actor.tenantId, unit, who.shared?.collection);

/** `run` in `unit`'s window, where `who` may write files there. */
const inUnitOf = <T>(who: Uploader, trx: Database, unit: unknown, run: () => Promise<T>) =>
  inWriteUnit(trx, who.actor.tenantId, unit, who.shared?.collection ?? null, run);

/** Another step holds the upload. */
export const BUSY = 'busy';
type Busy = typeof BUSY;

const refusal = (status: FileRefusal['status'], error: string): FileRefusal => ({
  status,
  body: { error },
});
const storeFailed = (what: string, upload: Upload, err: unknown): FileRefusal => {
  // The driver's text names the store (endpoint, bucket); the caller gets none of it.
  console.error(`[uploads] ${what} failed`, upload.storage_path, err);
  return refusal(502, 'Storage upload failed');
};
const unitRefusal = (): FileRefusal => {
  const refused = unitNotWritable();
  return { status: 403, body: { error: fieldErrorText([refused]), errors: [refused] } };
};

/** One short transaction as the uploader, as the request middleware would open it. */
const asUploader = <T>(who: Uploader, fn: (trx: Database) => Promise<T>): Promise<T> =>
  withTenantIsolation(who.actor.tenantId, fn, {
    userId: isApiKeyPrincipal(who.user) ? null : who.user.id,
    identity: {
      userId: who.user.id,
      email: '',
      role: '',
      roles: [],
      bypass: false,
      filesAll: who.actor.seesAll,
    },
  });

export interface NewUpload {
  name: string;
  size: number;
  typeHint?: string;
  folderId?: string;
  isPublic: boolean;
  tenantId?: string;
  owner?: string;
}

/** Open an upload, or refuse it for all that can be known before its bytes (decisions 4 and 5). */
export async function openUpload(who: Uploader, input: NewUpload): Promise<Upload | FileRefusal> {
  const { name, size, folderId, owner } = input;
  if (!getStorage().isConfigured()) return refusal(503, 'Storage not configured');
  if (size > maxUploadBytes()) return tooLarge(maxUploadBytes());
  const typeRefused = fileTypeRefusal(name);
  if (typeRefused) return refusal(415, typeRefused);
  if (isSvgName(name) && size > PART_BYTES) {
    return refusal(413, `An SVG is cleaned whole, so it may be at most ${PART_BYTES} bytes.`);
  }
  return asUploader(who, async (trx) => {
    const unit = unitFor(who, input.tenantId);
    if (unit === false) return unitRefusal();
    if (owner !== undefined) {
      if (unit) {
        const refused = fieldError(
          ['owner'],
          'cannot be combined with tenant_id',
          'owner_with_target_unit',
        );
        return { status: 400, body: { error: fieldErrorText([refused]), errors: [refused] } };
      }
      const refused = await storeForRefusal(trx, who.user, who.actor, owner);
      if (refused) return refused;
    }
    const actor = actorInUnit(who.actor, unit);
    return inUnitOf(who, trx, unit, async (): Promise<Upload | FileRefusal> => {
      if (folderId && !(await folderVisible(trx, actor.tenantId, folderId))) {
        return refusal(404, 'Folder not found');
      }
      // Whose quota it is, one at a time: two opened at once would each see
      // the space the other is about to take.
      const holder = owner ?? actor.author;
      await sql`SELECT pg_advisory_xact_lock(
          hashtextextended(${`zveltio:uploads:${actor.tenantId}:${holder}`}::text, 0))`.execute(
        trx,
      );
      const quota = await checkStorageQuota(trx, actor.tenantId, holder, size);
      if (!quota.ok) {
        return {
          status: 413,
          body: {
            error: 'Storage quota exceeded',
            used_bytes: quota.usedBytes,
            quota_bytes: quota.quotaBytes,
          },
        };
      }
      const row = await trx
        .insertInto('zv_uploads')
        .values({
          tenant_id: actor.tenantId,
          created_by: actor.author,
          created_by_api_key: actor.apiKeyRow,
          owner: owner ?? null,
          folder_id: folderId || null,
          original_name: name,
          type_hint: input.typeHint || null,
          is_public: input.isPublic,
          size,
          expires_at: EXPIRES,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return uploadOf(row);
    });
  });
}

/** `who`'s own upload `id`, while it has not expired. */
async function ownUpload(trx: Database, who: Uploader, id: string): Promise<Upload | null> {
  const mine = trx
    .selectFrom('zv_uploads')
    .selectAll()
    .where('id', '=', id)
    .where('expires_at', '>', sql<Date>`now()`);
  const own = isApiKeyPrincipal(who.user)
    ? mine.where('created_by_api_key', '=', apiKeyRowId(who.user.id))
    : mine.where('created_by', '=', who.user.id).where('created_by_api_key', 'is', null);
  const row = await inUnitOf(who, trx, who.shared?.unit, () => own.executeTakeFirst());
  return row ? uploadOf(row) : null;
}

/**
 * The upload `id`, or the size of the file it became (decision 2), or null when
 * `who` has neither. The file is theirs as its deletion is: its uploader's, or a
 * tenant admin's.
 */
export function findUpload(
  who: Uploader,
  id: string,
): Promise<{ upload: Upload } | { finished: number } | null> {
  if (!UUID_RE.test(id)) return Promise.resolve(null);
  return asUploader(who, async (trx) => {
    const upload = await ownUpload(trx, who, id);
    if (upload) return { upload };
    const file = await inUnitOf(who, trx, who.shared?.unit, () =>
      trx.selectFrom('zv_media_files').selectAll().where('id', '=', id).executeTakeFirst(),
    );
    if (!file?.tenant_id) return null;
    const unit = unitFor(who, file.tenant_id);
    if (unit === false) return null;
    const actor = actorInUnit(who.actor, unit);
    return mayDeleteFile(file, actor.principalId, actor.seesAll, actor.tenantId)
      ? { finished: Number(file.size) }
      : null;
  });
}

/**
 * Take the lease on `id`: the upload, `BUSY` while another step holds it, null
 * when there is none. The unit is asked again: a membership can end in between.
 */
export function claimUpload(
  who: Uploader,
  id: string,
): Promise<Upload | Busy | FileRefusal | null> {
  return asUploader(who, async (trx) => {
    const upload = await ownUpload(trx, who, id);
    if (!upload) return null;
    if (unitFor(who, upload.tenant_id) === false) return unitRefusal();
    const row = await inUnitOf(who, trx, upload.tenant_id, () =>
      trx
        .updateTable('zv_uploads')
        .set({ leased_until: LEASE })
        .where('id', '=', id)
        .where('expires_at', '>', sql<Date>`now()`)
        .where((eb) =>
          eb.or([eb('leased_until', 'is', null), eb('leased_until', '<', sql<Date>`now()`)]),
        )
        .returningAll()
        .executeTakeFirst(),
    );
    return row ? uploadOf(row) : BUSY;
  });
}

/** Record `set` on the upload while this step still holds it; null when it does not. */
function hold(
  who: Uploader,
  upload: Upload,
  set: Partial<Pick<Upload, 'received' | 'size' | 'storage_path' | 'mimetype'>> & {
    width?: number | null;
    height?: number | null;
    store_upload_id?: string | null;
    parts?: string[];
  },
  release = false,
): Promise<Upload | null> {
  const { parts, ...rest } = set;
  return asUploader(who, (trx) =>
    inUnitOf(who, trx, upload.tenant_id, async () => {
      const row = await trx
        .updateTable('zv_uploads')
        .set({
          ...rest,
          ...(parts ? { parts: toJsonb(parts), expires_at: EXPIRES } : {}),
          leased_until: release ? null : LEASE,
        })
        .where('id', '=', upload.id)
        .where('leased_until', '=', upload.leased_until)
        .returningAll()
        .executeTakeFirst();
      return row ? uploadOf(row) : null;
    }),
  );
}

/** Give the lease back. A failure here only leaves it to lapse. */
export const releaseUpload = async (who: Uploader, upload: Upload): Promise<void> => {
  await hold(who, upload, {}, true).catch((err) =>
    console.warn('[uploads] lease not released:', (err as Error).message),
  );
};

/** Store one part, whole or the last, at the upload's offset, and record it. */
async function storePart(
  who: Uploader,
  held: Upload,
  bytes: Buffer,
): Promise<Upload | Busy | FileRefusal> {
  // Held anew for the time the store takes, after however long the bytes took.
  let upload = await hold(who, held, {});
  if (!upload) return BUSY;
  const storage = getStorage();
  let stored = bytes;
  try {
    if (upload.received === 0) {
      // The first part says what the file is, and the store is told as the
      // object is opened (decision 7).
      const kind = fileKind(upload.original_name, bytes, upload.is_public, upload.type_hint);
      if ('status' in kind) {
        await releaseUpload(who, upload);
        return kind;
      }
      stored = kind.bytes;
      if (stored.length === 0) {
        await releaseUpload(who, upload);
        return refusal(400, 'Nothing is left of the SVG once it is cleaned');
      }
      // Opened by a step that never got to record its part.
      if (upload.storage_path) {
        await storage.abortParts(upload.storage_path, upload.store_upload_id);
      }
      const storeId = await storage.beginParts(kind.storagePath, {
        contentType: kind.served.contentType,
        contentDisposition: kind.served.disposition,
      });
      const opened: Upload | null = await hold(who, upload, {
        storage_path: kind.storagePath,
        store_upload_id: storeId,
        mimetype: kind.mimetype,
        width: kind.width ?? null,
        height: kind.height ?? null,
      });
      if (!opened) {
        await storage.abortParts(kind.storagePath, storeId);
        return BUSY;
      }
      upload = opened;
    }
    const at = upload.received;
    const tag = await storage.putPart(
      upload.storage_path as string,
      upload.store_upload_id,
      upload.parts.length,
      at,
      stored,
    );
    // A cleaned SVG is one part and may be shorter than declared: what counts
    // from here on is what is stored.
    const cleaned = stored === bytes ? {} : { size: stored.length };
    return (
      (await hold(who, upload, {
        ...cleaned,
        received: at + stored.length,
        parts: [...upload.parts, tag],
      })) ?? BUSY
    );
  } catch (err) {
    await releaseUpload(who, upload);
    return storeFailed('storing a part', upload, err);
  }
}

/**
 * Take `body` into the claimed `upload`, a part at a time. Answers the upload
 * where it stands, its lease still held, or what stopped it, its lease given
 * back. Bytes that do not fill a part are dropped (the client sends them
 * again), and a connection that breaks keeps the parts before it.
 */
export async function receiveUpload(
  who: Uploader,
  claimed: Upload,
  body: ReadableStream<Uint8Array> | null,
): Promise<Upload | Busy | FileRefusal> {
  let upload = claimed;
  const size = claimed.size;
  let received = claimed.received;
  const start = received;
  let part = Buffer.allocUnsafe(Math.min(PART_BYTES, size - received));
  let filled = 0;

  const store = async (): Promise<Busy | FileRefusal | null> => {
    const next = await storePart(who, upload, part);
    if (next === BUSY || 'status' in next) return next;
    upload = next;
    received += part.length;
    part = Buffer.allocUnsafe(Math.min(PART_BYTES, size - received));
    filled = 0;
    return null;
  };

  const reader = body?.getReader();
  try {
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      let chunk = value;
      while (chunk.length > 0) {
        // The last part waits for the end of the body, which must be here.
        if (filled === part.length) {
          await releaseUpload(who, upload);
          return refusal(413, 'More bytes than Upload-Length declared');
        }
        const n = Math.min(chunk.length, part.length - filled);
        part.set(chunk.subarray(0, n), filled);
        filled += n;
        chunk = chunk.subarray(n);
        if (filled === part.length && received + filled < size) {
          const stopped = await store();
          if (stopped) return stopped;
        }
      }
    }
  } catch (err) {
    // The client is gone; what it sent in whole parts is kept.
    console.warn(`[uploads] ${upload.id} cut at ${received} of ${size}:`, (err as Error).message);
    await releaseUpload(who, upload);
    return refusal(400, 'The connection was cut');
  } finally {
    // Stopped early: the rest of the body is not read.
    await reader?.cancel().catch(() => undefined);
  }

  if (filled > 0 && filled === part.length) {
    const stopped = await store();
    if (stopped) return stopped;
  } else if (filled > 0 && received === start) {
    await releaseUpload(who, upload);
    return shortPart();
  }
  return upload;
}

export const shortPart = (): FileRefusal =>
  refusal(400, `Send at least ${PART_BYTES} bytes, or all that is left`);

/** The options the object is stored with: how a store serving it straight answers. */
const servedOptions = (upload: Upload) => {
  const { contentType, disposition } = servedAs(upload.original_name, upload.mimetype);
  return { contentType, contentDisposition: disposition };
};

/**
 * Make the claimed upload, all its bytes stored, a file: the store completes the
 * object, then one transaction writes the file's row and deletes the upload's.
 * Repeating it after a crash in between is safe (decision 9). Null when done.
 */
export async function finishUpload(
  who: Uploader,
  upload: Upload,
): Promise<Busy | FileRefusal | null> {
  const storage = getStorage();
  const key = upload.storage_path as string;
  try {
    await storage.completeParts(
      key,
      upload.store_upload_id,
      upload.parts,
      upload.size,
      servedOptions(upload),
    );
  } catch (err) {
    await releaseUpload(who, upload);
    return storeFailed('completing an upload', upload, err);
  }

  const outcome = await asUploader(who, async (trx): Promise<Busy | FileRefusal | null> => {
    const unit = unitFor(who, upload.tenant_id);
    if (unit === false) return unitRefusal();
    const owner = upload.owner ?? undefined;
    if (owner !== undefined) {
      const refused = await storeForRefusal(trx, who.user, who.actor, owner);
      if (refused) return refused;
    }
    return inUnitOf(who, trx, unit, async () => {
      // The row first, and only while the lease is held: whoever deletes it writes the file.
      const gone = await trx
        .deleteFrom('zv_uploads')
        .where('id', '=', upload.id)
        .where('leased_until', '=', upload.leased_until)
        .returning('folder_id')
        .executeTakeFirst();
      if (!gone) return BUSY;
      const file = await recordFile(trx, actorInUnit(who.actor, unit), {
        id: upload.id,
        name: upload.original_name,
        // Null by now if the folder was deleted (its foreign key): the file goes to the top.
        folderId: gone.folder_id,
        isPublic: upload.is_public,
        owner,
        mimetype: upload.mimetype as string,
        width: upload.width,
        height: upload.height,
        size: upload.size,
        storagePath: key,
        url: upload.is_public ? storage.publicUrl(key) : null,
      });
      if (owner !== undefined) {
        await auditLog(trx, {
          type: 'storage.file_stored_for_user',
          tenantId: upload.tenant_id,
          userId: who.actor.author ?? undefined,
          resourceId: file.id,
          resourceType: 'file',
          metadata: { owner },
        });
      }
      return null;
    });
  });
  if (outcome && outcome !== BUSY) await releaseUpload(who, upload);
  return outcome;
}

/** Give up the claimed upload: its parts, then its row, which gives the quota back. */
export async function dropUpload(who: Uploader, upload: Upload): Promise<FileRefusal | null> {
  try {
    if (upload.storage_path) {
      await getStorage().abortParts(upload.storage_path, upload.store_upload_id);
    }
  } catch (err) {
    await releaseUpload(who, upload);
    return storeFailed('removing an upload', upload, err);
  }
  await asUploader(who, (trx) =>
    inUnitOf(who, trx, upload.tenant_id, () =>
      trx.deleteFrom('zv_uploads').where('id', '=', upload.id).execute(),
    ),
  );
  return null;
}

/**
 * Remove every unit's expired uploads (decision 10): the parts from the store
 * first, then the row. If the store refuses, the row stays for the next sweep.
 * Answers how many went.
 */
export async function sweepExpiredUploads(db: Database): Promise<number> {
  const due = await withEveryTenant(db, (trx) =>
    trx
      .selectFrom('zv_uploads')
      .select(['id', 'tenant_id'])
      .where('expires_at', '<', sql<Date>`now()`)
      .execute(),
  );
  let swept = 0;
  for (const { id, tenant_id } of due) {
    try {
      // Leased, so that a step still storing a part is let finish first. A new
      // one cannot start: an expired upload is not claimed.
      const upload = await withTenantIsolation(tenant_id, (trx) =>
        trx
          .updateTable('zv_uploads')
          .set({ leased_until: LEASE })
          .where('id', '=', id)
          .where('expires_at', '<', sql<Date>`now()`)
          .where((eb) =>
            eb.or([eb('leased_until', 'is', null), eb('leased_until', '<', sql<Date>`now()`)]),
          )
          .returning(['storage_path', 'store_upload_id'])
          .executeTakeFirst(),
      );
      if (!upload) continue;
      if (upload.storage_path) {
        await getStorage().abortParts(upload.storage_path, upload.store_upload_id);
      }
      await withTenantIsolation(tenant_id, (trx) =>
        trx.deleteFrom('zv_uploads').where('id', '=', id).execute(),
      );
      swept++;
    } catch (err) {
      console.warn(`[uploads] expired upload ${id} kept for the next sweep:`, err);
    }
  }
  if (swept > 0) console.log(`[uploads] ${swept} expired upload(s) removed`);
  return swept;
}
