import { error, redirect } from '@sveltejs/kit';
import type { PageLoad } from './$types';
import { loadAddress } from '#lib/ext/content/pages/load.js';
import { engineFetch } from '#lib/engine-fetch.js';

// Drawn on the server by the engine (ADR 0005), as `/` is: the root layout says no.
export const ssr = true;

// Every path of the site: a page's address may hold `/`, and a record page's
// ends in its record's key. Universal load. The published page is read from the data API as the visitor
// (`loadAddress`, content/pages): an anonymous visitor is the tenant's `public`
// role, which reads only what the operator granted it (ADR 0017). Multi-tenant
// installs resolve the tenant by Host header server-side.
export const load: PageLoad = async ({ params, fetch }) => {
  const at = await loadAddress(engineFetch(fetch), params.slug).catch(() => error(502));
  if (at && 'page' in at) return at.page;
  // The address a published page used to have leads to where it is now.
  if (at) redirect(301, `/${at.moved}`);
  // Thrown here, so the answer itself says 404 and no search engine keeps the address.
  error(404);
};
