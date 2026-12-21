/**
 * buildRestrictedContext + finalizeExtensionLoad edge branches (register.ts).
 */

import { describe, expect, it, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type { ZveltioExtension } from '@zveltio/sdk/extension';
import { buildRestrictedContext } from '../../lib/extensions/register.js';
import type { ExtensionLoader } from '../../lib/extensions/extension-loader.js';
import type { ExtensionContext } from '../../lib/extensions/internals.js';
import { CannedDb } from './fixtures/canned-db.js';

function baseCtx(): ExtensionContext {
  const db = new CannedDb();
  return { db: db.kysely } as unknown as ExtensionContext;
}

describe('buildRestrictedContext — db:admin capability', () => {
  it('logs public route mount failures without throwing', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const app = new Hono();
    spyOn(app, 'get').mockImplementation(() => {
      throw new Error('route mount failed');
    });
    try {
      const ctx = buildRestrictedContext(baseCtx(), 'pub-ext', app, true);
      ctx.registerPublicRoute?.({
        method: 'GET',
        path: '/bad',
        handler: () => new Response('ok'),
      });
      expect(warn.mock.calls.some((c) => String(c[0]).includes('public route'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('finalizeExtensionLoad — deferred matcher + schedule errors', () => {});
