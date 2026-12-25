/**
 * What a "*" in an action's reads/writes needs (ADR 0053 d5), and the catalogue
 * fetch that no longer decides it.
 *
 * The tier used to be looked up in the catalogue by name, falling back to the
 * copy in this binary, which stamps its own entries official: a registry-signed
 * directory under a first-party name got level 0 on the catalogue's word. Now it
 * is the tier the registry signed with the archive (ADR 0056 amendment 4).
 */

import { describe, expect, it, spyOn } from 'bun:test';
import * as extensionDownload from '../../lib/extensions/extension-download.js';
import { enforcePublisherTier } from '../../lib/extensions/load-phases.js';

describe('enforcePublisherTier — "*" on the runner (ADR 0062 d2)', () => {
  /** A first-party name: the bundled catalogue calls it official. */
  const NAME = 'crm';
  const STAR = {
    name: NAME,
    version: '1.0.0',
    engine: { entry: 'engine/index.js', bundled: true },
    actions: [{ name: 'peek', reads: ['*'], writes: [] }],
  } as never;

  it('level 0: a registry signature that states first-party may list "*"', () => {
    const r = enforcePublisherTier(NAME, STAR, null, { tier: 'first-party' });
    expect(r.ok && r.value.firstParty).toBe(true);
  });

  for (const tier of ['verified', 'community', 'First-Party']) {
    it(`refuses "*" for the signed tier "${tier}" (level 2), a first-party name or not`, () => {
      const r = enforcePublisherTier(NAME, STAR, null, { tier });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.lastLoadError).toContain(`publisher tier "${tier}" (level 2)`);
        expect(r.lastLoadError).not.toContain('zveltio extensions update');
      }
    });
  }

  it('refuses "*" when the signature states no tier, and says to update', () => {
    const r = enforcePublisherTier(NAME, STAR, null, { tier: null });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.lastLoadError).toContain('states no publisher tier');
      expect(r.lastLoadError).toContain('zveltio extensions update crm');
    }
  });

  it('level 3: an operator key is never first-party', () => {
    const r = enforcePublisherTier(NAME, STAR, 'my-key', { tier: 'first-party' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.lastLoadError).toMatch(/operator key "my-key" \(level 3\).*"\*"/);
  });

  it('an unsigned directory is refused before any tier', () => {
    const r = enforcePublisherTier(NAME, STAR, null, null);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.lastLoadError).toContain('is not signed');
  });
});

describe('fetchRegistryCatalog — requireRemote', () => {
  it('swallows a registry failure by default and returns the local catalog', async () => {
    extensionDownload._resetCatalogCacheForTests();
    const spy = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));
    try {
      const catalog = await extensionDownload.fetchRegistryCatalog();
      expect(catalog.length).toBeGreaterThan(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('rethrows the registry failure when requireRemote is set', async () => {
    extensionDownload._resetCatalogCacheForTests();
    const spy = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));
    try {
      await expect(extensionDownload.fetchRegistryCatalog({ requireRemote: true })).rejects.toThrow(
        'network down',
      );
    } finally {
      spy.mockRestore();
    }
  });
});
