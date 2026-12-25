/**
 * enforcePublisherTier (load-phases.ts): a signed, bundled extension runs at
 * whatever level its signature gives it, an unsigned or unbundled one never
 * (marketplace-policy.md §2, ADR 0056 amendment 2026-11-18, ADR 0062 d1).
 */

import { describe, expect, it } from 'bun:test';
import { enforcePublisherTier } from '../../lib/extensions/load-phases.js';

describe('enforcePublisherTier — signed and bundled, or refused', () => {
  it('a signed bundled worker runs whatever its tier; only the registry-signed first-party one is level 0', () => {
    const m = {
      name: 'worker-ext',
      version: '1.0.0',
      engine: { isolation: 'worker', bundled: true },
    } as never;
    for (const tier of ['community', 'verified', null]) {
      const r = enforcePublisherTier('worker-ext', m, null, { tier });
      expect(r.ok && r.value.firstParty).toBe(false);
      expect(r.ok).toBe(true);
    }
    const official = enforcePublisherTier('worker-ext', m, null, { tier: 'first-party' });
    expect(official.ok && official.value.firstParty).toBe(true);
    // An operator key is level 3, whatever registry signature the directory also keeps.
    const own = enforcePublisherTier('worker-ext', m, 'ops-key', { tier: 'first-party' });
    expect(own.ok && own.value.firstParty).toBe(false);
    expect(own.ok).toBe(true);
    // ADR 0056 amendment 2026-11-18: unsigned, it never runs.
    const unsigned = enforcePublisherTier('worker-ext', m);
    expect(unsigned.ok).toBe(false);
    if (!unsigned.ok) expect(unsigned.lastLoadError).toContain('is not signed');
  });

  it('an unbundled worker is refused, never imported inline', () => {
    const r = enforcePublisherTier(
      'c-ext',
      {
        name: 'c-ext',
        version: '1.0.0',
        engine: { isolation: 'worker', bundled: false },
      } as never,
      null,
      { tier: 'community' },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.lastLoadError).toContain('engine.bundled');
  });
});
