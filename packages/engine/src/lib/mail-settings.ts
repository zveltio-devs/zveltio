/**
 * The mail server an instance administrator saved in Settings (`smtp_*` rows of
 * `zv_settings`), loaded into the engine's one SMTP transport (`lib/email.ts`).
 *
 * Read at boot, after every write here, and every 30 s, so a change made on
 * another instance arrives without a restart. The environment's `SMTP_HOST`
 * wins over all of it: `lib/email.ts` decides that.
 */

import type { Database } from '../db/index.js';
import { decryptField } from './data/index.js';
import { type SmtpSettings, setSmtpSettings } from './email.js';
import { keyList } from './security/index.js';

export const SMTP_PASS_KEY = 'smtp_pass';

/** Where the password lives, for its `enc:v2:` envelope (ADR 0059): an instance setting. */
export const SMTP_PASS_AAD = {
  tenant: '',
  collection: '$settings',
  field: SMTP_PASS_KEY,
  record: SMTP_PASS_KEY,
} as const;

const TEXT_KEYS = ['smtp_host', 'smtp_user', 'smtp_from', SMTP_PASS_KEY] as const;
const MAIL_KEYS: readonly string[] = [...TEXT_KEYS, 'smtp_port', 'smtp_secure'];

export function isMailKey(key: string): boolean {
  return MAIL_KEYS.includes(key);
}

/** Why `value` cannot be stored under a mail key, or null. Null and '' both mean "not set". */
export function mailSettingProblem(key: string, value: unknown): string | null {
  if (value === null || value === '') return null;
  if (key === 'smtp_port') {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535
      ? null
      : 'Setting "smtp_port" must be a whole number from 1 to 65535.';
  }
  if (key === 'smtp_secure') {
    return typeof value === 'boolean' ? null : 'Setting "smtp_secure" must be true or false.';
  }
  if (typeof value !== 'string') return `Setting "${key}" must be text.`;
  return key === SMTP_PASS_KEY && !keyList('field').currentOk
    ? 'The mail password is stored encrypted, and FIELD_ENCRYPTION_KEY is not set: set it (`openssl rand -hex 32`) and restart.'
    : null;
}

export async function refreshMailSettings(db: Database): Promise<void> {
  const rows = await db
    .selectFrom('zv_settings')
    .select(['key', 'value'])
    .where('key', 'in', MAIL_KEYS)
    .execute();
  const stored = new Map(rows.map((r) => [r.key, r.value as unknown]));
  const text = (key: (typeof TEXT_KEYS)[number]): string => {
    const v = stored.get(key);
    return typeof v === 'string' ? v.trim() : '';
  };
  const port = stored.get('smtp_port');
  const pass = stored.get(SMTP_PASS_KEY);
  const next: SmtpSettings = {
    host: text('smtp_host'),
    port: typeof port === 'number' ? port : 587,
    tls: stored.get('smtp_secure') === true,
    user: text('smtp_user'),
    pass: typeof pass === 'string' ? await decryptField(pass, SMTP_PASS_AAD) : '',
    from: text('smtp_from'),
  };
  setSmtpSettings(next.host ? next : null);
}

/** At boot: load once, then every 30 s. A failed load keeps the last values. */
export async function startMailSettingsRefresh(db: Database): Promise<void> {
  const load = () =>
    refreshMailSettings(db).catch((err: Error) =>
      console.warn(`[mail] settings not loaded, keeping the last ones: ${err.message}`),
    );
  await load();
  setInterval(load, 30_000).unref();
}
