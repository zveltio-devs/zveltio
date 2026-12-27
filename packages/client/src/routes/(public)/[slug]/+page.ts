import { error } from '@sveltejs/kit';
import type { PageLoad } from './$types';
import { loadPage } from '#lib/ext/content/pages/load.js';
import { engineFetch } from '#lib/engine-fetch.js';

// Drawn on the server by the engine (ADR 0005), as `/` is: the root layout says no.
export const ssr = true;

// Universal load. The published page is read from the data API as the visitor
// (`loadPage`, content/pages): an anonymous visitor is the tenant's `public`
// role, which reads only what the operator granted it (ADR 0017). Multi-tenant
// installs resolve the tenant by Host header server-side.
export const load: PageLoad = async ({ params, fetch }) => {
  const data = await loadPage(engineFetch(fetch), params.slug).catch(() => error(502));
  // Thrown here, so the answer itself says 404 and no search engine keeps the address.
  if (!data) error(404);
  return data;
};
