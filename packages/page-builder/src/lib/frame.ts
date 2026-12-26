/**
 * The site's frame in the editor (ADR 0078 slice c): which layout a page is
 * drawn in, what a layout row looks like once read, and the writes that keep
 * one default layout per site. Pure, so the rules are tested without a DOM.
 *
 * The shapes and defaults are `@zveltio/sdk/page`'s (`siteHeader`,
 * `siteFooter`, `pageLayout`), the same the public site reads, so what the
 * editor shows is what a visitor sees.
 */
import {
  type PageLayout,
  type SiteFooter,
  type SiteHeader,
  type SiteMenus,
  pageLayout,
} from '@zveltio/sdk/page';

/** The part of the frame a panel edits. */
export type FramePart = 'header' | 'footer' | 'layout';

/** The site's frame around the page on the canvas, as the public site draws it. */
export interface CanvasFrame {
  header: SiteHeader;
  footer: SiteFooter;
  layout: PageLayout;
  menus: SiteMenus;
  name: string;
  logoUrl: string | null;
}

/** A `page_layouts` row as the editor holds it: the layout plus its default flag. */
export interface LayoutRow extends PageLayout {
  id: string;
  is_default: boolean;
}

/** A `page_layouts` row from the data API, every key filled; `null` without an id. */
export function layoutRow(raw: unknown): LayoutRow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const l = pageLayout(raw);
  if (!l.id) return null;
  return { ...l, id: l.id, is_default: (raw as { is_default?: unknown }).is_default === true };
}

/**
 * The layout a page is drawn in, as the public site picks it (`load.ts`
 * `loadLayout`): the one the page names, when it is one of the site's, else
 * the site's default, else the built-in layout (`null`).
 */
export function layoutOf(
  layouts: readonly LayoutRow[],
  layoutId: string | null | undefined,
): LayoutRow | null {
  const named = layoutId ? layouts.find((l) => l.id === layoutId) : undefined;
  if (named) return named;
  return (
    [...layouts].filter((l) => l.is_default).sort((a, b) => a.name.localeCompare(b.name))[0] ?? null
  );
}

/**
 * The writes that make `id` the site's only default layout (`null`: none is),
 * one per row whose flag changes. The schema has no partial unique index on
 * `is_default` (ADR 0078 slice a), so the editor keeps the rule: setting one
 * default clears every other.
 */
export function defaultWrites(
  layouts: readonly LayoutRow[],
  id: string | null,
): Array<{ id: string; is_default: boolean }> {
  return layouts.flatMap((l) => {
    const want = l.id === id;
    return l.is_default === want ? [] : [{ id: l.id, is_default: want }];
  });
}

/** The layout fields the editor writes. */
export function layoutBody(l: LayoutRow): Record<string, unknown> {
  return {
    name: l.name,
    is_default: l.is_default,
    show_header: l.show_header,
    width: l.width,
    sidebar: l.sidebar,
    sections_before: l.sections_before,
    sections_after: l.sections_after,
  };
}

/**
 * A layout name not yet taken on the site (`page_layouts` is unique on
 * `site_id` + `name`): `base`, else `base 2`, `base 3`, …
 */
export function freeName(layouts: readonly LayoutRow[], base: string): string {
  const taken = new Set(layouts.map((l) => l.name));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base} ${n}`)) n++;
  return `${base} ${n}`;
}
