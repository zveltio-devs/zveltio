/**
 * A published page in its frame (ADR 0078 slice b): `@zveltio/ui`'s
 * `SiteFrame` drawn from `loadPage`'s payload by the host's `SitePage`.
 */
import { describe, it, expect } from 'vitest';
import { render, fireEvent } from '@testing-library/svelte';
import { page } from '$app/state';
import {
  DEFAULT_FOOTER,
  DEFAULT_HEADER,
  DEFAULT_LAYOUT,
  type PageLayout,
  type SiteHeader,
} from '@zveltio/sdk/page';
import type { PagePayload } from '#lib/ext/content/pages/load.js';
import SitePage from './SitePage.svelte';

function payload(
  over: { header?: Partial<SiteHeader>; layout?: Partial<PageLayout>; footer?: object } = {},
): PagePayload {
  return {
    page: {
      id: 'p',
      title: 'About',
      slug: 'about',
      is_homepage: false,
      description: null,
      meta_title: 'About',
      meta_description: null,
      og_image: null,
      noindex: false,
      locale: null,
    },
    alternates: [],
    record: null,
    site: { name: 'The Shop', logo_url: null, theme: null, custom_css: null },
    frame: {
      header: { ...DEFAULT_HEADER, ...over.header },
      footer: { ...DEFAULT_FOOTER, ...over.footer },
      menus: {
        main: [
          { label: 'Home', slug: 'home' },
          { label: 'Docs', slug: 'docs' },
        ],
        footer: [{ label: 'Terms', slug: 'terms' }],
      },
    },
    layout: { ...DEFAULT_LAYOUT, ...over.layout },
    blocks: [{ id: 'b', type: 'heading', content: { text: 'Page body' } }],
    popups: [],
  };
}

const header = (c: HTMLElement) => c.querySelector('[data-frame="header"]') as HTMLElement | null;

describe('SitePage', () => {
  it("names the page's other languages in the head, each at its whole address", () => {
    const alternates = [
      { language: 'ro', slug: 'home', is_homepage: true },
      { language: 'en', slug: 'home-en', is_homepage: false },
    ];
    render(SitePage, { props: { page: { ...payload(), alternates } } });
    const links = [...document.head.querySelectorAll('link[rel="alternate"][hreflang]')];
    expect(links.map((l) => [l.getAttribute('hreflang'), l.getAttribute('href')])).toEqual([
      ['ro', `${page.url.origin}/`],
      ['en', `${page.url.origin}/home-en`],
    ]);
  });

  it('draws the header with brand, main menu and call to action, the page, and the footer', () => {
    const { container } = render(SitePage, {
      props: { page: payload({ header: { cta: { label: 'Contact us', url: '/contact' } } }) },
    });
    const h = header(container);
    expect(h?.className).toContain('sticky');
    expect(h?.textContent).toContain('The Shop');
    const hrefs = [...(h?.querySelectorAll('a') ?? [])].map((a) => a.getAttribute('href'));
    expect(hrefs).toContain('/docs');
    expect(hrefs).toContain('/contact');
    expect(container.querySelector('main')?.textContent).toContain('Page body');
    const footer = container.querySelector('[data-frame="footer"]');
    expect(footer?.textContent).toContain('Terms');
    expect(footer?.textContent).toContain('The Shop');
  });

  it('a call to action URL a visitor must not follow becomes #', () => {
    const { container } = render(SitePage, {
      props: { page: payload({ header: { cta: { label: 'Go', url: 'javascript:alert(1)' } } }) },
    });
    const go = [...container.querySelectorAll('a')].find((a) => a.textContent?.trim() === 'Go');
    expect(go?.getAttribute('href')).toBe('#');
  });

  it('a layout without a header draws none, and a sticky-less header is not sticky', () => {
    expect(
      header(
        render(SitePage, { props: { page: payload({ layout: { show_header: false } }) } })
          .container,
      ),
    ).toBeNull();
    const { container } = render(SitePage, {
      props: { page: payload({ header: { sticky: false } }) },
    });
    expect(header(container)?.className).not.toContain('sticky');
  });

  it('on a phone: compact opens its menu behind a button, hidden hides the header below md', async () => {
    const { container, getByRole } = render(SitePage, {
      props: { page: payload({ header: { mobile: 'compact' } }) },
    });
    const button = getByRole('button', { name: 'Menu' });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    await fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    const panel = container.querySelector(
      `#${CSS.escape(button.getAttribute('aria-controls') as string)}`,
    );
    expect(panel?.textContent).toContain('Docs');
    const hidden = render(SitePage, {
      props: { page: payload({ header: { mobile: 'hidden' } }) },
    }).container;
    expect(header(hidden)?.className).toContain('hidden @3xl:block');
  });

  it("the layout's sections sit around the page and its sidebar holds the main menu", () => {
    const { container } = render(SitePage, {
      props: {
        page: payload({
          layout: {
            sidebar: 'left',
            width: 'wide',
            sections_before: [{ id: 's1', type: 'heading', content: { text: 'Before' } }],
            sections_after: [{ id: 's2', type: 'heading', content: { text: 'After' } }],
          },
        }),
      },
    });
    const order = [...container.querySelectorAll('[data-frame], main')].map(
      (e) => e.getAttribute('data-frame') ?? 'main',
    );
    expect(order).toEqual(['header', 'before', 'sidebar', 'main', 'after', 'footer']);
    expect(container.querySelector('[data-frame="before"]')?.textContent).toContain('Before');
    expect(container.querySelector('[data-frame="sidebar"]')?.textContent).toContain('Docs');
  });
});
