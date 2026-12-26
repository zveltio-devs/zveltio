import { browser } from '$app/env';
import { useDataFetch } from '#lib/ext/content/pages/query.js';
import { engineFetch } from '#lib/engine-fetch.js';
import { loadLook } from '#lib/site-look.js';
import { workspaceFetch } from '#lib/tenant.js';

export const ssr = false;
export const prerender = false;

export async function load({ fetch }) {
  if (browser) {
    // Data blocks read the data API from the browser, at the engine's origin; a
    // page of the workspace reads the unit's records, a public one the address's.
    const send = engineFetch(window.fetch.bind(window));
    useDataFetch((url, init) =>
      (/^\/app(\/|$)/.test(window.location.pathname) ? workspaceFetch(send) : send)(url, init),
    );
  }
  return loadLook(fetch);
}
