/**
 * What the App is called and where it is served, for a mail the engine writes.
 * `SITE_URL` in the environment wins over the address saved in Settings; with
 * neither, it is the engine's own address, which serves the App too.
 */

import type { Database } from '../db/index.js';

export async function siteIdentity(db: Database): Promise<{ name: string; url: string }> {
  const rows = await db
    .selectFrom('zv_settings')
    .select(['key', 'value'])
    .where('key', 'in', ['app_name', 'site_url'])
    .execute();
  const text = (key: string): string => {
    const value: unknown = rows.find((r) => r.key === key)?.value;
    return typeof value === 'string' ? value.trim() : '';
  };
  const url =
    process.env.SITE_URL ||
    text('site_url') ||
    process.env.BETTER_AUTH_URL ||
    `http://localhost:${process.env.PORT || '3000'}`;
  // One line: the name goes into a mail subject.
  const name = text('app_name').replace(/\s+/g, ' ') || 'Zveltio';
  return { name, url: url.replace(/\/+$/, '') };
}
