/**
 * Marketplace publisher-tier resolution (lib/extensions/extension-catalog.ts) —
 * the pure policy that decides whether an extension may run inline vs. must be
 * worker-isolated. Security-relevant (marketplace-policy.md §2).
 */

import { describe, it, expect } from 'bun:test';
import { resolveMaturity, resolvePublisherTier } from '../../lib/extensions/extension-catalog.js';

describe('resolvePublisherTier', () => {
  it('uses an explicit publisher_tier when present (overrides is_official)', () => {
    expect(resolvePublisherTier({ publisher_tier: 'verified' })).toBe('verified');
    expect(resolvePublisherTier({ publisher_tier: 'community', is_official: true })).toBe(
      'community',
    );
  });

  it('falls back to is_official for legacy catalogs', () => {
    expect(resolvePublisherTier({ is_official: true })).toBe('first-party');
    expect(resolvePublisherTier({ is_official: false })).toBe('community');
    expect(resolvePublisherTier({})).toBe('community');
  });
});

describe('resolveMaturity', () => {
  it('takes the publisher at their word, and silence or an unknown level as preview', () => {
    expect(['ready', 'proven', 'preview', undefined, 'stable', 3].map(resolveMaturity)).toEqual([
      'ready',
      'proven',
      'preview',
      'preview',
      'preview',
      'preview',
    ]);
  });
});
