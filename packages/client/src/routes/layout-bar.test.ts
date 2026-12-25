/**
 * The site's bar (published pages and "Sign in") is drawn on the screens that
 * have no frame of their own, and nowhere else: the workspace has its sidebar
 * and a published page the header its site declares (ADR 0078).
 */
import { render, screen } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

const page = vi.hoisted(() => ({
  url: new URL('http://x/auth/login'),
  data: {} as Record<string, unknown>,
}));
vi.mock('$app/state', () => ({ page }));

const { default: Layout } = await import('./+layout.svelte');

const children = createRawSnippet(() => ({ render: () => '<p>the screen</p>' }));
const draw = (path: string, data: Record<string, unknown> = {}, maintenance = false) => {
  page.url = new URL(`http://x${path}`);
  page.data = data;
  return render(Layout, {
    props: {
      children,
      data: {
        tokens: null,
        maintenance,
        theme: { app_name: 'Acme', logo_url: null, custom_css: null, nav_position: 'sidebar' },
        nav: [{ id: 'p', slug: 'about', title: 'About us' }],
      },
    } as never,
  });
};

describe('the site bar', () => {
  afterEach(() => {
    page.data = {};
  });

  it('is on a screen without a frame', () => {
    draw('/auth/login');
    expect(screen.getByRole('link', { name: 'About us' })).toBeTruthy();
    expect(screen.getByText(/© \d+ Acme/)).toBeTruthy();
  });

  it.each([
    ['the workspace', '/app', {}],
    ['a workspace screen', '/app/data/contacts', {}],
    ['a published page', '/about', { frame: {} }],
    ['the published homepage', '/', { homepage: { frame: {} } }],
  ])('is not on %s', (_, path, data) => {
    draw(path, data);
    expect(screen.getByText('the screen')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'About us' })).toBeNull();
    expect(screen.queryByText(/© \d+ Acme/)).toBeNull();
  });

  it('says that maintenance is on, where a person signs in too', () => {
    draw('/auth/login', {}, true);
    expect(screen.getByRole('status').textContent).toContain('Under maintenance');
  });

  it('is on a page whose address only starts like the workspace', () => {
    draw('/apple');
    expect(screen.getByRole('link', { name: 'About us' })).toBeTruthy();
  });
});
