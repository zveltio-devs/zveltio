import { api, currentTenantSlug } from '#lib/api.js';

/** A share this unit receives (ADR 0080); the names come from the route. */
export type ShareIn = {
  owner_tenant_id: string;
  owner_tenant_name?: string;
  collection: string;
  access: string;
};

/**
 * The unit the Studio stands in, of those a person may choose: the chosen one,
 * or the only one. With several and none chosen the engine answers from its own
 * default, which the list does not name, so this is `null` and never a guess: a
 * wrong name over the records is an invitation to write into the wrong unit.
 */
export function currentUnit<T extends { slug: string }>(units: readonly T[]): T | null {
  const slug = currentTenantSlug();
  if (slug) return units.find((t) => t.slug === slug) ?? null;
  return units.length === 1 ? (units[0] ?? null) : null;
}

/**
 * The unit the Studio stands in and what other units share with it. Any member
 * of the unit may read it; a refusal or a failure is `null` (no badge, no marker).
 */
export async function loadSharesIn(): Promise<{ unitId: string; shares: ShareIn[] } | null> {
  try {
    const { tenants } = await api.get<{ tenants: { id: string; slug: string }[] }>(
      '/api/tenants/me',
    );
    const unit = currentUnit(tenants);
    if (!unit) return null;
    const { shares } = await api.get<{ shares: ShareIn[] }>(
      `/api/tenants/${unit.id}/shared-with-me`,
    );
    return { unitId: unit.id, shares };
  } catch {
    return null;
  }
}
