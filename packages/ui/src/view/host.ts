/**
 * What the front end that draws extension views gives them (ADR 0042: the views
 * are data and each front end draws them). The renderer is one, in the kit; how
 * it reaches the engine, which words it uses and where a link leads belong to
 * the Console or the App, which calls `setViewHost` once, before it draws.
 */
import { type DateStyle, dateTimeText, dayText, fromWallClock, todayIn } from '../dates.js';
import type { DataApi } from './data-api.js';

/** The words the views use. A front end's catalogue has each of them. */
export type ViewWord =
  | 'common.add'
  | 'common.cancel'
  | 'common.clear'
  | 'common.close'
  | 'common.confirm'
  | 'common.delete'
  | 'common.deleteFailed'
  | 'common.done'
  | 'common.edit'
  | 'common.failed'
  | 'common.filter.all'
  | 'common.keptIfEmpty'
  | 'common.loading'
  | 'common.new'
  | 'common.next'
  | 'common.no'
  | 'common.noResults'
  | 'common.open'
  | 'common.prev'
  | 'common.rangeOf'
  | 'common.remove'
  | 'common.rename'
  | 'common.required'
  | 'common.save'
  | 'common.saveFailed'
  | 'common.saved'
  | 'common.search'
  | 'common.upload'
  | 'common.uploadFailed'
  | 'common.uploading'
  | 'common.yes'
  | 'ext.confirmDelete'
  | 'ext.loadFailed'
  | 'ext.recordGone'
  | 'ext.reveal.note'
  | 'ext.reveal.title'
  | 'extPage.renderFailed'
  | 'storage.chooseStored'
  | 'storage.deleteFolderMsg'
  | 'storage.deleteMsg'
  | 'storage.folder'
  | 'storage.folderEmpty'
  | 'storage.folderName'
  | 'storage.makePersonal'
  | 'storage.makeShared'
  | 'storage.newFolder'
  | 'storage.noFolder'
  | 'storage.quota'
  | 'storage.showMore'
  | 'storage.topLevel'
  | 'val.invalidLocation'
  | 'val.invalidVector'
  | 'view.chart.avg'
  | 'view.chart.hidden'
  | 'view.chart.max'
  | 'view.chart.min'
  | 'view.chart.other'
  | 'view.chart.table'
  | 'view.chart.truncated'
  | 'view.chat.empty'
  | 'view.chat.new'
  | 'view.chat.send'
  | 'view.chat.write'
  | 'view.editor.bold'
  | 'view.editor.bulletList'
  | 'view.editor.italic'
  | 'view.editor.numberedList'
  | 'view.imagesBlocked'
  | 'view.loadAllFirst'
  | 'view.loadMore'
  | 'view.moveDown'
  | 'view.moveTo'
  | 'view.moveUnderOwn'
  | 'view.moveUp'
  | 'view.noAccess'
  | 'view.none'
  | 'view.notDrawn'
  | 'view.report'
  | 'view.reportDenied'
  | 'view.reportTotals'
  | 'view.richText'
  | 'view.saveExcel'
  | 'view.selectFirst'
  | 'view.showImages'
  | 'view.showReport'
  | 'view.today'
  | 'view.tooMany'
  | 'view.truncated'
  | 'view.unknownView';

export type ViewWords = Record<ViewWord, (params?: Record<string, unknown>) => string>;

export interface MapTiles {
  url: string;
  /** Escaped: Leaflet's `attribution` option is HTML, the setting is text. */
  attribution: string;
}

/** A stored file, as the storage routes answer it. */
export interface StoredFile {
  id: string;
  original_name: string;
  size: number | string;
  mimetype: string;
}

/** The engine's answer as the caller types it; a refusal is thrown, its message fit to show. */
export interface ViewApi {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
  patch<T>(path: string, body: unknown): Promise<T>;
  delete<T>(path: string, body?: unknown): Promise<T>;
}

export interface UploadOptions {
  /** The folder it is stored in; the top level without one. */
  folderId?: string;
  /** How much of a file large enough to go in parts was sent. */
  onProgress?: (sent: number, total: number) => void;
}

export interface FrontEnd {
  words: ViewWords;
  /** The language on screen; reactive. */
  locale: string;
  /** A message key an extension wrote, or literal text, as shown. */
  label(text?: string): string;
  api: ViewApi;
  data: DataApi;
  upload(file: File, options?: UploadOptions): Promise<StoredFile>;
  notify: { success(text: string): void; error(text: string): void };
  /** The signed-in user, for `$user`; reactive. */
  userId: string | undefined;
  /** Goes to a page of the extension: `viewHref`'s answer. */
  open(path: string): void;
  /** Calls `changed` on every write to the collection, until the returned stop is called. */
  onRecords(collection: string, changed: () => void): () => void;
  mapTiles(): Promise<MapTiles | null>;
  /** The tenant's formats; reactive. */
  format: { language?: string; timezone?: string; date_format?: string };
}

let app: FrontEnd | null = null;

export function setViewHost(frontEnd: FrontEnd): void {
  app = frontEnd;
}

function host(): FrontEnd {
  if (!app) throw new Error('setViewHost was not called: no front end draws these views');
  return app;
}

export const m = new Proxy({} as ViewWords, {
  get: (_, key) => host().words[key as ViewWord],
});
export const i18n = {
  get locale() {
    return host().locale;
  },
};
export const labelText = (text?: string): string => host().label(text);

export const api: ViewApi = {
  get: (path) => host().api.get(path),
  post: (path, body) => host().api.post(path, body),
  patch: (path, body) => host().api.patch(path, body),
  delete: (path, body) => host().api.delete(path, body),
};

// The host's own, asked for on each call.
export const dataApi = new Proxy({} as DataApi, {
  get: (_, key) => host().data[key as keyof DataApi],
});
export const uploadFile = (file: File, options?: UploadOptions) => host().upload(file, options);
export const toast = {
  success: (text: string) => host().notify.success(text),
  error: (text: string) => host().notify.error(text),
};
export const userId = () => host().userId;
export const open = (path: string) => host().open(path);
export const onRecords = (collection: string, changed: () => void) =>
  host().onRecords(collection, changed);
export const mapTiles = () => host().mapTiles();

export const formatSettings = () => host().format;
const style = (): DateStyle => ({
  locale: host().format.language,
  timezone: host().format.timezone,
  dateFormat: host().format.date_format,
});
export const fmtDay = (v: unknown): string => dayText(v, style());
export const fmtDateTime = (v: unknown): string => dateTimeText(v, style());
export const localToday = (now: Date = new Date()): string => todayIn(host().format.timezone, now);
export const instantOf = (wall: string): string | null =>
  fromWallClock(wall, host().format.timezone)?.toISOString() ?? null;
