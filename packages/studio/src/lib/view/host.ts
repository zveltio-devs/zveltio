/**
 * The Console as the front end that draws extension views: the kit's renderer
 * (`@zveltio/ui/view`) asks it for words, the engine, notices and links. Every
 * module here that uses the renderer imports this one first.
 */
import { goto } from '$app/navigation';
import { resolve } from '$app/paths';
import { setViewHost } from '@zveltio/ui/view/host';
import { api, dataApi, uploadFile } from '#lib/api.js';
import { auth } from '#lib/auth.svelte.js';
import { studioApi } from '#lib/extension-api.svelte.js';
import { i18n, labelText, m } from '#lib/i18n.svelte.js';
import { mapTiles } from '#lib/map-tiles.js';
import { formatSettings } from '#lib/stores/format.svelte.js';
import { realtime } from '#lib/stores/realtime.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';

// Getters: `auth` imports `api`, and the locale, the user and the formats are read as they are now.
setViewHost({
  get words() {
    return m;
  },
  get locale() {
    return i18n.locale;
  },
  label: (text) => labelText(text),
  get api() {
    return api;
  },
  get data() {
    return dataApi;
  },
  upload: (file) => uploadFile(file),
  notify: { success: (text) => void toast.success(text), error: (text) => void toast.error(text) },
  get userId() {
    return auth.user?.id as string | undefined;
  },
  open: (path) => void goto(resolve(path.slice(1))),
  onRecords: (collection, changed) => realtime.onCollection(collection, changed),
  mapTiles: () => mapTiles(),
  get format() {
    return formatSettings();
  },
  alterForm: (id, schema, ctx) => studioApi.applyFormAlters(id, schema, ctx),
});
