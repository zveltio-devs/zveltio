import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  answer: (_path: string, _unit?: string): { status: number; body?: unknown } => ({ status: 200 }),
  user: { id: 'u0' },
  n: 0,
  stand: vi.fn(),
}));
const reply = (path: string, init?: RequestInit) => {
  const { status, body } = h.answer(
    path,
    (init?.headers as Record<string, string> | undefined)?.['x-tenant-slug'],
  );
  return new Response(JSON.stringify(body ?? {}), { status });
};
vi.mock('./api.js', () => ({
  currentTenantSlug: () => null,
  setCurrentTenantSlug: h.stand,
  api: {
    fetch: async (path: string, init?: RequestInit) => reply(path, init),
    get: async (path: string) => reply(path).json(),
  },
}));
vi.mock('./auth.svelte.js', () => ({
  auth: {
    get user() {
      return h.user;
    },
  },
}));
vi.mock('./code-screens.js', () => ({
  codeScreen: (_: string, id?: string) => (id === 'scanner' ? {} : undefined),
}));

const { administers, elsewhere } = await import('./audience.js');

const view = (collection: string, id = 'v') => ({
  spec: 'zveltio.view/2',
  id,
  type: 'list',
  collection,
});
const page = (path: string, schema?: unknown) => ({
  path,
  label: path,
  ...(schema ? { schema, render: 'schema' } : {}),
});
const meta = {
  'hr/payroll': [page('/admin/hr/payroll', view('payslips'))],
  'content/pages': [
    page('/admin/pages', view('pages')),
    page('/admin/pages/builder/:id', view('pages')),
  ],
  ai: [page('/admin/ai/chat')],
  trace: [page('/admin/lots', view('lots')), page('/admin/lots/scan', view('lots', 'scanner'))],
};

/** A person who reads `reads`, on an instance with `installed`; 403 from every unit but `unit`. */
async function person(installed: (keyof typeof meta)[], reads: string[], unit = 'none') {
  h.user = { id: `u${++h.n}` };
  h.answer = (path, slug) => {
    if (path.startsWith('/api/api-keys')) return { status: slug === unit ? 200 : 403 };
    if (path === '/api/tenants/me')
      return { status: 200, body: { tenants: [{ slug: 'a' }, { slug: 'b' }] } };
    if (path === '/api/data')
      return { status: 200, body: { collections: reads.map((name) => ({ name })) } };
    if (path === '/api/actions') return { status: 200, body: { actions: [] } };
    return {
      status: 200,
      body: {
        extensions: installed,
        meta: installed.map((name) => ({ name, studio: { pages: meta[name] } })),
      },
    };
  };
  return (await administers()).administers;
}

beforeEach(() => {
  h.stand.mockClear();
  h.answer = () => ({ status: 200 });
});

it('takes an administrator of any of their units, and an engine that does not answer', async () => {
  expect(await person([], [], 'b')).toBe(true);
  h.user = { id: 'other' };
  h.answer = () => ({ status: 503 });
  expect(await administers()).toMatchObject({ administers: true, instance: true });
});

it('tells a unit from the installation: accounts are the installation’s', async () => {
  h.user = { id: 'delegate' };
  h.answer = (path) => ({ status: path.startsWith('/api/users') ? 403 : 200 });
  expect(await administers()).toMatchObject({ administers: true, instance: false });
});

it('stands in the only unit there is, and picks none of several', async () => {
  h.user = { id: 'only' };
  h.answer = (path, slug) =>
    path === '/api/tenants/me'
      ? { status: 200, body: { tenants: [{ slug: 'clinic' }] } }
      : { status: slug === 'clinic' ? 200 : 403 };
  expect(await administers()).toMatchObject({ administers: true });
  expect(h.stand.mock.calls).toEqual([['clinic']]);
  h.stand.mockClear();
  expect(await person([], [], 'b')).toBe(true);
  expect(h.stand).not.toHaveBeenCalled();
});

it('sends someone whose screens are all in the App there, but not off their account', async () => {
  expect(await person(['hr/payroll', 'content/pages'], ['payslips'])).toBe(false);
  expect(elsewhere('')).toBe('/app');
  expect(elsewhere('users')).toBe('/app');
  expect(elsewhere('account')).toBeNull();
  expect(elsewhere('hr/payroll')).toBeNull();
});

it.each([
  ['the site editor', 'content/pages', ['pages'], '/pages', 'pages/builder/1'],
  ['a page that is code', 'ai', [], '/ai/chat', 'ai/chat'],
  ['a screen Studio ships', 'trace', ['lots'], '/lots', 'lots/scan'],
] as const)(
  'keeps someone who uses %s, away from administration',
  async (_, ext, reads, home, own) => {
    await person([ext], [...reads]);
    expect(elsewhere('')?.endsWith(home)).toBe(true);
    expect(elsewhere('users')).toBe(elsewhere(''));
    expect(elsewhere(own)).toBeNull();
  },
);
