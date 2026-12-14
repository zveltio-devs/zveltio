/**
 * `@zveltio/sdk/page` site frame readers (ADR 0078 slice b): every key an
 * author left out, or set to something that is not one of its choices, takes
 * the default every front end shares.
 */
import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_FOOTER,
  DEFAULT_HEADER,
  DEFAULT_LAYOUT,
  headerCta,
  menuHref,
  pageLayout,
  siteFooter,
  siteHeader,
  siteMenu,
} from '../page/index.js';

describe('siteHeader / siteFooter', () => {
  test('nothing stored is the default frame', () => {
    expect(siteHeader(null)).toEqual(DEFAULT_HEADER);
    expect(siteHeader('not json')).toEqual(DEFAULT_HEADER);
    expect(siteFooter(undefined)).toEqual(DEFAULT_FOOTER);
  });

  test('stored choices are kept, anything else takes its default', () => {
    const h = siteHeader({
      arrangement: 'centered',
      width: 'huge',
      logo: false,
      sticky: 'yes',
      mobile: 'compact',
    });
    expect(h).toEqual({
      ...DEFAULT_HEADER,
      arrangement: 'centered',
      logo: false,
      mobile: 'compact',
    });
    expect(siteFooter('{"arrangement":"stacked","menu":false}')).toEqual({
      ...DEFAULT_FOOTER,
      arrangement: 'stacked',
      menu: false,
    });
  });
});

describe('headerCta', () => {
  test('a label and a URL the rule accepts', () => {
    expect(headerCta({ label: ' Contact ', url: '/contact' })).toEqual({
      label: 'Contact',
      url: '/contact',
    });
    for (const url of [
      '/',
      '#offer',
      'https://x.test',
      'HTTP://x.test',
      'mailto:a@b.test',
      'tel:+40',
    ]) {
      expect(headerCta({ label: 'Go', url })?.url).toBe(url);
    }
  });

  test('anything else is no call to action', () => {
    for (const url of [
      '//evil.test',
      '/\\evil.test',
      'javascript:alert(1)',
      'data:text/html,x',
      '',
      'contact',
    ]) {
      expect(headerCta({ label: 'Go', url })).toBeNull();
    }
    expect(headerCta({ label: '  ', url: '/' })).toBeNull();
    expect(headerCta({ label: 'x'.repeat(81), url: '/' })).toBeNull();
    expect(headerCta({ url: '/' })).toBeNull();
    expect(headerCta('Go')).toBeNull();
    expect(siteHeader({ cta: { label: 'Go', url: 'javascript:x' } }).cta).toBeNull();
  });
});

describe('pageLayout', () => {
  test('no row is the built-in layout', () => {
    expect(pageLayout(null)).toEqual(DEFAULT_LAYOUT);
  });

  test('a row keeps its choices and its sections', () => {
    const l = pageLayout({
      id: 'l1',
      name: 'Docs',
      show_header: false,
      width: 'narrow',
      sidebar: 'left',
      sections_before: [{ id: 'b1', type: 'heading', content: { text: 'Hi' } }, 'junk', null],
      sections_after: '[{"id":"b2","type":"divider","content":{}}]',
    });
    expect(l).toEqual({
      id: 'l1',
      name: 'Docs',
      show_header: false,
      width: 'narrow',
      sidebar: 'left',
      sections_before: [{ id: 'b1', type: 'heading', content: { text: 'Hi' } }],
      sections_after: [{ id: 'b2', type: 'divider', content: {} }],
    });
    expect(pageLayout({ id: 'l2', width: 'inherit', sidebar: 'top' }).sidebar).toBe('none');
  });
});

describe('siteMenu / menuHref', () => {
  test('items without a label or a target are dropped', () => {
    expect(
      siteMenu([
        { label: 'Home', slug: 'home' },
        { label: '', slug: 'x' },
        { slug: 'y' },
        { label: 'Z' },
        3,
      ]),
    ).toEqual([{ label: 'Home', slug: 'home', external: false }]);
    expect(siteMenu(null)).toEqual([]);
  });

  test('a slug is a path, a URL goes through safeHref', () => {
    expect(menuHref({ label: 'Home', slug: 'home' })).toBe('/');
    expect(menuHref({ label: 'About', slug: 'about' })).toBe('/about');
    expect(menuHref({ label: 'X', url: 'javascript:alert(1)' })).toBe('#');
    expect(menuHref({ label: 'X', url: 'https://x.test' })).toBe('https://x.test');
  });
});
