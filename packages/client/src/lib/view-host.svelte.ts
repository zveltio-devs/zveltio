import { goto } from '$app/navigation';
import { ZveltioApiError, ZveltioRealtime } from '@zveltio/sdk';
import { dataApiOf } from '@zveltio/ui/view/data-api';
import { setViewHost, type StoredFile, type ViewApi } from '@zveltio/ui/view/host';
import { withReasons } from '@zveltio/ui/view/reasons';
import { toast } from '@zveltio/ui/toast';
import { extensions } from '#lib/extensions.svelte.js';
import { i18n, m } from '#lib/i18n.svelte.js';
import { read, write } from '#lib/offline-writes.svelte.js';
import { mapTiles } from '#lib/map-tiles.js';
import { StepUpCancelled } from '#lib/step-up.svelte.js';
import { namedTenant } from '#lib/tenant.js';
import { client, ENGINE_URL } from '#lib/zveltio.js';

/**
 * The App as the front end that draws extension views: the kit's renderer
 * (`@zveltio/ui/view`) asks it for words, the engine, notices and links.
 */

/** Who is signed in and how the organization writes dates; the workspace layout sets both. */
export const reader = $state<{
  id: string | undefined;
  dates: { timezone?: string; dateFormat?: string };
}>({ id: undefined, dates: {} });

/** A label an extension wrote: its own message, one of the shared words, else the text itself. */
export function labelText(text?: string): string {
  if (!text) return '';
  if (Object.hasOwn(extensions.messages, text)) return extensions.messages[text];
  return m[text]?.() ?? text;
}

/** A refusal in words to show: the engine's text with each field's reason. */
async function worded<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (e) {
    if (e instanceof StepUpCancelled) throw new Error(m['common.failed']());
    if (e instanceof ZveltioApiError) throw new Error(withReasons(e.detail, e.errors) || e.message);
    throw e;
  }
}
const api: ViewApi = {
  get: (path) => worded(read(path, () => client.get(path))),
  post: (path, body) => worded(write('POST', path, body, (to) => client.post(to, body))),
  patch: (path, body) => worded(write('PATCH', path, body, (to) => client.patch(to, body))),
  delete: (path, body) => worded(write('DELETE', path, body, (to) => client.delete(to, body))),
};

/** One socket, opened by the first view that follows a collection and closed by the last. */
let socket: ZveltioRealtime | null = null;
let following = 0;
function onRecords(collection: string, changed: () => void): () => void {
  if (!socket) {
    socket = new ZveltioRealtime(ENGINE_URL, { tenant: namedTenant });
    socket.connect();
  }
  following++;
  const stop = socket.subscribe(collection, changed);
  return () => {
    stop();
    if (--following > 0) return;
    socket?.disconnect();
    socket = null;
  };
}

setViewHost({
  words: m as never,
  get locale() {
    return i18n.locale;
  },
  label: labelText,
  api,
  data: dataApiOf(api),
  upload: async (file, { folderId, onProgress } = {}) =>
    (await worded(client.storage.upload(file, folderId, { onProgress })))
      .file as unknown as StoredFile,
  notify: {
    success: (text) => void toast.show(text, 'success'),
    error: (text) => void toast.show(text, 'error'),
  },
  get userId() {
    return reader.id;
  },
  open: (path) => void goto(path),
  onRecords,
  mapTiles: async () => mapTiles(),
  get format() {
    return {
      language: i18n.locale,
      timezone: reader.dates.timezone,
      date_format: reader.dates.dateFormat,
    };
  },
});
