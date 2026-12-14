import { api, currentTenantSlug } from '#lib/api.js';

/** A share this unit receives (ADR 0080); the names come from the route. */
export type ShareIn = {
  owner_tenant_id: string;
  owner_tenant_name?: string;
  collection: string;
  access: string;
};

/**
 * The unit the Studio stands in and what other units share with it. Any member
 * of the unit may read it; a refusal or a failure is `null` (no badge, no marker).
 */
export async function loadSharesIn(): Promise<{ unitId: string; shares: ShareIn[] } | null> {
  try {
    const { tenants } = await api.get<{ tenants: { id: string; slug: string }[] }>(
      '/api/tenants/me',
    );
    const unit = tenants.find((t) => t.slug === currentTenantSlug()) ?? tenants[0];
    if (!unit) return null;
    const { shares } = await api.get<{ shares: ShareIn[] }>(
      `/api/tenants/${unit.id}/shared-with-me`,
    );
    return { unitId: unit.id, shares };
  } catch {
    return null;
  }
}
