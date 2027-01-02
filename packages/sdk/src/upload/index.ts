/**
 * A file sent in parts that survive a lost connection: the client of
 * `/api/storage/uploads` (tus 1.0.0). `client.storage.upload` uses it for a
 * file above `UPLOAD_PART_BYTES`; import it where requests go out some other way.
 */

import { ZveltioApiError } from '../errors.js';

/** The engine takes a file by parts of this size; a smaller file goes in one request. */
export const UPLOAD_PART_BYTES = 8 * 1024 * 1024;

/**
 * Whether a file goes in parts. An SVG does not: the engine cleans it whole, so
 * it is one request whatever its size.
 */
export const goesInParts = (file: UploadBytes, name: string): boolean =>
  file.size > UPLOAD_PART_BYTES && !/\.svg$/i.test(name);

/** Two parts a request: few requests for a large file, little sent again after a cut. */
const REQUEST_BYTES = 2 * UPLOAD_PART_BYTES;
/** Tries with no byte gained before giving up; the waits add up to about four minutes. */
const TRIES = 12;

/** Sends one request to the engine, signed in; answers whatever came back. */
export type UploadSend = (
  path: string,
  init: { method: string; headers: Record<string, string>; body?: Blob },
) => Promise<Response>;

/** What is sent: a `Blob`, or anything of a known size whose ranges are read one at a time. */
export type UploadBytes = Pick<Blob, 'size' | 'type' | 'slice'>;

export interface UploadInPartsOptions {
  name: string;
  folderId?: string;
  /** Store it under a public address. */
  isPublic?: boolean;
  /** The unit the file lands in, as in `client.storage.upload`. */
  tenantId?: string;
  /** With `tenantId`, as in `client.storage.upload`. */
  collection?: string;
  /** Store it as this user's: an import, by an instance administrator. */
  owner?: string;
  /**
   * The engine opened the upload, and has no byte of it yet. `id` is the
   * upload's, and the file's once it is whole. Waited for: one that throws gives
   * the upload up, so an id kept here is never that of a file nobody knows of.
   */
  onOpened?: (id: string) => void | Promise<void>;
  /**
   * An upload opened earlier, by the id `onOpened` gave, in a run that stopped:
   * it goes on from what the engine kept, and is not sent again if it is whole.
   * One the engine no longer has is opened anew (`onOpened`).
   */
  resume?: string;
  /** After each request: bytes the engine holds, of `total`. */
  onProgress?: (sent: number, total: number) => void;
  /** Gives the upload up. */
  signal?: AbortSignal;
  /** The first wait before trying again, doubled each time up to 30 s. */
  retryMs?: number;
}

/** The stored file's row; only `id` and what was sent, for a key that may store but not read. */
export type UploadedFile = { id: string } & Record<string, unknown>;

const base64 = (text: string): string =>
  btoa(Array.from(new TextEncoder().encode(text), (b) => String.fromCharCode(b)).join(''));

/** What may pass by itself: the engine or its store is away, the row is held, too many requests. */
const passes = (status: number) => status === 423 || status === 429 || status >= 500;

/**
 * Upload `file` in parts. A lost connection or a busy engine is waited out and
 * the upload goes on from what the engine kept; a refusal throws
 * `ZveltioApiError`. What is given up is removed from the engine.
 */
