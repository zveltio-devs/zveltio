// `zveltio extension validate` refuses the forwardCredentials the engine would refuse.
import { describe, expect, it } from 'bun:test';
import { validateManifest } from '../validate/index.js';

const base = {
  name: 'a',
  displayName: 'A',
  category: 'custom',
  description: 'd',
  version: '1.0.0',
};
const route = { method: 'POST', path: '/scim', access: 'public', handler: 'scim' };
const errors = (manifest: Record<string, unknown>) =>
  validateManifest({ manifest: { ...base, ...manifest } }).filter(
    (e) => e.code === 'MANIFEST_BAD_FORWARD_CREDENTIALS',
  );
const onRoute = (forwardCredentials: unknown, extra: Record<string, unknown> = {}) =>
  errors({ routes: [{ ...route, ...extra, forwardCredentials }] });

describe('manifest routes[].forwardCredentials (v2 entry 7)', () => {
  it('accepts a credential header on a public route', () => {
    expect(onRoute(['authorization'])).toEqual([]);
  });

  it('refuses an unknown header, a caller route and a non-list', () => {
    expect(onRoute(['stripe-signature'])).toHaveLength(1);
    expect(onRoute(['cookie'], { access: 'caller' })).toHaveLength(1);
    expect(onRoute('authorization')).toHaveLength(1);
  });

  // Keyed by a path, an approved header reached every method on it.
  it('refuses the top-level path-keyed map', () => {
    const manifest = {
      ...base,
      routes: [route],
      forwardCredentials: { '/scim': ['authorization'] },
    };
    expect(validateManifest({ manifest }).map((e) => e.code)).toEqual(['MANIFEST_REMOVED_KEY']);
  });
});

describe('manifest apiKeyRoutes', () => {
  const routeErrors = (apiKeyRoutes: unknown) =>
    validateManifest({ manifest: { ...base, apiKeyRoutes } }).filter(
      (e) => e.code === 'MANIFEST_BAD_API_KEY_ROUTE',
    );

  it('accepts a list of method + pattern', () => {
    expect(routeErrors(['GET /items'])).toEqual([]);
  });

  it('refuses a bare string where the engine wants a list', () => {
    expect(routeErrors('GET /items')).toHaveLength(1);
  });
});
