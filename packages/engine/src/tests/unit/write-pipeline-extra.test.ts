/**
 * write-pipeline helpers — runAtomic, processInput, afterWrite (CannedDb + spies).
 */

import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import type { Database } from '../../db/index.js';
import { engineEvents } from '../../lib/runtime/index.js';
import { _resetForTests } from '../../lib/runtime/realtime-bus.js';
import { afterWrite, processInput, runAtomic, isUuid } from '../../lib/data/write-pipeline.js';
import { fieldTypeRegistry } from '../../lib/data/field-type-registry.js';
import { registerCoreFieldTypes } from '../../field-types/index.js';
import * as wsModule from '../../routes/ws.js';
import * as realtimeModule from '../../routes/realtime.js';
import { realtimeBus } from '../../lib/runtime/realtime-bus.js';
import { CannedDb } from './fixtures/canned-db.js';
import { runWithTenantTrx } from '../../lib/tenancy/tenant-context.js';

afterEach(() => {
  _resetForTests();
});

describe('runAtomic', () => {
  it("runs in the context's tenant transaction", async () => {
    const trx = { isTransaction: true } as unknown as Database;
    let sawTrx = false;
    const result = await runWithTenantTrx(trx, 'tenant', () =>
      runAtomic(trx, async (t) => {
        sawTrx = t === trx;
        return 42;
      }),
    );
    expect(result).toBe(42);
    expect(sawTrx).toBe(true);
  });

  // It opened one of its own on the pool: not the context's, so its after-commit
  // work ran before the COMMIT and its listeners met the pool.
  it("refuses a pool, and a transaction that is not the context's", async () => {
    const db = new CannedDb();
    const run = () => 'ran' as const;
    await expect(runAtomic(db.kysely as unknown as Database, async () => run())).rejects.toThrow(
      /tenant transaction/,
    );
    const other = { isTransaction: true } as unknown as Database;
    await expect(runAtomic(other, async () => run())).rejects.toThrow(/tenant transaction/);
    const trx = { isTransaction: true } as unknown as Database;
    await expect(
      runWithTenantTrx(trx, 'tenant', () => runAtomic(other, async () => run())),
    ).rejects.toThrow(/tenant transaction/);
  });
});

describe('processInput', () => {
  // Owner decision 2026-11-02: a key no field declares is refused, not dropped.
  it('refuses unknown fields in partial mode', async () => {
    const { errors, processed } = await processInput(
      { nickname: 'bob' },
      {
        name: 'contacts',
        fields: [{ name: 'code', type: 'text', required: true, unique: false, indexed: false }],
      } as never,
      true,
    );
    expect(errors).toEqual([
      { pointer: '/nickname', detail: 'unknown field', code: 'unknown_field' },
    ]);
    expect(processed).toEqual({});
  });

  it('returns raw data when the collection has no field metadata', async () => {
    const { errors, processed } = await processInput({ a: 1 }, null, false);
    expect(errors).toEqual([]);
    expect(processed).toEqual({ a: 1 });
  });

  it('hashes a password field instead of storing a pending Promise', async () => {
    // `password.deserialize` is the one async deserializer in the registry.
    // processInput called it without awaiting, so `processed.password` was a
    // Promise and that is what went to the driver: the stored value was not a
    // hash, and no test caught it because the registry returned `any`.
    registerCoreFieldTypes(fieldTypeRegistry);
    const { errors, processed } = await processInput(
      { password: 'correct horse battery' },
      {
        name: 'accounts',
        fields: [
          { name: 'password', type: 'password', required: false, unique: false, indexed: false },
        ],
      } as never,
      false,
    );
    expect(errors).toEqual([]);
    expect(processed.password).not.toBeInstanceOf(Promise);
    expect(typeof processed.password).toBe('string');
    // Bun.password.hash defaults to argon2id — never the plaintext.
    expect(processed.password).not.toBe('correct horse battery');
    expect(await Bun.password.verify('correct horse battery', processed.password as string)).toBe(
      true,
    );
  });

  it('does not re-hash a value that is already a hash', async () => {
    // The idempotency guard tested for the bcrypt prefix `$2` while the hasher
    // emits argon2id, so it never matched: feeding a stored hash back through
    // an update hashed the hash, and the password stopped verifying.
    registerCoreFieldTypes(fieldTypeRegistry);
    const hash = await Bun.password.hash('correct horse battery');
    const { processed } = await processInput(
      { password: hash },
      {
        name: 'accounts',
        fields: [
          { name: 'password', type: 'password', required: false, unique: false, indexed: false },
        ],
      } as never,
      false,
    );
    expect(processed.password).toBe(hash);
  });
});

