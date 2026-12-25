/**
 * Non-data channels (broadcast, presence) reach an SSE stream two ways: in
 * process from the publishing instance, and through the Valkey subscription
 * from every instance. Two defects lived in the Valkey handler:
 *
 * - it checked `record_id` / `?filter=` against these messages, with the
 *   channel name standing in for a collection, so a stream that set either
 *   never received a broadcast from another replica;
 * - the publishing instance's own message came back through Valkey, so its
 *   local streams received every broadcast twice.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import { _setCacheForTests, ORIGIN_ID } from '../../lib/runtime/index.js';
import { _sseConnectionsForTests, broadcastDataEvent } from '../../routes/realtime.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

/** Just enough of a Valkey client: the subscriber's handler is captured. */
function fakeCache() {
  let onMessage: ((channel: string, message: string) => void) | undefined;
  const subscriber = {
    subscribe: async () => {},
    unsubscribe: async () => {},
    quit: async () => {},
    on: (_: string, fn: typeof onMessage) => {
      onMessage = fn;
    },
  };
  const published: Array<{ channel: string; message: string }> = [];
  const cache = new Proxy(
    {
      duplicate: () => subscriber,
      publish: async (channel: string, message: string) => published.push({ channel, message }),
    },
    { get: (t, k) => (k in t ? t[k as keyof typeof t] : async () => null) },
  );
  return {
    cache,
    published,
    deliver: (ch: string, msg: object) => onMessage?.(ch, JSON.stringify(msg)),
  };
}

d('realtime non-data channels over Valkey', () => {
  let app: Hono;
  let db: Database;
  let god: string;
  const bus = fakeCache();

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    _setCacheForTests(bus.cache as never);
  });

  afterAll(() => _setCacheForTests(null));

  async function openStream(qs: string) {
    const res = await app.request(`/api/realtime/stream?${qs}`, { headers: { cookie: god } });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    await reader.read(); // `connected`
    const sub = [..._sseConnectionsForTests().values()].flatMap((s) => [...s]).at(-1)!;
    const delivered: string[] = [];
    const events: Array<string | undefined> = [];
    sub.stream.writeSSE = (msg: { data: string; event?: string }) => {
      delivered.push(msg.data);
      events.push(msg.event);
      return Promise.resolve();
    };
    return { reader, delivered, events };
  }

  it('a stream with record_id still receives a broadcast from another replica', async () => {
    const { reader, delivered } = await openStream('channel=broadcast:room&record_id=r1');
    bus.deliver('zveltio:broadcast:room', {
      event: 'ping',
      frame: 'FROM-REPLICA',
      originId: 'eng-other',
    });
    expect(delivered.join('\n')).toContain('FROM-REPLICA');
    await reader.cancel().catch(() => {});
  });

  it("drops this instance's own message coming back through Valkey", async () => {
    const { reader, delivered } = await openStream('channel=broadcast:room');
    bus.deliver('zveltio:broadcast:room', { event: 'ping', frame: 'ECHO', originId: ORIGIN_ID });
    expect(delivered.join('\n')).not.toContain('ECHO');
    await reader.cancel().catch(() => {});
  });

  const post = (path: string, body: object) =>
    app.request(`/api/realtime/${path}`, {
      method: 'POST',
      headers: { cookie: god, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('a subscriber on another replica gets the same event and frame as one on this replica', async () => {
    for (const [channel, path, body, event] of [
      ['broadcast:room', 'broadcast/room', { event: 'moved', payload: 0 }, 'moved'],
      ['presence:room', 'presence/room', {}, 'presence.join'],
      ['news', 'publish', { channel: 'news', payload: { a: 1 } }, 'message'],
    ] as const) {
      const { reader, delivered, events } = await openStream(`channel=${channel}`);
      expect((await post(path, body)).status).toBe(200);
      expect(events).toEqual([event]);
      expect(JSON.parse(delivered[0]!)).toMatchObject({ channel: `zveltio:${channel}`, event });

      const { message } = bus.published.at(-1)!;
      bus.deliver(`zveltio:${channel}`, { ...JSON.parse(message), originId: 'eng-other' });
      expect(events).toEqual([event, event]);
      expect(delivered[1]).toBe(delivered[0]!);
      await reader.cancel().catch(() => {});
    }
  });

  it('refuses an event name that breaks the line, and a record channel under its short name', async () => {
    expect((await post('broadcast/room', { event: 'a\ndata: b', payload: 1 })).status).toBe(400);
    expect((await post('publish', { channel: 'data:orders', payload: 1 })).status).toBe(400);
  });

  it('`collection:event` streams that event of the collection, and no other', async () => {
    const { reader, delivered } = await openStream('collection=users:insert');
    const sub = [..._sseConnectionsForTests().values()].flatMap((x) => [...x]).at(-1)!;
    broadcastDataEvent('users', 'update', { id: 'a' }, sub.tenantId);
    broadcastDataEvent('users', 'insert', { id: 'b' }, sub.tenantId);
    await Bun.sleep(20);
    expect(delivered.map((f) => JSON.parse(f).id)).toEqual(['b']);
    await reader.cancel().catch(() => {});
  });
});
