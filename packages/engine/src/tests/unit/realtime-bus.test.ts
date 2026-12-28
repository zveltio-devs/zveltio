import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import {
  realtimeBus,
  _resetForTests,
  _ORIGIN_ID,
  ValkeyRealtimeBus,
  PgNotifyRealtimeBus,
  NoopRealtimeBus,
  dispatchToWs,
  trimForPgNotify,
  PG_NOTIFY_PAYLOAD_MAX,
  POLICY_CHANGED_EVENT,
  type RealtimeBusMessage,
} from '../../lib/runtime/realtime-bus.js';
import * as wsModule from '../../routes/ws.js';
import { _internalForTests } from '../../db/index.js';

/**
 * S5-03 unit tests — the cross-instance realtime bus picks the right
 * backend, suppresses self-echo, and translates payloads correctly.
 *
 * Live Valkey + Postgres LISTEN ceremonies live in the integration suite
 * (they need real services). Here we cover the decision + dispatch logic.
 */

describe('S5-03 realtimeBus() selection', () => {
  const orig = {
    VALKEY_URL: process.env.VALKEY_URL,
    DATABASE_URL: process.env.DATABASE_URL,
  };

  beforeEach(() => {
    _resetForTests();
  });

  afterEach(() => {
    _resetForTests();
    if (orig.VALKEY_URL === undefined) delete process.env.VALKEY_URL;
    else process.env.VALKEY_URL = orig.VALKEY_URL;
    if (orig.DATABASE_URL === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = orig.DATABASE_URL;
  });

  it('picks Valkey when VALKEY_URL is set', () => {
    process.env.VALKEY_URL = 'redis://localhost:6379';
    process.env.DATABASE_URL = 'postgres://localhost/zveltio';
    const bus = realtimeBus();
    expect(bus.backend).toBe('valkey');
    expect(bus).toBeInstanceOf(ValkeyRealtimeBus);
  });

  it('falls back to pg_notify when only DATABASE_URL is set', () => {
    delete process.env.VALKEY_URL;
    process.env.DATABASE_URL = 'postgres://localhost/zveltio';
    const bus = realtimeBus();
    expect(bus.backend).toBe('pg-notify');
    expect(bus).toBeInstanceOf(PgNotifyRealtimeBus);
  });

  it('falls back to noop when neither is set (e.g. unit-test env)', () => {
    delete process.env.VALKEY_URL;
    delete process.env.DATABASE_URL;
    const bus = realtimeBus();
    expect(bus.backend).toBe('none');
    expect(bus).toBeInstanceOf(NoopRealtimeBus);
  });

  it('singleton — repeated calls return the same instance until reset', () => {
    delete process.env.VALKEY_URL;
    delete process.env.DATABASE_URL;
    const a = realtimeBus();
    const b = realtimeBus();
    expect(a).toBe(b);
  });
});

describe('S5-03 noop backend', () => {
  it('publish is a no-op, start/stop are no-ops, isRunning is false', async () => {
    const bus = new NoopRealtimeBus();
    expect(bus.isRunning).toBe(false);
    await bus.start();
    await bus.publish({
      event: 'record.created',
      collection: 'x',
      timestamp: new Date().toISOString(),
    });
    await bus.stop();
    // No throw == pass.
    expect(bus.isRunning).toBe(false);
  });
});

describe('S5-03 dispatchToWs (self-echo + event mapping)', () => {
  // Stub ws.ts via Bun's mock.module — too invasive for this surface.
  // Instead we test that dispatchToWs at least returns silently for the
  // self-echo + unknown-event paths. broadcastEvent throws only if the
  // ws module is mid-init; in tests it's a no-op on missing connection.

  it('drops a message originating from this process (self-echo)', () => {
    // Passing originId === _ORIGIN_ID should never reach broadcastEvent.
    // We can't observe broadcastEvent directly without mocking, but the
    // function returning without exception is the contract.
    const msg: RealtimeBusMessage = {
      originId: _ORIGIN_ID,
      event: 'record.created',
      collection: 'zvd_x',
      data: { id: '1' },
      timestamp: new Date().toISOString(),
    };
    expect(() => dispatchToWs(msg)).not.toThrow();
  });

  it('drops an unknown event name', () => {
    const msg: RealtimeBusMessage = {
      originId: 'other-process',
      event: 'record.fizzbuzz',
      collection: 'zvd_x',
      timestamp: new Date().toISOString(),
    };
    expect(() => dispatchToWs(msg)).not.toThrow();
  });

  it('drops when collection is missing', () => {
    const msg: RealtimeBusMessage = {
      originId: 'other-process',
      event: 'record.created',
      collection: '',
      timestamp: new Date().toISOString(),
    };
    expect(() => dispatchToWs(msg)).not.toThrow();
  });

  it('routes through to broadcastEvent for legit cross-instance messages', () => {
    // Without a real ws connection, broadcastEvent is also a silent no-op
    // (the subscriptionIndex is empty in unit tests).
    const msg: RealtimeBusMessage = {
      originId: 'other-process',
      event: 'record.updated',
      collection: 'zvd_contacts',
      record_id: 'abc',
      data: { id: 'abc', name: 'Updated' },
      timestamp: new Date().toISOString(),
    };
    expect(() => dispatchToWs(msg)).not.toThrow();
  });
});

describe('S5-03 _ORIGIN_ID', () => {
  it('starts with "eng-" prefix and is stable within the process', () => {
    expect(_ORIGIN_ID).toMatch(/^eng-[0-9a-f]{8}$/);
    // Re-import-style: the constant is captured at module load and
    // doesn't change between calls.
    const stillSame = _ORIGIN_ID;
    expect(stillSame).toBe(_ORIGIN_ID);
  });
});

// ── Observed dispatch: spy on broadcastEvent to assert the actual contract
//    (event mapping, data fallback, tenant scoping, self-echo drop), not just
//    "does not throw". ──────────────────────────────────────────────────────
function baseMsg(over: Partial<RealtimeBusMessage> = {}): RealtimeBusMessage {
  return {
    originId: 'other-origin',
    event: 'record.created',
    collection: 'contacts',
    record_id: 'r1',
    data: { id: 'r1', name: 'A' },
    timestamp: '2026-07-09T00:00:00Z',
    tenantId: 'tenant-1',
    ...over,
  };
}

describe('dispatchToWs — observed via broadcastEvent', () => {
  it('maps record.created → insert and forwards data + tenantId', () => {
    const spy = spyOn(wsModule, 'broadcastEvent').mockImplementation(() => {});
    try {
      dispatchToWs(baseMsg({ event: 'record.created' }));
      expect(spy).toHaveBeenCalledWith('contacts', 'insert', { id: 'r1', name: 'A' }, 'tenant-1');
    } finally {
      spy.mockRestore();
    }
  });

  it('maps record.updated → update and forwards data + tenantId', () => {
    const spy = spyOn(wsModule, 'broadcastEvent').mockImplementation(() => {});
    try {
      dispatchToWs(baseMsg({ event: 'record.updated' }));
      expect(spy).toHaveBeenCalledWith('contacts', 'update', { id: 'r1', name: 'A' }, 'tenant-1');
    } finally {
      spy.mockRestore();
    }
  });

  it('without data, gates on { id: record_id } and delivers no data (ADR 0036 decision 4)', () => {
    const spy = spyOn(wsModule, 'broadcastEvent').mockImplementation(() => {});
    try {
      dispatchToWs(baseMsg({ event: 'record.deleted', data: undefined, tenantId: null }));
      expect(spy).toHaveBeenCalledWith('contacts', 'delete', { id: 'r1' }, null, false, true);
    } finally {
      spy.mockRestore();
    }
  });

  it('never calls broadcastEvent for self-echo / unknown event / missing collection', () => {
    const spy = spyOn(wsModule, 'broadcastEvent').mockImplementation(() => {});
    try {
      dispatchToWs(baseMsg({ originId: _ORIGIN_ID }));
      dispatchToWs(baseMsg({ event: 'record.frobnicated' }));
      dispatchToWs(baseMsg({ collection: '' }));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('trimForPgNotify', () => {
  it('over the cap, a record keeps id and the row-rule columns, and is marked trimmed', () => {
    const trimmed = trimForPgNotify(
      {
        event: 'record.updated',
        collection: 'docs',
        record_id: 'doc-1',
        data: { id: 'doc-1', owner: 'u1', team: null, body: 'x'.repeat(9000) },
        timestamp: '2026-08-22T00:00:00Z',
        tenantId: 'tenant-1',
      },
      ['owner', 'team', 'absent'],
    );
    expect(trimmed.data).toEqual({ id: 'doc-1', owner: 'u1', team: null });
    expect(trimmed.trimmed).toBe(true);
    expect(JSON.stringify(trimmed).length).toBeLessThanOrEqual(PG_NOTIFY_PAYLOAD_MAX);
    expect(trimmed.record_id).toBe('doc-1');
  });

  // 50 rules of long names clear the cap; with `data` dropped the receiver used
  // to parse nothing and keep the stale rules until the next reconcile tick.
  it('a policy change over the cap makes the receiver re-read the policy table', async () => {
    const rules = Array.from({ length: 50 }, (_, i) => [
      `user:${'u'.repeat(40)}${i}`,
      'd'.repeat(36),
      'o'.repeat(63),
      'read',
    ]);
    const trimmed = trimForPgNotify({
      event: POLICY_CHANGED_EVENT,
      collection: '',
      data: { sec: 'p', ptype: 'p', rules },
      timestamp: '2026-10-22T00:00:00Z',
    });
    expect(trimmed.data).toBeUndefined();
    const tenancy = await import('../../lib/tenancy/index.js');
    const reconcile = spyOn(tenancy, 'reconcilePolicies').mockResolvedValue(false);
    const receive = spyOn(tenancy, 'receivePolicyChange').mockResolvedValue();
    try {
      await dispatchToWs({ ...trimmed, originId: 'other-engine' });
      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(receive).not.toHaveBeenCalled();
    } finally {
      reconcile.mockRestore();
      receive.mockRestore();
    }
  });
});

describe('PgNotifyRealtimeBus.publish', () => {
  it('without an engine pool, logs and resolves', async () => {
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    const swapped = _internalForTests.swapDbForTests(null);
    const bus = new PgNotifyRealtimeBus('postgres://localhost/x');
    try {
      await expect(
        bus.publish({
          event: 'record.created',
          collection: 'contacts',
          record_id: 'r1',
          timestamp: '2026-08-22T00:00:00Z',
        }),
      ).resolves.toBeUndefined();
      expect(errSpy).toHaveBeenCalled();
    } finally {
      _internalForTests.swapDbForTests(swapped);
      errSpy.mockRestore();
    }
  });

  it('calls notify with JSON payload and stamps origin id', async () => {
    const bus = new PgNotifyRealtimeBus('postgres://localhost/x');
    const payloads: string[] = [];
    bus.setPublisher({
      notify: async (_channel, sent) => {
        payloads.push(...sent);
        return null;
      },
    });
    await bus.publish({
      event: 'record.created',
      collection: 'contacts',
      record_id: 'r1',
      data: { note: "O'Brien" },
      timestamp: '2026-08-22T00:00:00Z',
      tenantId: 'tenant-1',
    });

    expect(payloads).toHaveLength(1);
    const parsed = JSON.parse(payloads[0]!) as RealtimeBusMessage;
    expect(parsed.originId).toBe(_ORIGIN_ID);
    expect((parsed.data as { note: string }).note).toBe("O'Brien");
  });

  it('sends one statement at a time, in order, and together what came meanwhile', async () => {
    const bus = new PgNotifyRealtimeBus('postgres://localhost/x');
    const statements: string[][] = [];
    const first = Promise.withResolvers<void>();
    bus.setPublisher({
      notify: async (_channel, sent) => {
        statements.push(sent.map((p) => (JSON.parse(p) as RealtimeBusMessage).record_id!));
        if (statements.length === 1) await first.promise;
        if (statements.length === 2) throw new Error('conn lost');
      },
    });
    const publish = (id: string) =>
      bus.publish({
        event: 'record.created',
        collection: 'contacts',
        record_id: id,
        timestamp: '2026-08-22T00:00:00Z',
      });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const one = publish('r1');
      await Bun.sleep(0);
      const rest = [publish('r2'), publish('r3')];
      await Bun.sleep(0);
      expect(statements).toEqual([['r1']]);
      let flushed = false;
      const flush = bus.flush().then(() => {
        flushed = true;
      });
      await Bun.sleep(0);
      expect(flushed).toBe(false);
      first.resolve();
      await Promise.all([one, ...rest, flush]);
      expect(statements).toEqual([['r1'], ['r2', 'r3']]);
      // The failed one held nothing back.
      await publish('r4');
      expect(statements[2]).toEqual(['r4']);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('swallows a publisher notify failure without throwing', async () => {
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const bus = new PgNotifyRealtimeBus('postgres://localhost/x');
      bus.setPublisher({ notify: async () => Promise.reject(new Error('conn lost')) });
      await expect(
        bus.publish({
          event: 'record.created',
          collection: 'contacts',
          record_id: 'r1',
          timestamp: '2026-08-22T00:00:00Z',
        }),
      ).resolves.toBeUndefined();
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes('pg_notify failed'))).toBe(true);
    } finally {
      errSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});

describe('ValkeyRealtimeBus (no connection)', () => {
  it('reports the valkey backend, is not running, and publish is a safe no-op before start()', async () => {
    const bus = new ValkeyRealtimeBus('redis://localhost:6379');
    expect(bus.backend).toBe('valkey');
    expect(bus.isRunning).toBe(false);
    await expect(bus.publish(baseMsg())).resolves.toBeUndefined();
  });
});
