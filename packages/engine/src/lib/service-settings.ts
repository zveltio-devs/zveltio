/**
 * The settings of `zv_settings` that open or close what the instance takes
 * in: `maintenance_mode` (`middleware/maintenance.ts`), `two_factor_enabled`
 * (`middleware/second-factor.ts`), `breached_password_check` (new passwords,
 * `lib/auth.ts`), `email_code_sign_in` (`lib/email-code.ts`) and `allowed_file_types` (uploads by people,
 * `routes/storage.ts` and `lib/resumable-uploads.ts`).
 *
 * Read at boot, after every write here, and every 30 s, so a change made on
 * another instance arrives without a restart.
 */

import type { Database } from '../db/index.js';

const KEYS = [
  'maintenance_mode',
  'two_factor_enabled',
  'breached_password_check',
  'email_code_sign_in',
  'allowed_file_types',
] as const;

let maintenance = false;
let secondFactor = false;
let breachedCheck = false;
let emailCode = false;
/** Extensions a person may upload; empty means any. */
let fileTypes: readonly string[] = [];

export function isServiceKey(key: string): boolean {
  return (KEYS as readonly string[]).includes(key);
}

export const inMaintenance = (): boolean => maintenance;
/** Must every session have proven a second factor (ADR 0087)? */
export const secondFactorRequired = (): boolean => secondFactor;

/** Is a new password looked up among the known breached ones, online? */
export const breachedPasswordCheck = (): boolean => breachedCheck;

/** May a person sign in with a code sent to their address? */
export const emailCodeSignIn = (): boolean => emailCode;

const EXTENSION = /^[a-z0-9]{1,16}$/;
const isTypeList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === 'string' && EXTENSION.test(v));

/** Why `value` cannot be stored under one of these keys, or null. Null means "not set". */
export function serviceSettingProblem(key: string, value: unknown): string | null {
  if (value === null) return null;
  if (key !== 'allowed_file_types') {
    return typeof value === 'boolean' ? null : `Setting "${key}" must be true or false.`;
  }
  return isTypeList(value)
    ? null
    : 'Setting "allowed_file_types" must be a list of file extensions in lower case and without the dot, such as ["pdf", "jpg"]. An empty list allows any type.';
}

/** Why a file of this name is not taken, or null. The name decides; its bytes decide how it is served. */
export function fileTypeRefusal(name: string): string | null {
  if (fileTypes.length === 0) return null;
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  return fileTypes.includes(ext)
    ? null
    : `This file type is not allowed. Allowed: ${fileTypes.join(', ')}.`;
}

export async function refreshServiceSettings(db: Database): Promise<void> {
  const rows = await db
    .selectFrom('zv_settings')
    .select(['key', 'value'])
    .where('key', 'in', KEYS)
    .execute();
  const stored = new Map(rows.map((r) => [r.key, r.value as unknown]));
  maintenance = stored.get('maintenance_mode') === true;
  breachedCheck = stored.get('breached_password_check') === true;
  emailCode = stored.get('email_code_sign_in') === true;
  const types = stored.get('allowed_file_types');
  fileTypes = isTypeList(types) ? types : [];
  const demanded = secondFactor;
  secondFactor = stored.get('two_factor_enabled') === true;
  // The gate meets new requests; what is already open here is closed by the sweep
  // (`stillAuthenticated`), on each instance as it learns of the change.
  if (secondFactor && !demanded) {
    const { revalidateSockets } = await import('./tenancy/index.js');
    revalidateSockets('principals');
  }
}

/** At boot: load once, then every 30 s. A failed load keeps the last values. */
export async function startServiceSettingsRefresh(db: Database): Promise<void> {
  const load = () =>
    refreshServiceSettings(db).catch((err: Error) =>
      console.warn(`[settings] service settings not loaded, keeping the last ones: ${err.message}`),
    );
  await load();
  setInterval(load, 30_000).unref();
}
