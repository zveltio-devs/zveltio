/**
 * The pages extensions declare (`GET /api/extensions`), as the Console and the
 * App both read them: which one an address opens, and the menu group it is in.
 */
import { isViewDocument, validateView, type View } from '@zveltio/sdk/view';

/**
 * Whether a view has anything to draw for this person: they read its
 * collection, or run the action it computes from; of a `split` or `tabs`, one
 * of its views does. What a page leaves out and the menu does not offer; only a
 * hint, the engine decides each call.
 */
export function reachable(
  view: View,
  reads: (collection: string) => boolean,
  runs: (action: string) => boolean = () => true,
): boolean {
  if (view.type === 'split') return view.panes.some((v) => reachable(v, reads, runs));
  if (view.type === 'tabs') return view.items.some((v) => reachable(v, reads, runs));
  // Everyone signed in has stored files.
  if (view.type === 'files') return true;
  const source = view.type === 'stat' ? view.source : view;
  return 'collection' in source ? reads(source.collection) : runs(source.action);
}

export const EXT_NAV_GROUP_ORDER = [
  'business',
  'finance',
  'hr',
  'operations',
  'compliance',
  'content',
  'communications',
  'projects',
  'developer',
  'other',
] as const;

export type ExtensionNavGroupId = (typeof EXT_NAV_GROUP_ORDER)[number];

export type ExtensionMeta = {
  name: string;
  displayName?: string;
  description?: string;
  category?: string;
  contributes?: { engine?: boolean };
  /** The collections the extension declares (ADR 0012). */
  collections?: string[];
  studio?: {
    navGroup?: string;
    pages?: Array<{
      path: string;
      label: string;
      icon?: string;
      /** Declarative page: inlined view + render marker (set by
       * the engine at load from the manifest's schema file reference). */
      schema?: unknown;
      render?: 'schema';
      /** `app` pages mount in the App, not here (ADR 0006). */
      surface?: 'console' | 'app';
      /** The home draws it too. */
      home?: boolean;
    }>;
  };
};

const CATEGORY_TO_GROUP: Record<string, ExtensionNavGroupId> = {
  business: 'business',
  finance: 'finance',
  hr: 'hr',
  operations: 'operations',
  compliance: 'compliance',
  content: 'content',
  communications: 'communications',
  projects: 'projects',
  developer: 'developer',
  analytics: 'developer',
  auth: 'other',
  geospatial: 'developer',
  integrations: 'developer',
  workflow: 'other',
  billing: 'finance',
  ecommerce: 'business',
  data: 'developer',
  storage: 'other',
  sms: 'communications',
  ai: 'developer',
  forms: 'content',
  i18n: 'other',
};

export function resolveExtensionNavGroup(meta: ExtensionMeta): ExtensionNavGroupId {
  const explicit = meta.studio?.navGroup;
  if (explicit && (EXT_NAV_GROUP_ORDER as readonly string[]).includes(explicit)) {
    return explicit as ExtensionNavGroupId;
  }
  const cat = meta.category?.toLowerCase();
  if (cat && CATEGORY_TO_GROUP[cat]) return CATEGORY_TO_GROUP[cat];
  const prefix = meta.name.split('/')[0]?.toLowerCase();
  if (prefix && CATEGORY_TO_GROUP[prefix]) return CATEGORY_TO_GROUP[prefix];
  return 'other';
}

export type ExtensionPage = NonNullable<NonNullable<ExtensionMeta['studio']>['pages']>[number];

/** First segments of the App's own routes: an extension's page there is Studio's alone. */
const APP_OWN = new Set(['account', 'data', 'pages']);