describe('isUuid', () => {
  it('accepts RFC-4122 UUIDs and rejects garbage', () => {
    expect(isUuid('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
    expect(isUuid('not-a-uuid')).toBe(false);
    expect(isUuid('')).toBe(false);
  });
});

describe('afterWrite', () => {
  it('carries the tenant to every fan-out, not only to WebSocket', async () => {
    // Only the WebSocket call was pinned: passing null instead of the tenant to
    // SSE, to the cross-instance bus or to the engine event survived every test,
    // and each of those routes a record by tenant.
    const db = new CannedDb();
    db.when(/zveltio_log_revision/i, [{ failed: null }]);
    const sseSpy = spyOn(realtimeModule, 'broadcastDataEvent').mockImplementation(() => {});
    const busSpy = spyOn(realtimeBus(), 'publish').mockImplementation(async () => {});
    const events: Array<{ tenantId?: string | null }> = [];
    const unsub = engineEvents.on('record.updated', (p) => events.push(p));
    try {
      await afterWrite((await db.kysely.startTransaction().execute()) as unknown as Database, {
        collection: 'contacts',
        recordId: 'rec-9',
        action: 'update',
        data: { id: 'rec-9' },
        userId: 'user-1',
        author: 'user-1',
        tenantId: 'tenant-z',
      });
      expect(sseSpy).toHaveBeenCalledWith('contacts', 'update', { id: 'rec-9' }, 'tenant-z');
      expect(busSpy.mock.calls[0]?.[0]).toMatchObject({ tenantId: 'tenant-z' });
      expect(events[0]?.tenantId).toBe('tenant-z');
    } finally {
      unsub();
      sseSpy.mockRestore();
      busSpy.mockRestore();
    }
  });

  it('writes a revision row, broadcasts, and emits engine events on create', async () => {
    const db = new CannedDb();
    db.when(/zveltio_log_revision/i, [{ failed: null }]);
    const wsSpy = spyOn(wsModule, 'broadcastEvent').mockImplementation(() => {});
    const payloads: unknown[] = [];
    const unsub = engineEvents.on('record.created', (p) => payloads.push(p));
    try {
      await afterWrite((await db.kysely.startTransaction().execute()) as unknown as Database, {
        collection: 'contacts',
        recordId: 'rec-1',
        action: 'create',
        data: { id: 'rec-1', name: 'Ada' },
        userId: 'user-1',
        author: 'user-1',
        tenantId: 'tenant-a',
      });
      expect(db.executed(/zveltio_log_revision/i).length).toBe(1);
      expect(wsSpy).toHaveBeenCalledWith(
        'contacts',
        'insert',
        { id: 'rec-1', name: 'Ada' },
        'tenant-a',
      );
      expect(payloads).toHaveLength(1);
    } finally {
      unsub();
      wsSpy.mockRestore();
    }
  });

  it('maps delete actions to delete broadcasts and record.deleted events', async () => {
    const db = new CannedDb();
    db.when(/zveltio_log_revision/i, [{ failed: null }]);
    const wsSpy = spyOn(wsModule, 'broadcastEvent').mockImplementation(() => {});
    const payloads: unknown[] = [];
    const unsub = engineEvents.on('record.deleted', (p) => payloads.push(p));
    try {
      await afterWrite((await db.kysely.startTransaction().execute()) as unknown as Database, {
        collection: 'contacts',
        recordId: 'rec-2',
        action: 'delete',
        data: { id: 'rec-2' },
        delta: { name: 'gone' },
        userId: 'user-2',
        author: 'user-2',
        tenantId: null,
      });
      expect(wsSpy).toHaveBeenCalledWith('contacts', 'delete', { id: 'rec-2' }, null);
      expect(payloads).toHaveLength(1);
      const rev = db.executed(/zveltio_log_revision/i)[0]!;
      expect(rev.parameters.some((p) => p === 'delete')).toBe(true);
    } finally {
      unsub();
      wsSpy.mockRestore();
    }
  });

  it('maps update actions to update broadcasts and record.updated events', async () => {
    const db = new CannedDb();
    db.when(/zveltio_log_revision/i, [{ failed: null }]);
    const wsSpy = spyOn(wsModule, 'broadcastEvent').mockImplementation(() => {});
    const payloads: unknown[] = [];
    const unsub = engineEvents.on('record.updated', (p) => payloads.push(p));
    try {
      await afterWrite((await db.kysely.startTransaction().execute()) as unknown as Database, {
        collection: 'contacts',
        recordId: 'rec-3',
        action: 'update',
        data: { id: 'rec-3', name: 'New' },
        delta: { name: 'New' },
        userId: 'user-3',
        author: 'user-3',
        tenantId: 'tenant-b',
      });
      expect(wsSpy).toHaveBeenCalledWith(
        'contacts',
        'update',
        { id: 'rec-3', name: 'New' },
        'tenant-b',
      );
      expect(payloads).toHaveLength(1);
    } finally {
      unsub();
      wsSpy.mockRestore();
    }
  });
});
