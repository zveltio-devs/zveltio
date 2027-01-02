/**
 * Local-filesystem storage driver — the zero-dependency DEFAULT for self-hosted
 * single-node installs. Objects are files under STORAGE_LOCAL_DIR; the engine
 * serves them from its own `GET /files/<key>` route (see routes/files.ts).
 *
 * - Writes are atomic (temp file + rename) so a crash mid-upload never leaves a
 *   half-written object.
 * - Content-type is persisted in a `<file>.meta` sidecar (survives restarts).
 * - Keys are confined under the root (path-traversal is rejected).
 * - `signedUrl` is an HMAC over `key|exp` (secret = BETTER_AUTH_SECRET), which
 *   the serving route verifies — the local equivalent of an S3 presigned URL.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { BACKUP_FOLDER, storageConfig } from './config.js';
import {
  assertPublicKey,
  type PutOptions,
  type StorageDriver,
  type StorageObject,
} from './driver.js';
import { currentAuthSecret } from '../security/index.js';

export function localRoot(): string {
  return resolve(storageConfig().localDir);
}

/** Resolve `key` under the root, rejecting traversal (`..`, absolute escapes). */
export function safeLocalPath(key: string): string {
  const root = localRoot();
  const full = resolve(root, key.replace(/^\/+/, ''));
  if (full !== root && !full.startsWith(root + sep)) {
    throw new Error(`storage: key escapes the storage root: ${key}`);
  }
  // A backup holds every tenant's rows: no key, signed or not, names one.
  const backups = join(root, BACKUP_FOLDER);
  if (full === backups || full.startsWith(backups + sep)) {
    throw new Error(`storage: key is in the backup directory: ${key}`);
  }
  return full;
}

/** The `<file>.meta` sidecar `put` writes: the content-type, then any Content-Disposition. */
export async function readLocalMeta(
  full: string,
): Promise<{ contentType: string; contentDisposition?: string }> {
  const meta = Bun.file(`${full}.meta`);
  const [type, disposition] = (await meta.exists()) ? (await meta.text()).split('\n') : [];
  return {
    contentType: type?.trim() || 'application/octet-stream',
    contentDisposition: disposition?.trim() || undefined,
  };
}

function urlSecret(): string {
  const s = currentAuthSecret();
  if (!s) throw new Error('storage(local): BETTER_AUTH_SECRET is required to sign file URLs');
  return s;
}

/** HMAC-SHA256(key|exp) → hex. Shared by signedUrl + the serving route. */
export function signKey(key: string, exp: number): string {
  return createHmac('sha256', urlSecret()).update(`${key}|${exp}`).digest('hex');
}

/** The engine's own address for a stored object (`routes/files.ts`). */
export function engineFileUrl(key: string): string {
  return `${baseUrl()}/files/${key.replace(/^\/+/, '')}`;
}

/** The same address, good for `expiresInSec`. */
export function signedEngineFileUrl(key: string, expiresInSec: number): string {
  const exp = Math.floor(Date.now() / 1000) + expiresInSec;
  return `${engineFileUrl(key)}?exp=${exp}&sig=${signKey(key.replace(/^\/+/, ''), exp)}`;
}

