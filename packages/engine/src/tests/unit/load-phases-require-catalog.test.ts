/**
 * ZVELTIO_REQUIRE_CATALOG=1 and the runner's first-party tier (load-phases.ts).
 *
 * Regression guard: the fail-closed branch was DEAD. `fetchRegistryCatalog()` caught
 * every error of its own and always returned the local catalog, so the operator's
 * fail-closed switch silently did nothing. The fix gives the fetch a `requireRemote`
 * option that rethrows.
 *
 * Why it matters: local catalog entries are stamped `is_official: true`, so with
 * the registry unreachable a sideloaded extension named after one of them would
 * inherit first-party tier (level 0, `"*"` reach) on the runner.
 */

import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import * as extensionDownload from '../../lib/extensions/extension-download.js';
import { enforcePublisherTier } from '../../lib/extensions/load-phases.js';

const saved = process.env.ZVELTIO_REQUIRE_CATALOG;

afterEach(() => {
  if (saved === undefined) delete process.env.ZVELTIO_REQUIRE_CATALOG;
  else process.env.ZVELTIO_REQUIRE_CATALOG = saved;
  extensionDownload._resetCatalogCacheForTests();
});

describe('enforcePublisherTier — "*" on the runner (ADR 0062 d2)', () => {
  const WORKER = 'sideloaded-ext';
  /** No `engine.isolation`: the manifest does not decide where it runs (d1). */
  const STAR = {
    name: WORKER,
    version: '1.0.0',
    engine: { entry: 'engine/index.js', bundled: true },
    actions: [{ name: 'peek', reads: ['*'], writes: [] }],
  } as never;
  const catalog = (entries: unknown[]) =>
    spyOn(extensionDownload, 'fetchRegistryCatalog').mockResolvedValue(entries as never);

  it('level 0: a registry signature whose catalogue tier is first-party may list "*"', async () => {
    const spy = catalog([{ name: WORKER, publisher_tier: 'first-party' }]);
    try {
      const r = await enforcePublisherTier(WORKER, STAR, null, true);
      expect(r.ok && r.value.firstParty).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  for (const [label, entries] of [
    ['a verified tier (level 2)', [{ name: WORKER, publisher_tier: 'verified' }]],
    ['a community tier (level 2)', [{ name: WORKER, publisher_tier: 'community' }]],
    ['no catalog entry (level 2)', []],
  ] as const) {
    it(`refuses "*" on the runner for ${label}`, async () => {
      const spy = catalog(entries as never);
      try {
        const r = await enforcePublisherTier(WORKER, STAR, null, true);
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.lastLoadError).toContain('no verified first-party tier');
      } finally {
        spy.mockRestore();
      }
    });
  }

  it('refuses "*" on the runner when no catalog loaded', async () => {
    const spy = spyOn(extensionDownload, 'fetchRegistryCatalog').mockRejectedValue(
      new Error('registry down'),
    );
    try {
      expect((await enforcePublisherTier(WORKER, STAR, null, true)).ok).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('level 3: an operator key is never first-party, whatever the catalogue says of the name', async () => {
    const spy = catalog([{ name: WORKER, publisher_tier: 'first-party' }]);
    try {
      const r = await enforcePublisherTier(WORKER, STAR, 'my-key', false);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.lastLoadError).toMatch(/operator key "my-key" \(level 3\).*"\*"/);
      // A listed name changes nothing: an operator key runs on the runner.
      const listed = { ...(STAR as object), name: WORKER } as never;
      const r2 = await enforcePublisherTier(WORKER, listed, 'my-key', false);
      expect(r2.ok).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('an unsigned directory is refused on the runner before any tier', async () => {
    const r = await enforcePublisherTier(WORKER, STAR, null, false);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.lastLoadError).toContain('is not signed');
  });

  it('a worker must be bundled', async () => {
    const loose = { name: WORKER, version: '1.0.0' } as never;
    const r = await enforcePublisherTier(WORKER, loose, null, true);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.lastLoadError).toContain('engine.bundled');
  });

  it('ZVELTIO_REQUIRE_CATALOG=1: an unreachable registry refuses the load, "*" or not', async () => {
    const PLAIN = { ...(STAR as object), actions: [] } as never;
    const spy = spyOn(extensionDownload, 'fetchRegistryCatalog').mockRejectedValue(
      new Error('registry down'),
    );
    const was = process.env.ZVELTIO_REQUIRE_CATALOG;
    try {
      process.env.ZVELTIO_REQUIRE_CATALOG = '1';
      const refused = await enforcePublisherTier(WORKER, PLAIN, null, true);
      expect(refused.ok).toBe(false);
      expect(JSON.stringify(refused)).toContain('ZVELTIO_REQUIRE_CATALOG=1');
      // Without the flag the same outage degrades: no tier, so no "*", but it loads.
      delete process.env.ZVELTIO_REQUIRE_CATALOG;
      expect((await enforcePublisherTier(WORKER, PLAIN, null, true)).ok).toBe(true);
    } finally {
      if (was === undefined) delete process.env.ZVELTIO_REQUIRE_CATALOG;
      else process.env.ZVELTIO_REQUIRE_CATALOG = was;
      spy.mockRestore();
    }
  });

  it('asks the catalog to fail closed only when the flag is set', async () => {
    process.env.ZVELTIO_REQUIRE_CATALOG = '1';
    const spy = catalog([]);
    try {
      await enforcePublisherTier(WORKER, STAR, null, true);
      expect(spy).toHaveBeenCalledWith({ requireRemote: true });
    } finally {
      spy.mockRestore();
    }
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
