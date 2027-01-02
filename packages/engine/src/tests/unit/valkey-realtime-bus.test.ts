/**
 * ValkeyRealtimeBus — start/publish/subscribe with a fake ioredis (no live Valkey).
 */

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';

type MessageHandler = (channel: string, raw: string) => void;

let messageHandler: MessageHandler | undefined;
let readyHandler: (() => void) | undefined;
const publishLog: Array<{ channel: string; payload: string }> = [];

class FakeRedis {
  // biome-ignore lint/complexity/noUselessConstructor: types the argument. Removing it makes the class take ZERO arguments — measured: `Expected 0 arguments, but got 1` on every `new` below.
  constructor(_url: string, _opts?: unknown) {}
  async connect(): Promise<void> {}
  async quit(): Promise<void> {}
  async subscribe(_channel: string): Promise<void> {}
  async unsubscribe(_channel: string): Promise<void> {}
  on(event: string, handler: MessageHandler): void {
    if (event === 'message') messageHandler = handler;
    if (event === 'ready') readyHandler = handler as unknown as () => void;
  }
  async publish(channel: string, payload: string): Promise<number> {
    publishLog.push({ channel, payload });
    return 1;
  }
}

mock.module('ioredis', () => ({ default: FakeRedis }));

// After the mock: Bun 1.5 loads again the modules that import a package mocked late, so a
// namespace taken before it would be another copy than the one the code under test uses.
const wsModule = await import('../../routes/ws.js');
const { ValkeyRealtimeBus, _ORIGIN_ID } = await import('../../lib/runtime/realtime-bus.js');

beforeEach(() => {
  messageHandler = undefined;
  publishLog.length = 0;
});

afterEach(() => {
  messageHandler = undefined;
});

describe('ValkeyRealtimeBus (mocked ioredis)', () => {
  it('starts, publishes JSON with originId, and isRunning reflects state', async () => {
    const bus = new ValkeyRealtimeBus('redis://localhost:6379');
    expect(bus.isRunning).toBe(false);
    await bus.start();
    expect(bus.isRunning).toBe(true);

    await bus.publish({
      event: 'record.created',
      collection: 'contacts',
      record_id: 'r1',
      data: { id: 'r1' },
      timestamp: new Date().toISOString(),
      tenantId: 't1',
    });

    expect(publishLog).toHaveLength(1);
    expect(publishLog[0]!.channel).toBe('zveltio:realtime');
    const parsed = JSON.parse(publishLog[0]!.payload) as { originId: string; event: string };
    expect(parsed.originId).toBe(_ORIGIN_ID);
    expect(parsed.event).toBe('record.created');

    await bus.stop();
    expect(bus.isRunning).toBe(false);
  });

  it('dispatches foreign messages to broadcastEvent and drops self-echo', async () => {
    const bus = new ValkeyRealtimeBus('redis://localhost:6379');
    const spy = spyOn(wsModule, 'broadcastEvent').mockImplementation(() => {});
    try {
      await bus.start();
      expect(messageHandler).toBeDefined();

      messageHandler!('zveltio:realtime', 'not-json{');
      expect(spy).not.toHaveBeenCalled();

      messageHandler!(
        'other-channel',
        JSON.stringify({
          originId: 'other-engine',
          event: 'record.created',
          collection: 'contacts',
          data: { id: 'x' },
          timestamp: new Date().toISOString(),
        }),
      );
      expect(spy).not.toHaveBeenCalled();

      messageHandler!(
        'zveltio:realtime',
        JSON.stringify({
          originId: _ORIGIN_ID,
          event: 'record.created',
          collection: 'contacts',
          timestamp: new Date().toISOString(),
        }),
      );
      expect(spy).not.toHaveBeenCalled();

      messageHandler!(
        'zveltio:realtime',
        JSON.stringify({
          originId: 'other-engine',
          event: 'record.updated',
          collection: 'contacts',
          data: { id: 'x' },
          tenantId: 'tenant-a',
          timestamp: new Date().toISOString(),
        }),
      );
      expect(spy).toHaveBeenCalledWith('contacts', 'update', { id: 'x' }, 'tenant-a');
    } finally {
      spy.mockRestore();
      await bus.stop();
    }
  });
});

describe('ValkeyRealtimeBus reconnect', () => {
  // Messages published while the subscriber was away are simply gone, so a
  // missed revoke would otherwise wait for the next reconcile tick.
  it('reconciles the policy table when the subscriber comes back', async () => {
    const tenancy = await import('../../lib/tenancy/index.js');
    const spy = spyOn(tenancy, 'reconcilePolicies').mockResolvedValue(false);
    const bus = new ValkeyRealtimeBus('redis://localhost:6379');
    try {
      await bus.start();
      expect(spy).not.toHaveBeenCalled();
      readyHandler?.();
      await Bun.sleep(20);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      await bus.stop();
    }
  });
});
