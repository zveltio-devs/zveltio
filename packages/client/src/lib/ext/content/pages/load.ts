/**
 * What a host needs to draw one page, read from the data API as the visitor.
 *
 * A page on a site is its row of `page_publications` — the sanitized snapshot
 * `publish` made — never the draft. Everything here is a plain data API read
 * with the visitor's session, or none: the engine serves an anonymous visitor
 * as the tenant's `public` role (ADR 0017), so what a visitor sees is what the
 * operator opened to them, and nothing else decides.
 *
 * `fetch` is the host's (SvelteKit's `load` fetch on the server, the browser's
 * otherwise). Returns `null` for anything the visitor may not read or that does
 * not exist — the two are the same answer to a visitor.
 */
import type { Theme } from '@zveltio/sdk/theme';
import { NAME, filterJson } from './query.js';

/** Any `fetch` for a path: the browser's, SvelteKit's `load` fetch, or a host wrapper. */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Row = Record<string, unknown>;

/** What `publish` puts in a publication's `content`. */
type Content = {
  blocks?: unknown;
  meta?: { title?: string; description?: string; og_image?: string };
  description?: string | null;
  locale?: string | null;
  popup_config?: Row;
  record_collection?: string | null;
  record_field?: string | null;
  record_filter?: unknown;
  meta_title?: string | null;
  meta_description?: string | null;
  og_image?: string | null;
};

type Publication = {
  id: string;
  page_id: string;
  site_id: string;
  slug: string;
  title: string;
  icon?: string | null;
  parent_slug?: string | null;
  is_homepage?: boolean;
  is_noindex?: boolean;
  sort_order?: number;
  content?: Content;
};

export type Site = Row & {
  id: string;
  name: string;
  site_name?: string | null;
  site_logo_url?: string | null;
  /** The site's own theme (ADR 0076 shape), drawn instead of the tenant's. */
  theme?: unknown;
  /** @deprecated Use `theme`. Read only when the site has no theme (ADR 0077). */
  primary_color?: string | null;
  /** @deprecated Use `theme`. Read only when the site has no theme (ADR 0077). */
  secondary_color?: string | null;
  custom_css?: string | null;
};

export type PageInfo = {
  id: string;
  title: string;
  slug: string;
  is_homepage: boolean;
  description: string | null;
  meta_title: string;
  meta_description: string | null;
  og_image: string | null;
  noindex: boolean;
  locale: string | null;
};

export type PagePayload = {
  page: PageInfo;
  record: Row | null;
  site: {
    name: string;
    logo_url: string | null;
    /** The site's own theme, `null` when it takes the tenant's. Draw it with `siteTheme`. */
    theme: Theme | null;
    /** @deprecated Use `theme`. */
    primary_color: string | null;
    custom_css: string | null;
  };
  blocks: unknown[];
  popups: { id: string; title: string; config: Row; blocks: unknown[] }[];
};

export type MenuItem = { label: string; slug?: string; url?: string; external?: boolean };

export type NavItem = {
  id: string;
  title: string;
  slug: string;
  icon: string | null;
  sort_order: number;
  is_homepage: boolean;
  children: NavItem[];
};

/**
 * The site's own theme, `null` when it has none. The data API serves a `json`
 * field parsed; a string is parsed here too, for a host that reads it raw.
 * Anything that is not an object is no theme. The values themselves are not
 * checked here: the kit's `themeVars` drops whatever is not a colour, a length
 * or a known name when it draws them.
 */
export function ownTheme(site: Pick<Site, 'theme'>): Theme | null {
  let t = site.theme;
  if (typeof t === 'string') {
    try {
      t = JSON.parse(t);
    } catch {
      return null;
    }
  }
  return t && typeof t === 'object' && !Array.isArray(t) && Object.keys(t).length > 0 ? (t as Theme) : null;
}

/**
 * The theme a site is drawn with (ADR 0077 d1). A site with its own `theme`
 * is drawn with it alone: a theme is one design, and its text pairs were made
 * to read together, so it is not mixed with the tenant's. A site without one
 * takes `base`, the tenant's (else the instance's) theme from the public
 * settings, with the deprecated `primary_color` / `secondary_color` laid on top
 * when they are set, as before.
 */
export function siteTheme(
  base: Theme | null | undefined,
  site: Pick<Site, 'theme' | 'primary_color' | 'secondary_color'> | null | undefined,
): Theme | null {
  if (!site) return base ?? null;
  const own = ownTheme(site);
  if (own) return own;
  if (!site.primary_color && !site.secondary_color) return base ?? null;
  const colors = { ...base?.colors };
  if (site.primary_color) colors.primary = site.primary_color;
  if (site.secondary_color) colors.secondary = site.secondary_color;
  return { ...base, colors };
}

async function rows<T = Row>(f: Fetch, collection: string, filter: Row, extra = ''): Promise<T[]> {
  const res = await f(`/api/data/${collection}?filter=${encodeURIComponent(JSON.stringify(filter))}${extra}`, {
    credentials: 'include',
  });
  if (!res.ok) return [];
  const json = await res.json().catch(() => ({}));
  return Array.isArray(json.records) ? json.records : [];
}

