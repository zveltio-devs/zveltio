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
import {
  type Block,
  type PageLayout,
  type SiteFooter,
  type SiteHeader,
  type SiteMenuItem,
  type SiteMenus,
  pageLayout,
  resolveSections,
  sectionIds,
  siteFooter,
  siteHeader,
  siteMenu,
} from '@zveltio/sdk/page';
import { type Theme, themeOf } from '@zveltio/sdk/theme';
import { ADDRESS, type Alternate, alternatesOf, formerFilter, isRecordPage } from './addresses.js';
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
  /** The page's layout (`page_layouts`) when publish saw one; else the site's default. */
  layout_id?: string | null;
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
  translation_group?: string | null;
  content?: Content;
};

export type Site = Row & {
  id: string;
  name: string;
  site_name?: string | null;
  site_logo_url?: string | null;
  /** The site's own theme (ADR 0076 shape), drawn instead of the tenant's. */
  theme?: unknown;
  /** The site's header and footer (ADR 0078): closed choices, read with `siteHeader` / `siteFooter`. */
  header?: unknown;
  footer?: unknown;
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
  /** The page in each language it is published in, for `<link rel="alternate" hreflang>`; empty with only one. */
  alternates: Alternate[];
  record: Row | null;
  site: {
    name: string;
    logo_url: string | null;
    /** The site's own theme, `null` when it takes the tenant's. Draw it with `siteTheme`. */
    theme: Theme | null;
    custom_css: string | null;
  };
  /**
   * The site's frame (ADR 0078): its header and footer with every key filled,
   * and the menus they show. Draw it with `@zveltio/ui`'s `SiteFrame`.
   */
  frame: { header: SiteHeader; footer: SiteFooter; menus: SiteMenus };
  /** The layout the page is drawn in: its own, else the site's default, else the built-in one. */
  layout: PageLayout;
  blocks: unknown[];
  popups: { id: string; title: string; config: Row; blocks: unknown[] }[];
};

export type MenuItem = SiteMenuItem;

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
  return themeOf(site.theme);
}

/**
 * The theme a site is drawn with (ADR 0077 d1): its own `theme` when it has
 * one, drawn alone (a theme is one design whose text pairs were made to read
 * together, so it is not mixed with another), else `base`, the tenant's (else
 * the instance's) theme from the public settings.
 */
export function siteTheme(base: Theme | null | undefined, site: Pick<Site, 'theme'> | null | undefined): Theme | null {
  return (site && ownTheme(site)) || (base ?? null);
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

/** The record a record page draws at `key`, `null` when the visitor finds none. */
async function recordAt(f: Fetch, content: Content, key: string): Promise<Row | null> {
  const collection = content.record_collection ?? '';
  const field = content.record_field || 'slug';
  if (!NAME.test(collection) || !NAME.test(field)) return null;
  // The key joins the author's own conditions on the field; it never replaces them.
  const filter = JSON.parse(filterJson(content.record_filter) ?? '{}');
  filter[field] = { ...filter[field], eq: key };
  return (await rows(f, collection, filter, '&limit=1'))[0] ?? null;
}

/**
 * The pages of a group as addresses of one record: each record page that draws
 * this same record, at the key it uses for it (a translation may have its own
 * field for the address, and its own conditions).
 */
async function addressesOfRecord(f: Fetch, pages: Publication[], collection: string, record: Row): Promise<Publication[]> {
  const found = await Promise.all(
    pages.map(async (p) => {
      if (p.content?.record_collection !== collection) return [];
      const key = record[p.content.record_field || 'slug'];
      if ((typeof key !== 'string' && typeof key !== 'number') || key === '') return [];
      if ((await recordAt(f, p.content, String(key)))?.id !== record.id) return [];
      return [{ ...p, slug: `${p.slug}/${encodeURIComponent(key)}`, is_homepage: false }];
    }),
  );
  return found.flat();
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
    record = opts.recordKey ? await recordAt(f, content, opts.recordKey) : null;
    if (!record) return null;
  } else if (opts.recordKey) {
    return null;
  }

  // A site switched off is not drawn; the visitor needs `read` on `page_sites` too.
  const [siteRow] = await rows<Site>(f, 'page_sites', { id: pub.site_id, is_active: true }, '&limit=1');
  if (!siteRow) return null;
  const [menus, layout] = await Promise.all([loadMenus(f), loadLayout(f, pub.site_id, content.layout_id)]);
  const group =
    pub.translation_group && pub.is_noindex !== true
      ? await rows<Publication>(
          f,
          'page_publications',
          { site_id: pub.site_id, kind: 'page', translation_group: pub.translation_group },
          '&limit=100&sort=slug&order=asc',
        )
      : [];
  const alternates = alternatesOf(
    record && content.record_collection
      ? group.length > 1
        ? await addressesOfRecord(f, group, content.record_collection, record)
        : []
      : group.filter((p) => !isRecordPage(p)),
  );
  const popups = (await rows<Publication>(f, 'page_publications', { site_id: pub.site_id, kind: 'popup' }, '&limit=50'))
    .map((p) => ({ id: p.id, title: p.title, config: p.content?.popup_config ?? {}, blocks: Array.isArray(p.content?.blocks) ? p.content.blocks : [] }))
    .filter((p) => {
      const targets: unknown = p.config.targets;
      return !Array.isArray(targets) || targets.length === 0 || targets.includes(pub.slug);
    });

  const blocks = (Array.isArray(content.blocks) ? content.blocks : []) as Block[];
  const sections = await loadSections(f, pub.site_id, [
    ...blocks,
    ...layout.sections_before,
    ...layout.sections_after,
    ...popups.flatMap((p) => p.blocks as Block[]),
  ]);
  const drawn = (list: unknown[]) => resolveSections(list as Block[], sections);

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
    alternates,
    record,
    site: {
      name: siteRow.site_name || siteRow.name,
      logo_url: siteRow.site_logo_url ?? null,
      theme: ownTheme(siteRow),
      custom_css: siteRow.custom_css ?? null,
    },
    frame: { header: siteHeader(siteRow.header), footer: siteFooter(siteRow.footer), menus },
    layout: {
      ...layout,
      sections_before: drawn(layout.sections_before),
      sections_after: drawn(layout.sections_after),
    },
    blocks: drawn(blocks),
    popups: popups.map((p) => ({ ...p, blocks: drawn(p.blocks) })),
  };
}

