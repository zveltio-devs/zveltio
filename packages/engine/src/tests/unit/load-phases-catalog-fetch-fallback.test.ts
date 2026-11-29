/**
 * enforcePublisherTier — catalog fetch failure without ZVELTIO_REQUIRE_CATALOG falls through.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { _setInlineNamesForTests, enforcePublisherTier } from '../../lib/extensions/load-phases.js';
import * as extensionDownload from '../../lib/extensions/extension-download.js';

let savedRequire: string | undefined;

afterEach(() => {
  if (savedRequire === undefined) delete process.env.ZVELTIO_REQUIRE_CATALOG;
  else process.env.ZVELTIO_REQUIRE_CATALOG = savedRequire;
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

describe('enforcePublisherTier — catalog fetch fallback', () => {
  it('allows inline when the catalog fetch fails and REQUIRE_CATALOG is unset', async () => {
    savedRequire = process.env.ZVELTIO_REQUIRE_CATALOG;
    delete process.env.ZVELTIO_REQUIRE_CATALOG;
    const spy = spyOn(extensionDownload, 'fetchRegistryCatalog').mockRejectedValue(
      new Error('registry offline'),
    );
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
});
