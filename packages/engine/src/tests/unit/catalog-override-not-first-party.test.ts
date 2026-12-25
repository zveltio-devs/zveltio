/**
 * ADR 0056 / LV-05: a catalogue override file lists what can be installed, never
 * who published it: whatever tier it writes, the marketplace shows a name the
 * bundled catalogue (or the registry) does not know as community. The tier an
 * installed extension runs with is not read from any catalogue: the registry
 * signs it with the archive (`ext-action-star-first-party.test.ts`).
 */

import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  _resetCatalogForTests,
  resolvePublisherTier,
} from '../../lib/extensions/extension-catalog.js';
import {
  _resetCatalogCacheForTests,
  fetchRegistryCatalog,
} from '../../lib/extensions/extension-download.js';

const entry = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  displayName: name,
  description: 'x',
  category: 'custom',
  version: '1.0.0',
  author: 'Operator',
  tags: [],
  permissions: [],
  ...extra,
});

describe('a catalogue override cannot list an extension as first-party (ADR 0056)', () => {
  let dir = '';
  afterEach(() => {
    delete process.env.ZVELTIO_CATALOG_PATH;
    _resetCatalogForTests();
    _resetCatalogCacheForTests();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('a relabelled name is listed community; a bundled first-party one keeps its tier', async () => {
    dir = mkdtempSync(join(tmpdir(), 'zv-relabel-'));
    const path = join(dir, 'catalog.json');
    writeFileSync(
      path,
      JSON.stringify({
        entries: [
          entry('acme/relabelled', { is_official: true, publisher_tier: 'first-party' }),
          entry('acme/default-official'),
          entry('crm'),
        ],
      }),
    );
    process.env.ZVELTIO_CATALOG_PATH = path;
    _resetCatalogForTests();
    _resetCatalogCacheForTests();
    // The registry is unreachable: the local catalogue is all there is.
    const net = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    try {
      const listed = await fetchRegistryCatalog();
      const tier = (name: string) => resolvePublisherTier(listed.find((e) => e.name === name)!);
      expect(tier('acme/relabelled')).toBe('community');
      expect(tier('acme/default-official')).toBe('community');
      expect(tier('crm')).toBe('first-party');
    } finally {
      net.mockRestore();
    }
  });
});
