/**
 * Fail-closed `/ext/*` auth gate (middleware/extension-auth-gate.ts).
 *
 * Drives the middleware through a real Hono app with a fake session resolver:
 * asserts undeclared routes are 401 for anonymous callers, declared public routes
 * pass through anonymously, an authenticated session always passes, longest-name
 * ownership wins for nested extensions, and the env kill-switch disables it.
 */

import { afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import {
  admittedApiKey,
  extensionAuthGate,
  gatePrincipal,
  keyAwareCheckPermission,
  registerExtensionPublicRoutes,
  _resetPublicRouteRegistryForTests,
} from '../../middleware/extension-auth-gate.js';
import { initPermissions, initTenantManager } from '../../lib/tenancy/index.js';
import type { Database } from '../../db/index.js';
import { CannedDb } from './fixtures/canned-db.js';

const authWithUser = {
  api: { getSession: async () => ({ user: { id: 'u1', name: 'U', role: 'member' } }) },
};
const authAnon = { api: { getSession: async () => null } };

/**
 * `validateApiKey` stamps `last_used_at` through the pool; any chain resolves.
 * A query's `rows` answer one row, so the gate's activation lookup finds every
 * extension on (`isExtensionActiveAnywhere`: no tenant here).
 */
const dbStub: unknown = new Proxy(() => {}, {
  get: (_t, prop) =>
    prop === 'then' ? undefined : prop === 'rows' ? [{ ok: true }] : () => dbStub,
  apply: () => dbStub,
});
(dbStub as { execute?: unknown }).execute = undefined;

// A key acting in the default tenant acts on its issuer's standing there
// (`apiKeyActsIn`): this issuer has no `zv_tenant_users` row at all, the plain
// single-tenant case, which the default tenant admits.
initTenantManager({
  getExecutor: () => ({
    transformQuery: (q: unknown) => q,
    compileQuery: (q: unknown) => ({ sql: '', parameters: [], query: q }),
    executeQuery: async () => ({ rows: [{ n: 0, live: 0 }] }),
  }),
} as unknown as Database);

// The gate resolves a session's role (`principalRole` → `lookupGod`) on the
// permissions pool. Without `initPermissions` that pool is unset and kysely runs
// the query on its no-op executor (500); in the full suite an earlier file
// happened to leave it set. An empty canned db answers "no god row, no grants".
beforeAll(async () => {
  process.env.BETTER_AUTH_SECRET ??= 'unit-test-secret-minimum-32-characters-xx';
  await initPermissions(new CannedDb().kysely as unknown as Database);
});

type KeyRow = {
  tenant_id: string | null;
  id?: string;
  name?: string;
  scopes?: unknown;
  created_by?: string | null;
};

/** Stands in for session-prefetch: the key row it would have looked up (or null). */
function appWith(auth: unknown, prefetchedKey?: KeyRow | null) {
  const app = new Hono();
  if (prefetchedKey !== undefined) {
    app.use('*', async (c, next) => {
      c.set('prefetchedApiKey', prefetchedKey as never);
      await next();
    });
  }
  app.use('/ext/*', extensionAuthGate(auth as never, dbStub as never));
  // A representative extension route + a couple of siblings.
  app.get('/ext/sms/config', (c) => c.text('config'));
  app.post('/ext/sms/webhook/twilio', (c) => c.text('hook'));
  app.get('/ext/content/page-builder/cms/:slug', (c) => c.text('page'));
  app.get('/ext/content/page-builder/blocks', (c) => c.text('blocks'));
  // What an extension handler sees: the caller, and its own `ctx.checkPermission`.
  const casbin: string[] = [];
  const check = keyAwareCheckPermission('finance/invoicing', async (u, r, a) => {
    casbin.push(`${u}:${r}:${a}`);
    // `issuer` holds what it is asked; `demoted` has lost it.
    return u === 'u1' || u === 'issuer';
  });
  // The previous request's context, kept past its end.
  let kept: unknown;
  const seen = async (c: {
    get: (k: 'user') => { id: string };
    json: (b: unknown) => Response;
  }) => {
    const stale = kept === undefined ? 'none' : (gatePrincipal(kept)?.user.id ?? null);
    kept = c;
    return c.json({
      own: gatePrincipal(c)?.user.id ?? null,
      // A look-alike of this request's context, and one from an earlier request.
      forged: gatePrincipal({ get: c.get }) ?? null,
      stale,
      user: c.get('user').id,
      admitted: admittedApiKey()?.id ?? null,
      create: await check(c.get('user').id, 'invoices', 'create'),
      // Another key's principal, asked inside this key's admitted request.
      otherKey: await check('apikey:22222222-2222-4222-8222-222222222222', 'invoices', 'create'),
      settle: await check(c.get('user').id, 'invoices', 'settle'),
      casbin,
    });
  };
  app.get('/ext/finance/invoicing/invoices', seen as never);
  app.post('/ext/finance/invoicing/invoices', seen as never);
  app.delete('/ext/finance/invoicing/invoices/:id', seen as never);
  app.get('/ext/finance/invoicing/company', seen as never);
  return app;
}

afterEach(() => {
  _resetPublicRouteRegistryForTests();
  delete process.env.ZVELTIO_EXT_AUTH_GATE;
});

describe('extensionAuthGate', () => {
  it('401s an anonymous call to an undeclared route', async () => {
    registerExtensionPublicRoutes('sms', []); // nothing public
    const res = await appWith(authAnon).request('/ext/sms/config');
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe('EXT_AUTH_REQUIRED');
  });

  it('lets an anonymous call through to a declared public route', async () => {
    registerExtensionPublicRoutes('sms', [
      { method: 'POST', path: '/webhook/twilio', access: 'public' },
    ]);
    const res = await appWith(authAnon).request('/ext/sms/webhook/twilio', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('hook');
  });

  it('decides a declared route by the route it resolves to, method and path (ADR 0039)', async () => {
    registerExtensionPublicRoutes(
      'sms',
      [
        { method: 'POST', path: '/hook/:id', access: 'public' },
        { method: 'GET', path: '/hook/x', access: 'caller' },
        { method: 'POST', path: '/:a/:b', access: 'public' },
      ],
      [],
      [{ name: 'noop', permission: { action: 'execute' } }],
    );
    const app = appWith(authAnon);
    app.all('/ext/sms/*', (c) => c.text('served'));
    const status = async (method: string, path: string) =>
      (await app.request(`/ext/sms${path}`, { method })).status;
    expect(await status('POST', '/hook/1')).toBe(200);
    // The caller route of the public one's shape, and the public path's other methods.
    expect(await status('GET', '/hook/x')).toBe(401);
    expect(await status('GET', '/hook/1')).toBe(401);
    expect(await status('HEAD', '/hook/1')).toBe(401);
    // One segment more is no declared route.
    expect(await status('POST', '/hook/1/2')).toBe(401);
    // `/:a/:b` has the action route's shape; the action is not its to open.
    expect(await status('POST', '/actions/noop')).toBe(401);
    expect(await status('POST', '/other/thing')).toBe(200);
  });

  it('still gates a sibling of a public route', async () => {
    registerExtensionPublicRoutes('sms', [
      { method: 'POST', path: '/webhook/twilio', access: 'public' },
    ]);
    const res = await appWith(authAnon).request('/ext/sms/config');
    expect(res.status).toBe(401);
  });

  it('lets an authenticated session reach any route', async () => {
    registerExtensionPublicRoutes('sms', []);
    const res = await appWith(authWithUser).request('/ext/sms/config');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('config');
  });

  // The SDK signs its client out on any 401, so a valid key is refused with 403.
  it('403s a valid API key of this tenant — and never lets it through', async () => {
    registerExtensionPublicRoutes('sms', []);
    const key = 'zvk_0123456789abcdef';
    const sends: Record<string, string>[] = [
      { 'X-API-Key': key },
      { Authorization: `Bearer ${key}` },
    ];
    for (const headers of sends) {
      const res = await appWith(authAnon, { tenant_id: null }).request('/ext/sms/config', {
        headers,
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe('EXT_SESSION_REQUIRED');
    }
  });

  it('401s an unknown key and a key of another tenant', async () => {
    registerExtensionPublicRoutes('sms', []);
    const headers = { 'X-API-Key': 'zvk_0123456789abcdef' };
    const unknown = await appWith(authAnon, null).request('/ext/sms/config', { headers });
    expect(unknown.status).toBe(401);
    expect(((await unknown.json()) as { code: string }).code).toBe('EXT_AUTH_REQUIRED');
    const foreign = await appWith(authAnon, {
      tenant_id: '00000000-0000-0000-0000-0000000000fd',
    }).request('/ext/sms/config', { headers });
    expect(foreign.status).toBe(401);
  });

  it('supports wildcard patterns', async () => {
    registerExtensionPublicRoutes('content/page-builder', [
      { method: 'GET', path: '/cms/*', access: 'public' },
    ]);
    const app = appWith(authAnon);
    expect((await app.request('/ext/content/page-builder/cms/home')).status).toBe(200);
    // A non-cms route on the same extension stays gated.
    expect((await app.request('/ext/content/page-builder/blocks')).status).toBe(401);
  });

  it('resolves the LONGEST owning extension name (nested)', async () => {
    // Both a parent and a nested extension exist; the nested one owns the path.
    registerExtensionPublicRoutes('content', [{ method: 'GET', path: '/cms/*', access: 'public' }]); // would falsely match
    registerExtensionPublicRoutes('content/page-builder', []); // real owner, nothing public
    const res = await appWith(authAnon).request('/ext/content/page-builder/cms/home');
    // Owner is content/page-builder (longer), which declares nothing public → 401.
    expect(res.status).toBe(401);
  });

  it('resolves the longest name whatever order the extensions registered in', async () => {
    // The registry is a Map, iterated in insertion order: the case above would
    // pass with "the last name that matches wins". Here the parent comes last.
    registerExtensionPublicRoutes('content/page-builder', []);
    registerExtensionPublicRoutes('content', [
      { method: 'GET', path: '/page-builder/cms/*', access: 'public' },
    ]);
    const res = await appWith(authAnon).request('/ext/content/page-builder/cms/home');
    expect(res.status).toBe(401);
  });

  it('matches a public pattern as a whole path, not as a prefix or a regex', async () => {
    registerExtensionPublicRoutes('sms', [
      { method: 'POST', path: '/webhook/twilio', access: 'public' },
      { method: 'GET', path: '/feed.xml', access: 'public' },
    ]);
    const app = appWith(authAnon);
    app.post('/ext/sms/webhook/twilio/admin', (c) => c.text('admin'));
    app.get('/ext/sms/feedXxml', (c) => c.text('not the feed'));
    expect((await app.request('/ext/sms/webhook/twilio/admin', { method: 'POST' })).status).toBe(
      401,
    );
    expect((await app.request('/ext/sms/feedXxml')).status).toBe(401);
  });

  it("applies an extension's rules to its own root path", async () => {
    registerExtensionPublicRoutes('sms', [{ method: 'GET', path: '/', access: 'public' }]);
    const app = appWith(authAnon);
    app.get('/ext/sms', (c) => c.text('root'));
    expect((await app.request('/ext/sms')).status).toBe(200);
  });

  // The variable once switched the gate off for every route of every extension.
  // It is gone: setting it changes nothing.
  it('cannot be switched off: ZVELTIO_EXT_AUTH_GATE=0 still answers 401', async () => {
    process.env.ZVELTIO_EXT_AUTH_GATE = '0';
    try {
      registerExtensionPublicRoutes('sms', []);
      const res = await appWith(authAnon).request('/ext/sms/config');
      expect(res.status).toBe(401);
    } finally {
      delete process.env.ZVELTIO_EXT_AUTH_GATE;
    }
  });

  it('never gates a CORS preflight', async () => {
    registerExtensionPublicRoutes('sms', []);
    const res = await appWith(authAnon).request('/ext/sms/config', { method: 'OPTIONS' });
    expect(res.status).not.toBe(401);
  });

  describe('apiKeyRoutes', () => {
    const KEY_ID = '11111111-1111-4111-8111-111111111111';
    const headers = { 'X-API-Key': 'zvk_0123456789abcdef' };
    const key = (
      scopes: unknown,
      tenant_id: string | null = null,
      created_by = 'issuer',
    ): KeyRow => ({
      tenant_id,
      id: KEY_ID,
      name: 'k',
      scopes,
      created_by,
    });
    const INV = [{ collection: '$ext:finance/invoicing', actions: ['read', 'create'] }];
    const declareRoutes = () =>
      registerExtensionPublicRoutes('finance/invoicing', [], ['GET /invoices', 'POST /invoices']);
    const body = async (res: Response) =>
      (await res.json()) as {
        user: string;
        admitted: string | null;
        create: boolean;
        otherKey: boolean;
        settle: boolean;
        casbin: string[];
        own: string | null;
        forged: unknown;
        stale: string | null;
        code?: string;
      };

    it('admits a key holding $ext:<name> on a declared route, as the key principal', async () => {
      declareRoutes();
      const app = appWith(authAnon, key(INV));
      for (const method of ['GET', 'POST']) {
        const res = await app.request('/ext/finance/invoicing/invoices', { method, headers });
        expect(res.status).toBe(200);
        const b = await body(res);
        expect(b.user).toBe(`apikey:${KEY_ID}`);
        expect(b.admitted).toBe(`apikey:${KEY_ID}`);
        // The extension's own checks read the scope, then ask the same of the
        // key's issuer — never of the key, and not at all once the scope refuses.
        expect(b.create).toBe(true);
        expect(b.otherKey).toBe(false);
        expect(b.settle).toBe(false);
        expect([...new Set(b.casbin)]).toEqual(['issuer:invoices:create']);
      }
    });

    it('refuses a key what its issuer may no longer do, whatever its scope', async () => {
      declareRoutes();
      const res = await appWith(authAnon, key(INV, null, 'demoted')).request(
        '/ext/finance/invoicing/invoices',
        { headers },
      );
      const b = await body(res);
      expect(b.create).toBe(false);
      expect(b.casbin).toEqual(['demoted:invoices:create']);
    });

    it('gatePrincipal answers only for the running request’s own context', async () => {
      declareRoutes();
      const app = appWith(authAnon, key(INV));
      const first = await body(await app.request('/ext/finance/invoicing/invoices', { headers }));
      expect(first.own).toBe(`apikey:${KEY_ID}`);
      expect(first.forged).toBeNull();
      const second = await body(await app.request('/ext/finance/invoicing/invoices', { headers }));
      expect(second.own).toBe(`apikey:${KEY_ID}`);
      expect(second.stale).toBeNull();
    });

    it('403s a key without the action, with another extension scope, or with a `*` data grant', async () => {
      declareRoutes();
      for (const scopes of [
        [{ collection: '$ext:finance/invoicing', actions: ['read'] }],
        [{ collection: '$ext:crm', actions: ['*'] }],
        [{ collection: '*', actions: ['*'] }],
      ]) {
        const res = await appWith(authAnon, key(scopes)).request(
          '/ext/finance/invoicing/invoices',
          { method: 'POST', headers },
        );
        expect(res.status).toBe(403);
      }
    });

    it('keeps an undeclared route or method session-only for the same key', async () => {
      declareRoutes();
      const app = appWith(
        authAnon,
        key([{ collection: '$ext:finance/invoicing', actions: ['*'] }]),
      );
      for (const [path, method] of [
        ['/ext/finance/invoicing/company', 'GET'],
        ['/ext/finance/invoicing/invoices/x', 'DELETE'],
      ] as const) {
        const res = await app.request(path, { method, headers });
        expect(res.status).toBe(403);
        expect((await body(res)).code).toBe('EXT_SESSION_REQUIRED');
      }
    });

    it('ignores a malformed apiKeyRoutes entry instead of half-reading it', async () => {
      registerExtensionPublicRoutes('finance/invoicing', [], ['GET /invoices trailing-junk']);
      const res = await appWith(authAnon, key(INV)).request('/ext/finance/invoicing/invoices', {
        headers,
      });
      expect(res.status).toBe(403);
      expect((await body(res)).code).toBe('EXT_SESSION_REQUIRED');
    });

    it('401s an unknown key and another tenant key on a declared route', async () => {
      declareRoutes();
      const unknown = await appWith(authAnon, null).request('/ext/finance/invoicing/invoices', {
        headers,
      });
      expect(unknown.status).toBe(401);
      const foreign = await appWith(
        authAnon,
        key(INV, '00000000-0000-0000-0000-0000000000fd'),
      ).request('/ext/finance/invoicing/invoices', { headers });
      expect(foreign.status).toBe(401);
    });

    it('leaves a session unchanged, and a key id outside the admitted request refused', async () => {
      declareRoutes();
      const res = await appWith(authWithUser).request('/ext/finance/invoicing/invoices');
      const b = await body(res);
      expect(b.user).toBe('u1');
      expect(b.admitted).toBeNull();
      expect(b.casbin).toEqual(['u1:invoices:create', 'u1:invoices:settle']);
      const check = keyAwareCheckPermission('finance/invoicing', async () => true);
      expect(await check(`apikey:${KEY_ID}`, 'invoices', 'read')).toBe(false);
    });
  });
});
