/**
 * The unit (tenant) the workspace works in. The address answers from one unit;
 * a person who belongs to another one has to have it named on every call, or
 * they are shown the address's records. Published pages name none: a site
 * belongs to its address, whoever reads it.
 */
const ENGINE_URL: string =
  import.meta.env.PUBLIC_ENGINE_URL ||
  (typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000');

export interface Unit {
  slug: string;
  name: string;
}

/** The choice Studio keeps too (its `lib/api.ts`): one per browser and address. */
const KEY = 'zveltio.tenantSlug';

/** The unit of the writes that wait to be sent: they belong to no other. */
const HELD = 'zveltio.waitingUnit';

let chosen: string | null = null;
/** What the calls name; `null` when the address already answers from the unit chosen. */
let named: string | null = null;

export const namedTenant = (): string | null => named;

/** `fetch` for the workspace: names the unit. */
export function workspaceFetch(f: typeof fetch): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    if (!named) return f(input, init);
    const headers = new Headers(init?.headers);
    headers.set('X-Tenant-Slug', named);
    return f(input, { ...init, headers });
  }) as typeof fetch;
}

function stored(key = KEY): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null; // storage refused by the browser
  }
}

/**
 * Settle the unit before the workspace asks for anything: the one chosen
 * before, else the address's, else the first of theirs. Someone who is not
 * signed in, or whom the address refuses, has none; the guard answers them.
 * Throws when the engine gives no answer: the address's unit would be a guess.
 */
export async function enterUnit(f: typeof fetch): Promise<{ units: Unit[]; unit: Unit | null }> {
  const res = await f(`${ENGINE_URL}/api/tenants/me`, { credentials: 'include' });
  if (res.status === 401 || res.status === 403) {
    chosen = named = null;
    return { units: [], unit: null };
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { tenants, current } = (await res.json()) as { tenants: Unit[]; current: string | null };
  const bySlug = (slug: string | null) => tenants.find((t) => t.slug === slug);
  const unit =
    bySlug(chosen) ??
    bySlug(heldUnit()) ??
    bySlug(stored()) ??
    bySlug(current) ??
    tenants[0] ??
    null;
  chosen = unit?.slug ?? null;
  named = chosen === current ? null : chosen;
  return { units: tenants.map(({ slug, name }) => ({ slug, name })), unit };
}

/** The unit whose writes wait, when some do: Studio may have chosen another since. */
export const heldUnit = (): string | null => stored(HELD);

/** A write is kept for the unit the workspace is in. */
export function holdUnit(): void {
  try {
    if (chosen) localStorage.setItem(HELD, chosen);
  } catch {
    // Where storage is refused, no write is kept either.
  }
}

/** Nothing waits any more. */
export function releaseUnit(): void {
  try {
    localStorage.removeItem(HELD);
  } catch {
    // As above.
  }
}

/** Keep the choice; the workspace is loaded anew for it. */
export function chooseUnit(slug: string): void {
  chosen = slug;
  releaseUnit();
  try {
    localStorage.setItem(KEY, slug);
  } catch {
    // Not kept: the next load starts from the address's unit.
  }
}
