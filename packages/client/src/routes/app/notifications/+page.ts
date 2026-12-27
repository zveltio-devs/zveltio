import { error } from '@sveltejs/kit';
import { ZveltioApiError } from '@zveltio/sdk';
import { client } from '#lib/zveltio.js';
import type { PageLoad } from './$types';

const LIMIT = 20;

/** The signed-in person's notifications: `?unread=1` for the unread ones, `?page=`. */
export const load: PageLoad = async ({ url, depends }) => {
  depends('app:notifications');
  const unreadOnly = url.searchParams.get('unread') === '1';
  const page = Math.max(1, Math.trunc(Number(url.searchParams.get('page'))) || 1);
  try {
    const inbox = await client.notifications.list({ unreadOnly, page, limit: LIMIT });
    return { ...inbox, unreadOnly, page, limit: LIMIT };
  } catch (err) {
    if (err instanceof ZveltioApiError) error(err.status, err.message);
    throw err;
  }
};
