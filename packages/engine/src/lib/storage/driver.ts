/**
 * Pluggable object-storage driver.
 *
 * The engine's file/media routes used to call aws4fetch (S3) directly, so a
 * self-hosted single-node install could not store files without standing up an
 * external S3-compatible object store. This interface abstracts the small
 * surface those routes actually need (put / get / delete / URL) behind a driver,
 * so the DEFAULT is a zero-dependency local-filesystem store (`local`), with the
 * existing S3 path (`s3`) kept for deployments that scale. Mirrors how Directus,
 * Appwrite, Strapi et al. ship a local default + optional cloud adapters.
 */

/**
 * Whether a key lives in an explicit public namespace. Objects are private by
 * default on EVERY driver; only `public/` (the general opt-in, written by
 * `POST /api/storage` with `public=true`) and `media/` (display assets) are
 * public. Every other key (`uploads/…` business files, `backups/…`) is reached
 * only through `signedUrl`.
 *
 * - local: `GET /files/<key>` serves a non-public key only with a valid HMAC.
 * - s3: the operator's bucket policy must allow anonymous GET on `public/*` and
 *   `media/*` ONLY. A bucket that is public-read as a whole serves a private
 *   key to anyone who strips `X-Amz-*` off a presigned link; `probeS3` fails
 *   on such a bucket.
 */
export function isPublicKey(key: string): boolean {
  const k = key.replace(/^\/+/, '');
  return k.startsWith('public/') || k.startsWith('media/');
}

/** `publicUrl` guard: a private key has no public URL, on any driver. */
export function assertPublicKey(key: string): void {
  if (!isPublicKey(key)) {
    throw new Error(
      `storage: "${key}" is not in a public namespace (public/, media/); use signedUrl`,
    );
  }
}

/** Bytes + the content-type to serve them with. */
export interface StorageObject {
  bytes: Uint8Array;
  contentType: string;
  size: number;
}

export interface PutOptions {
  /** MIME type to persist + serve (already content-sniffed by the caller). */
  contentType?: string;
  /** `Content-Disposition` to persist + serve: `attachment; …` for a download-only file. */
  contentDisposition?: string;
}

/** How a signed URL's response is to be served, when it is a download (`servedAs`). */
export interface ServeOverride {
  contentType: string;
  disposition?: string;
}

export interface StorageDriver {
  /** Driver id for diagnostics/logs. */
  readonly kind: 's3' | 'local';

  /**
   * True when the driver can actually store bytes. `local` is always true;
   * `s3` is true only when S3_ENDPOINT is configured. Routes return 503 when
   * false, preserving the previous "Storage not configured" behaviour.
   */
  isConfigured(): boolean;

  /** Store `bytes` under `key` (e.g. "uploads/2026/uuid.pdf"). Overwrites. */
  put(key: string, bytes: Uint8Array, opts?: PutOptions): Promise<void>;

  /** Read the whole object, or null if it does not exist. */
  get(key: string): Promise<StorageObject | null>;

  /** Delete the object. A missing object is a no-op; any other failure throws. */
  delete(key: string): Promise<void>;

  /**
   * A stable URL a browser can GET directly. For `s3` this is the public bucket
   * URL; for `local` it is the engine's own `/files/<key>` route. Only for a
   * key in a public namespace (see `isPublicKey`) — throws for any other key.
   */
  publicUrl(key: string): string;

  /**
   * A time-limited URL for the object. For `s3` this is an aws4fetch presigned
   * GET; for `local` it is `/files/<key>?exp=…&sig=…` (HMAC-verified by the
   * serving route).
   *
   * `served` with a `disposition` makes the response a download whatever the
   * object's own metadata says: `s3` signs `response-content-type` and
   * `response-content-disposition` into the URL; `local` needs nothing, as
   * `/files` decides each response itself.
   */
  signedUrl(key: string, expiresInSec: number, served?: ServeOverride): Promise<string>;

  /**
   * A time-limited URL that accepts a PUT, or null when this store has no such
   * thing.
   *
   * It exists for one caller: uploading a backup off the machine. `put()` cannot
   * do that job — it takes the whole object as a `Uint8Array`, and a backup is
   * the largest file this product produces. The integrity check next door
   * already had to stop doing exactly that; its comment records what it cost.
   *
   * A presigned PUT lets the file be streamed straight from disk, which was
   * measured before this was written: 300 MB uploaded for 35 MB of RSS.
   *
   * `local` returns null, and that is not a gap — the store IS the machine, so
   * "upload the backup to it" is a copy from a directory to itself.
   */
  signedPutUrl(key: string, expiresInSec: number): Promise<string | null>;

  // ── An object written in parts (ADR 0083) ──────────────────────────────
  // Every part but the last has the same size, at least 5 MiB (S3's minimum).
  // Nothing is readable under `key` until `completeParts`.

  /** Open the object. Answers the store's own id for the upload, or null when it has none. */
  beginParts(key: string, opts?: PutOptions): Promise<string | null>;

  /**
   * Store part `index` (from 0), whose first byte is at `offset`. Sent again, it
   * replaces what it stored before. Answers the tag `completeParts` wants back.
   */
  putPart(
    key: string,
    uploadId: string | null,
    index: number,
    offset: number,
    bytes: Uint8Array,
  ): Promise<string>;

  /** Make the object of `size` bytes readable. Repeating it after it succeeded does nothing. */
  completeParts(
    key: string,
    uploadId: string | null,
    tags: string[],
    size: number,
    opts?: PutOptions,
  ): Promise<void>;

  /** Remove the parts, and the object if they already became one. None there is a no-op. */
  abortParts(key: string, uploadId: string | null): Promise<void>;
}
