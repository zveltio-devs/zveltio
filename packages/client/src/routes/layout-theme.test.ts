import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The root loader reads the `client` site of content/pages from the data API
 * (`loadSite`) and maps the site row onto the vocabulary the layout reads:
 * `site_name`, `site_logo_url`, `theme` and a `sidebar | topbar | both`
 * nav position.
 */
vi.mock('$app/env', () => ({ browser: false }));
vi.mock('#lib/zveltio.js', () => ({ initZveltio: async () => {} }));

const { load } = await import('./+layout');
const { themeName, themeStyle } = await import('@zveltio/ui/theme');

const site = {
  name: 'Fallback',
  site_name: 'Acme Portal',
  site_logo_url: '/logo.svg',
  custom_css: '.x{color:red}',
  nav_position: 'topbar',
};

let seen: string[];
/** A data API stand-in: `page_sites` answers `sites`, `page_publications` answers `pubs`. */
function stub(status: number, sites: unknown[], pubs: unknown[] = [], settings: unknown = {}) {
  seen = [];
  return (async (url: string) => {
    seen.push(String(url));
    if (String(url).includes('/api/settings/public')) {
      return { ok: true, status: 200, json: async () => settings } as Response;
    }
    const records = String(url).includes('/page_sites') ? sites : pubs;
    return { ok: status === 200, status, json: async () => ({ records }) } as Response;
  }) as unknown as typeof fetch;
}

// The loader only reads `fetch` off its event; the rest of a real LoadEvent is
// not worth constructing to prove which URL it asks for.
const run = (f: typeof fetch) => load({ fetch: f } as Parameters<typeof load>[0]);

describe('root layout load', () => {
  beforeEach(() => {
    seen = [];
  });

  it('reads the client site through the data API', async () => {
    await run(stub(200, [site]));
    expect(seen).toContainEqual(expect.stringContaining('/api/data/page_sites'));
  });

  it('maps the site row onto the vocabulary the layout reads', async () => {
    const data = await run(
      stub(
        200,
        [{ ...site, id: 's1' }],
        [{ page_id: 'p1', slug: 'about', title: 'About', sort_order: 0 }],
      ),
    );
    expect(data.theme).toEqual({
      app_name: 'Acme Portal',
      logo_url: '/logo.svg',
      custom_css: '.x{color:red}',
      nav_position: 'top',
    });
    expect(data.nav).toEqual([
      {
        id: 'p1',
        slug: 'about',
        title: 'About',
        icon: null,
        sort_order: 0,
        is_homepage: false,
        children: [],
      },
    ]);
  });

  it('takes the site by its own name when its display name was left blank', async () => {
    const data = await run(stub(200, [{ ...site, site_name: '' }]));
    expect(data.theme?.app_name).toBe('Fallback');
  });

  it('degrades to defaults when the site is not there', async () => {
    const data = await run(stub(404, []));
    expect(data).toMatchObject({ tokens: null, nav: [], registrationEnabled: false });
    expect(data.theme).toMatchObject({ app_name: null, logo_url: null });
  });

  it('uses the name and logo from Settings where the site gives none', async () => {
    const settings = { app_name: 'Primăria', logo_url: '/files/stema.svg' };
    const named = { app_name: 'Primăria', logo_url: '/files/stema.svg' };
    expect((await run(stub(404, [], [], settings))).theme).toMatchObject(named);
    const blank = { ...site, name: '', site_name: '', site_logo_url: '' };
    expect((await run(stub(200, [blank], [], settings))).theme).toMatchObject(named);
    expect((await run(stub(200, [site], [], settings))).theme).toMatchObject({
      app_name: 'Acme Portal',
      logo_url: '/logo.svg',
    });
  });
});

it('offers an e-mailed code only when the engine says so', async () => {
  for (const on of [true, false]) {
    const settings = { email_code_sign_in: on };
    expect((await run(stub(200, [site], [], settings))).emailCode).toBe(on);
    expect((await run(stub(404, [], [], settings))).emailCode).toBe(on);
  }
});

