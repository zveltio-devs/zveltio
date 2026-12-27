import { error, redirect } from '@sveltejs/kit';
import type { PageLoad } from './$types';
import { loadPage, movedTo } from '#lib/ext/content/pages/load.js';
import { engineFetch } from '#lib/engine-fetch.js';

// Drawn on the server by the engine (ADR 0005), as `/` is: the root layout says no.
export const ssr = true;

// Universal load. The published page is read from the data API as the visitor
// (`loadPage`, content/pages): an anonymous visitor is the tenant's `public`
// role, which reads only what the operator granted it (ADR 0017). Multi-tenant
// installs resolve the tenant by Host header server-side.
export const load: PageLoad = async ({ params, fetch }) => {
  const f = engineFetch(fetch);
  const data = await loadPage(f, params.slug).catch(() => error(502));
  if (data) return data;
  // The address a published page used to have leads to where it is now.
  const moved = await movedTo(f, params.slug).catch(() => null);
  if (moved) redirect(301, moved.is_homepage ? '/' : `/${moved.slug}`);
  // Thrown here, so the answer itself says 404 and no search engine keeps the address.
  error(404);
};
