import type { PageLoad } from './$types';
import { loadPage, type PagePayload } from '#lib/ext/content/pages/load.js';
import { engineFetch } from '#lib/engine-fetch.js';

// The root `/` is the app entry: a login/sign-up landing by DEFAULT (ADR 0001 —
// Zveltio is app/intranet-first, not public-first). It only shows a public page
// if the operator opted into one by publishing a page-builder homepage (slug
// `home`); absent that, login is not a "fallback" — it's the intended default.
//
// Universal load: rendered on the server by the engine (ADR 0005) and again in the browser.
export const ssr = true;

export const load: PageLoad = async ({ fetch }) => {
  // Optional public homepage: the publication a site flags as its homepage,
  // if content/pages is installed and the visitor may read it. Any failure just
  // means "no public homepage".
  let homepage: PagePayload | null = null;
  try {
    homepage = await loadPage(engineFetch(fetch), '');
  } catch {
    /* no public homepage — login landing is the default */
  }

  return { homepage };
};