describe('registration', () => {
  it.each([
    [{ registration_enabled: true }, true],
    [{ registration_enabled: false }, false],
    [{}, false],
  ])('settings %j offer an account: %s', async (settings, offered) => {
    expect((await run(stub(200, [site], [], settings))).registrationEnabled).toBe(offered);
    expect((await run(stub(404, [], [], settings))).registrationEnabled).toBe(offered);
  });
});

/**
 * Themes are data (ADR 0007): a site's own theme wins (ADR 0077); else the
 * tenant's theme comes from the public settings, and the kit turns it into
 * daisyUI's variables — dropping anything that is not a colour, a length or a
 * known name, since the result lands in a style attribute.
 */
describe('theme as data', () => {
  const tenant = {
    scheme: 'dark',
    colors: { primary: '#111111', accent: '#222222' },
    font: 'serif',
  };

  it('draws a site without its own theme with the tenant theme', async () => {
    const data = await run(stub(200, [site], [], { theme: tenant }));
    expect(data.tokens).toEqual(tenant);
  });

  it('draws a site with its own theme alone (ADR 0077)', async () => {
    const own = { colors: { primary: '#0055aa' }, dark: { colors: { primary: '#88bbff' } } };
    const data = await run(stub(200, [{ ...site, theme: own }], [], { theme: tenant }));
    expect(data.tokens).toEqual(own);
  });

  it('uses the tenant theme alone when there is no site', async () => {
    const data = await run(stub(404, [], [], { theme: tenant }));
    expect(data.tokens).toEqual(tenant);
  });

  it('renders tokens as daisyUI variables', () => {
    expect(
      themeStyle({
        colors: { primary: 'oklch(62% 0.2 255)' },
        radius: { box: '1rem' },
        density: 'compact',
      }),
    ).toBe(
      '--color-primary:oklch(62% 0.2 255);--radius-box:1rem;--size-field:0.21875rem;--size-selector:0.21875rem',
    );
    expect(themeName({ scheme: 'dark' })).toBe('dark');
  });

  it('pairs the light and dark palettes when the device picks the mode', () => {
    const theme = {
      colors: { primary: '#0055aa', 'base-100': '#ffffff', accent: '#ff8800' },
      dark: { colors: { primary: '#88bbff', 'base-100': '#111111', info: '#3399ff' } },
    };
    // `accent` and `info` are in one palette only: left to daisyUI's base theme.
    expect(themeStyle(theme)).toBe(
      '--color-primary:light-dark(#0055aa, #88bbff);--color-base-100:light-dark(#ffffff, #111111)',
    );
    expect(themeName(theme)).toBeUndefined();
  });

  it('draws only the palette a forced scheme names', () => {
    const colors = { primary: '#0055aa' };
    const dark = { colors: { primary: '#88bbff' } };
    expect(themeStyle({ scheme: 'dark', colors, dark })).toBe('--color-primary:#88bbff');
    expect(themeStyle({ scheme: 'light', colors, dark })).toBe('--color-primary:#0055aa');
    // No dark palette: `colors` is drawn whatever the scheme, as before ADR 0076.
    expect(themeStyle({ scheme: 'dark', colors })).toBe('--color-primary:#0055aa');
    expect(themeStyle({ colors })).toBe('--color-primary:#0055aa');
  });

  it('treats a dark palette with no valid colour as absent', () => {
    const hostile = {
      colors: { primary: '#0055aa' },
      dark: { colors: { primary: ')};body{display:none' } },
    };
    expect(themeStyle(hostile)).toBe('--color-primary:#0055aa');
    expect(themeStyle({ colors: { primary: '#0055aa' }, dark: 'x' as never })).toBe(
      '--color-primary:#0055aa',
    );
  });

  it('drops a value that could leave its declaration', () => {
    const hostile = {
      colors: { primary: 'red;background:url(https://x)', secondary: '#fff' },
      radius: { box: '1rem}body{display:none' },
      font: 'x;y' as never,
      scheme: 'dark;' as never,
    };
    expect(themeStyle(hostile)).toBe('--color-secondary:#fff');
    expect(themeName(hostile)).toBeUndefined();
  });
});
