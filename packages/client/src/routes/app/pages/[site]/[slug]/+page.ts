import { isRedirect, redirect } from '@sveltejs/kit';
import type { PageLoad } from './$types';
import { loadPage, movedTo } from '#lib/ext/content/pages/load.js';
import { engineFetch } from '#lib/engine-fetch.js';
import { workspaceFetch } from '#lib/tenant.js';

/**
 * A page of a signed-in site: the same publication read as `(public)/[slug]`,
 * named by its site, with the member's session. Who may read it is the
 * engine's rules on `page_publications` (content/pages); a page the member may
 * not read is not found.
 */
export const ssr = false;

export const load: PageLoad = async ({ params, fetch, parent }) => {
  await parent(); // the unit is settled there
  try {
    const f = engineFetch(workspaceFetch(fetch));
    const data = await loadPage(f, params.slug, { site: params.site });
    const moved = data ? null : await movedTo(f, params.slug, { site: params.site });
    if (moved) redirect(301, `/app/pages/${params.site}/${moved.slug}`);
    if (!data) return { page: null, site: null, blocks: [], record: null, status: 404 };
    return { ...data, status: 200 };
  } catch (err) {
    if (isRedirect(err)) throw err;
    return { page: null, site: null, blocks: [], record: null, status: 502 };
  }
};
