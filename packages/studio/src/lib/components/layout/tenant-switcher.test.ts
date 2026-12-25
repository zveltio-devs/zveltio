/**
 * The switcher names the unit the records on screen come from. With several
 * units and none chosen the engine answers from its default, so naming the
 * first of the list put one unit's name over another's records.
 */
import { cleanup, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  slug: null as string | null,
  tenants: [] as { id: string; name: string; slug: string }[],
}));
vi.mock('#lib/api.js', () => ({
  api: { get: async () => ({ tenants: h.tenants }) },
  currentTenantSlug: () => h.slug,
  setCurrentTenantSlug: vi.fn(),
}));

const { default: TenantSwitcher } = await import('./TenantSwitcher.svelte');
const { currentUnit } = await import('#lib/shares.js');

const alta = { id: '2', name: 'Alta', slug: 'alta' };
const main = { id: '1', name: 'Default', slug: 'default' };

afterEach(cleanup);

describe('the unit switcher', () => {
  it('names no unit until one is chosen', async () => {
    h.slug = null;
    h.tenants = [alta, main];
    render(TenantSwitcher);
    expect((await screen.findByRole('button')).textContent).toContain('Choose a unit');
  });

  it('names the chosen unit', async () => {
    h.slug = 'default';
    h.tenants = [alta, main];
    render(TenantSwitcher);
    expect((await screen.findByRole('button')).textContent).toContain('Default');
  });

  it('a chosen unit that is gone is not replaced by another', () => {
    h.slug = 'closed';
    expect(currentUnit([alta, main])).toBeNull();
    h.slug = null;
    expect(currentUnit([main])).toBe(main);
  });
});