/**
 * Where the page that used to be at `slug` is now, or `null` when no published
 * page the visitor may read had that address. A host asks when `loadPage` finds
 * nothing (`loadAddress` does), and sends the visitor there: a page that took the address over is
 * found first, and wins.
 */
export async function movedTo(
  f: Fetch,
  slug: string,
  opts: { site?: string } = {},
): Promise<{ slug: string; is_homepage: boolean } | null> {
  if (!ADDRESS.test(slug)) return null;
  const site = await siteId(f, opts.site);
  if (site === null) return null;
  const filter = { ...(site ? { site_id: site } : {}), kind: 'page', former_slugs: formerFilter(slug) };
  // Two pages may have had one address, one after the other: the one published last.
  const [pub] = await rows<Publication>(f, 'page_publications', filter, '&limit=1&sort=published_at&order=desc');
  return pub && pub.slug !== slug ? { slug: pub.slug, is_homepage: pub.is_homepage === true } : null;
}

/**
 * What is at an address of the site, `path` being what follows the site's root
 * (`''` = the homepage, `shop/chairs`): the page published there; else the
 * record page before the last `/`, with what follows it as the record's key;
 * else `moved`, the path where the page that used to be there is now. `null` is
 * a 404. A host that answers every path of a site needs only this.
 */
export async function loadAddress(
  f: Fetch,
  path: string,
  opts: { site?: string } = {},
): Promise<{ page: PagePayload } | { moved: string } | null> {
  if (!path || ADDRESS.test(path)) {
    const page = await loadPage(f, path, opts);
    if (page) return { page };
  }
  // ponytail: a key with `/` in it is not found; try every cut when a collection has such keys.
  const cut = path.lastIndexOf('/');
  const parent = cut > 0 && ADDRESS.test(path.slice(0, cut)) ? path.slice(0, cut) : null;
  const recordKey = path.slice(cut + 1);
  if (parent && recordKey) {
    const page = await loadPage(f, parent, { ...opts, recordKey });
    if (page) return { page };
  }
  const moved = await movedTo(f, path, opts);
  if (moved) return { moved: moved.is_homepage ? '' : moved.slug };
  if (!parent || !recordKey) return null;
  const from = await movedTo(f, parent, opts);
  // A record that is not there is a 404 here, not a redirect to one.
  if (!from || !(await loadPage(f, from.slug, { ...opts, recordKey }))) return null;
  return { moved: `${from.slug}/${encodeURIComponent(recordKey)}` };
}

/**
 * The layout a page of `siteId` is drawn in (ADR 0078 decision 2): the one it
 * names when that belongs to its site, else the site's default (its row with
 * `is_default`), else the built-in layout. A layout the visitor may not read
 * (`page_layouts` is withheld from the default grants) is the built-in one.
 */
export async function loadLayout(f: Fetch, siteId: string, layoutId?: string | null): Promise<PageLayout> {
  const named = layoutId ? (await rows(f, 'page_layouts', { id: layoutId, site_id: siteId }, '&limit=1'))[0] : undefined;
  const row = named ?? (await rows(f, 'page_layouts', { site_id: siteId, is_default: true }, '&limit=1&sort=name&order=asc'))[0];
  return pageLayout(row ?? null);
}

/** The most ids one read names, so the filter stays well inside a URL. */
const SECTIONS_PER_READ = 50;

/**
 * The blocks of every reusable section `blocks` names (ADR 0078 d), by id, read
 * now: a page holds a section by reference, so an edit of the section shows on
 * every page with no republishing. One of another site is not used, and one the
 * visitor may not read (`page_sections` is withheld from the default grants) is
 * missing here, so `resolveSections` leaves it out of the page.
 */
export async function loadSections(f: Fetch, siteId: string, blocks: Block[]): Promise<Record<string, Block[]>> {
  const ids = sectionIds(blocks);
  const reads: Promise<Row[]>[] = [];
  for (let i = 0; i < ids.length; i += SECTIONS_PER_READ) {
    const some = ids.slice(i, i + SECTIONS_PER_READ);
    reads.push(rows(f, 'page_sections', { site_id: siteId, id: { in: some } }, `&limit=${SECTIONS_PER_READ}`));
  }
  const found = (await Promise.all(reads)).flat();
  return Object.fromEntries(found.map((s) => [String(s.id), Array.isArray(s.blocks) ? (s.blocks as Block[]) : []]));
}

/** The `main` and `footer` menus, empty when they are missing or not readable. */
export async function loadMenus(f: Fetch): Promise<SiteMenus> {
  const list = await rows<{ menu_key: string; items?: unknown }>(f, 'page_menus', {}, '&limit=50');
  const items = (key: string) => siteMenu(list.find((m) => m.menu_key === key)?.items);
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
