import { api } from './api.js';
import { i18n, setExtensionTexts } from './i18n.svelte.js';
import type { ExtensionMeta } from './nav-model.js';

export type { ExtensionMeta } from './nav-model.js';

let activeExtensions = $state<string[]>([]);
let extensionMetaList = $state<ExtensionMeta[]>([]);
let initialized = $state(false);
let loadFailed = $state(false);
/** What the person may read and run (`<extension>.<action>`); `null` while the engine has not said. */
let readable = $state.raw<ReadonlySet<string> | null>(null);
let runnable = $state.raw<ReadonlySet<string> | null>(null);

/** One list the engine answers for the caller; `null` when it does not. */
async function names<T>(path: string, key: string, name: (x: T) => string) {
  try {
    const res = await api.fetch(path);
    const list = res.ok ? (await res.json())[key] : null;
    return Array.isArray(list) ? new Set(list.map(name)) : null;
  } catch {
    return null;
  }
}

/**
 * `api.fetch` returns the Response, status and all — reading `.json()` off it
 * without checking `res.ok` treated every failure as an answer. A 401 on an
 * expired session, a 403 or a 500 parses as a problem+json body with no
 * `extensions` key, so `data.extensions || []` emptied the list and the shell
 * rendered an instance with nothing installed. Throwing keeps the last known
 * list in place and lets the caller record the failure.
 */
let asked = 0;

async function fetchExtensions(): Promise<void> {
  const mine = ++asked;
  const [res, read, run] = await Promise.all([
    api.fetch(`/api/extensions?messages=${i18n.locale}`),
    names<{ name: string }>('/api/data', 'collections', (c) => c.name),
    names<{ extension: string; name: string }>(
      '/api/actions',
      'actions',
      (a) => `${a.extension}.${a.name}`,
    ),
  ]);
  if (!res.ok) throw new Error(`GET /api/extensions answered ${res.status}`);
  const data = await res.json();
  // A slower answer in the language before this one.
  if (mine !== asked) return;
  activeExtensions = data.extensions || [];
  readable = read;
  runnable = run;
  // App pages (ADR 0006) mount under /app in the App; the Console neither lists
  // nor routes them.
  const meta = (data.meta || []) as (ExtensionMeta & { messages?: Record<string, string> })[];
  setExtensionTexts(Object.assign({}, ...meta.map((x) => x.messages ?? {})));
  extensionMetaList = meta.map((m) =>
    m.studio?.pages
      ? { ...m, studio: { ...m.studio, pages: m.studio.pages.filter((p) => p.surface !== 'app') } }
      : m,
  );
}

export async function initExtensions(): Promise<void> {
  try {
    await fetchExtensions();
    loadFailed = false;
  } catch (err) {
    console.error('Failed to load extensions:', err);
    loadFailed = true;
  } finally {
    // Always: the shell waits on `initialized` before it renders, and a failed
    // load that never sets it leaves a permanent spinner.
    initialized = true;
  }
}

export async function refreshExtensions(): Promise<void> {
  try {
    await fetchExtensions();
    loadFailed = false;
  } catch (err) {
    console.error('Failed to refresh extensions:', err);
    loadFailed = true;
  }
}

export const extensions = {
  get active() {
    return activeExtensions;
  },
  get initialized() {
    return initialized;
  },
  /** True when the last load or refresh failed — the list below may be stale. */
  get loadFailed() {
    return loadFailed;
  },
  get meta() {
    return extensionMetaList;
  },
  /** Hints for the menu; unknown counts as yes, and the engine decides each call. */
  mayRead: (collection: string) => readable?.has(collection) ?? true,
  mayRun: (action: string) => runnable?.has(action) ?? true,
  isActive: (name: string) => activeExtensions.includes(name),
  hasCategory: (category: string) => activeExtensions.some((e) => e.startsWith(category)),
};
