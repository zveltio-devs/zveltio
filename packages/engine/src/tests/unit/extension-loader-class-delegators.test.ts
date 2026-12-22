/**
 * ExtensionLoader class thin delegators — reRegisterExtension + reloadExtensionFromDisk.
 * Hits extension-loader.ts delegator lines not covered when calling lifecycle/register directly.
 */

import { describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import type { ZveltioExtension } from '@zveltio/sdk/extension';
import { ExtensionLoader } from '../../lib/extensions/extension-loader.js';
import type { ExtensionContext } from '../../lib/extensions/internals.js';
import { serviceRegistry } from '../../lib/service-registry.js';
import { CannedDb } from './fixtures/canned-db.js';

describe('ExtensionLoader class delegators', () => {
  it('reloadExtensionFromDisk clears state and reports success', async () => {
    serviceRegistry.registerAs('cls-reload', 'reloadMarker', { ok: true });
    const loader = new ExtensionLoader();
    loader.ctx = { db: new CannedDb().kysely } as ExtensionContext;
    loader.modules.set('cls-reload', {
      name: 'cls-reload',
      category: 'custom',
      register: async () => {},
    });
    loader.loaded.set('cls-reload', { name: 'cls-reload' } as never);
    loader.loadExtension = async () => {};
    loader.isActive = () => true;

    const result = await loader.reloadExtensionFromDisk('cls-reload', new Hono());
    expect(result.ok).toBe(true);
    expect(loader.modules.has('cls-reload')).toBe(false);
    expect(serviceRegistry.has('reloadMarker')).toBe(false);
  });
});
