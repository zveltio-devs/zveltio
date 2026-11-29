/**
 * enforcePublisherTier (load-phases.ts) — the branches the existing suites don't
 * reach. `load-phases-peer-quota.test.ts` covers only the "absent from catalog →
 * community → inline blocked" path; these cover the two operator/manifest
 * escape hatches and the tiers that ARE allowed to run inline.
 *
 * marketplace-policy.md §2: only first-party may run inline, and since ADR 0062
 * d1 only a name on the engine's inline list reaches that gate; every other
 * extension runs as a worker, whatever its manifest declares.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import * as extensionDownload from '../../lib/extensions/extension-download.js';
import type { ExtensionCatalogEntry } from '../../lib/extensions/extension-catalog.js';
import {
  _setInlineForTests,
  _setInlineNamesForTests,
  enforcePublisherTier,
} from '../../lib/extensions/load-phases.js';

function catalogEntry(over: Partial<ExtensionCatalogEntry>): ExtensionCatalogEntry {
  return {
    name: 'the-ext',
    displayName: 'The Ext',
    description: 'x',
    category: 'custom',
    version: '1.0.0',
    author: 'x',
    tags: [],
    permissions: [],
    ...over,
  } as ExtensionCatalogEntry;
}

afterEach(() => {
  _setInlineForTests(false);
});

// `billing` left the inline list (ADR 0062 step 4); it stays this file's
// fixture name for an inline extension.
let wasNames: string[] = [];
beforeAll(() => {
  wasNames = _setInlineNamesForTests(['billing']);
});
afterAll(() => {
  _setInlineNamesForTests(wasNames);
});

describe('enforcePublisherTier — escape hatches', () => {
  it('the removed ZVELTIO_ALLOW_INLINE_THIRD_PARTY=1 no longer lets a sideloaded extension inline', async () => {
    process.env.ZVELTIO_ALLOW_INLINE_THIRD_PARTY = '1';
    const spy = spyOn(extensionDownload, 'fetchRegistryCatalog').mockResolvedValue([]);
    try {
      // A name on the inline list (ADR 0062 d1): every other one runs as a worker.
      const r = await enforcePublisherTier(
        'billing',
        {
          name: 'billing',
          version: '1.0.0',
        } as never,
        null,
        true,
      );
      expect(r.ok).toBe(false);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      delete process.env.ZVELTIO_ALLOW_INLINE_THIRD_PARTY;
    }
  });

  it('a signed bundled worker runs whatever its catalogue tier; only level 0 is first-party', async () => {
    _setInlineForTests(false);
    const spy = spyOn(extensionDownload, 'fetchRegistryCatalog').mockResolvedValue([]);
    try {
      const m = {
        name: 'worker-ext',
        version: '1.0.0',
        engine: { isolation: 'worker', bundled: true },
      } as never;
      const registry = await enforcePublisherTier('worker-ext', m, null, true);
      expect(registry.ok && registry.value.firstParty).toBe(false);
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockClear();
      // An operator key is level 3: no tier is looked up for it.
      expect((await enforcePublisherTier('worker-ext', m, 'ops-key')).ok).toBe(true);
      // ADR 0056 amendment 2026-11-18: unsigned, it never runs.
      const unsigned = await enforcePublisherTier('worker-ext', m);
      expect(unsigned.ok).toBe(false);
      if (!unsigned.ok) expect(unsigned.lastLoadError).toContain('is not signed');
      // Nor under the test override (RFC v3 phase D slice 4, S4): no mode in
      // which a worker differs from production.
      _setInlineForTests(true);
      const overridden = await enforcePublisherTier('worker-ext', m);
      expect(overridden.ok).toBe(false);
      if (!overridden.ok) expect(overridden.lastLoadError).toContain('is not signed');
      expect(spy).not.toHaveBeenCalled();
    } finally {
      _setInlineForTests(false);
      spy.mockRestore();
    }
  });

  it('an unbundled worker is refused, never imported inline', async () => {
    // load.ts takes the worker path only for a bundled entry; the gate once waved
    // an unbundled one through as a worker and the loader imported it inline.
    _setInlineForTests(false);
    const spy = spyOn(extensionDownload, 'fetchRegistryCatalog').mockResolvedValue([
      catalogEntry({ name: 'c-ext', publisher_tier: 'community' }),
    ]);
    try {
      const r = await enforcePublisherTier(
        'c-ext',
        {
          name: 'c-ext',
          version: '1.0.0',
          engine: { isolation: 'worker', bundled: false },
        } as never,
        null,
        true,
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.lastLoadError).toContain('engine.bundled');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('enforcePublisherTier — inline by tier', () => {
  afterEach(() => {
    _setInlineForTests(false);
  });

  it('a first-party catalog entry may run inline', async () => {
    const spy = spyOn(extensionDownload, 'fetchRegistryCatalog').mockResolvedValue([
      catalogEntry({ name: 'billing', publisher_tier: 'first-party' }),
    ]);
    try {
      const r = await enforcePublisherTier(
        'billing',
        { name: 'billing', version: '1.0.0' } as never,
        null,
        true,
      );
      expect(r.ok).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('a verified catalog entry is blocked inline (RFC extension-model-v3 phase A)', async () => {
    const spy = spyOn(extensionDownload, 'fetchRegistryCatalog').mockResolvedValue([
      catalogEntry({ name: 'billing', publisher_tier: 'verified' }),
    ]);
    try {
      const r = await enforcePublisherTier(
        'billing',
        { name: 'billing', version: '1.0.0' } as never,
        null,
        true,
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.lastLoadError).toContain('verified');
    } finally {
      spy.mockRestore();
    }
  });

  it('an is_official entry with no publisher_tier falls back to first-party (inline ok)', async () => {
    const spy = spyOn(extensionDownload, 'fetchRegistryCatalog').mockResolvedValue([
      catalogEntry({ name: 'billing', is_official: true }),
    ]);
    try {
      const r = await enforcePublisherTier(
        'billing',
        {
          name: 'billing',
          version: '1.0.0',
        } as never,
        null,
        true,
      );
      expect(r.ok).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('a community catalog entry is blocked inline', async () => {
    const spy = spyOn(extensionDownload, 'fetchRegistryCatalog').mockResolvedValue([
      catalogEntry({ name: 'billing', publisher_tier: 'community' }),
    ]);
    try {
      const r = await enforcePublisherTier(
        'billing',
        { name: 'billing', version: '1.0.0' } as never,
        null,
        true,
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.lastLoadError).toContain('community');
    } finally {
      spy.mockRestore();
    }
  });
});
