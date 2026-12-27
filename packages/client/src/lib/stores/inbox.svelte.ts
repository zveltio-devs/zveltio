/**
 * How many notifications the signed-in person has not read: the number beside
 * the link in the workspace. Read again when a page opens, when the tab comes
 * back to the front and once a minute while it is there, so a person who stays
 * on one page still sees a new one.
 */

import { client } from '#lib/zveltio.js';

const EVERY_MS = 60_000;
let unread = $state(0);

export const inbox = {
  get unread() {
    return unread;
  },
  /** What a page that has just read the inbox already knows. */
  set unread(count: number) {
    unread = count;
  },
  async refresh(): Promise<void> {
    try {
      unread = (await client.notifications.list({ limit: 1 })).stats.unread;
    } catch {
      // The number stays as it was; the page itself says why it cannot be read.
    }
  },
  /** Keep the number fresh; answers how to stop. */
  watch(): () => void {
    const look = () => {
      if (document.visibilityState === 'visible') void inbox.refresh();
    };
    const timer = setInterval(look, EVERY_MS);
    document.addEventListener('visibilitychange', look);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', look);
    };
  },
};
