import type { ExtensionMeta } from '@zveltio/ui/view/pages';
import { isViewDocument } from '@zveltio/sdk/view';
import { client } from '#lib/zveltio.js';

/**
 * The extensions' work screens in the App (ADR 0006, `/app/<extension>/…`):
 * the pages of `GET /api/extensions` that are views (ADR 0042), with the words
 * they are written in. The engine sends both; no extension code runs here.
 */

/** First segments of the App's own routes: an extension's page there is the Console's alone. */
const OWN = new Set(['account', 'data', 'pages']);

type Meta = ExtensionMeta & { messages?: Record<string, string> };

/** The extensions with their view pages only, each at its address in the App. */
export function appPages(metas: readonly Meta[]): Meta[] {
  return metas.flatMap((x) => {
    const pages = (x.studio?.pages ?? [])
      .filter((p) => p.render === 'schema' && isViewDocument(p.schema))
      .map((p) => ({ ...p, path: p.path.replace(/^\/admin\//, '/app/') }))
      .filter((p) => p.path.startsWith('/app/') && !OWN.has(p.path.split('/')[2] ?? ''));
    return pages.length ? [{ ...x, studio: { ...x.studio, pages } }] : [];
  });
}

/** Every `collection` and `action` a view names, at any depth. */
function named(view: unknown, key: 'collection' | 'action', out = new Set<string>()): Set<string> {
  if (Array.isArray(view)) for (const v of view) named(v, key, out);
  else if (view && typeof view === 'object') {
    for (const [k, v] of Object.entries(view)) {
      if (k === key && typeof v === 'string') out.add(v);
      else named(v, key, out);
    }
  }
  return out;
}

/**
 * Whether a menu entry leads anywhere for this person: they read one of the
 * collections the view names or, when it names none, run one of its actions.
 * Only a hint: the engine decides each call.
 */
export function usable(
  schema: unknown,
  extension: string,
  may: { read: ReadonlySet<string>; run: ReadonlySet<string> },
): boolean {
  const collections = named(schema, 'collection');
  if (collections.size) return [...collections].some((c) => may.read.has(c));
  return [...named(schema, 'action')].some((a) =>
    may.run.has(a.includes('.') ? a : `${extension}.${a}`),
  );
}

let list = $state.raw<Meta[] | null>(null);
let failed = $state(false);
let run = $state.raw<ReadonlySet<string>>(new Set());
let messages = $state.raw<Record<string, string>>({});
let asked = 0;

export const extensions = {
  /** The active extensions with a page here; `null` until the engine answered. */
  get list() {
    return list;
  },
  get failed() {
    return failed;
  },
  /** The actions this person may run, as `<extension>.<action>`. */
  get run() {
    return run;
  },
  /** Their words, in the language they were asked for. */
  get messages() {
    return messages;
  },
  async load(locale: string): Promise<void> {
    const mine = ++asked;
    try {
      const [ext, act] = await Promise.all([
        client.get<{ extensions: string[]; meta: Meta[] }>(
          `/api/extensions?messages=${encodeURIComponent(locale)}`,
        ),
        client.get<{ actions: { extension: string; name: string }[] }>('/api/actions'),
      ]);
      // A slower answer in the language before this one.
      if (mine !== asked) return;
      const active = new Set(ext.extensions);
      list = appPages(ext.meta.filter((x) => active.has(x.name)));
      messages = Object.assign({}, ...list.map((x) => x.messages ?? {}));
      run = new Set(act.actions.map((a) => `${a.extension}.${a.name}`));
      failed = false;
    } catch {
      if (mine === asked) failed = true;
    }
  },
};
