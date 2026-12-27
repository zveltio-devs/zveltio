/**
 * A failed `GET /api/data` used to look like a user with no collections: an
 * empty navigation and a 404 on every collection URL. The layout now reports
 * the failure, so the shell can say so and a collection page answers 503.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#lib/guards.js', () => ({ requireUser: async () => ({ user: { id: 'u1' } }) }));

vi.mock('#lib/zveltio.js', () => ({ initZveltio: async () => {} }));
const ownWorkspace = vi.fn(async (_id: string) => false);
vi.mock('#lib/workspace-owner.js', () => ({ ownWorkspace }));
vi.mock('#lib/site-look.js', () => ({
  loadLook: async (f: typeof fetch) => {
    await f('/look');
    return { theme: 'the unit', tokens: null, dates: {} };
  },
}));

const { load } = await import('./+layout');
const { chooseUnit } = await import('#lib/tenant.js');

const mine = (current: string, ...slugs: string[]) =>
  Response.json({ tenants: slugs.map((slug) => ({ slug, name: slug })), current });

const run = (fetch: typeof globalThis.fetch) =>
  load({
    fetch,
    url: new URL('http://x/app'),
    untrack: (f: () => unknown) => f(),
    parent: async () => ({ theme: 'the address', tokens: null, dates: {} }),
  } as unknown as Parameters<typeof load>[0]) as Promise<{
    collections: unknown[];
    collectionsFailed: boolean;
    units: { slug: string }[];
    unit: { slug: string } | null;
    theme: unknown;
  }>;

describe('/app layout load', () => {
  it('reports a failed collection list instead of an empty one', async () => {
    const out = await run(async (u) =>
      String(u).endsWith('/api/data')
        ? new Response('{}', { status: 500 })
        : mine('default', 'default'),
    );
    expect(out.collections).toEqual([]);
    expect(out.collectionsFailed).toBe(true);
  });

  it('an unreachable engine is a failure too', async () => {
    const out = await run(async (u) => {
      if (String(u).endsWith('/api/tenants/me')) return mine('default', 'default');
      throw new TypeError('fetch failed');
    });
    expect(out.collectionsFailed).toBe(true);
  });

  it('takes the browser over for the person signed in, and asks again who they are', async () => {
    ownWorkspace.mockResolvedValueOnce(true);
    const asked: string[] = [];
    await run(async (u) => {
      asked.push(new URL(String(u)).pathname);
      return String(u).endsWith('/api/tenants/me')
        ? mine('default', 'default')
        : Response.json({ collections: [] });
    });
    expect(ownWorkspace).toHaveBeenCalledWith('u1');
    expect(asked.slice(0, 4)).toEqual([
      '/api/tenants/me',
      '/api/tenants/me',
      '/api/me',
      '/api/data',
    ]);
  });

  it('a successful list is not a failure', async () => {
    const out = await run(async (u) =>
      String(u).endsWith('/api/tenants/me')
        ? mine('default', 'default')
        : Response.json({ collections: [{ name: 'tasks' }] }),
    );
    expect(out.collections).toEqual([{ name: 'tasks' }]);
    expect(out.collectionsFailed).toBe(false);
  });
});

/** The address answers from `default` unless a call names another unit. */
describe('the unit the workspace works in', () => {
  let asked: Record<string, string | null>;
  const enter = (me: () => Response) => {
    asked = {};
    return run(async (u, init) => {
      const path = String(u).replace(/^https?:\/\/[^/]+/, '');
      asked[path] = new Headers(init?.headers).get('x-tenant-slug');
      return path === '/api/tenants/me' ? me() : Response.json({ collections: [] });
    });
  };
  beforeEach(() => localStorage.clear());

  it('names their only unit when the address answers from another', async () => {
    const out = await enter(() => mine('default', 'beta'));
    expect(asked).toEqual({ '/api/tenants/me': null, '/api/data': 'beta', '/look': 'beta' });
    expect(out.theme).toBe('the unit');
  });

  it("names nothing in the address's own unit, and keeps its look", async () => {
    const out = await enter(() => mine('default', 'default'));
    expect(asked).toEqual({ '/api/tenants/me': null, '/api/data': null });
    expect(out.theme).toBe('the address');
  });

  it('with several, takes the one chosen before, and only while it is theirs', async () => {
    localStorage.setItem('zveltio.tenantSlug', 'gamma');
    expect((await enter(() => mine('default', 'beta', 'default'))).unit?.slug).toBe('default');
    chooseUnit('gamma');
    const out = await enter(() => mine('default', 'beta', 'gamma'));
    expect(out.units.map((u) => u.slug)).toEqual(['beta', 'gamma']);
    expect(asked['/api/data']).toBe('gamma');
  });

  it('forgets the last person: a refused list names nothing', async () => {
    await enter(() => mine('default', 'beta'));
    await enter(() => new Response('{}', { status: 401 }));
    expect(asked['/api/data']).toBeNull();
  });

  it("no answer about the units is an error, not the address's records", async () => {
    await expect(enter(() => new Response('{}', { status: 500 }))).rejects.toMatchObject({
      status: 503,
    });
    expect(asked).toEqual({ '/api/tenants/me': null });
  });
});

/** A bare `fetch` in the workspace asks the address's unit, whichever one is shown. */
it('every request of the workspace names its unit', () => {
  const files = import.meta.glob(['./**/*.{svelte,ts}', '!./**/*.test.ts'], {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>;
  expect(Object.keys(files).length).toBeGreaterThan(8);
  for (const [file, text] of Object.entries(files)) {
    if (!/\bfetch\b/.test(text)) continue;
    expect(text, file).toContain('workspaceFetch(');
    if (file.endsWith('.svelte')) expect(text, file).not.toMatch(/(?<!workspaceFetch\()\bfetch\(/);
  }
});
