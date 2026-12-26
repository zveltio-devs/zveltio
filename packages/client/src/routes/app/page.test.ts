/**
 * The home reads the engine's own routes (ADR 0065), not `/ext/analytics/dashboard`:
 * the caller's layout row, the public settings, `/health`, and the tenant overview,
 * whose 403 for a non-administrator is what hides the admin widgets.
 */

import { describe, expect, it } from 'vitest';

const { load } = await import('./+page');

type Out = { overview: unknown; layout: unknown; [k: string]: unknown };
const run = async (answers: Record<string, Response>) => {
  const seen: string[] = [];
  const fetch = (async (u: string) => {
    seen.push(u);
    const hit = Object.entries(answers).find(([k]) => u.includes(k));
    return hit ? hit[1].clone() : new Response('{}', { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  const out = (await load({ fetch, parent: async () => ({}) } as unknown as Parameters<
    typeof load
  >[0])) as unknown as Out;
  return { out, seen };
};
const ok = (body: unknown) => new Response(JSON.stringify(body));

describe('/app home load', () => {
  it('reads the data API, public settings, health and overview', async () => {
    const overview = { members: { total: 2, admins: 1 }, encryption: true };
    const { out, seen } = await run({
      '/api/data/dashboard_layouts': ok({ records: [{ id: 'L1', widgets: ['welcome'] }] }),
      '/api/settings/public': ok({ company_name: 'Acme' }),
      '/health': ok({ status: 'ok' }),
      '/api/tenants/current/overview': ok(overview),
    });
    expect(seen.some((u) => u.includes('/ext/'))).toBe(false);
    expect(seen.some((u) => u.includes('dashboard_layouts?scope[eq]=user'))).toBe(true);
    expect(out).toMatchObject({
      loaded: true,
      canPersonalize: true,
      organization: 'Acme',
      healthOk: true,
      layout: { id: 'L1', widgets: ['welcome'] },
      overview,
    });
  });

  it('a 403 from the overview leaves it null (admin widgets hidden)', async () => {
    const { out } = await run({
      '/api/data/dashboard_layouts': ok({ records: [] }),
      '/api/settings/public': ok({}),
      '/health': ok({}),
      '/api/tenants/current/overview': new Response('{}', { status: 403 }),
    });
    expect(out.overview).toBeNull();
    expect(out.layout).toBeNull();
    expect(out.loaded).toBe(true);
  });

  it.each([404, 403])(
    'layouts answered with %i leave the default home, not personalizable',
    async (status) => {
      const { out } = await run({
        '/api/data/dashboard_layouts': new Response('{}', { status }),
        '/api/settings/public': ok({}),
        '/health': ok({}),
        '/api/tenants/current/overview': new Response('{}', { status: 403 }),
      });
      expect(out).toMatchObject({ loaded: true, canPersonalize: false, layout: null });
    },
  );

  it('a failed layout read or a non-403 overview failure is not drawn as a default', async () => {
    const base = {
      '/api/settings/public': ok({}),
      '/health': ok({}),
    };
    const layoutDown = await run({
      ...base,
      '/api/data/dashboard_layouts': new Response('{}', { status: 500 }),
      '/api/tenants/current/overview': ok({}),
    });
    expect(layoutDown.out.loaded).toBe(false);
    const overviewDown = await run({
      ...base,
      '/api/data/dashboard_layouts': ok({ records: [] }),
      '/api/tenants/current/overview': new Response('{}', { status: 500 }),
    });
    expect(overviewDown.out.loaded).toBe(false);
  });
});
