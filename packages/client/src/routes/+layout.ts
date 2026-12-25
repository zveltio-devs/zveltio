import { browser } from '$app/env';
import { initZveltio } from '#lib/zveltio.js';
import type { Theme } from '@zveltio/ui/theme';
import { loadSite, siteTheme } from '#lib/ext/content/pages/load.js';
import { useDataFetch } from '#lib/ext/content/pages/query.js';
import { engineFetch } from '#lib/engine-fetch.js';
import { setMapTiles } from '#lib/map-tiles.js';

export const ssr = false;
export const prerender = false;

const ENGINE_URL: string =
  import.meta.env.PUBLIC_ENGINE_URL ||
  (typeof window !== 'undefined' ? window.location.origin : '');

export async function load({ fetch }) {
  if (browser) {
    initZveltio().catch(() => {});
    // Data blocks read the data API from the browser, at the engine's origin.
    useDataFetch(engineFetch(window.fetch.bind(window)));
  }

  // Branding and navigation for the `client` site.
  //
  // Its `page_sites` row and published pages (content/pages `loadSite`), read
  // as the visitor; the row's column names are mapped here, once.
  // The theme as data (ADR 0007): the site's own theme when it has one
  // (ADR 0077), else the tenant's, else the instance's, from the public
  // settings (`siteTheme`).
  const [siteRes, settingsRes] = await Promise.allSettled([
    loadSite(engineFetch(fetch), 'client'),
    fetch(`${ENGINE_URL}/api/settings/public`, { credentials: 'include' }),
  ]);
  let base: Theme | null = null;
  // Whether the sign-in screens offer "Create account". False unless the engine
  // says otherwise: it holds the same gate, so an offer here would be refused.
  let registrationEnabled = false;
  try {
    if (settingsRes.status === 'fulfilled' && settingsRes.value.ok) {
      const settings = (await settingsRes.value.json()) as {
        theme?: Theme | null;
        map_tiles?: unknown;
        registration_enabled?: unknown;
      };
      base = settings.theme ?? null;
      registrationEnabled = settings.registration_enabled === true;
      setMapTiles(settings.map_tiles);
    }
  } catch {
    /* engine not ready — degrade gracefully */
  }

  try {
    const res = siteRes.status === 'fulfilled' ? siteRes.value : null;
    if (res) {
      const { site, nav } = res;
      return {
        tokens: siteTheme(base, site),
        theme: site
          ? {
              // A form saves a field left blank as an empty string, which is no name either.
              app_name: site.site_name || site.name || null,
              logo_url: site.site_logo_url ?? null,
              custom_css: site.custom_css ?? null,
              // The site vocabulary is sidebar | topbar | both; the layout's is
              // sidebar | top | none.
              nav_position: site.nav_position === 'topbar' ? 'top' : (site.nav_position ?? 'top'),
            }
          : null,
        nav: nav ?? [],
        registrationEnabled,
      };
    }
  } catch {
    /* engine not ready — degrade gracefully */
  }

  return { tokens: base, theme: null, nav: [], registrationEnabled };
}