/** The id of the site named by `siteSlug`, `undefined` when none is named, `null` when it is not readable. */
async function siteId(f: Fetch, siteSlug?: string): Promise<string | null | undefined> {
  if (!siteSlug) return undefined;
  return (await rows<Site>(f, 'page_sites', { slug: siteSlug, is_active: true }, '&limit=1'))[0]?.id ?? null;
}

/**
 * The published page at `slug` (`''` = the homepage), with its record when it
 * is a record page and `recordKey` names one, its site's branding and its popups.
 */
export async function loadPage(
  f: Fetch,
  slug: string,
  opts: { recordKey?: string; site?: string } = {},
): Promise<PagePayload | null> {
  const site = await siteId(f, opts.site);
  if (site === null) return null;
  const scope: Row = site ? { site_id: site, kind: 'page' } : { kind: 'page' };

  // ponytail: without a site named, the first readable publication with the slug wins; name the site when one tenant runs several public sites.
  const pub = slug
    ? (await rows<Publication>(f, 'page_publications', { ...scope, slug }, '&limit=1'))[0]
    : ((await rows<Publication>(f, 'page_publications', { ...scope, is_homepage: true }, '&limit=1'))[0] ??
      (await rows<Publication>(f, 'page_publications', { ...scope, slug: 'home' }, '&limit=1'))[0]);
  if (!pub) return null;
  const content: Content = pub.content ?? {};

  let record: Row | null = null;
  if (content.record_collection) {
    const field = content.record_field || 'slug';
    if (!opts.recordKey || !NAME.test(content.record_collection) || !NAME.test(field)) return null;
    // The key joins the author's own conditions on the field; it never replaces them.
    const filter = JSON.parse(filterJson(content.record_filter) ?? '{}');
    filter[field] = { ...filter[field], eq: opts.recordKey };
    record = (await rows(f, content.record_collection, filter, '&limit=1'))[0] ?? null;
    if (!record) return null;
  } else if (opts.recordKey) {
    return null;
  }

  // A site switched off is not drawn; the visitor needs `read` on `page_sites` too.
  const [siteRow] = await rows<Site>(f, 'page_sites', { id: pub.site_id, is_active: true }, '&limit=1');
  if (!siteRow) return null;
  const popups = (await rows<Publication>(f, 'page_publications', { site_id: pub.site_id, kind: 'popup' }, '&limit=50'))
    .map((p) => ({ id: p.id, title: p.title, config: p.content?.popup_config ?? {}, blocks: Array.isArray(p.content?.blocks) ? p.content.blocks : [] }))
    .filter((p) => {
      const targets: unknown = p.config.targets;
      return !Array.isArray(targets) || targets.length === 0 || targets.includes(pub.slug);
    });

  return {
    page: {
      id: pub.page_id,
      title: pub.title,
      slug: pub.slug,
      is_homepage: pub.is_homepage === true,
      description: content.description ?? null,
      meta_title: content.meta_title ?? content.meta?.title ?? pub.title,
      meta_description: content.meta_description ?? content.meta?.description ?? null,
      og_image: content.og_image ?? content.meta?.og_image ?? null,
      noindex: pub.is_noindex === true,
      locale: content.locale ?? null,
    },
    record,
    site: {
      name: siteRow.site_name ?? siteRow.name,
      logo_url: siteRow.site_logo_url ?? null,
      theme: ownTheme(siteRow),
      primary_color: siteRow.primary_color ?? null,
      custom_css: siteRow.custom_css ?? null,
    },
    blocks: Array.isArray(content.blocks) ? content.blocks : [],
    popups,
  };
}

/** The `main` and `footer` menus, empty when they are missing or not readable. */
export async function loadMenus(f: Fetch): Promise<{ main: MenuItem[]; footer: MenuItem[] }> {
  const list = await rows<{ menu_key: string; items?: unknown }>(f, 'page_menus', {}, '&limit=50');
  const items = (key: string) => {
    const v = list.find((m) => m.menu_key === key)?.items;
    return Array.isArray(v) ? (v as MenuItem[]) : [];
  };
  return { main: items('main'), footer: items('footer') };
}

/**
 * A site's row and its navigation: the published pages of the site, in
 * `sort_order`, children under their parent. `null` when the site is missing
 * or not readable.
 */
export async function loadSite(f: Fetch, siteSlug: string): Promise<{ site: Site; nav: NavItem[] } | null> {
  const [site] = await rows<Site>(f, 'page_sites', { slug: siteSlug, is_active: true }, '&limit=1');
  if (!site) return null;
  const pubs = await rows<Publication>(f, 'page_publications', { site_id: site.id, kind: 'page' }, '&limit=500&sort=sort_order&order=asc');
  const item = (p: Publication): NavItem => ({
    id: p.page_id,
    title: p.title,
    slug: p.slug,
    icon: p.icon ?? null,
    sort_order: p.sort_order ?? 0,
    is_homepage: p.is_homepage === true,
    children: [],
  });
  const slugs = new Set(pubs.map((p) => p.slug));
  const nav = pubs.filter((p) => !p.parent_slug || !slugs.has(p.parent_slug)).map(item);
  for (const top of nav) {
    top.children = pubs.filter((p) => p.parent_slug === top.slug).map(item);
  }
  return { site, nav };
}
