/**
 * buildRestrictedContext — reqDb tenantTrx + onHealthCheck (register.ts).
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { buildRestrictedContext } from '../../lib/extensions/register.js';
import { clearExtensionHealthChecks, listHealthChecks } from '../../lib/health-registry.js';
import type { ExtensionContext } from '../../lib/extensions/internals.js';
import { CannedDb } from './fixtures/canned-db.js';

function baseCtx(): ExtensionContext {
  return { db: new CannedDb().kysely } as unknown as ExtensionContext;
}

beforeEach(() => {
  clearExtensionHealthChecks('hc-ext');
});

afterEach(() => {
  clearExtensionHealthChecks('hc-ext');
});

describe('buildRestrictedContext — reqDb + health', () => {
  it('db, adminDb and reqDb are retired handles that refuse on use (ADR 0062 d4)', () => {
    const ctx = buildRestrictedContext(baseCtx(), 'tenant-ext', new Hono(), false, ['db:admin']);
    for (const h of [ctx.db, ctx.adminDb, ctx.reqDb?.({ get: () => undefined } as never)]) {
      expect(() => h?.selectFrom('zvd_items' as never)).toThrow('retired (ADR 0062)');
    }
  });

  it('onHealthCheck registers a namespaced probe', () => {
    const ctx = buildRestrictedContext(baseCtx(), 'hc-ext', new Hono(), false);
    ctx.onHealthCheck?.('db', async () => ({ ok: true }), { critical: true });
    const names = listHealthChecks().map((c) => c.name);
    expect(names).toContain('ext:hc-ext:db');
  });
});