export async function uploadInParts(
  send: UploadSend,
  file: UploadBytes,
  options: UploadInPartsOptions,
): Promise<{ file: UploadedFile }> {
  const { signal, retryMs = 500 } = options;
  const tus = { 'Tus-Resumable': '1.0.0' };
  let failures = 0;

  const wait = (ms: number) =>
    new Promise<void>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
      };
      const stop = () => {
        done();
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        done();
        resolve();
      }, ms);
      signal?.addEventListener('abort', stop);
      if (signal?.aborted) stop();
    });

  /** The answer, or null once a failure that may pass has been waited out. */
  const attempt = async (...request: Parameters<UploadSend>): Promise<Response | null> => {
    signal?.throwIfAborted();
    let failure: unknown;
    let after = 0;
    try {
      const res = await send(...request);
      if (res.ok || res.status === 409) return res;
      failure = await ZveltioApiError.fromResponse(res);
      if (!passes(res.status)) throw failure;
      after = Number(res.headers.get('retry-after')) * 1000 || 0;
    } catch (err) {
      if (err instanceof ZveltioApiError && !passes(err.status)) throw err;
      failure = err;
    }
    if (++failures >= TRIES) throw failure;
    await wait(Math.max(after, Math.min(retryMs * 2 ** (failures - 1), 30_000)));
    return null;
  };

  const metadata = Object.entries({
    filename: options.name,
    filetype: file.type,
    folder_id: options.folderId,
    public: options.isPublic ? 'true' : undefined,
    tenant_id: options.tenantId,
    collection: options.collection,
    owner: options.owner,
  })
    .filter((e): e is [string, string] => !!e[1])
    .map(([key, value]) => `${key} ${base64(value)}`)
    .join(',');
  /** Where the upload `options.resume` stands, or null when it cannot go on. */
  const resumed = async (at: string): Promise<{ offset: number; whole: boolean } | null> => {
    let head: Response | null = null;
    try {
      while (!head) head = await attempt(at, { method: 'HEAD', headers: tus });
    } catch (err) {
      if (err instanceof ZveltioApiError && err.status === 404) return null;
      throw err;
    }
    const kept = Number(head.headers.get('upload-offset'));
    const length = Number(head.headers.get('upload-length'));
    if (kept === length) return { offset: kept, whole: true };
    if (length === file.size) return { offset: kept, whole: false };
    // Opened for other bytes than these.
    await send(at, { method: 'DELETE', headers: tus });
    return null;
  };

  // A file for a row another unit shares names both at every step, a resumed one too.
  const shared =
    options.tenantId && options.collection
      ? `?${new URLSearchParams({ tenant_id: options.tenantId, collection: options.collection })}`
      : '';
  const before = options.resume
    ? await resumed(`/api/storage/uploads/${encodeURIComponent(options.resume)}${shared}`)
    : null;
  let id = before ? options.resume : undefined;
  let query = before ? shared : '';
  let offset = before?.offset ?? 0;
  const whole = before?.whole ?? false;
  if (!before) {
    failures = 0;
    // Not tried again when its answer is lost: whether it was opened is not
    // known, and a second one would hold the quota twice.
    let opened: Response | null = null;
    while (!opened) {
      signal?.throwIfAborted();
      const res = await send('/api/storage/uploads', {
        method: 'POST',
        headers: { ...tus, 'Upload-Length': String(file.size), 'Upload-Metadata': metadata },
      });
      if (res.ok) opened = res;
      else if (res.status !== 429 || ++failures >= TRIES)
        throw await ZveltioApiError.fromResponse(res);
      else await wait(Math.max(Number(res.headers.get('retry-after')) * 1000 || 0, retryMs));
    }
    const [name, named] = opened.headers.get('location')?.split('/').pop()?.split('?') ?? [];
    id = name;
    query = named ? `?${named}` : '';
  }
  if (!id) throw new Error('The engine did not name the upload (Location)');
  const path = `/api/storage/uploads/${id}${query}`;

  try {
    if (!before) await options.onOpened?.(id);
    let known = true;
    while (!whole && offset < file.size) {
      if (!known) {
        const head = await attempt(path, { method: 'HEAD', headers: tus });
        if (!head) continue;
        const kept = Number(head.headers.get('upload-offset'));
        if (kept > offset) failures = 0;
        offset = kept;
        known = true;
        continue;
      }
      const res = await attempt(path, {
        method: 'PATCH',
        headers: {
          ...tus,
          'Upload-Offset': String(offset),
          'Content-Type': 'application/offset+octet-stream',
        },
        body: file.slice(offset, offset + REQUEST_BYTES) as Blob,
      });
      if (!res || res.status === 409) {
        // Where it stands is the engine's to say.
        known = false;
        if (res && ++failures >= TRIES) throw await ZveltioApiError.fromResponse(res);
        continue;
      }
      offset = Number(res.headers.get('upload-offset'));
      failures = 0;
      options.onProgress?.(offset, file.size);
    }
  } catch (err) {
    // Without this it would hold its size of the quota for a day.
    await send(path, { method: 'DELETE', headers: tus }).catch(() => undefined);
    throw err;
  }

  const unit =
    query || (options.tenantId ? `?tenant_id=${encodeURIComponent(options.tenantId)}` : '');
  const row = await send(`/api/storage/${id}${unit}`, { method: 'GET', headers: {} }).catch(
    () => null,
  );
  if (row?.ok) return row.json();
  return {
    file: { id, original_name: options.name, size: file.size, mimetype: file.type },
  };
}