/** Constant-time verify of a `/files` signed request. Returns true if valid + unexpired. */
export function verifySignedKey(key: string, exp: number, sig: string): boolean {
  if (!Number.isFinite(exp) || exp * 1000 < Date.now()) return false;
  const expected = signKey(key, exp);
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(sig, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

function baseUrl(): string {
  const explicit = process.env.BASE_URL || process.env.BETTER_AUTH_URL;
  if (explicit) return explicit.replace(/\/$/, '');
  return `http://localhost:${process.env.PORT || '3000'}`;
}

export class LocalDriver implements StorageDriver {
  readonly kind = 'local' as const;

  isConfigured(): boolean {
    return true; // local disk is always available
  }

  async put(key: string, bytes: Uint8Array, opts?: PutOptions): Promise<void> {
    const full = safeLocalPath(key);
    await mkdir(dirname(full), { recursive: true });
    // Atomic: write a temp sibling, then rename over the target.
    const tmp = `${full}.tmp-${randomBytes(6).toString('hex')}`;
    await Bun.write(tmp, bytes);
    await rename(tmp, full);
    await this.writeMeta(full, opts);
  }

  /** Line 1 the content-type, line 2 (when given) the Content-Disposition. */
  private async writeMeta(full: string, opts?: PutOptions): Promise<void> {
    const meta = [opts?.contentType || 'application/octet-stream', opts?.contentDisposition];
    await Bun.write(`${full}.meta`, meta.filter(Boolean).join('\n'));
  }

  // The parts are one file beside the target, renamed over it at the end.

  async beginParts(key: string): Promise<null> {
    const full = safeLocalPath(key);
    await mkdir(dirname(full), { recursive: true });
    await Bun.write(`${full}.parts`, '');
    return null;
  }

  async putPart(
    key: string,
    _uploadId: string | null,
    _index: number,
    offset: number,
    bytes: Uint8Array,
  ): Promise<string> {
    const file = await open(`${safeLocalPath(key)}.parts`, 'r+');
    try {
      let done = 0;
      while (done < bytes.length) {
        done += (await file.write(bytes, done, bytes.length - done, offset + done)).bytesWritten;
      }
      // The caller records the part as kept: a power cut must not take it back.
      await file.datasync();
    } finally {
      await file.close();
    }
    return '';
  }

  async completeParts(
    key: string,
    _uploadId: string | null,
    _tags: string[],
    size: number,
    opts?: PutOptions,
  ): Promise<void> {
    const full = safeLocalPath(key);
    const parts = await stat(`${full}.parts`).catch(() => null);
    if (!parts) {
      if ((await this.head(key))?.size === size) return;
      throw new Error(`storage(local): the parts of ${key} are gone`);
    }
    if (parts.size !== size) {
      throw new Error(`storage(local): ${key} has ${parts.size} bytes of ${size}`);
    }
    await this.writeMeta(full, opts);
    await rename(`${full}.parts`, full);
  }

  async abortParts(key: string): Promise<void> {
    await rm(`${safeLocalPath(key)}.parts`, { force: true });
    await this.delete(key);
  }

  async get(key: string): Promise<StorageObject | null> {
    const full = safeLocalPath(key);
    const file = Bun.file(full);
    if (!(await file.exists())) return null;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const { contentType } = await readLocalMeta(full);
    return { bytes, contentType, size: bytes.length };
  }

  async delete(key: string): Promise<void> {
    const full = safeLocalPath(key);
    // `force: true` already makes a missing object a no-op, so a rejection here
    // is a REAL failure (EACCES, EPERM, EROFS). Swallowing it made the route
    // answer `{"success":true}` and drop the row while the bytes stayed on disk,
    // still reachable through the signed URL issued at upload.
    await rm(full, { force: true });
    await rm(`${full}.meta`, { force: true });
  }

  publicUrl(key: string): string {
    assertPublicKey(key);
    return engineFileUrl(key);
  }

  /**
   * Null, always. The local store IS this machine, so "upload the backup to it"
   * would copy a file into the directory it already lives in — which is not an
   * off-site copy, and pretending otherwise is the thing this whole area kept
   * doing.
   */
  async signedPutUrl(_key: string, _expiresInSec: number): Promise<string | null> {
    return null;
  }

  async signedUrl(key: string, expiresInSec: number): Promise<string> {
    return signedEngineFileUrl(key, expiresInSec);
  }

  /** Cheap existence/size probe (used by tests). */
  async head(key: string): Promise<{ size: number } | null> {
    try {
      const s = await stat(safeLocalPath(key));
      return { size: s.size };
    } catch {
      return null;
    }
  }
}

// Re-export for the serving route without importing the class.
export { join as joinPath };
