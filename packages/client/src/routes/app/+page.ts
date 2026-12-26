import type { PageLoad } from './$types';
import { workspaceFetch } from '#lib/tenant.js';

// SPA load (no server runtime in production). The home reads four engine
// answers (ADR 0065): the caller's own layout row from the data API (the
// collection's owner-only row rule returns no one else's), the public
// settings, `/health`, and the tenant overview, which only that tenant's
// administrator gets: a 403 is how the admin widgets stay hidden.
const ENGINE_URL: string =
  import.meta.env.PUBLIC_ENGINE_URL ||
  (typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000');

export const ssr = false;

export interface Overview {
  members: { total: number; admins: number };
  data: { collections: number; records_estimate: number | null };
  activity: {
    today: number;
    recent: Array<{
      event_type?: string;
      resource_type?: string;
      resource_id?: string;
      created_at: string;
    }>;
  };
  encryption: boolean;
  last_backup: string | null;
}
export interface Layout {
  id: string;
  widgets: string[] | null;
}

/** The answer and its status; `0` when the engine was not reached or the body was not JSON. */
async function read<T>(
  fetch: typeof globalThis.fetch,
  path: string,
): Promise<{ status: number; body: T | null }> {
  try {
    const res = await fetch(`${ENGINE_URL}${path}`, { credentials: 'include' });
    return { status: res.status, body: res.ok ? ((await res.json()) as T) : null };
  } catch {
    return { status: 0, body: null };
  }
}

export const load: PageLoad = async ({ fetch: send, parent }) => {
  await parent(); // the unit is settled there
  const fetch = workspaceFetch(send);
  const [rows, settings, health, overview] = await Promise.all([
    read<{ records: Layout[] }>(fetch, '/api/data/dashboard_layouts?scope[eq]=user&limit=1'),
    read<Record<string, unknown>>(fetch, '/api/settings/public'),
    read<unknown>(fetch, '/health'),
    read<Overview>(fetch, '/api/tenants/current/overview'),
  ]);
  // The collection comes with `analytics/dashboard`: not there (404), or not
  // this caller's to read (403), the home is the default one and stays so.
  const layoutsServed = rows.status !== 404 && rows.status !== 403;
  const organization = ['company_name', 'site_name', 'app_name']
    .map((k) => settings.body?.[k])
    .find((v): v is string => typeof v === 'string' && v !== '');
  return {
    engineUrl: ENGINE_URL,
    layout: rows.body?.records[0] ?? null,
    canPersonalize: layoutsServed,
    // Drawn only on answers it can trust. A failed layout read is not "no
    // personal row" (a save would then POST into the unique key, a reset would
    // do nothing), and only a 403 from the overview means "not an administrator":
    // any other failure would hide a real admin's widgets without a word.
    loaded:
      (rows.body !== null || !layoutsServed) && (overview.body !== null || overview.status === 403),
    organization: organization ?? null,
    healthOk: health.body !== null,
    overview: overview.body,
  };
};
