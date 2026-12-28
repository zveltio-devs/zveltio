/**
 * Single source of storage configuration.
 *
 * Resolves the driver + S3 settings from environment variables, with an
 * optional DB overlay (the `storage` row in zv_settings) layered on top so an
 * admin can configure/point-at object storage from the Studio without editing
 * env files. The overlay wins when present (admin intent); env is the base +
 * fallback for anything the overlay leaves unset.
 *
 * Drivers + `getStorage()` read exclusively from here, so a settings change
 * takes effect after `setStorageOverlay()` (which also resets the cached
 * driver).
 */

import { join } from 'node:path';

export interface S3Settings {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  region: string;
  bucket: string;
  publicUrl: string;
}

export interface StorageConfig {
  driver: 's3' | 'local';
  localDir: string;
  s3: S3Settings;
}

/** DB overlay (subset of config). Empty until `setStorageOverlay` is called. */
let _overlay: Partial<{ driver: string; localDir: string; s3: Partial<S3Settings> }> = {};

/** Callback the index registers so changing config drops the cached driver. */
let _onChange: (() => void) | null = null;
export function _registerStorageOnChange(fn: () => void): void {
  _onChange = fn;
}

/** Apply the DB overlay (from zv_settings). Pass `{}` to clear it. */
export function setStorageOverlay(
  overlay: Partial<{ driver: string; localDir: string; s3: Partial<S3Settings> }>,
): void {
  _overlay = overlay ?? {};
  _onChange?.();
}

/**
 * Default local storage directory. Install-relative (`<cwd>/storage`) rather
 * than an absolute `/var/lib/...` the running user often can't create: the
 * systemd service runs from the install dir (WorkingDirectory=/opt/zveltio) and
 * owns it, so `/opt/zveltio/storage` is writable without root. Docker/helm set
 * STORAGE_LOCAL_DIR explicitly and override this.
 */
function defaultLocalDir(): string {
  return join(process.cwd(), 'storage');
}

/** Where backups land without `BACKUP_DIR`: a folder of the storage root no object key reaches. */
export const BACKUP_FOLDER = '.backups';

/**
 * The directory of the backup archives. The default is in the local storage
 * directory because every install keeps that one (a Docker volume, the systemd
 * unit's `ReadWritePaths`). It was `/tmp`, which a native install loses at each
 * restart (`PrivateTmp`) and a container each time it is made again. Read at
 * each call: a test sets the variables after the first import.
 */
export function backupDir(): string {
  return (
    process.env.BACKUP_DIR ||
    join(process.env.STORAGE_LOCAL_DIR || defaultLocalDir(), BACKUP_FOLDER)
  );
}

/**
 * Whether only this server, or its containers, reach an address: `localhost`,
 * `127.*`, a name without a dot (`http://storage:8333`), or one of a private
 * network (`*.svc`, `*.local`, `*.internal`). An object store there cannot be the
 * one a browser is sent to; should a browser reach it, the engine serves it just as well.
 */
export function isInternalAddress(address: string): boolean {
  if (!URL.canParse(address)) return false;
  const host = new URL(address).hostname.toLowerCase();
  return (
    host === '[::1]' ||
    host.startsWith('127.') ||
    !/[.:]/.test(host) ||
    /\.(svc|local|internal)$/.test(host)
  );
}

/** The effective, merged storage configuration. */
export function storageConfig(): StorageConfig {
  const env = process.env;
  const o = _overlay;
  const s3: S3Settings = {
    endpoint: (o.s3?.endpoint ?? env.S3_ENDPOINT ?? '').trim(),
    accessKey: o.s3?.accessKey ?? env.S3_ACCESS_KEY ?? '',
    secretKey: o.s3?.secretKey ?? env.S3_SECRET_KEY ?? '',
    region: o.s3?.region || env.S3_REGION || 'us-east-1',
    bucket: o.s3?.bucket || env.S3_BUCKET || 'zveltio',
    publicUrl: (o.s3?.publicUrl ?? env.S3_PUBLIC_URL ?? '').trim(),
  };

  const explicit = (o.driver || env.STORAGE_DRIVER || '').toLowerCase();
  const driver: 's3' | 'local' =
    explicit === 's3' || explicit === 'local' ? explicit : s3.endpoint ? 's3' : 'local';

  return {
    driver,
    localDir: o.localDir || env.STORAGE_LOCAL_DIR || defaultLocalDir(),
    s3,
  };
}