/** A page's address in the App, or `null` when it has none: code, or the App's own route. */
export function appPath(page: ExtensionPage): string | null {
  if (page.render !== 'schema' || !isViewDocument(page.schema)) return null;
  const path = page.path.replace(/^\/admin\//, '/app/');
  return path.startsWith('/app/') && !APP_OWN.has(path.split('/')[2] ?? '') ? path : null;
}

/**
 * The page the menu opens for an extension: its first one without a `:name`
 * segment that this person can use; a page that is no view has nothing to open.
 * `runs` is asked for `<extension>.<action>`.
 */
export function menuPage(
  meta: ExtensionMeta,
  reads: (collection: string) => boolean,
  runs: (action: string) => boolean,
): ExtensionPage | undefined {
  const mine = (a: string) => runs(a.includes('.') ? a : `${meta.name}.${a}`);
  return meta.studio?.pages?.find(
    (p) =>
      !p.path.includes(':') && isViewDocument(p.schema) && reachable(p.schema as View, reads, mine),
  );
}

/**
 * The views a home draws for this person: each extension's `home` pages they can
 * use, without a title of their own, because the home writes the page's label.
 */
export function homePages<T extends ExtensionMeta>(
  metas: readonly T[],
  reads: (collection: string) => boolean,
  runs: (action: string) => boolean,
): { extension: T; page: ExtensionPage; view: View }[] {
  return metas.flatMap((extension) =>
    (extension.studio?.pages ?? []).flatMap((page) => {
      if (page.home !== true || page.path.includes(':')) return [];
      const checked = validateView(page.schema);
      const mine = (a: string) => runs(a.includes('.') ? a : `${extension.name}.${a}`);
      return checked.ok && reachable(checked.view, reads, mine)
        ? [{ extension, page, view: { ...checked.view, title: undefined } }]
        : [];
    }),
  );
}

/** A chat this person can read and write in, in the view or in a part of it. */
const talks = (
  view: View,
  reads: (collection: string) => boolean,
  runs: (action: string) => boolean,
): boolean =>
  view.type === 'split'
    ? view.panes.some((v) => talks(v, reads, runs))
    : view.type === 'tabs'
      ? view.items.some((v) => talks(v, reads, runs))
      : view.type === 'chat' && reads(view.collection) && runs(view.send.action);

/** The pages where this person can write in a chat: where a front end sends what was typed (`$param` `text`). */
export function chatPages<T extends ExtensionMeta>(
  metas: readonly T[],
  reads: (collection: string) => boolean,
  runs: (action: string) => boolean,
): { extension: T; page: ExtensionPage }[] {
  return metas.flatMap((extension) => {
    const mine = (a: string) => runs(a.includes('.') ? a : `${extension.name}.${a}`);
    return (extension.studio?.pages ?? [])
      .filter((p) => !p.path.includes(':'))
      .filter((p) => {
        const checked = validateView(p.schema);
        return checked.ok && talks(checked.view, reads, mine);
      })
      .map((page) => ({ extension, page }));
  });
}

const segments = (path: string) => path.split('/').filter(Boolean);

/** Match `forms/:id` against `forms/uuid` → `{ id: 'uuid' }`, or null. */
function matchPath(pattern: string, actual: string): Record<string, string> | null {
  const pp = segments(pattern);
  const ss = segments(actual);
  if (pp.length !== ss.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pp.length; i++) {
    if (pp[i].startsWith(':')) params[pp[i].slice(1)] = ss[i];
    else if (pp[i] !== ss[i]) return null;
  }
  return params;
}

/**
 * The schema page `slug` opens under `prefix` (`/admin/`), its `:name` segments
 * read; of several that match, the one with the most literal segments.
 */
export function findPage(
  extensions: readonly ExtensionMeta[],
  slug: string,
  prefix: string,
): { extension: ExtensionMeta; page: ExtensionPage; params: Record<string, string> } | null {
  let best: ReturnType<typeof findPage> = null;
  for (const extension of extensions) {
    for (const page of extension.studio?.pages ?? []) {
      if (page.render !== 'schema' || !page.schema) continue;
      const params = matchPath(
        page.path.startsWith(prefix) ? page.path.slice(prefix.length) : page.path,
        slug,
      );
      if (!params) continue;
      if (best && Object.keys(best.params).length <= Object.keys(params).length) continue;
      best = { extension, page, params };
    }
  }
  return best;
}
